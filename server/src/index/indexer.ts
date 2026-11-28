// Progressive, incremental, cached index over all harness transcripts.
// - The HTTP server is already listening before start() is called; nothing here blocks startup.
// - Plain .jsonl files are tailed by byte offset: only appended bytes are parsed after the first pass.
// - .jsonl.zst files are decoded whole (they are finished rollouts) and cached by size+mtime.
// - All state lives in OBSERVATORY_HOME/cache; source directories are only read.
import { DEFAULT_SESSION_WINDOWS } from '../../../shared/defaults.mjs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CollectorStatus, Harness, IndexProgress, SessionStatus, SessionSummary } from '../../../shared/api.ts';
import type { Runtime } from '../config.ts';
import { discoverClaudeFiles, ingestClaudeFile, newClaudeState, readAgentMeta, readClaudeRegistry, readCustomTitle } from '../collectors/claude.ts';
import type { ClaudeAgentMeta, ClaudeFile, ClaudeLiveEntry } from '../collectors/claude.ts';
import { decodeZst, discoverCodexFiles, ingestCodexBuffer, ingestCodexJsonl, newCodexState, readCodexSessionIndex, readCodexStateDb } from '../collectors/codex.ts';
import type { CodexFile, CodexThreadRow } from '../collectors/codex.ts';
import { antigravityStatus, discoverAntigravityFiles, ingestAntigravityFile, newAntigravityState, readAntigravityPresence, readAntigravitySummaries } from '../collectors/antigravity.ts';
import type { AntigravityFile, AntigravitySummary } from '../collectors/antigravity.ts';
import { loadThaliris } from '../collectors/thaliris.ts';
import type { SessionLookup, ThalirisIndex } from '../collectors/thaliris.ts';
import { antigravityProcessRunning, claudePidMatches, codexProcessRunning, snapshotProcesses } from '../collectors/processes.ts';
import type { ProcSnapshot } from '../collectors/processes.ts';
import { CostAcc, contextWindowFor } from '../model/pricing.ts';
import { sha256 } from '../util/misc.ts';
import { PARSER_VERSION } from './types.ts';
import type { FileEntry, SessionState } from './types.ts';

type Source = { harness: 'claude'; f: ClaudeFile } | { harness: 'codex'; f: CodexFile } | { harness: 'antigravity'; f: AntigravityFile };

const LEDGER_DIR = '.' + 'context';
const fileIdentity = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;

function transcriptAnchors(fd: number, offset: number): string {
  // Check both ends of the consumed prefix without rereading the whole transcript.
  const width = 4096;
  const hash = createHash('sha256');
  for (const start of offset <= width ? [0] : [0, Math.max(width, offset - width)]) {
    const bytes = Buffer.alloc(Math.min(width, offset - start));
    if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) throw new Error('transcript changed while indexing');
    hash.update(bytes);
  }
  return hash.digest('hex');
}

export interface IndexerOptions {
  /** Disable timers/watchers (tests). */
  passive?: boolean;
  /** Skip the Windows process snapshot (tests). */
  noProcesses?: boolean;
}

export class Indexer extends EventEmitter {
  rt: Runtime;
  opts: IndexerOptions;
  entries = new Map<string, FileEntry>();
  sources = new Map<string, Source>();
  progress: IndexProgress = { phase: 'starting', filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, startedAt: new Date().toISOString() };
  thaliris: ThalirisIndex | undefined;
  registry: ClaudeLiveEntry[] = [];
  procs: ProcSnapshot | undefined;
  codexThreads = new Map<string, CodexThreadRow>();
  codexEdges = new Map<string, string>();
  codexNames = new Map<string, string>();
  codexDbError: string | undefined;
  antigravityRows = new Map<string, AntigravitySummary>();
  antigravityPresence = new Set<string>();
  antigravityDbError: string | undefined;
  version = 0;
  private metaCache = new Map<string, { mtimeMs: number; meta?: ClaudeAgentMeta }>();
  private titleCache = new Map<string, { at: number; title?: string }>();
  private hashMemo = new Map<string, string>();
  private locks = new Map<string, Promise<void>>();
  private processScan = new AbortController();
  private processRefresh: Promise<void> | undefined;
  private dirty = false;
  private cacheSave: Promise<void> = Promise.resolve();
  private timers: NodeJS.Timeout[] = [];
  private watchers: fs.FSWatcher[] = [];
  private summaryCache: { v: number; at: number; list: SessionSummary[] } | undefined;
  private thalirisSig = new Map<string, string>();
  errors: Record<Harness, number> = { claude: 0, codex: 0, antigravity: 0 };
  lastError: Partial<Record<Harness, string>> = {};
  lastScan: string | undefined;
  stopped = false;

