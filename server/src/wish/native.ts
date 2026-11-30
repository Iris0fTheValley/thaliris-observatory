import { DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type { Runtime } from '../config.ts';
import { observeDesktopProjects, readDesktopProjects } from './desktop.ts';
import type { DesktopProject } from './desktop.ts';
import { credentialFilter } from './handoff.ts';
import { diagnosticText } from './wake.ts';

const exec = promisify(execFile);
export const auditDisabledFeatures = ['apps', 'plugins', 'skill_mcp_dependency_install', 'agent_message_board_mcp', 'multi_agent', 'multi_agent_v2'];

export function auditMcpOverride(inventory: unknown) {
  if (!Array.isArray(inventory) || inventory.some((row) => typeof row?.name !== 'string')) {
    throw new NativeError('Native MCP inventory did not return configured server names');
  }
  // Set each exact TOML key inside one inline table. Dotted CLI paths split
  // names that contain dots, and an empty table merges without disabling anything.
  const names = [...new Set<string>(inventory.map((row) => row.name))];
  const entries = names.map((name) => `${JSON.stringify(name).replaceAll('\x7f', '\\u007f')}={enabled=false}`);
  return `mcp_servers={${entries.join(',')}}`;
}

export class NativeError extends Error {
  uncertain: boolean;
  readonly recovery?: NativeRecoveryReason;
  constructor(message: string, uncertain = false, recovery?: NativeRecoveryReason) {
    super(message);
    this.uncertain = uncertain;
    this.recovery = recovery;
  }
}

// Only a correlated RPC error response establishes explicit native rejection.
export class NativeRpcRejection extends NativeError {}

type LateNativeResponse = (result: any, rejection?: NativeRpcRejection) => void;

export type AuditTransport = Pick<NativeClient, 'connect' | 'reconnect' | 'assertAuditConfig' | 'request' | 'reply' | 'close' | 'facts'> & {
  on(event: string, listener: (...args: any[]) => void): unknown;
};

type NativeRecoveryReason = 'http_403' | 'authentication_failed' | 'native_transport_disconnected';

function classifyRecovery(message: string): NativeRecoveryReason | undefined {
  if (/http_403|\b403\b|forbidden/i.test(message)) return 'http_403';
  if (/\b401\b|unauthenticated|unauthorized|authentication|token expired|not logged in/i.test(message)) return 'authentication_failed';
  if (/native_transport_disconnected|transport (?:ended|unavailable|disconnected)|response timed out|write outcome UNKNOWN|ECONNRESET|EPIPE/i.test(message)) return 'native_transport_disconnected';
}

export function recoveryReason(error: unknown) {
  if (error instanceof NativeError && error.recovery) return error.recovery;
  return error instanceof Error ? classifyRecovery(error.message) : undefined;
}

export async function unsubscribeNativeThread(client: NativeClient, threadId: string) {
  const result = await client.request('thread/unsubscribe', { threadId });
  if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(result.status)) throw new NativeError('Native unsubscribe result is UNKNOWN', true);
  return result.status as 'unsubscribed' | 'notSubscribed' | 'notLoaded';
}

export interface NativeProject { id: string; roots: { path: string }[] }

function projectIdentity(project: any): NativeProject {
  if (typeof project?.id !== 'string' || !project.id || !Array.isArray(project.roots) ||
      project.roots.some((root: any) => typeof root?.path !== 'string')) throw new NativeError('Invalid native project identity');
  return { id: project.id, roots: project.roots.map((root: { path: string }) => ({ path: root.path })) };
}

