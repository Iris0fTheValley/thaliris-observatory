// Codex rollout collector. STRICTLY READ-ONLY on codexHome.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { ContextComposition, TimelineEvent, Usage } from '../../../shared/api.ts';
import type { RateSnap, ReqRec, SessionState } from '../index/types.ts';
import { forEachLineInBuffer, readAppendedLines, safeJson } from '../util/jsonl.ts';
import { capText, ms, snippet, toIso, toolTarget } from '../util/misc.ts';
import { addUsage, emptyUsage, fromCodexUsage, promptTokens, subUsage } from '../model/usage.ts';
import { ContextAccumulator, TOOL_OUTPUT_CAP } from './claude.ts';

export interface CodexFile {
  path: string;
  zst: boolean;
  archived: boolean;
  threadIdFromName?: string;
}

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/i;

export function discoverCodexFiles(codexHome: string, includeZst: boolean): CodexFile[] {
  const out: CodexFile[] = [];
  const walk = (dir: string, archived: boolean, depth: number) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) walk(p, archived, depth + 1);
      } else if (e.isFile() && e.name.startsWith('rollout-')) {
        const zst = e.name.endsWith('.jsonl.zst');
        if (!zst && !e.name.endsWith('.jsonl')) continue;
        if (zst && !includeZst) continue;
        out.push({ path: p, zst, archived, threadIdFromName: UUID_RE.exec(e.name)?.[1] });
      }
    }
  };
  walk(path.join(codexHome, 'sessions'), false, 0);
  walk(path.join(codexHome, 'archived_sessions'), true, 0);
  return out;
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export interface ZstResult {
  status: 'ok' | 'partial' | 'undecodable';
  data?: Buffer;
  error?: string;
}

/** Decode a .jsonl.zst rollout. Never throws: corrupt files become 'undecodable' (or 'partial' when a
 *  streaming decode salvages a prefix). */
export async function decodeZst(file: string, maxBytes: number): Promise<ZstResult> {
  let raw: Buffer;
  try {
    raw = await fs.promises.readFile(file);
  } catch (e: any) {
    return { status: 'undecodable', error: `read failed: ${e?.code ?? e?.message}` };
  }
  const anyZ = zlib as any;
  if (typeof anyZ.zstdDecompressSync !== 'function') return { status: 'undecodable', error: 'zstd not supported by this Node' };
  try {
    const data: Buffer = anyZ.zstdDecompressSync(raw, { maxOutputLength: maxBytes });
    return { status: 'ok', data };
  } catch (e: any) {
    const error = String(e?.code ?? e?.message ?? e);
    if (raw.subarray(0, 4).equals(ZSTD_MAGIC) && typeof anyZ.createZstdDecompress === 'function') {
      const salvaged = await salvageStream(raw, maxBytes).catch(() => null);
      if (salvaged && salvaged.length > 0) {
        // keep only complete lines
        const lastNl = salvaged.lastIndexOf(10);
        if (lastNl > 0) return { status: 'partial', data: salvaged.subarray(0, lastNl + 1), error };
      }
    }
    return { status: 'undecodable', error };
  }
}

function salvageStream(raw: Buffer, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const d = (zlib as any).createZstdDecompress();
    const done = () => resolve(Buffer.concat(chunks));
    d.on('data', (c: Buffer) => {
      total += c.length;
      if (total <= maxBytes) chunks.push(c);
    });
    d.on('error', done);
    d.on('end', done);
    d.end(raw);
  });
}

export function newCodexState(f: CodexFile): SessionState {
  return {
    harness: 'codex',
    id: f.threadIdFromName ?? path.basename(f.path),
    kind: 'session',
    depth: 0,
    models: [],
    usage: emptyUsage(),
    requests: [],
    toolEvents: [],
    pending: {},
    toolCalls: 0,
    errors: 0,
    userPrompts: 0,
    compactions: 0,
    recentTools: [],
    turnModels: {},
    openTurns: {},
    hasTUR: false,
    historyStart: null,
    rateSnap: [],
    ratePoints: [],
  };
}