  constructor(rt: Runtime, opts: IndexerOptions = {}) {
    super();
    this.rt = rt;
    this.opts = opts;
    this.setMaxListeners(100);
  }

  get cacheFile() {
    return path.join(this.rt.home, 'cache', `index-v${PARSER_VERSION}.json`);
  }

  hash(id: string): string {
    let h = this.hashMemo.get(id);
    if (!h) {
      h = sha256(id);
      this.hashMemo.set(id, h);
      // Session ids are effectively unbounded over a long-running monitor.
      // Keep a bounded memo so old workspaces cannot retain strings forever.
      if (this.hashMemo.size > 20_000) {
        const first = this.hashMemo.keys().next().value;
        if (first) this.hashMemo.delete(first);
      }
    }
    return h;
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    await this.loadCache();
    if (this.stopped) return;
    this.refreshThaliris();
    this.refreshRegistry();
    if (!this.opts.noProcesses) void this.refreshProcesses();
    void this.refreshCodexDb();
    await this.fullScan();
    this.refreshThaliris(); // again, now that session cwds are known (workspace auto-discovery)
    if (!this.opts.passive && !this.stopped) this.startTimers();
  }

  stop() {
    this.stopped = true;
    this.processScan.abort();
    for (const t of this.timers) clearInterval(t);
    for (const w of this.watchers) w.close();
    this.timers = [];
    this.watchers = [];
  }

  async flush() {
    this.stop();
    await Promise.all([...this.locks.values(), this.processRefresh]);
    await this.saveCache();
  }