function isFile(file: string) {
  try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

/** One owned official app-server transport. No CLI exec sessions or private HOME. */
export class NativeClient extends EventEmitter {
  child?: ChildProcessWithoutNullStreams;
  ready?: Promise<void>;
  private restarting?: Promise<void>;
  facts: Record<string, unknown> = {};
  nextId = 0;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; expired?: boolean; late?: LateNativeResponse }>();
  rt: Runtime;
  audit: boolean;
  constructor(rt: Runtime, audit = false) { super(); this.rt = rt; this.audit = audit; }

  async connect() {
    if (this.restarting) return this.restarting;
    if (this.ready) return this.ready;
    this.ready = this.open();
    return this.ready;
  }

  async listProjects() {
    await this.connect();
    const projects: NativeProject[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await this.request('project/list', { cursor, limit: 100 });
      if (!Array.isArray(page?.data) || (page.nextCursor != null && (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor)))) {
        throw new NativeError('Invalid native project list page');
      }
      projects.push(...page.data.map(projectIdentity));
      cursor = page.nextCursor ?? null;
      if (cursor !== null) seen.add(cursor);
    } while (cursor !== null);
    return projects;
  }

  async listDesktopProjects() {
    await this.connect();
    return readDesktopProjects(this.desktopRuntime().home);
  }

  async openDesktopProject<T>(cwd: string, match: (projects: DesktopProject[]) => T | undefined): Promise<T | undefined> {
    if (this.audit) throw new NativeError('Audit transport cannot register a Desktop project');
    await this.connect();
    const { cmd, home } = this.desktopRuntime();
    // The official CLI would open an installer if the desktop app were missing.
    const lookup = "Get-StartApps | Where-Object AppID -Like 'OpenAI.Codex*!App' | Select-Object -First 1 -ExpandProperty AppID";
    const options = { cwd: os.homedir(), env: { ...process.env, CODEX_HOME: home }, windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 };
    const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const app = await exec(ps, ['-NoProfile', '-NonInteractive', '-Command', lookup], options).catch(() => undefined);
    if (!/^OpenAI\.Codex[^!\s]*!App$/i.test(app?.stdout.trim() ?? '')) throw new NativeError('Codex Desktop is not registered for this user');
    return observeDesktopProjects(home, match, async () => {
      try {
        await exec(cmd, ['app', cwd], options);
      } catch {
        throw new NativeError('Codex Desktop project activation could not be confirmed. Check Codex Desktop before retrying wish_bind.', true);
      }
    });
  }

  private desktopRuntime() {
    const [cmd, ...prefix] = this.rt.config.codexCommand;
    const home = this.facts.codexHome;
    const executable = this.facts.executable;
    if (process.platform !== 'win32' || typeof cmd !== 'string' || !path.isAbsolute(cmd) || path.parse(cmd).root === '\\' ||
        prefix.length || path.basename(cmd).toLowerCase() !== 'codex.exe' || !isFile(cmd) ||
        typeof executable !== 'string' || path.resolve(executable).toLowerCase() !== path.resolve(cmd).toLowerCase() ||
        typeof home !== 'string' || !path.isAbsolute(home) ||
        path.resolve(home).toLowerCase() !== path.resolve(this.rt.config.codexHome).toLowerCase()) {
      throw new NativeError('Codex Desktop project registration requires an initialized Windows codex.exe and a corroborated desktop CODEX_HOME.');
    }
    const packageRoot = path.resolve(cmd, '..', '..', '..');
    if (/^OpenAI\.Codex_/i.test(path.basename(packageRoot)) &&
        (path.relative(packageRoot, cmd).toLowerCase() !== path.join('app', 'resources', 'codex.exe') ||
          !isFile(path.join(packageRoot, 'app', 'ChatGPT.exe')))) {
      throw new NativeError('Codex Desktop MSIX is missing its expected application files.');
    }
    const userAgent = this.facts.userAgent;
    if (typeof userAgent !== 'string' || !/^(?:Codex ?Desktop|thaliris-observatory(?:-wish)?)\/\S+(?:\s|$)/.test(userAgent)) {
      this.facts.desktopRuntimeWarning = 'Native user agent was unrecognized. The configured executable and CODEX_HOME were corroborated.';
    } else {
      delete this.facts.desktopRuntimeWarning;
    }
    return { cmd, home };
  }

  async assertAuditConfig(workspace: string) {
    if (!this.audit) throw new NativeError('Audit policy requires the owned audit transport');
    const { config } = await this.request('config/read', { cwd: workspace, includeLayers: false });
    const servers = config?.mcp_servers;
    const shellEnv = config?.shell_environment_policy?.set;
    const enabledFeature = auditDisabledFeatures.some((feature) => {
      const setting = config?.features?.[feature];
      return setting !== false && setting?.enabled !== false;
    });
    if (!config || (servers !== undefined && (
      !servers || typeof servers !== 'object' || Array.isArray(servers) ||
      Object.values(servers).some((server: any) => server?.enabled !== false)
    )) || enabledFeature || shellEnv?.AGENT_BRIDGE_DEPTH !== '1' ||
      Object.keys(shellEnv ?? {}).some((key) => key.toUpperCase() === 'THALIRIS_FOREIGN_CHILD' ||
        (key.toUpperCase() === 'AGENT_BRIDGE_DEPTH' && key !== 'AGENT_BRIDGE_DEPTH'))) {
      throw new NativeError('Native audit config did not corroborate read-only tool isolation');
    }
    return { configured_mcp_servers_disabled: Object.keys(servers ?? {}).length, foreign_depth: 1 };
  }

  private async open() {
    const env = { ...process.env };
    if (/^(1|true|yes|on)$/i.test(env.THALIRIS_FOREIGN_CHILD ?? '') || (env.AGENT_BRIDGE_DEPTH && env.AGENT_BRIDGE_DEPTH !== '0'))
      throw new NativeError('Foreign host cannot create a Controller transport');
    const desktopHome = path.join(os.homedir(), '.codex');
    if (path.resolve(this.rt.config.codexHome).toLowerCase() !== path.resolve(desktopHome).toLowerCase())
      throw new NativeError('codexHome must be the desktop user .codex directory');
    env.CODEX_HOME = desktopHome;
    // Never inherit a parent model session identity into a new native Controller.
    delete env.CODEX_THREAD_ID;
    delete env.CODEX_SESSION_ID;
    delete env.THALIRIS_FOREIGN_CHILD;
    delete env.AGENT_BRIDGE_DEPTH;
    // THALIRIS_FOREIGN_CHILD=1 is reserved by this installed Host's XHost
    // receiver path, which requires its own exact handoff. Generic bridge
    // audits use foreign_session.py's documented depth marker instead.
    if (this.audit) env.AGENT_BRIDGE_DEPTH = '1';
    const [cmd, ...prefix] = this.rt.config.codexCommand;
    const args = [...prefix, 'app-server', '--stdio'];
    if (this.audit) {
      const featureArgs = auditDisabledFeatures.flatMap((feature) => ['-c', `features.${feature}=false`]);
      // Use the same CLI's TOML loader, including inline tables and quoted keys.
      // Run with plugins/apps disabled so the inventory contains only configured servers.
      // Do not disclose server commands, env values, URLs, or CLI error output.
      try {
        const inventory = await exec(cmd, [...prefix, 'mcp', 'list', '--json', ...featureArgs], { cwd: os.homedir(), env, windowsHide: true, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
        args.push('-c', auditMcpOverride(JSON.parse(inventory.stdout)));
      } catch {
        throw new NativeError('Native MCP inventory unavailable; audit transport refused');
      }
      args.push(...featureArgs, '-c', 'shell_environment_policy.set.AGENT_BRIDGE_DEPTH="1"');
    }
    const child = spawn(cmd, args, { cwd: os.homedir(), env, windowsHide: true, stdio: 'pipe' });
    this.child = child;
    child.stdin.on('error', () => undefined);
    // stderr is drained, never returned: auth/diagnostic output may contain private data.
    child.stderr.resume();
    const input = readline.createInterface({ input: child.stdout });
    input.on('line', (line) => {
      if (this.child !== child) return;
      let message: any;
      try { message = JSON.parse(line); } catch { this.emit('transportError', 'Invalid native JSON'); return; }
      if (message.method) this.emit(message.id === undefined ? 'notification' : 'callback', message);
      else {
        const p = this.pending.get(message.id);
        if (!p) return;
        clearTimeout(p.timer); this.pending.delete(message.id);
        if (message.error) {
          const { code, message: detail } = message.error;
          const reason = typeof detail === 'string' ? classifyRecovery(detail) : undefined;
          const diagnostic = diagnosticText(detail, credentialFilter(this.rt.home)) ?? 'Native RPC failed';
          const rejection = Number.isInteger(code) && typeof detail === 'string'
            ? new NativeRpcRejection(diagnostic, false, reason) : new NativeError(diagnostic, false, reason);
          if (p.expired) {
            if (rejection instanceof NativeRpcRejection) p.late?.(undefined, rejection);
          }
          else p.reject(rejection);
        }
        else if (p.expired) p.late?.(message.result);
        else p.resolve(message.result);
      }
    });
    const lost = () => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new NativeError('Native transport ended; outcome UNKNOWN', true)); }
      this.pending.clear(); this.ready = undefined; this.emit('transportError', 'Native transport ended; execution outcome UNKNOWN');
    };
    child.once('error', lost); child.once('exit', lost);
    const init = await this.rpc('initialize', { clientInfo: { name: 'thaliris-observatory', version: '1.0.0' }, capabilities: { experimentalApi: true } });
    if (typeof init.codexHome !== 'string' || path.resolve(init.codexHome).toLowerCase() !== path.resolve(desktopHome).toLowerCase()) {
      this.close(); throw new NativeError('Native initialize did not corroborate desktop CODEX_HOME');
    }
    this.facts = { executable: cmd, codexHome: init.codexHome, userAgent: init.userAgent, serverInfo: init.serverInfo, audit: this.audit };
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
  }

  async reconnect(expected = this.child) {
    if (this.restarting) return this.restarting;
    if (expected !== this.child && this.ready) return this.ready;
    const restart = async () => {
      await this.closeAndWait();
      this.ready = this.open();
      await this.ready;
    };
    this.restarting = restart().finally(() => { this.restarting = undefined; });
    return this.restarting;
  }

  async request(method: string, params: unknown, timeoutMs = DEFAULT_WISH_LOOP.rpcTimeoutMs, late?: LateNativeResponse): Promise<any> {
    const generation = this.child;
    try { return await this.rpc(method, params, timeoutMs, late); }
    catch (error) {
      // Queries can be safely repeated. Mutations retain their original uncertain receipt.
      if (!['thread/read', 'project/list'].includes(method) || !recoveryReason(error)) throw error;
      await this.reconnect(generation);
      return this.rpc(method, params, timeoutMs);
    }
  }

  private rpc(method: string, params: unknown, timeoutMs = DEFAULT_WISH_LOOP.rpcTimeoutMs, late?: LateNativeResponse): Promise<any> {
    if (!this.child || this.child.exitCode !== null) return Promise.reject(new NativeError('Native transport unavailable'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, late, expired: false, timer: setTimeout(() => {
        entry.expired = true;
        if (!late) this.pending.delete(id);
        reject(new NativeError(`Native ${method} response timed out; do not redispatch`, true));
      }, timeoutMs) };
      this.pending.set(id, entry);
      this.child!.stdin.write(JSON.stringify({ id, method, params }) + '\n', (e) => {
        if (e) { clearTimeout(entry.timer); this.pending.delete(id); reject(new NativeError('Native write outcome UNKNOWN', true)); }
      });
    });
  }
  reply(id: string | number, result: unknown) {
    if (!this.child || this.child.exitCode !== null) throw new NativeError('Callback transport unavailable');
    this.child.stdin.write(JSON.stringify({ id, result }) + '\n');
  }
  close() { this.child?.stdin.end(); }

  async closeAndWait() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) { this.close(); return; }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      this.close();
    });
  }
}