const PEEK_RE = /^\{"timestamp":"([^"]+)","ordinal":(\d+),"type":"(\w+)"(?:,"payload":\{"type":"(\w+)")?/;
const SKIP_TOP = new Set(['world_state', 'inter_agent_communication_metadata']);
const SKIP_EVENT = new Set(['item_completed', 'item_started', 'agent_reasoning', 'agent_reasoning_delta', 'exec_command_output_delta']);

export function isSystemishUserText(t: string): boolean {
  const s = t.trimStart();
  return s.startsWith('<environment_context') || s.startsWith('<user_instructions') || s.startsWith('<external_') || s.startsWith('<turn_aborted') || s.startsWith('# AGENTS.md') || s.startsWith('<permissions') || s.startsWith('<collaboration');
}

function messageText(p: any): string {
  return Array.isArray(p?.content) ? p.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : typeof p?.content === 'string' ? p.content : '';
}

export function outputText(out: unknown): string {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return out.map((x: any) => (typeof x?.text === 'string' ? x.text : typeof x === 'string' ? x : '')).join('\n');
  if (out && typeof out === 'object') {
    const o: any = out;
    if (typeof o.content === 'string') return o.content;
    return JSON.stringify(out);
  }
  return '';
}

export function codexOutputIsError(out: unknown): boolean {
  const t = outputText(out).slice(0, 4000);
  const m = /"?exit_code"?\s*:\s*(-?\d+)/.exec(t) ?? /Process exited with code (-?\d+)/.exec(t) ?? /^Exit code:\s*(-?\d+)/m.exec(t);
  if (m) return m[1] !== '0';
  if (out && typeof out === 'object' && !Array.isArray(out) && (out as any).success === false) return true;
  return false;
}

function toolName(p: any): string {
  const n = String(p?.name ?? 'tool');
  return p?.namespace ? `${p.namespace}.${n}` : n;
}

function parseArgs(p: any): unknown {
  if (p?.type === 'function_call') {
    if (typeof p.arguments === 'string') {
      const j = safeJson(p.arguments);
      return j === undefined ? p.arguments : j;
    }
    return p.arguments;
  }
  return p?.input;
}

function pushRecent(st: SessionState, r: SessionState['recentTools'][number]) {
  st.recentTools.push(r);
  if (st.recentTools.length > 25) st.recentTools.splice(0, st.recentTools.length - 25);
}

function recordRateLimits(st: SessionState, t: number, rl: any) {
  if (!rl || typeof rl !== 'object') return;
  const limitId = String(rl.limit_id ?? rl.limit_name ?? 'codex');
  const windows: RateSnap['windows'] = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || typeof w.window_minutes !== 'number' || typeof w.used_percent !== 'number') continue;
    windows.push({ wm: w.window_minutes, pct: w.used_percent, resetsAt: typeof w.resets_at === 'number' ? w.resets_at * 1000 : undefined });
  }
  if (!windows.length) return;
  const snap: RateSnap = { t, limitId, planType: typeof rl.plan_type === 'string' ? rl.plan_type : undefined, windows };
  const arr = st.rateSnap!;
  const i = arr.findIndex((s) => s.limitId === limitId);
  if (i < 0) arr.push(snap);
  else if (arr[i].t <= t) arr[i] = snap;
  // History: keep a point when the value changes or every 10 minutes per (limit, window).
  for (const w of windows) {
    const pts = st.ratePoints!;
    let last: (typeof pts)[number] | undefined;
    for (let k = pts.length - 1; k >= 0; k--)
      if (pts[k].limitId === limitId && pts[k].wm === w.wm) {
        last = pts[k];
        break;
      }
    if (!last || last.pct !== w.pct || t - last.t > 10 * 60e3) pts.push({ t, limitId, wm: w.wm, pct: w.pct });
  }
}

