// Headless runs launched ONLY by an explicit POST /api/runs. Safe defaults:
//   claude: permission mode "default" (no --permission-mode flag → CLI default; bypassPermissions refused)
//   codex:  sandbox "read-only" (danger-full-access refused)
// unless config.allowDangerousRunModes is true.
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { RunInfo, RunOptions, RunRequest, RunStreamEvent } from '../../../shared/api.ts';
import type { Runtime } from '../config.ts';
import { normalizeClaude, normalizeCodex } from './parse.ts';
import type { StreamFacts } from './parse.ts';
import type { WakePacket } from '../wish/wake.ts';

export const CLAUDE_MODES = ['default', 'acceptEdits', 'plan', 'manual', 'dontAsk', 'auto'];
export const CLAUDE_DANGEROUS = ['bypassPermissions'];
export const CODEX_MODES = ['read-only', 'workspace-write'];
export const CODEX_DANGEROUS = ['danger-full-access'];

export class RunValidationError extends Error {}

interface RunRec {
  info: RunInfo;
  dir: string;
  events?: RunStreamEvent[];
  needsLogSeparator?: boolean;
  child?: ChildProcess;
  facts: StreamFacts;
  stopRequested?: boolean;
  seq: number;
}

const MAX_EVENTS_IN_MEMORY = 5000;

export class RunManager extends EventEmitter {
  nativeStop?: (id: string) => Promise<RunInfo | undefined>;
  rt: Runtime;
  runs = new Map<string, RunRec>();
  dir: string;

  constructor(rt: Runtime) {
    super();
    this.rt = rt;
    this.dir = path.join(rt.home, 'runs');
    this.setMaxListeners(200);
    this.loadPersisted();
  }

