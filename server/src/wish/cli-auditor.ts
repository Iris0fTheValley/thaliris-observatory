import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import type { Runtime } from '../config.ts';
import { auditDisabledFeatures, NativeError } from './native.ts';
import type { AuditTransport } from './native.ts';

const exec = promisify(execFile);
const featureArgs = [...auditDisabledFeatures, 'hooks', 'shell_tool', 'shell_snapshot']
  .flatMap((name) => ['-c', `features.${name}=false`]);
const policyArgs = ['-c', 'approval_policy="never"', '-c', 'shell_environment_policy.set.AGENT_BRIDGE_DEPTH="1"'];
const toolName = 'readonly_inspect';
const toolFile = fileURLToPath(new URL('./audit-read-mcp.ts', import.meta.url));
const quote = (value: string) => JSON.stringify(value).replaceAll('\x7f', '\\u007f');
const exitGraceMs = 2000;

interface McpRow { name: string; enabled: boolean; transport?: { type: string; command?: string; args?: string[]; env?: Record<string, string> } }

export function auditCliMcpOverride(inventory: unknown, env: Record<string, string>) {
  if (!Array.isArray(inventory) || inventory.some((row) => typeof row?.name !== 'string')) {
    throw new NativeError('CLI MCP inventory did not return configured server names');
  }
  const names = new Set<string>(inventory.map(row => row.name));
  // A configured server under the reserved key could contribute fields through config merging.
  if (names.has(toolName)) throw new NativeError('Configured MCP server conflicts with the reserved inspection server name');
  const disabled = [...names].map((name) => `${quote(name)}={enabled=false}`);
  const environment = Object.entries(env).map(([key, value]) => `${quote(key)}=${quote(value)}`).join(',');
  const local = `${toolName}={enabled=true,required=true,command=${quote(process.execPath)},args=[${quote(toolFile)}],enabled_tools=["${toolName}"],tools={${toolName}={approval_mode="approve"}},env={${environment}}}`;
  return `mcp_servers={${[...disabled, local].join(',')}}`;
}

function cliEnv(rt: Runtime) {
  const env = { ...process.env };
  if (/^(1|true|yes|on)$/i.test(env.THALIRIS_FOREIGN_CHILD ?? '') || (env.AGENT_BRIDGE_DEPTH && env.AGENT_BRIDGE_DEPTH !== '0')) {
    throw new NativeError('Foreign host cannot create an independent audit transport');
  }
  const home = path.join(os.homedir(), '.codex');
  const sameHome = process.platform === 'win32'
    ? path.resolve(rt.config.codexHome).toLowerCase() === home.toLowerCase()
    : path.resolve(rt.config.codexHome) === home;
  if (!sameHome) throw new NativeError('codexHome must be the desktop user .codex directory');
  for (const key of Object.keys(env)) {
    if (/^(CODEX_HOME|CODEX_THREAD_ID|CODEX_SESSION_ID|THALIRIS_FOREIGN_CHILD|AGENT_BRIDGE_DEPTH)$/i.test(key)) delete env[key];
  }
  return { ...env, CODEX_HOME: home, AGENT_BRIDGE_DEPTH: '1' };
}