/** Fold one rollout line into the incremental aggregate. */
export function ingestCodexLine(st: SessionState, line: string): void {
  const peek = PEEK_RE.exec(line.length > 200 ? line.slice(0, 200) : line);
  const top = peek?.[3];
  const sub = peek?.[4];
  if (top && SKIP_TOP.has(top)) {
    touch(st, peek![1]);
    return;
  }
  if (top === 'compacted') {
    touch(st, peek![1]);
    st.compactions++;
    return;
  }
  if (top === 'response_item' && sub === 'reasoning') {
    touch(st, peek![1]);
    return;
  }
  if (top === 'event_msg' && sub && SKIP_EVENT.has(sub)) {
    touch(st, peek![1]);
    return;
  }
  const o = safeJson(line);
  if (!o || typeof o !== 'object') return;
  ingestCodexRecord(st, o);
}

function touch(st: SessionState, iso: string | undefined) {
  const t = ms(iso);
  if (!t) return 0;
  if (!st.startedAt || t < st.startedAt) st.startedAt = t;
  if (!st.lastActivityAt || t > st.lastActivityAt) st.lastActivityAt = t;
  return t;
}

export function ingestCodexRecord(st: SessionState, o: any): void {
  const p = o.payload ?? {};
  if (o.type === 'session_meta') {
    if (st.source !== undefined) return; // only the first session_meta describes this file
    if (typeof p.id === 'string') st.id = p.id;
    st.rootSessionId = typeof p.session_id === 'string' ? p.session_id : st.id;
    const spawn = p.source?.subagent?.thread_spawn;
    st.parentId = p.parent_thread_id ?? spawn?.parent_thread_id ?? undefined;
    st.kind = st.parentId ? 'subagent' : 'session';
    st.depth = typeof spawn?.depth === 'number' ? spawn.depth : st.parentId ? 1 : 0;
    st.agentRole = p.agent_role ?? spawn?.agent_role ?? undefined;
    st.agentNickname = p.agent_nickname ?? spawn?.agent_nickname ?? undefined;
    st.agentPath = p.agent_path ?? spawn?.agent_path ?? undefined;
    st.cwd = p.cwd ?? st.cwd;
    st.originator = p.originator;
    st.source = typeof p.source === 'string' ? p.source : p.source?.subagent ? 'subagent' : JSON.stringify(p.source ?? null);
    st.forkedFrom = p.forked_from_id ?? undefined;
    st.historyStart = typeof p.subagent_history_start_ordinal === 'number' ? p.subagent_history_start_ordinal : null;
    const t = ms(p.timestamp) || ms(o.timestamp);
    if (t && (!st.startedAt || t < st.startedAt)) st.startedAt = t;
    return;
  }
  // Lines before subagent_history_start_ordinal are inherited parent history → not this thread's activity.
  if (typeof st.historyStart === 'number' && typeof o.ordinal === 'number' && o.ordinal < st.historyStart) return;
  const t = touch(st, o.timestamp);
  switch (o.type) {
    case 'turn_context': {
      if (typeof p.model === 'string') {
        st.model = p.model;
        if (!st.models.includes(p.model)) st.models.push(p.model);
        if (p.turn_id) st.turnModels![p.turn_id] = p.model;
      }
      return;
    }
    case 'token_usage_record': {
      if (p.thread_id && p.thread_id !== st.id) return;
      if (!st.hasTUR) {
        // switch the usage source to token_usage_record (never sum both streams)
        st.hasTUR = true;
        st.requests = [];
        st.usage = emptyUsage();
      }
      const u = fromCodexUsage(p.usage);
      const model = (p.turn_id && st.turnModels![p.turn_id]) || st.model;
      st.requests.push({ id: String(p.response_id ?? `tur-${o.ordinal ?? st.requests.length}`), t, m: model, u });
      addUsage(st.usage, u);
      st.lastContextTokens = promptTokens(u);
      return;
    }
    case 'event_msg': {
      switch (p.type) {
        case 'token_count': {
          const info = p.info;
          if (info) {
            if (typeof info.model_context_window === 'number') st.contextWindow = info.model_context_window;
            if (!st.hasTUR && info.total_token_usage) {
              const cur = fromCodexUsage(info.total_token_usage);
              const prev = st.tcPrev;
              if (!prev || cur.total !== prev.total) {
                const delta = prev ? subUsage(cur, prev) : cur;
                st.tcPrev = cur;
                if (delta.total > 0) {
                  st.requests.push({ id: `tc-${o.ordinal ?? st.requests.length}`, t, m: st.model, u: delta });
                  addUsage(st.usage, delta);
                }
              }
              if (info.last_token_usage) st.lastContextTokens = promptTokens(fromCodexUsage(info.last_token_usage));
            }
          }
          recordRateLimits(st, t, p.rate_limits);
          return;
        }
        case 'task_started':
          if (p.turn_id) st.openTurns![p.turn_id] = t;
          if (typeof p.model_context_window === 'number') st.contextWindow = p.model_context_window;
          return;
        case 'task_complete':
          if (p.turn_id) delete st.openTurns![p.turn_id];
          if (p.error) st.errors++;
          if (typeof p.last_agent_message === 'string') st.liveDetail = snippet(p.last_agent_message, 160) ?? st.liveDetail;
          return;
        case 'turn_aborted':
          if (p.turn_id) delete st.openTurns![p.turn_id];
          else st.openTurns = {};
          return;
        case 'error':
          st.errors++;
          return;
        case 'thread_settings_applied': {
          const m = p.thread_settings?.model;
          if (typeof m === 'string') {
            st.model = m;
            if (!st.models.includes(m)) st.models.push(m);
          }
          return;
        }
        default:
          return;
      }
    }
    case 'response_item': {
      switch (p.type) {
        case 'message': {
          const text = messageText(p);
          if (p.role === 'user') {
            if (text.trim() && !isSystemishUserText(text)) {
              st.userPrompts++;
              if (!st.title) st.title = snippet(text, 100);
            }
          } else if (p.role === 'assistant') {
            const s = snippet(text, 160);
            if (s) st.liveDetail = s;
          }
          return;
        }
        case 'function_call':
        case 'custom_tool_call': {
          const name = toolName(p);
          st.toolCalls++;
          st.toolEvents.push({ t, n: name });
          if (p.call_id) st.pending[p.call_id] = st.toolEvents.length - 1;
          const target = toolTarget(name, parseArgs(p));
          pushRecent(st, { t, n: name, target, id: p.call_id });
          st.liveDetail = target ? `${name}: ${target}` : name;
          return;
        }
        case 'function_call_output':
        case 'custom_tool_call_output': {
          const idx = st.pending[p.call_id];
          const isErr = codexOutputIsError(p.output);
          if (idx !== undefined) {
            const ev = st.toolEvents[idx];
            if (ev && t) ev.d = Math.max(0, t - ev.t);
            if (isErr && ev) ev.e = 1;
            const rec = st.recentTools.find((x) => x.id === p.call_id);
            if (rec) {
              if (ev?.d !== undefined) rec.d = ev.d;
              if (isErr) rec.e = 1;
            }
            delete st.pending[p.call_id];
          }
          if (isErr) st.errors++;
          return;
        }
        default:
          return;
      }
    }
    default:
      return;
  }
}