  private loadPersisted() {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names) {
      const d = path.join(this.dir, n);
      try {
        const info: RunInfo = JSON.parse(fs.readFileSync(path.join(d, 'run.json'), 'utf8'));
        if (['running', 'starting', 'waiting_input', 'waiting_approval'].includes(info.status)) {
          info.status = info.id.startsWith('native-') ? 'unknown' : 'failed';
          info.error = 'observatory restarted while this run was active; final process state unknown';
          info.endedAt = info.endedAt ?? new Date().toISOString();
          fs.writeFileSync(path.join(d, 'run.json'), JSON.stringify(info, null, 2));
        }
        this.runs.set(info.id, { info, dir: d, facts: {}, seq: info.eventCount ?? 0 });
      } catch {
        /* ignore broken run dirs */
      }
    }
  }

  list(): RunInfo[] {
    return [...this.runs.values()].map((r) => r.info).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(id: string): RunInfo | undefined {
    return this.runs.get(id)?.info;
  }

  wishNotice(packet: WakePacket) {
    this.emit('wishNotice', { event_id: packet.event_id, type: packet.type });
  }

  /** Native app-server turns use the existing run store, SSE and detail view. */
  beginNative(cwd: string, threadId: string, prompt: string, mode: string): string {
    const id = `native-${crypto.randomUUID()}`;
    const dir = path.join(this.dir, id);
    fs.mkdirSync(dir, { recursive: true });
    const info: RunInfo = { id, harness: 'codex', cwd, sessionId: threadId, prompt, mode, status: 'starting', startedAt: new Date().toISOString(), eventCount: 0 };
    const rec: RunRec = { info, dir, events: [], facts: {}, seq: 0 };
    this.runs.set(id, rec); this.persist(rec); this.emitStatus(rec);
    return id;
  }

  nativeEvent(id: string, ev: Omit<RunStreamEvent, 'seq' | 'ts'>, update: Partial<RunInfo> = {}) {
    const rec = this.runs.get(id);
    if (!rec) throw new Error('Native run missing');
    Object.assign(rec.info, update);
    this.push(rec, ev); this.persist(rec); this.emitStatus(rec);
  }

  /** A recovered run keeps the same bounded backlog when it starts receiving events again. */
  backlog(id: string): RunStreamEvent[] {
    const r = this.runs.get(id);
    return r ? this.eventsOf(r) : [];
  }

  private eventsOf(rec: RunRec): RunStreamEvent[] {
    if (rec.events) return rec.events;
    rec.events = [];
    try {
      const log = fs.readFileSync(path.join(rec.dir, 'events.jsonl'), 'utf8');
      rec.needsLogSeparator = !!log && !log.endsWith('\n');
      for (const line of log.split('\n').filter(Boolean).slice(-MAX_EVENTS_IN_MEMORY)) {
        try {
          const event: RunStreamEvent = JSON.parse(line);
          if (!Number.isSafeInteger(event?.seq) || event.seq < 1) continue;
          rec.events.push(event);
          rec.seq = Math.max(rec.seq, event.seq);
        } catch {
          /* A damaged record does not hide the other persisted events. */
        }
      }
      rec.info.eventCount = rec.seq;
    } catch {
      /* A new run may not have an event log yet. */
    }
    return rec.events;
  }

  /** Launch-form choices; mirrors validate(). Dangerous modes are listed so the UI can warn, but are only usable when allowed. */
  options(): RunOptions {
    const allow = !!this.rt.config.allowDangerousRunModes;
    return {
      harnesses: {
        claude: { modes: [...CLAUDE_MODES, ...(allow ? CLAUDE_DANGEROUS : [])], defaultMode: 'default', dangerousModes: [...CLAUDE_DANGEROUS] },
        codex: { modes: [...CODEX_MODES, ...(allow ? CODEX_DANGEROUS : [])], defaultMode: 'read-only', dangerousModes: [...CODEX_DANGEROUS] },
        antigravity: { modes: [], defaultMode: '', dangerousModes: [] },
      },
      allowDangerousRunModes: allow,
    };
  }

  validate(req: any): RunRequest & { mode: string } {
    if (!req || typeof req !== 'object') throw new RunValidationError('body must be a JSON object');
    const harness = req.harness;
    if (harness === 'antigravity') throw new RunValidationError('Antigravity headless runs are unsupported');
    if (harness !== 'claude' && harness !== 'codex') throw new RunValidationError('harness must be "claude" or "codex"');
    if (typeof req.cwd !== 'string' || !path.isAbsolute(req.cwd)) throw new RunValidationError('cwd must be an absolute path');
    let st: fs.Stats;
    try {
      st = fs.statSync(req.cwd);
    } catch {
      throw new RunValidationError('cwd does not exist');
    }
    if (!st.isDirectory()) throw new RunValidationError('cwd is not a directory');
    if (typeof req.prompt !== 'string' || !req.prompt.trim()) throw new RunValidationError('prompt is required');
    if (req.prompt.length > 200_000) throw new RunValidationError('prompt too long (max 200000 chars)');
    if (req.model !== undefined && req.model !== null && req.model !== '' && (typeof req.model !== 'string' || !/^[A-Za-z0-9._:\-\[\]\/]{1,100}$/.test(req.model)))
      throw new RunValidationError('invalid model name');
    const allowed = harness === 'claude' ? [...CLAUDE_MODES] : [...CODEX_MODES];
    if (this.rt.config.allowDangerousRunModes) allowed.push(...(harness === 'claude' ? CLAUDE_DANGEROUS : CODEX_DANGEROUS));
    const mode = req.mode === undefined || req.mode === null || req.mode === '' ? (harness === 'claude' ? 'default' : 'read-only') : req.mode;
    if (typeof mode !== 'string' || !allowed.includes(mode)) throw new RunValidationError(`mode must be one of: ${allowed.join(', ')}`);
    return { harness, cwd: path.resolve(req.cwd), prompt: req.prompt, model: req.model || undefined, mode };
  }

  argv(req: RunRequest & { mode: string }): { cmd: string; args: string[] } {
    if (req.harness === 'claude') {
      const [cmd, ...pre] = this.rt.config.claudeCommand;
      const args = [...pre, '-p', '--output-format', 'stream-json', '--verbose'];
      if (req.model) args.push('--model', req.model);
      if (req.mode !== 'default') args.push('--permission-mode', req.mode);
      return { cmd, args };
    }
    const [cmd, ...pre] = this.rt.config.codexCommand;
    // --skip-git-repo-check: the user picked this cwd explicitly; without it codex refuses any non-git/untrusted dir. The sandbox still bounds writes.
    const args = [...pre, 'exec', '--json', '--skip-git-repo-check', '--sandbox', req.mode, '--cd', req.cwd];
    if (req.model) args.push('--model', req.model);
    args.push('-'); // prompt from stdin
    return { cmd, args };
  }

  start(body: unknown): RunInfo {
    const req = this.validate(body);
    const id = `run-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(this.dir, id);
    fs.mkdirSync(dir, { recursive: true });
    const info: RunInfo = { id, harness: req.harness, cwd: req.cwd, prompt: req.prompt, model: req.model, mode: req.mode, status: 'starting', startedAt: new Date().toISOString(), eventCount: 0 };
    const rec: RunRec = { info, dir, events: [], facts: {}, seq: 0 };
    this.runs.set(id, rec);
    const { cmd, args } = this.argv(req);
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: req.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: process.env,
      });
    } catch (e: any) {
      info.status = 'failed';
      info.error = `spawn failed: ${e?.message ?? e}`;
      info.endedAt = new Date().toISOString();
      this.persist(rec);
      this.emitStatus(rec);
      return info;
    }
    rec.child = child;
    info.pid = child.pid;
    child.on('spawn', () => {
      info.status = 'running';
      this.persist(rec);
      this.emitStatus(rec);
    });
    child.on('error', (e: any) => {
      if (info.status === 'starting' || info.status === 'running') {
        info.status = 'failed';
        info.error = `${e?.code ?? ''} ${e?.message ?? e}`.trim();
        info.endedAt = new Date().toISOString();
        this.persist(rec);
        this.emitStatus(rec);
      }
    });
    const normalize = req.harness === 'claude' ? normalizeClaude : normalizeCodex;
    let buf = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.trim()) this.onLine(rec, line, normalize);
      }
    });
    child.stdout!.on('end', () => {
      if (buf.trim()) this.onLine(rec, buf, normalize);
      buf = '';
    });
    const errLog = fs.createWriteStream(path.join(dir, 'stderr.log'));
    let errBytes = 0;
    child.stderr!.on('data', (c: Buffer) => {
      errLog.write(c);
      if (errBytes < 64 * 1024) {
        errBytes += c.length;
        this.push(rec, { kind: 'stderr', text: c.toString('utf8').slice(0, 8192) });
      }
    });
    child.on('close', (code) => {
      errLog.end();
      info.exitCode = code ?? undefined;
      info.endedAt = new Date().toISOString();
      if (info.status !== 'failed') info.status = rec.stopRequested ? 'stopped' : 'exited';
      rec.child = undefined;
      this.applyFacts(rec);
      this.persist(rec);
      this.emitStatus(rec);
    });
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(req.prompt);
    this.persist(rec);
    this.emitStatus(rec);
    return info;
  }

  private onLine(rec: RunRec, line: string, normalize: typeof normalizeClaude) {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      this.push(rec, { kind: 'other', text: line.slice(0, 8192) });
      return;
    }
    for (const ev of normalize(o, rec.facts)) this.push(rec, ev);
    this.applyFacts(rec);
  }

  private applyFacts(rec: RunRec) {
    const f = rec.facts;
    const i = rec.info;
    if (f.sessionId) i.sessionId = f.sessionId;
    if (f.model && !i.model) i.model = f.model;
    if (f.lastText) i.lastText = f.lastText.slice(0, 2000);
    if (f.usage) i.usage = f.usage;
    i.costUsd =
      typeof f.costUsd === 'number'
        ? { value: f.costUsd, provenance: 'native', note: 'claude result.total_cost_usd' }
        : { value: null, provenance: 'unknown', note: rec.info.harness === 'codex' ? 'codex exec does not report cost' : 'no result event yet' };
  }

  private push(rec: RunRec, ev: Omit<RunStreamEvent, 'seq' | 'ts'>) {
    const events = this.eventsOf(rec);
    const full: RunStreamEvent = { seq: ++rec.seq, ts: new Date().toISOString(), ...ev };
    events.push(full);
    if (events.length > MAX_EVENTS_IN_MEMORY) events.splice(0, events.length - MAX_EVENTS_IN_MEMORY);
    rec.info.eventCount = rec.seq;
    try {
      fs.appendFileSync(path.join(rec.dir, 'events.jsonl'), (rec.needsLogSeparator ? '\n' : '') + JSON.stringify(full) + '\n');
      rec.needsLogSeparator = false;
    } catch {
      /* best effort */
    }
    this.emit(`event:${rec.info.id}`, full);
  }

  private emitStatus(rec: RunRec) {
    const ev: RunStreamEvent = { seq: rec.seq, ts: new Date().toISOString(), kind: 'status', run: { ...rec.info } };
    this.emit(`event:${rec.info.id}`, ev);
    this.emit('run', { ...rec.info });
  }

  private persist(rec: RunRec) {
    try {
      fs.writeFileSync(path.join(rec.dir, 'run.json'), JSON.stringify(rec.info, null, 2));
    } catch {
      /* best effort */
    }
  }

  /** Kill the whole process tree. */
  stop(id: string): Promise<RunInfo | undefined> {
    const rec = this.runs.get(id);
    if (!rec) return Promise.resolve(undefined);
    if (id.startsWith('native-') && this.nativeStop) return this.nativeStop(id);
    const child = rec.child;
    if (!child || child.pid === undefined || rec.info.status === 'exited' || rec.info.status === 'stopped' || rec.info.status === 'failed') return Promise.resolve(rec.info);
    rec.stopRequested = true;
    const pid = child.pid;
    return new Promise((resolve) => {
      const done = () => resolve(rec.info);
      child.once('close', done);
      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
      } else {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            /* gone */
          }
        }
        setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            /* gone */
          }
        }, 3000).unref();
      }
      setTimeout(done, 10_000).unref();
    });
  }

  stopAll() {
    for (const r of this.runs.values()) if (r.child) void this.stop(r.info.id);
  }
}