  private startTimers() {
    this.timers.push(setInterval(() => void this.hotScan(), 3000));
    this.timers.push(setInterval(() => void this.fullScan(), 60_000));
    this.timers.push(setInterval(() => this.refreshThaliris(), 10_000));
    this.timers.push(setInterval(() => this.refreshRegistry(), 5000));
    if (!this.opts.noProcesses) this.timers.push(setInterval(() => void this.refreshProcesses(), 20_000));
    this.timers.push(setInterval(() => void this.refreshCodexDb(), 5 * 60_000));
    this.timers.push(setInterval(() => void this.saveCache(), 60_000));
    for (const t of this.timers) t.unref();
    const watch = (dir: string, onPath: (p: string) => void) => {
      try {
        const w = fs.watch(dir, { recursive: true, persistent: false }, (_ev, name) => {
          if (name) onPath(path.join(dir, name.toString()));
        });
        w.on('error', () => undefined);
        this.watchers.push(w);
      } catch {
        /* polling fallback covers it */
      }
    };
    let pendingPaths = new Set<string>();
    let timer: NodeJS.Timeout | undefined;
    const schedule = (p: string) => {
      if (!p.endsWith('.jsonl')) return;
      pendingPaths.add(p);
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        const ps = pendingPaths;
        pendingPaths = new Set();
        for (const q of ps) if (this.sources.has(q)) void this.ingest(q, true);
      }, 300);
    };
    watch(path.join(this.rt.config.claudeHome, 'projects'), schedule);
    watch(path.join(this.rt.config.codexHome, 'sessions'), schedule);
    watch(path.join(this.rt.config.antigravityHome, 'brain'), schedule);
  }

  // ------------------------------------------------------------ cache

  private async loadCache() {
    try {
      const txt = await fs.promises.readFile(this.cacheFile, 'utf8');
      const j = JSON.parse(txt);
      if (j?.pv !== PARSER_VERSION || !Array.isArray(j.entries)) return;
      for (const e of j.entries as FileEntry[]) if (e?.path && e.state) this.entries.set(e.path, e);
      this.version++;
    } catch {
      /* no cache yet */
    }
  }

  saveCache(): Promise<void> {
    this.cacheSave = this.cacheSave.then(() => this.writeCache());
    return this.cacheSave;
  }

  private async writeCache() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fs.promises.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + '.tmp';
      await fs.promises.writeFile(tmp, JSON.stringify({ pv: PARSER_VERSION, savedAt: new Date().toISOString(), entries: [...this.entries.values()] }));
      await fs.promises.rename(tmp, this.cacheFile);
    } catch {
      this.dirty = true;
    }
  }

  // ------------------------------------------------------------ scanning

  discover(): Source[] {
    const out: Source[] = [];
    for (const f of discoverClaudeFiles(this.rt.config.claudeHome)) out.push({ harness: 'claude', f });
    for (const f of discoverCodexFiles(this.rt.config.codexHome, this.rt.config.codexIncludeZst)) out.push({ harness: 'codex', f });
    for (const f of discoverAntigravityFiles(this.rt.config.antigravityHome)) out.push({ harness: 'antigravity', f });
    return out;
  }

  private scanning = false;

  async fullScan(): Promise<void> {
    if (this.scanning || this.stopped) return;
    this.scanning = true;
    try {
      this.refreshAntigravity();
      const srcs = this.discover();
      const work: { s: Source; stat: fs.Stats }[] = [];
      const seen = new Set<string>();
      for (const s of srcs) {
        seen.add(s.f.path);
        this.sources.set(s.f.path, s);
        try {
          const st = fs.statSync(s.f.path);
          work.push({ s, stat: st });
        } catch {
          /* vanished */
        }
      }
      for (const p of [...this.entries.keys()]) if (!seen.has(p)) {
        this.entries.delete(p);
        this.sources.delete(p);
        this.dirty = true;
        this.version++;
      }
      // Claude first (small, usually current), then newest Codex rollouts first.
      work.sort((a, b) => Number(b.s.harness === 'claude') - Number(a.s.harness === 'claude') || b.stat.mtimeMs - a.stat.mtimeMs);
      const first = this.progress.phase !== 'ready';
      const todo = work.filter((w) => this.needsWork(w.s.f.path, w.stat));
      if (first) {
        this.progress = {
          ...this.progress,
          phase: 'indexing',
          filesTotal: work.length,
          filesDone: work.length - todo.length,
          bytesTotal: work.reduce((a, w) => a + w.stat.size, 0),
          bytesDone: work.filter((w) => !todo.includes(w)).reduce((a, w) => a + w.stat.size, 0),
        };
        this.emit('progress', this.progress);
      }
      let lastEmit = Date.now();
      for (const w of todo) {
        if (this.stopped) return;
        await this.ingest(w.s.f.path, !first);
        if (first) {
          this.progress.filesDone++;
          this.progress.bytesDone += w.stat.size;
          if (Date.now() - lastEmit > 500) {
            lastEmit = Date.now();
            this.emit('progress', { ...this.progress });
          }
        }
      }
      if (first) {
        this.progress.phase = 'ready';
        this.progress.readyAt = new Date().toISOString();
        this.progress.durationMs = Date.now() - Date.parse(this.progress.startedAt);
        this.emit('progress', { ...this.progress });
      }
      this.lastScan = new Date().toISOString();
      await this.saveCache();
    } finally {
      this.scanning = false;
    }
  }

  /** Re-check files modified recently (cheap stat) — the polling fallback for fs.watch. */
  async hotScan() {
    if (this.scanning || this.stopped) return;
    this.refreshAntigravity();
    const now = Date.now();
    for (const [p, e] of this.entries) {
      if (now - e.mtimeMs > 6 * 3600e3 && e.state.lastActivityAt && now - e.state.lastActivityAt > 6 * 3600e3) continue;
      try {
        const st = fs.statSync(p);
        if (st.size !== e.size || st.mtimeMs !== e.mtimeMs ||
            (e.harness === 'antigravity' && e.antigravityFile?.identity !== fileIdentity(st))) await this.ingest(p, true);
      } catch {
        /* ignore */
      }
    }
    // Pick up brand-new files in the newest Codex day dir / Claude projects quickly.
    for (const s of this.discoverRecent()) {
      if (!this.sources.has(s.f.path)) {
        this.sources.set(s.f.path, s);
        await this.ingest(s.f.path, true);
      }
    }
  }

  private discoverRecent(): Source[] {
    const out: Source[] = [];
    for (const f of discoverClaudeFiles(this.rt.config.claudeHome)) if (!this.sources.has(f.path)) out.push({ harness: 'claude', f });
    for (const f of discoverAntigravityFiles(this.rt.config.antigravityHome)) if (!this.sources.has(f.path)) out.push({ harness: 'antigravity', f });
    const d = new Date();
    for (const off of [0, 1]) {
      const x = new Date(d.getTime() - off * 86400e3);
      const dir = path.join(this.rt.config.codexHome, 'sessions', String(x.getFullYear()), String(x.getMonth() + 1).padStart(2, '0'), String(x.getDate()).padStart(2, '0'));
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.startsWith('rollout-') || !n.endsWith('.jsonl')) continue;
        const p = path.join(dir, n);
        if (!this.sources.has(p)) out.push({ harness: 'codex', f: { path: p, zst: false, archived: false, threadIdFromName: /([0-9a-f-]{36})\.jsonl$/i.exec(n)?.[1] } });
      }
    }
    return out;
  }

  private needsWork(p: string, stat: fs.Stats): boolean {
    const { size, mtimeMs } = stat;
    const e = this.entries.get(p);
    if (!e || e.pv !== PARSER_VERSION) return true;
    if (e.harness === 'antigravity' && e.antigravityFile?.identity !== fileIdentity(stat)) return true;
    if (p.endsWith('.zst')) return e.size !== size || e.mtimeMs !== mtimeMs;
    return size !== e.offset || e.size !== size || mtimeMs !== e.mtimeMs;
  }

  /** Ingest one file (serialized per path). `notify` emits session_updated when something changed. */
  ingest(p: string, notify: boolean): Promise<void> {
    const prev = this.locks.get(p) ?? Promise.resolve();
    const next = prev.then(() => this.ingestNow(p, notify)).catch(() => undefined);
    this.locks.set(p, next);
    next.finally(() => {
      if (this.locks.get(p) === next) this.locks.delete(p);
    });
    return next;
  }

  private async ingestNow(p: string, notify: boolean): Promise<void> {
    if (this.stopped) return;
    const src = this.sources.get(p);
    if (!src) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(p);
    } catch {
      return;
    }
    let e = this.entries.get(p);
    let replaced = false;
    const before = e ? `${e.offset}|${e.state.lastActivityAt}|${e.state.requests.length}` : '';
    try {
      if (src.harness === 'claude') {
        if (!e || e.pv !== PARSER_VERSION || stat.size < e.offset) {
          e = { path: p, harness: 'claude', size: 0, mtimeMs: 0, offset: 0, pv: PARSER_VERSION, state: newClaudeState(src.f) };
        }
        const r = await ingestClaudeFile(e.state, p, e.offset);
        e.offset = r.offset;
      } else if (src.harness === 'antigravity') {
        const file = await fs.promises.open(p, 'r');
        try {
          stat = await file.stat();
          const identity = fileIdentity(stat);
          if (!e || e.pv !== PARSER_VERSION || stat.size < e.size ||
              (stat.size === e.size && stat.mtimeMs !== e.mtimeMs) ||
              e.antigravityFile?.identity !== identity || e.antigravityFile.anchors !== transcriptAnchors(file.fd, e.offset)) {
            replaced = !!e;
            e = { path: p, harness: 'antigravity', size: 0, mtimeMs: 0, offset: 0, pv: PARSER_VERSION, state: newAntigravityState(src.f) };
          }
          const r = await ingestAntigravityFile(e.state, file, e.offset);
          e.offset = r.offset;
          e.antigravityFile = { identity, anchors: transcriptAnchors(file.fd, e.offset) };
        } finally { await file.close(); }
      } else {
        const f = src.f;
        const maxBytes = this.rt.config.maxCodexFileMB * 1024 * 1024;
        if (f.zst) {
          if (e && e.pv === PARSER_VERSION && e.size === stat.size && e.mtimeMs === stat.mtimeMs) return;
          e = { path: p, harness: 'codex', size: 0, mtimeMs: 0, offset: 0, pv: PARSER_VERSION, state: newCodexState(f) };
          const z = await decodeZst(p, maxBytes);
          e.zst = { status: z.status, error: z.error };
          if (z.data) ingestCodexBuffer(e.state, z.data);
          e.offset = stat.size;
        } else {
          if (stat.size > maxBytes) {
            e = { path: p, harness: 'codex', size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size, pv: PARSER_VERSION, state: newCodexState(f), error: `skipped: larger than maxCodexFileMB (${this.rt.config.maxCodexFileMB})` };
          } else {
            if (!e || e.pv !== PARSER_VERSION || stat.size < e.offset) {
              e = { path: p, harness: 'codex', size: 0, mtimeMs: 0, offset: 0, pv: PARSER_VERSION, state: newCodexState(f) };
            }
            const r = await ingestCodexJsonl(e.state, p, e.offset);
            e.offset = r.offset;
          }
        }
      }
      // Requests seen before any turn_context/model line inherit the session model (inferred attribution).
      if (e.state.model) for (const r of e.state.requests) if (!r.m) r.m = e.state.model;
      e.size = stat.size;
      e.mtimeMs = stat.mtimeMs;
      this.entries.set(p, e);
    } catch (err: any) {
      this.errors[src.harness]++;
      this.lastError[src.harness] = `${path.basename(p)}: ${String(err?.message ?? err).slice(0, 200)}`;
      return;
    }
    const after = `${e.offset}|${e.state.lastActivityAt}|${e.state.requests.length}`;
    if (replaced || after !== before) {
      this.dirty = true;
      this.version++;
      if (notify) this.emit('session_updated', { harness: e.harness, id: e.state.id });
      if (notify && e.harness === 'codex' && e.state.rateSnap?.length) this.emit('quota');
      if (notify && e.harness === 'antigravity' && e.state.antigravityRateLimitAt) this.emit('quota');
    }
  }

  // ------------------------------------------------------------ side sources

  refreshThaliris() {
    try {
      const idx = loadThaliris(this.thalirisWorkspaces(), this.rt.config.thalirisHome);
      const first = !this.thaliris;
      for (const t of idx.tasks.values()) {
        const sig = `${t.mtimeMs}|${t.state?.revision}|${t.claudeDispatches.length}|${t.codexChildren.length}`;
        if (!first && this.thalirisSig.get(t.id) !== sig) this.emit('thaliris_task', { id: t.id });
        this.thalirisSig.set(t.id, sig);
      }
      this.thaliris = idx;
      this.summaryCache = undefined;
    } catch (e: any) {
      if (this.thaliris) this.thaliris.errors.push(String(e?.message ?? e));
    }
  }

  private wsCache = new Map<string, string | null>();

  /** Configured workspaces plus (optionally) ledger roots discovered from indexed session cwds. Read-only probes. */
  thalirisWorkspaces(): string[] {
    const out = new Set(this.rt.config.thalirisWorkspaces.map((w) => path.resolve(w)));
    if (this.rt.config.thalirisAutoDiscover === false) return [...out];
    const cwds = new Set<string>();
    for (const e of this.entries.values()) if (e.state.cwd) cwds.add(e.state.cwd);
    for (const cwd of cwds) {
      let ws = this.wsCache.get(cwd);
      if (ws === undefined) {
        ws = null;
        let dir = path.resolve(cwd);
        for (let i = 0; i < 8; i++) {
          if (fs.existsSync(path.join(dir, LEDGER_DIR, 'tasks'))) {
            ws = dir;
            break;
          }
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
        this.wsCache.set(cwd, ws);
      }
      if (ws) out.add(ws);
    }
    return [...out];
  }

  refreshRegistry() {
    const next = readClaudeRegistry(this.rt.config.claudeHome);
    const sig = (r: ClaudeLiveEntry[]) => r.map((x) => `${x.pid}:${x.sessionId}:${x.status}`).sort().join(',');
    if (sig(next) !== sig(this.registry)) {
      this.registry = next;
      this.summaryCache = undefined;
      for (const r of next) this.emit('session_updated', { harness: 'claude', id: r.sessionId });
    } else this.registry = next;
  }

  refreshProcesses(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.processRefresh ??= snapshotProcesses(15000, this.processScan.signal).then(snapshot => {
      if (this.stopped) return;
      this.procs = snapshot;
      this.summaryCache = undefined;
    }).finally(() => { this.processRefresh = undefined; });
  }

  async refreshCodexDb() {
    const r = await readCodexStateDb(this.rt.config.codexHome, path.join(this.rt.home, 'cache'));
    if (r.threads.size) this.codexThreads = r.threads;
    if (r.edges.size) this.codexEdges = r.edges;
    this.codexDbError = r.error;
    this.codexNames = readCodexSessionIndex(this.rt.config.codexHome);
    this.summaryCache = undefined;
  }

  refreshAntigravity() {
    const next = readAntigravitySummaries(this.rt.config.antigravityHome);
    const presence = readAntigravityPresence(this.rt.config.antigravityHome);
    const prev = this.antigravityRows;
    const prevPresence = this.antigravityPresence;
    this.antigravityRows = next.rows;
    this.antigravityPresence = presence;
    this.antigravityDbError = next.error;
    for (const id of new Set([...prev.keys(), ...next.rows.keys(), ...prevPresence, ...presence])) {
      if (prevPresence.has(id) === presence.has(id) && JSON.stringify(prev.get(id)) === JSON.stringify(next.rows.get(id))) continue;
      this.summaryCache = undefined;
      if (this.progress.phase === 'ready') this.emit('session_updated', { harness: 'antigravity', id });
    }
  }

  // ------------------------------------------------------------ views

  /** One state per logical session (archived duplicates collapsed, most complete wins). */
  states(): FileEntry[] {
    const by = new Map<string, FileEntry>();
    for (const e of this.entries.values()) {
      if (e.zst?.status === 'undecodable') continue;
      const k = `${e.harness}:${e.state.id}`;
      const cur = by.get(k);
      if (!cur || (e.state.lastActivityAt ?? 0) > (cur.state.lastActivityAt ?? 0) || ((e.state.lastActivityAt ?? 0) === (cur.state.lastActivityAt ?? 0) && e.size > cur.size)) by.set(k, e);
    }
    for (const id of new Set([...this.antigravityRows.keys(), ...this.antigravityPresence])) {
      const key = `antigravity:${id}`;
      if (!by.has(key)) by.set(key, this.antigravityMetadataEntry(id));
    }
    return [...by.values()];
  }

  private antigravityMetadataEntry(id: string): FileEntry {
    const meta = this.antigravityRows.get(id);
    const t = meta?.modifiedAt ?? meta?.viewedAt ?? 0;
    return { path: '', harness: 'antigravity', size: 0, mtimeMs: t, offset: 0, pv: PARSER_VERSION,
      state: newAntigravityState({ path: '', id }) };
  }

  findEntry(harness: Harness, id: string): FileEntry | undefined {
    let best: FileEntry | undefined;
    for (const e of this.entries.values()) {
      if (e.harness !== harness || e.state.id !== id || e.zst?.status === 'undecodable') continue;
      if (!best || (e.state.lastActivityAt ?? 0) > (best.state.lastActivityAt ?? 0)) best = e;
    }
    if (best || harness !== 'antigravity') return best;
    if (this.antigravityRows.has(id) || this.antigravityPresence.has(id)) return this.antigravityMetadataEntry(id);
  }

  agentMeta(e: FileEntry): ClaudeAgentMeta | undefined {
    if (e.harness !== 'claude' || e.state.kind !== 'subagent') return undefined;
    const mp = e.path.replace(/\.jsonl$/, '.meta.json');
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(mp).mtimeMs;
    } catch {
      return undefined;
    }
    const c = this.metaCache.get(mp);
    if (c && c.mtimeMs === mtimeMs) return c.meta;
    const meta = readAgentMeta(mp);
    this.metaCache.set(mp, { mtimeMs, meta });
    return meta;
  }

  private claudeTitle(e: FileEntry): string | undefined {
    const c = this.titleCache.get(e.path);
    if (c && Date.now() - c.at < 30_000) return c.title;
    const title = readCustomTitle(e.path);
    this.titleCache.set(e.path, { at: Date.now(), title });
    return title;
  }

  lookup(): SessionLookup {
    const claudeSessionIds: string[] = [];
    const codexThreadIds: string[] = [];
    for (const e of this.entries.values()) {
      if (e.harness === 'claude' && e.state.kind === 'session') claudeSessionIds.push(e.state.id);
      if (e.harness === 'codex') codexThreadIds.push(e.state.id);
    }
    return { claudeSessionIds, codexThreadIds, hash: (id) => this.hash(id) };
  }

  statusOf(e: FileEntry, now = Date.now()): { status: SessionStatus; source: string } {
    const st = e.state;
    if (e.harness === 'antigravity') return antigravityStatus(
      this.antigravityRows.get(st.id), this.antigravityPresence.has(st.id), st.lastActivityAt ?? 0, now);
    const last = st.lastActivityAt ?? e.mtimeMs;
    const age = now - Math.max(last, e.harness === 'claude' ? e.mtimeMs : 0);
    if (e.harness === 'claude') {
      if (st.kind === 'session') {
        const reg = this.registry.find((r) => r.sessionId === st.id);
        if (reg) {
          if (claudePidMatches(this.opts.noProcesses ? undefined : this.procs, reg.pid, reg.procStart))
            return { status: reg.status === 'busy' ? 'live' : 'idle', source: 'claude sessions registry' };
          return { status: 'ended', source: 'claude sessions registry (process gone)' };
        }
        return age < DEFAULT_SESSION_WINDOWS.liveMs ? { status: 'live', source: 'file activity' } : { status: 'ended', source: 'no live registry entry' };
      }
      const meta = this.agentMeta(e);
      if (meta?.finished) return { status: 'ended', source: 'subagent meta finished' };
      if (age < DEFAULT_SESSION_WINDOWS.liveMs) return { status: 'live', source: 'file activity' };
      if (st.lastStopReason === 'end_turn') return { status: 'ended', source: 'last stop_reason end_turn' };
      return age < DEFAULT_SESSION_WINDOWS.idleMs ? { status: 'idle', source: 'file activity' } : { status: 'ended', source: 'inactive' };
    }
    const running = this.opts.noProcesses ? undefined : codexProcessRunning(this.procs);
    if (running === false) return { status: 'ended', source: 'no codex process running' };
    const open = Object.values(st.openTurns ?? {}).some((t) => now - t < 6 * 3600e3);
    if (open && age < 15 * 60e3) return { status: 'live', source: 'open turn' };
    if (age < DEFAULT_SESSION_WINDOWS.liveMs) return { status: 'live', source: 'file activity' };
    if (age < DEFAULT_SESSION_WINDOWS.idleMs) return { status: 'idle', source: 'file activity' };
    return { status: 'ended', source: 'inactive' };
  }

  summaries(): SessionSummary[] {
    const now = Date.now();
    if (this.summaryCache && this.summaryCache.v === this.version && now - this.summaryCache.at < 5000) return this.summaryCache.list;
    const th = this.thaliris;
    const list: SessionSummary[] = [];
    for (const e of this.states()) list.push(this.summarize(e, th, now));
    const childCount = new Map<string, number>();
    for (const s of list) if (s.parentId) {
      const key = `${s.harness}:${s.parentId}`;
      childCount.set(key, (childCount.get(key) ?? 0) + 1);
    }
    for (const s of list) {
      const c = childCount.get(`${s.harness}:${s.id}`);
      if (c) s.childCount = c;
    }
    list.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    this.summaryCache = { v: this.version, at: now, list };
    return list;
  }

  summarize(e: FileEntry, th: ThalirisIndex | undefined, now = Date.now()): SessionSummary {
    const st = e.state;
    const acc = new CostAcc();
    for (const r of st.requests) acc.add(r.m, r.u);
    const { status, source } = this.statusOf(e, now);
    const s: SessionSummary = {
      id: st.id,
      harness: e.harness,
      project: st.cwd ?? '',
      title: st.title,
      model: st.model,
      models: st.models.length ? [...st.models] : undefined,
      startedAt: new Date(st.startedAt ?? e.mtimeMs).toISOString(),
      lastActivityAt: new Date(st.lastActivityAt ?? e.mtimeMs).toISOString(),
      status,
      statusSource: source,
      liveDetail: status === 'live' || status === 'idle' ? st.liveDetail : undefined,
      parentId: st.parentId,
      depth: st.depth,
      usage: { ...st.usage },
      cost: acc.result(),
      requests: st.requests.length,
      toolCalls: st.toolCalls,
      errors: st.errors,
      userPrompts: st.userPrompts,
      lastContextTokens: st.lastContextTokens,
      sourcePath: e.path || undefined,
    };
    if (e.harness === 'claude') {
      if (st.kind === 'subagent') {
        const meta = this.agentMeta(e);
        if (meta) {
          s.title = meta.description ?? s.title;
          s.agentRole = meta.agentType;
          if (typeof meta.spawnDepth === 'number') s.depth = meta.spawnDepth;
          if (meta.parentAgentId) s.parentId = meta.parentAgentId;
        }
        const link = th?.claudeAgent.get(st.id);
        if (link) {
          s.thalirisTaskId = link.taskId;
          s.thalirisRole = link.d.role;
          s.thalirisHandoffId = link.d.handoff_id ?? undefined;
        }
      } else {
        s.title = this.claudeTitle(e) ?? st.title;
        const tid = th?.claudeSessionHash16.get(this.hash(st.id).slice(0, 16));
        if (tid) {
          s.thalirisTaskId = tid;
          s.thalirisRole = 'controller';
        }
      }
      s.agentNickname = st.agentNickname;
      const cw = contextWindowFor(st.model);
      if (cw) {
        s.contextWindow = cw;
        s.contextWindowProvenance = 'estimate';
      }
      if (typeof st.nativeCostUsd === 'number')
        s.nativeCost = { usd: st.nativeCostUsd, provenance: 'native', note: 'Claude cost-state totalCostUSD (cumulative, written periodically; may lag)' };
    } else if (e.harness === 'antigravity') {
      const meta = this.antigravityRows.get(st.id);
      s.project = meta?.workspace ?? s.project;
      s.title = meta?.title ?? s.title;
      s.parentId = meta?.parentId?.toLowerCase() ?? s.parentId;
      s.depth = meta?.depth || (s.parentId ? 1 : 0);
      s.agentNickname = meta?.agentName ?? st.agentNickname;
      const modified = Math.max(meta?.modifiedAt ?? 0, st.lastActivityAt ?? 0);
      if (modified) s.lastActivityAt = new Date(modified).toISOString();
      else if (meta?.viewedAt) s.lastActivityAt = new Date(meta.viewedAt).toISOString();
    } else {
      const row = this.codexThreads.get(st.id);
      s.title = this.codexNames.get(st.id) ?? row?.title ?? row?.name ?? st.title;
      s.agentRole = st.agentRole ?? row?.agent_role ?? undefined;
      s.agentNickname = st.agentNickname ?? row?.agent_nickname ?? undefined;
      if (!s.parentId) s.parentId = this.codexEdges.get(st.id);
      if (s.parentId && !s.depth) s.depth = 1;
      if (st.contextWindow) {
        s.contextWindow = st.contextWindow;
        s.contextWindowProvenance = 'native';
      }
      if (th) {
        const h = this.hash(st.id);
        const a = th.codexAgentHash.get(h);
        if (a) {
          s.thalirisTaskId = a.taskId;
          s.thalirisRole = a.c?.role ?? st.agentRole?.replace(/^thaliris-/, '');
          s.thalirisHandoffId = a.c?.handoff_id ?? undefined;
        } else {
          const t = th.codexSessionHash.get(h);
          if (t) {
            s.thalirisTaskId = t;
            s.thalirisRole = 'controller';
          }
        }
      }
    }
    return s;
  }

  /** Map `${rootSessionId}|${agentPath}` → Codex thread id (for spawn_agent → child links). */
  codexChildResolver(): (root: string | undefined, agentPath: string) => string | undefined {
    const m = new Map<string, string>();
    for (const e of this.entries.values()) if (e.harness === 'codex' && e.state.agentPath) m.set(`${e.state.rootSessionId}|${e.state.agentPath}`, e.state.id);
    return (root, p) => m.get(`${root}|${p}`);
  }

  collectorStatus(): CollectorStatus[] {
    let claudeFiles = 0;
    let codexFiles = 0;
    let antigravityFiles = 0;
    let undecodable = 0;
    let partial = 0;
    let skipped = 0;
    for (const e of this.entries.values()) {
      if (e.harness === 'claude') claudeFiles++;
      else if (e.harness === 'antigravity') antigravityFiles++;
      else {
        codexFiles++;
        if (e.zst?.status === 'undecodable') undecodable++;
        if (e.zst?.status === 'partial') partial++;
        if (e.error) skipped++;
      }
    }
    const th = this.thaliris;
    return [
      { source: 'claude', ok: this.errors.claude === 0, filesIndexed: claudeFiles, errors: this.errors.claude, lastScan: this.lastScan, lastError: this.lastError.claude },
      {
        source: 'codex',
        ok: this.errors.codex === 0,
        filesIndexed: codexFiles,
        errors: this.errors.codex,
        undecodableZst: undecodable,
        partialZst: partial,
        lastScan: this.lastScan,
        lastError: this.lastError.codex,
        notes: [
          ...(this.codexDbError ? [`state db: ${this.codexDbError}`] : []),
          ...(skipped ? [`${skipped} file(s) skipped (size cap)`] : []),
          ...(undecodable ? [`${undecodable} .jsonl.zst file(s) could not be decoded (corrupt or not zstd); excluded from totals`] : []),
          ...(partial ? [`${partial} .jsonl.zst file(s) partially decoded (prefix salvaged)`] : []),
        ],
      },
      { source: 'antigravity', ok: this.errors.antigravity === 0 && !this.antigravityDbError,
        filesIndexed: antigravityFiles, errors: this.errors.antigravity + Number(!!this.antigravityDbError), lastScan: this.lastScan,
        lastError: this.lastError.antigravity ?? this.antigravityDbError,
        notes: [`Process: ${antigravityProcessRunning(this.procs) ?? 'unknown'}`, `${this.antigravityPresence.size} open presence record(s)`] },
      { source: 'thaliris', ok: !!th && th.errors.length === 0, filesIndexed: th?.filesRead ?? 0, errors: th?.errors.length ?? 0, lastScan: th?.lastScan, lastError: th?.errors[0] },
      {
        source: 'processes',
        ok: this.opts.noProcesses ? true : !!this.procs?.ok,
        filesIndexed: this.registry.length,
        errors: this.procs && !this.procs.ok ? 1 : 0,
        lastScan: this.procs ? new Date(this.procs.at).toISOString() : undefined,
        lastError: this.procs?.error,
      },
    ];
  }
}

export type { SessionState };