/** Incremental ingest of a plain .jsonl rollout from `offset`. */
export async function ingestCodexJsonl(st: SessionState, file: string, offset: number) {
  return readAppendedLines(file, offset, (line) => ingestCodexLine(st, line));
}

export function ingestCodexBuffer(st: SessionState, data: Buffer) {
  forEachLineInBuffer(data, (line) => ingestCodexLine(st, line));
}

// ---------------------------------------------------------------- detail parsing

export interface CodexDetail {
  timeline: TimelineEvent[];
  requests: ReqRec[];
  contexts: ContextComposition[];
}

export type ChildResolver = (rootSessionId: string | undefined, agentPath: string) => string | undefined;

export async function iterateCodexLines(file: string, maxBytes: number, cb: (line: string) => void): Promise<ZstResult['status'] | 'plain'> {
  if (file.endsWith('.zst')) {
    const r = await decodeZst(file, maxBytes);
    if (r.data) forEachLineInBuffer(r.data, cb);
    return r.status;
  }
  await readAppendedLines(file, 0, (l) => cb(l));
  return 'plain';
}

export async function parseCodexDetail(file: string, maxBytes: number, resolveChild: ChildResolver): Promise<CodexDetail> {
  const timeline: TimelineEvent[] = [];
  const tur: ReqRec[] = [];
  const tc: ReqRec[] = [];
  const ctxTur: ContextComposition[] = [];
  const ctxTc: ContextComposition[] = [];
  const calls = new Map<string, { name: string; t: number; ev: TimelineEvent }>();
  const acc = new ContextAccumulator();
  const turnModels: Record<string, string> = {};
  let model: string | undefined;
  let ctxWindow: number | undefined;
  let selfId: string | undefined;
  let rootId: string | undefined;
  let selfPath = '/root';
  let historyStart: number | null = null;
  let tcPrev: Usage | undefined;
  let n = 0;
  let metaSeen = false;
  await iterateCodexLines(file, maxBytes, (line) => {
    const peek = PEEK_RE.exec(line.length > 200 ? line.slice(0, 200) : line);
    if (peek && (peek[3] === 'world_state' || peek[3] === 'inter_agent_communication_metadata')) return;
    if (peek && peek[3] === 'event_msg' && peek[4] && SKIP_EVENT.has(peek[4])) return;
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return;
    const p = o.payload ?? {};
    const ts = toIso(o.timestamp) ?? '';
    const t = ms(ts);
    const id = `o${o.ordinal ?? n}`;
    n++;
    if (o.type === 'session_meta') {
      if (metaSeen) return;
      metaSeen = true;
      selfId = p.id;
      rootId = p.session_id ?? p.id;
      selfPath = p.agent_path ?? p.source?.subagent?.thread_spawn?.agent_path ?? '/root';
      historyStart = typeof p.subagent_history_start_ordinal === 'number' ? p.subagent_history_start_ordinal : null;
      if (typeof p.base_instructions === 'string') acc.add('system_and_tools', Buffer.byteLength(p.base_instructions));
      else if (p.base_instructions?.text) acc.add('system_and_tools', Buffer.byteLength(String(p.base_instructions.text)));
      return;
    }
    const inherited = typeof historyStart === 'number' && typeof o.ordinal === 'number' && o.ordinal < historyStart;
    switch (o.type) {
      case 'turn_context':
        if (typeof p.model === 'string') {
          model = p.model;
          if (p.turn_id) turnModels[p.turn_id] = p.model;
        }
        return;
      case 'compacted': {
        acc.reset();
        const rh = p.replacement_history;
        acc.add('compaction_summary', rh ? Math.min(Buffer.byteLength(JSON.stringify(rh)), 4_000_000) : 0);
        if (!inherited) timeline.push({ id, ts, kind: 'compaction', text: `context compacted (window ${p.window_number ?? '?'})` });
        return;
      }
      case 'token_usage_record': {
        if (inherited || (p.thread_id && selfId && p.thread_id !== selfId)) return;
        const u = fromCodexUsage(p.usage);
        const m = (p.turn_id && turnModels[p.turn_id]) || model;
        const rid = String(p.response_id ?? `tur-${o.ordinal}`);
        tur.push({ id: rid, t, m, u });
        ctxTur.push(acc.snapshot(rid, ts, m, u, ctxWindow));
        return;
      }
      case 'event_msg': {
        if (p.type === 'token_count') {
          if (p.info?.model_context_window) ctxWindow = p.info.model_context_window;
          if (!inherited && p.info?.total_token_usage) {
            const cur = fromCodexUsage(p.info.total_token_usage);
            if (!tcPrev || cur.total !== tcPrev.total) {
              const delta = tcPrev ? subUsage(cur, tcPrev) : cur;
              tcPrev = cur;
              if (delta.total > 0) {
                const rid = `tc-${o.ordinal}`;
                tc.push({ id: rid, t, m: model, u: delta });
                const last = p.info.last_token_usage ? fromCodexUsage(p.info.last_token_usage) : delta;
                ctxTc.push(acc.snapshot(rid, ts, model, last, ctxWindow));
              }
            }
          }
          return;
        }
        if (inherited) return;
        if (p.type === 'task_started' && typeof p.model_context_window === 'number') ctxWindow = p.model_context_window;
        if (p.type === 'task_complete') {
          const secs = typeof p.duration_ms === 'number' ? ` in ${(p.duration_ms / 1000).toFixed(1)}s` : '';
          timeline.push({ id, ts, kind: p.error ? 'error' : 'system', text: p.error ? `turn failed: ${JSON.stringify(p.error)}` : `turn complete${secs}` });
        } else if (p.type === 'turn_aborted') {
          timeline.push({ id, ts, kind: 'error', text: `turn aborted: ${p.reason ?? 'unknown'}` });
        } else if (p.type === 'error') {
          timeline.push({ id, ts, kind: 'error', text: String(p.message ?? JSON.stringify(p)) });
        }
        return;
      }
      case 'response_item': {
        switch (p.type) {
          case 'message': {
            const text = messageText(p);
            const bytes = Buffer.byteLength(text);
            if (p.role === 'developer' || p.role === 'system') {
              acc.add('system_and_tools', bytes);
              return;
            }
            if (p.role === 'user') {
              const sys = isSystemishUserText(text);
              acc.add(sys ? 'other' : 'user', bytes);
              if (!inherited) timeline.push({ id, ts, kind: sys ? 'system' : 'user', text });
              return;
            }
            acc.add('assistant', bytes);
            if (!inherited) timeline.push({ id, ts, kind: 'assistant', text, model });
            return;
          }
          case 'reasoning': {
            const summary = Array.isArray(p.summary) ? p.summary.map((s: any) => s?.text ?? '').join('\n') : '';
            const enc = typeof p.encrypted_content === 'string' ? p.encrypted_content.length * 0.75 : 0;
            acc.add('other', Buffer.byteLength(summary) + enc);
            if (!inherited) timeline.push({ id, ts, kind: 'reasoning', text: summary, model });
            return;
          }
          case 'function_call':
          case 'custom_tool_call': {
            const name = toolName(p);
            const input = parseArgs(p);
            acc.add('assistant', Buffer.byteLength(typeof input === 'string' ? input : JSON.stringify(input ?? {})) + 32);
            if (inherited) return;
            const spawn = name === 'collaboration.spawn_agent';
            const ev: TimelineEvent = {
              id,
              ts,
              kind: spawn ? 'subagent_spawn' : 'tool_call',
              text: spawn ? snippet((input as any)?.task_name ?? (input as any)?.agent_type, 120) : undefined,
              tool: { name, id: p.call_id ?? id, input },
              model,
            };
            calls.set(p.call_id, { name, t, ev });
            timeline.push(ev);
            return;
          }
          case 'function_call_output':
          case 'custom_tool_call_output': {
            const call = calls.get(p.call_id);
            const raw = outputText(p.output);
            const isCollab = call?.name.startsWith('collaboration.') ?? false;
            acc.add(isCollab ? 'subagent_results' : 'tool_results', Buffer.byteLength(raw));
            if (inherited) return;
            const out = capText(raw, TOOL_OUTPUT_CAP);
            const isError = codexOutputIsError(p.output) || undefined;
            const durationMs = call && t ? Math.max(0, t - call.t) : undefined;
            let childSessionId: string | undefined;
            if (call?.name === 'collaboration.spawn_agent') {
              const j = safeJson(raw);
              const taskName: string | undefined = j?.task_name ?? (call.ev.tool?.input as any)?.task_name;
              if (taskName) {
                const full = taskName.startsWith('/') ? taskName : `${selfPath}/${taskName}`;
                childSessionId = resolveChild(rootId, full);
              }
              if (call.ev.tool) call.ev.tool.childSessionId = childSessionId;
            }
            if (call?.ev.tool) {
              call.ev.tool.durationMs = durationMs;
              if (isError) call.ev.tool.isError = true;
            }
            timeline.push({
              id,
              ts,
              kind: 'tool_result',
              tool: { name: call?.name ?? 'tool', id: p.call_id ?? id, output: out.text, outputTruncated: out.truncated || undefined, isError, durationMs, childSessionId },
            });
            return;
          }
          case 'agent_message': {
            const text = messageText(p);
            acc.add('subagent_results', Buffer.byteLength(text));
            if (inherited) return;
            const author = String(p.author ?? '');
            const fromChild = author.startsWith(selfPath + '/');
            timeline.push({
              id,
              ts,
              kind: fromChild ? 'subagent_done' : 'system',
              text: `[${author || '?'} → ${p.recipient ?? '?'}] ${text}`,
              tool: fromChild ? { name: 'agent_message', id, childSessionId: resolveChild(rootId, author) } : undefined,
            });
            return;
          }
          default:
            return;
        }
      }
      default:
        return;
    }
  });
  const useTur = tur.length > 0;
  return { timeline, requests: useTur ? tur : tc, contexts: useTur ? ctxTur : ctxTc };
}