async function inventory(rt: Runtime, cwd: string, env: NodeJS.ProcessEnv, override?: string): Promise<McpRow[]> {
  const [command, ...prefix] = rt.config.codexCommand;
  try {
    const result = await exec(command, [...prefix, 'mcp', 'list', '--json', ...featureArgs, ...(override ? ['-c', override] : [])],
      { cwd, env, windowsHide: true, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    const rows: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(rows) || rows.some(row => typeof row?.name !== 'string' || typeof row.enabled !== 'boolean')) throw new Error();
    return rows;
  } catch {
    throw new NativeError(override ? 'CLI rejected the isolated MCP configuration' : 'CLI MCP inventory unavailable; audit refused');
  }
}

export async function prepareAuditCli(rt: Runtime, cwd: string, bootstrapReceipt?: unknown) {
  const env = cliEnv(rt);
  const configured = await inventory(rt, cwd, env);
  const [command, ...prefix] = rt.config.codexCommand;
  const facts = {
    source: 'Owned CLI launch configuration', executable: command, codexHome: env.CODEX_HOME,
    audit: true, ephemeral: true, sandbox: { type: 'readOnly' }, approvalPolicy: 'never',
    effective_config: { configured_mcp_servers_disabled: configured.length, foreign_depth: 1 },
  };
  const directory = bootstrapReceipt === undefined ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'audit-receipt-'));
  const receiptPath = directory && path.join(directory, 'bootstrap.json');
  const cleanup = () => {
    if (receiptPath) fs.rmSync(receiptPath, { force: true });
    if (directory) fs.rmdirSync(directory);
  };
  try {
    if (receiptPath) fs.writeFileSync(receiptPath, JSON.stringify(bootstrapReceipt), { flag: 'wx', mode: 0o600 });
    const toolEnv = {
      AGENT_BRIDGE_DEPTH: '1', AUDIT_INSPECTION_ROOT: cwd, AUDIT_INSPECTION_FACTS: JSON.stringify(facts),
      AUDIT_INSPECTION_CLAUDE_HOME: rt.config.claudeHome,
      ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }),
      ...(receiptPath && { AUDIT_INSPECTION_RECEIPT: receiptPath }),
    };
    const override = auditCliMcpOverride(configured, toolEnv);
    const effective = await inventory(rt, cwd, env, override);
    const enabled = effective.filter(row => row.enabled);
    const local = enabled[0]?.transport;
    if (enabled.length !== 1 || enabled[0].name !== toolName ||
        local?.type !== 'stdio' || local.command !== process.execPath ||
        local.args?.length !== 1 || local.args[0] !== toolFile ||
        configured.some(row => !effective.some(entry => entry.name === row.name && entry.enabled === false))) {
      throw new NativeError('CLI did not corroborate MCP isolation');
    }
    const args = [...prefix, 'exec', '--ephemeral', '--sandbox', 'read-only', '--json', '--skip-git-repo-check',
      '-C', cwd, ...policyArgs, ...featureArgs, '-c', override, '-'];
    return { command, args, env, facts, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

interface Item { id: string; type: 'userMessage' | 'agentMessage'; text?: string; phase?: 'final_answer'; content?: unknown[] }
interface Turn { id: string; status: 'inProgress' | 'completed' | 'interrupted' | 'failed' | 'unknown'; items: Item[]; error?: { message: string } }
interface AuditThread { id: string; cwd: string; bootstrapReceipt?: unknown; turn?: Turn; nativeId?: string; process?: AuditProcess; exitObserved?: boolean }
interface AuditProcess { child: ChildProcessWithoutNullStreams; done: Promise<void>; interrupt: boolean; stop?: Promise<void> }

export class AuditHistoryUnavailable extends NativeError {
  constructor() { super('Ephemeral audit history is unavailable in this process'); }
}

/** Single-turn, process-owned audit sessions. Thread RPCs are local compatibility receipts. */
export class CliAuditClient extends EventEmitter implements AuditTransport {
  private rt: Runtime;
  private probePid: (pid: number) => void;
  private threads = new Map<string, AuditThread>();
  private closed = false;
  facts: Record<string, unknown> = { audit: true, ephemeral: true };

  constructor(rt: Runtime, probePid: (pid: number) => void = pid => process.kill(pid, 0)) {
    super(); this.rt = rt; this.probePid = probePid;
  }

  async connect() {
    if (this.closed) throw new NativeError('CLI audit transport is closed');
  }
  async reconnect() { await this.connect(); }

  async assertAuditConfig(workspace: string) {
    await this.connect();
    const configured = await inventory(this.rt, workspace, cliEnv(this.rt));
    if (configured.some(row => row.name === toolName)) throw new NativeError('Configured MCP server conflicts with the reserved inspection server name');
    return { configured_mcp_servers_disabled: configured.length, foreign_depth: 1 };
  }

  async request(method: string, raw: unknown, timeoutMs = DEFAULT_WISH_LOOP.rpcTimeoutMs): Promise<any> {
    await this.connect();
    const params = raw as { cwd?: string; sandbox?: string; approvalPolicy?: string; bootstrapReceipt?: unknown;
      threadId?: string; includeTurns?: boolean; turnId?: string; input?: { type: string; text: string }[] };
    if (method === 'thread/start') {
      if (!params.cwd || !path.isAbsolute(params.cwd) || params.sandbox !== 'read-only' || params.approvalPolicy !== 'never') {
        throw new NativeError('CLI audit requires an absolute workspace, read-only sandbox and approval policy never');
      }
      const thread = { id: randomUUID(), cwd: params.cwd, bootstrapReceipt: params.bootstrapReceipt };
      this.threads.set(thread.id, thread);
      return this.threadReceipt(thread);
    }
    const thread = params.threadId && this.threads.get(params.threadId);
    if (!thread) throw new AuditHistoryUnavailable();
    if (method === 'thread/read' || method === 'thread/resume') {
      if (params.cwd && params.cwd !== thread.cwd) throw new NativeError('CLI audit workspace identity mismatch');
      return this.threadReceipt(thread, method === 'thread/resume' || params.includeTurns === true);
    }
    if (method === 'turn/start') {
      const input = params.input;
      if (thread.turn || input?.length !== 1 || input[0].type !== 'text' || typeof input[0].text !== 'string' || !input[0].text.trim()) {
        throw new NativeError('CLI audit requires one new text turn');
      }
      const turn: Turn = { id: randomUUID(), status: 'inProgress', items: [{ id: randomUUID(), type: 'userMessage', content: input }] };
      thread.turn = turn;
      return this.start(thread, turn, input[0].text, timeoutMs);
    }
    if (method === 'turn/interrupt') {
      if (thread.turn?.id !== params.turnId || !thread.process) throw new NativeError('CLI audit turn is not running');
      thread.process.interrupt = true;
      void this.stop(thread.process);
      return {};
    }
    throw new NativeError('Unsupported CLI audit operation');
  }

  private threadReceipt(thread: AuditThread, includeTurns = false) {
    return { thread: { id: thread.id, status: { type: thread.turn?.status === 'inProgress' ? 'active' : 'idle' },
      turns: includeTurns && thread.turn ? [thread.turn] : [] },
    sandbox: { type: 'readOnly' }, approvalPolicy: 'never', source: 'Owned CLI launch configuration' };
  }

  hasLiveProcess(threadId: string) {
    return this.threads.get(threadId)?.process !== undefined;
  }

  hasHistory(threadId: string) {
    return this.threads.has(threadId);
  }

  hasObservedExit(threadId: string) {
    return this.threads.get(threadId)?.exitObserved === true;
  }

  recordConfirmedExitFailure(threadId: string, message: string) {
    const turn = this.threads.get(threadId)?.turn;
    if (!turn) return;
    turn.status = 'failed';
    turn.error = { message };
  }

  pidIsAbsent(pid?: number) {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    try { this.probePid(pid); }
    catch (error) { return (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH'; }
    return false;
  }

  private async start(thread: AuditThread, turn: Turn, prompt: string, timeoutMs: number) {
    let launch;
    try { launch = await prepareAuditCli(this.rt, thread.cwd, thread.bootstrapReceipt); }
    catch (error) {
      thread.turn = undefined;
      throw error instanceof NativeError ? error : new NativeError('CLI audit preparation failed');
    }
    if (this.closed) {
      launch.cleanup();
      throw new NativeError('CLI audit transport closed before launch');
    }
    this.facts = launch.facts;
    thread.bootstrapReceipt = undefined;
    const child = spawn(launch.command, launch.args, {
      cwd: thread.cwd, env: launch.env, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe',
    });
    const processState: AuditProcess = {
      child, done: new Promise<void>(resolve => child.once('close', () => resolve())), interrupt: false,
    };
    thread.process = processState;
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    const lineReader = readline.createInterface({ input: child.stdout });
    const notify = (method: string, details: object) =>
      this.emit('notification', { method, params: { threadId: thread.id, ...details } });
    let started = false;
    let launchFailed = false;
    let exitTimer: NodeJS.Timeout | undefined;
    return new Promise<{ turn: Turn }>((resolve, reject) => {
      const startTimer = setTimeout(() => {
        reject(new NativeError('CLI audit start outcome UNKNOWN', true));
        void this.stop(processState);
      }, timeoutMs);
      const complete = (status: Turn['status'], message?: string) => {
        if (turn.status !== 'inProgress') return;
        turn.status = status;
        if (message) turn.error = { message };
        if (status === 'completed') {
          const final = turn.items.findLast(item => item.type === 'agentMessage');
          if (final) final.phase = 'final_answer';
        }
        notify('turn/completed', { turn: { ...turn, items: [...turn.items] } });
      };
      lineReader.on('line', line => {
        if (turn.status !== 'inProgress') return;
        let event: any;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.type === 'thread.started' && typeof event.thread_id === 'string' && !thread.nativeId) {
          thread.nativeId = event.thread_id;
          notify('thread/started', { thread: { id: thread.id }, nativeThreadId: thread.nativeId });
        }
        if (!thread.nativeId) return;
        if (event?.type === 'turn.started' && !started) {
          started = true;
          clearTimeout(startTimer);
          resolve({ turn });
          notify('turn/started', { turn: { ...turn, items: [...turn.items] } });
        } else if (started && event?.type === 'item.completed' && event.item?.type === 'agent_message' &&
            typeof event.item.text === 'string' && typeof event.item.id === 'string') {
          const item: Item = { id: event.item.id, type: 'agentMessage', text: event.item.text };
          turn.items.push(item);
          notify('item/completed', { turnId: turn.id, item });
        } else if (started && (event?.type === 'turn.completed' || event?.type === 'turn.failed')) {
          exitTimer = setTimeout(() => void this.stop(processState), exitGraceMs);
          if (event.type === 'turn.completed') complete('completed');
          else complete('failed', 'CLI audit turn failed');
        }
      });
      child.once('error', () => { launchFailed = true; });
      child.once('exit', () => { thread.exitObserved = true; });
      child.once('close', () => {
        clearTimeout(startTimer);
        clearTimeout(exitTimer);
        lineReader.close();
        thread.process = undefined;
        try { launch.cleanup(); }
        catch { this.emit('transportError', 'CLI audit receipt cleanup failed'); }
        if (!started) {
          const message = launchFailed ? 'CLI auditor could not start' : 'CLI auditor exited before confirming a turn';
          turn.status = 'failed';
          turn.error = { message };
          reject(new NativeError(message));
        } else if (processState.interrupt) complete('interrupted');
        else if (turn.status === 'inProgress') {
          turn.status = 'unknown';
          this.emit('transportError', 'CLI auditor exited before terminal evidence; execution outcome UNKNOWN');
        }
        if (thread.exitObserved) notify('audit/processClosed', { pid: child.pid });
      });
      try {
        if (child.pid !== undefined) notify('audit/processSpawned', { pid: child.pid });
        child.stdin.end(prompt);
      } catch (error) {
        void this.stop(processState);
        reject(error);
      }
    });
  }

  private stop(run: AuditProcess) {
    if (run.stop) return run.stop;
    const { child } = run;
    run.stop = (async () => {
      if (child.pid !== undefined) {
        if (process.platform === 'win32' && child.exitCode === null && child.signalCode === null) {
          const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
          await exec(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }).catch(() => child.kill());
        } else if (process.platform !== 'win32') {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Process group already exited. */ }
        }
      }
      // An exited root can leave a descendant holding an inherited pipe open.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      await run.done;
    })();
    return run.stop;
  }

  reply() { throw new NativeError('CLI audit has no interactive callbacks'); }
  close() { void this.closeAndWait(); }
  async closeAndWait() {
    this.closed = true;
    await Promise.all([...this.threads.values()].flatMap(thread => {
      if (!thread.process) return [];
      thread.process.interrupt = true;
      return [this.stop(thread.process)];
    }));
  }
}