// ---------------------------------------------------------------- state DB (read-only) + session index

export interface CodexThreadRow {
  id: string;
  title?: string;
  name?: string;
  agent_nickname?: string;
  agent_role?: string;
  cwd?: string;
  archived?: number;
}

/** Read thread titles and spawn edges from state_5.sqlite. Opens read-only; on failure uses a COPY in the
 *  app's own cache dir. Never writes to codexHome. */
export async function readCodexStateDb(codexHome: string, cacheDir: string): Promise<{ threads: Map<string, CodexThreadRow>; edges: Map<string, string>; error?: string }> {
  const threads = new Map<string, CodexThreadRow>();
  const edges = new Map<string, string>();
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return { threads, edges, error: 'state_5.sqlite not found' };
  let sqlite: any;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return { threads, edges, error: 'node:sqlite unavailable' };
  }
  const query = (file: string, readOnly: boolean) => {
    const db = new sqlite.DatabaseSync(file, { readOnly });
    try {
      const cols = new Set((db.prepare('PRAGMA table_info(threads)').all() as any[]).map((r) => r.name));
      const want = ['id', 'title', 'name', 'agent_nickname', 'agent_role', 'cwd', 'archived'].filter((c) => cols.has(c));
      for (const r of db.prepare(`SELECT ${want.join(',')} FROM threads`).all() as any[]) threads.set(r.id, r);
      try {
        for (const r of db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all() as any[]) edges.set(r.child_thread_id, r.parent_thread_id);
      } catch {
        /* table may not exist */
      }
    } finally {
      db.close();
    }
  };
  try {
    query(dbPath, true);
    return { threads, edges };
  } catch (e: any) {
    // Fall back to a private copy (db + wal) inside our own cache dir.
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const copy = path.join(cacheDir, 'codex-state-copy.sqlite');
      fs.copyFileSync(dbPath, copy);
      for (const ext of ['-wal']) {
        if (fs.existsSync(dbPath + ext)) fs.copyFileSync(dbPath + ext, copy + ext);
        else fs.rmSync(copy + ext, { force: true });
      }
      fs.rmSync(copy + '-shm', { force: true });
      query(copy, false); // our private copy may need -shm creation
      return { threads, edges, error: `opened copy (${String(e?.message ?? e)})` };
    } catch (e2: any) {
      return { threads, edges, error: String(e2?.message ?? e2) };
    }
  }
}

export function readCodexSessionIndex(codexHome: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    for (const line of fs.readFileSync(path.join(codexHome, 'session_index.jsonl'), 'utf8').split('\n')) {
      const j = safeJson(line);
      if (j?.id && typeof j.thread_name === 'string') out.set(j.id, j.thread_name);
    }
  } catch {
    /* optional */
  }
  return out;
}
