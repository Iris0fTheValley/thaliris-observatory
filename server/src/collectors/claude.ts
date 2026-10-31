// Claude Code transcript collector. STRICTLY READ-ONLY on claudeHome.
import fs from 'node:fs';
import path from 'node:path';
import type { ContextComposition, ContextSegmentKind, TimelineEvent, Usage } from '../../../shared/api.ts';
import type { ReqRec, SessionState } from '../index/types.ts';
import { readAppendedLines, safeJson } from '../util/jsonl.ts';
import { capText, ms, snippet, toIso, toolTarget } from '../util/misc.ts';
import { addUsage, emptyUsage, fromClaudeUsage, promptTokens } from '../model/usage.ts';
import { contextWindowFor } from '../model/pricing.ts';

export interface ClaudeFile {
  path: string;
  kind: 'session' | 'subagent';
  id: string; // sessionId or agentId
  parentSessionId?: string; // root session id for subagents
  metaPath?: string;
}

export interface ClaudeAgentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
  parentAgentId?: string;
  model?: string;
  finished?: boolean;
}

const AGENT_TOOLS = new Set(['Agent', 'Task']);
const SKIP_MODELS = new Set(['<synthetic>']);
export const TOOL_OUTPUT_CAP = 64 * 1024;

/** Discover top-level session transcripts and subagent transcripts under <claudeHome>/projects. */
export function discoverClaudeFiles(claudeHome: string): ClaudeFile[] {
  const out: ClaudeFile[] = [];
  const projects = path.join(claudeHome, 'projects');
  let dirs: fs.Dirent[] = [];
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const pdir = path.join(projects, d.name);
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        out.push({ path: path.join(pdir, e.name), kind: 'session', id: e.name.slice(0, -'.jsonl'.length) });
      } else if (e.isDirectory()) {
        const sub = path.join(pdir, e.name, 'subagents');
        let subs: string[] = [];
        try {
          subs = fs.readdirSync(sub);
        } catch {
          continue;
        }
        for (const f of subs) {
          const m = /^agent-(.+)\.jsonl$/.exec(f);
          if (!m) continue;
          out.push({
            path: path.join(sub, f),
            kind: 'subagent',
            id: m[1],
            parentSessionId: e.name,
            metaPath: path.join(sub, `agent-${m[1]}.meta.json`),
          });
        }
      }
    }
  }
  return out;
}

export function readAgentMeta(metaPath: string | undefined): ClaudeAgentMeta | undefined {
  if (!metaPath) return undefined;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return undefined;
  }
}

export function readCustomTitle(sessionFile: string): string | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(sessionFile.replace(/\.jsonl$/, '') + path.sep + 'custom-title.json', 'utf8'));
    return typeof j.customTitle === 'string' ? j.customTitle : undefined;
  } catch {
    return undefined;
  }
}

export function newClaudeState(f: ClaudeFile): SessionState {
  return {
    harness: 'claude',
    id: f.id,
    kind: f.kind,
    parentId: f.parentSessionId,
    rootSessionId: f.parentSessionId ?? f.id,
    depth: f.kind === 'subagent' ? 1 : 0,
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
    seenMsg: {},
    spawnCount: 0,
  };
}

function pushRecent(st: SessionState, r: SessionState['recentTools'][number]) {
  st.recentTools.push(r);
  if (st.recentTools.length > 25) st.recentTools.splice(0, st.recentTools.length - 25);
}

function textOfContent(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c))
    return c
      .map((b: any) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text ?? '' : b?.type === 'image' ? '[image]' : ''))
      .join('\n');
  if (c && typeof c === 'object') return JSON.stringify(c);
  return '';
}

/** Fold one parsed transcript record into the incremental aggregate. */
export function ingestClaudeRecord(st: SessionState, o: any): void {
  if (!o || typeof o !== 'object') return;
  const t = ms(o.timestamp);
  if (t) {
    if (!st.startedAt || t < st.startedAt) st.startedAt = t;
    if (!st.lastActivityAt || t > st.lastActivityAt) st.lastActivityAt = t;
  }
  if (!st.cwd && typeof o.cwd === 'string') st.cwd = o.cwd;
  switch (o.type) {
    case 'custom-title':
      if (typeof o.customTitle === 'string') st.title = o.customTitle;
      return;
    case 'agent-name':
      if (typeof o.agentName === 'string' && !st.agentNickname) st.agentNickname = o.agentName;
      return;
    case 'cost-state':
      if (typeof o.totalCostUSD === 'number') st.nativeCostUsd = o.totalCostUSD;
      return;
    case 'system':
      if (o.subtype === 'api_error') st.errors++;
      else if (o.subtype === 'compact_boundary') st.compactions++;
      return;
    case 'assistant': {
      const m = o.message ?? {};
      const model: string | undefined = typeof m.model === 'string' && !SKIP_MODELS.has(m.model) ? m.model : undefined;
      if (model) {
        st.model = model;
        if (!st.models.includes(model)) st.models.push(model);
      }
      const id: string = m.id || o.requestId || o.uuid;
      if (id && m.usage && !st.seenMsg![id]) {
        st.seenMsg![id] = 1;
        const u = fromClaudeUsage(m.usage);
        if (u.total > 0 || model) {
          st.requests.push({ id, t: t || st.lastActivityAt || 0, m: model, u });
          addUsage(st.usage, u);
          st.lastContextTokens = promptTokens(u);
        }
      }
      if (typeof m.stop_reason === 'string') st.lastStopReason = m.stop_reason;
      const blocks = Array.isArray(m.content) ? m.content : [];
      for (const b of blocks) {
        if (b?.type === 'tool_use') {
          const name = String(b.name ?? 'tool');
          const input = o.wireToolInputs?.[b.id] ?? b.input;
          st.toolCalls++;
          st.toolEvents.push({ t: t || 0, n: name });
          if (b.id) st.pending[b.id] = st.toolEvents.length - 1;
          const target = toolTarget(name, input);
          pushRecent(st, { t: t || 0, n: name, target, id: b.id });
          st.liveDetail = target ? `${name}: ${target}` : name;
          if (AGENT_TOOLS.has(name)) st.spawnCount = (st.spawnCount ?? 0) + 1;
        } else if (b?.type === 'text') {
          const s = snippet(b.text, 160);
          if (s) st.liveDetail = s;
        }
      }
      return;
    }
    case 'user': {
      const c = o.message?.content;
      const blocks = Array.isArray(c) ? c : [];
      const results = blocks.filter((b: any) => b?.type === 'tool_result');
      for (const r of results) {
        const idx = st.pending[r.tool_use_id];
        if (idx !== undefined) {
          const ev = st.toolEvents[idx];
          if (ev && t) ev.d = Math.max(0, t - ev.t);
          if (r.is_error) {
            if (ev) ev.e = 1;
            st.errors++;
          }
          const rec = st.recentTools.find((x) => x.id === r.tool_use_id);
          if (rec) {
            if (ev?.d !== undefined) rec.d = ev.d;
            if (r.is_error) rec.e = 1;
          }
          delete st.pending[r.tool_use_id];
        } else if (r.is_error) st.errors++;
      }
      const isHuman =
        results.length === 0 &&
        !o.isMeta &&
        !o.isCompactSummary &&
        !o.toolUseResult &&
        o.origin?.kind !== 'task-notification' &&
        (o.origin?.kind === 'human' || o.origin === undefined) &&
        textOfContent(c).trim().length > 0;
      // The first user record of a subagent file is the delegated prompt, not a human prompt.
      if (isHuman && !(st.kind === 'subagent' && o.parentUuid == null)) st.userPrompts++;
      if (isHuman && !st.title && st.kind === 'session') {
        const s = snippet(textOfContent(c), 100);
        if (s && !s.startsWith('<')) st.title = s;
      }
      return;
    }
    default:
      return;
  }
}

/** Incrementally ingest bytes appended since `offset`. */
export async function ingestClaudeFile(st: SessionState, file: string, offset: number) {
  return readAppendedLines(file, offset, (line) => {
    // Fast skip of huge bookkeeping records that carry no metrics.
    // Bookkeeping records start with {"type":...}; only three of them carry metrics. This skips the huge
    // api-request-blob / attachment-free prompt copies (queue-operation, last-prompt) without parsing.
    if (line.startsWith('{"type":"') && !/^{"type":"(custom-title|agent-name|cost-state)"/.test(line.slice(0, 40))) return;
    const o = safeJson(line);
    if (o) ingestClaudeRecord(st, o);
  });
}

// ---------------------------------------------------------------- live registry

export interface ClaudeLiveEntry {
  pid: number;
  sessionId: string;
  cwd?: string;
  status?: string;
  updatedAt?: number;
  statusUpdatedAt?: number;
  startedAt?: number;
  procStart?: string;
  name?: string;
  entrypoint?: string;
  version?: string;
}

/** Reads ~/.claude/sessions/<pid>.json (never the sibling .key files). */
export function readClaudeRegistry(claudeHome: string): ClaudeLiveEntry[] {
  const dir = path.join(claudeHome, 'sessions');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: ClaudeLiveEntry[] = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (typeof j.sessionId !== 'string') continue;
      out.push({
        pid: Number(j.pid ?? n.split('.')[0]),
        sessionId: j.sessionId,
        cwd: j.cwd,
        status: j.status,
        updatedAt: j.updatedAt,
        statusUpdatedAt: j.statusUpdatedAt,
        startedAt: j.startedAt,
        procStart: typeof j.procStart === 'string' ? j.procStart : j.procStart != null ? String(j.procStart) : undefined,
        name: j.name,
        entrypoint: j.entrypoint,
        version: j.version,
      });
    } catch {
      /* ignore partial writes */
    }
  }
  return out;
}

// ---------------------------------------------------------------- detail parsing

export interface ClaudeDetail {
  timeline: TimelineEvent[];
  requests: ReqRec[];
  contexts: ContextComposition[];
}

/** Map parent Agent tool_use id → child agentId using subagents/*.meta.json next to the transcript. */
export function subagentLinks(file: string): Map<string, string> {
  const map = new Map<string, string>();
  const dir = file.includes(`${path.sep}subagents${path.sep}`) ? path.dirname(file) : path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return map;
  }
  for (const n of names) {
    const m = /^agent-(.+)\.meta\.json$/.exec(n);
    if (!m) continue;
    const meta = readAgentMeta(path.join(dir, n));
    if (meta?.toolUseId) map.set(meta.toolUseId, m[1]);
  }
  return map;
}

const IMAGE_BYTES = 6000; // ~1.5k tokens per image, rough

function contentBytes(c: unknown): number {
  if (typeof c === 'string') return Buffer.byteLength(c);
  if (Array.isArray(c)) {
    let n = 0;
    for (const b of c) {
      if (typeof b === 'string') n += Buffer.byteLength(b);
      else if (b?.type === 'text') n += Buffer.byteLength(b.text ?? '');
      else if (b?.type === 'image') n += IMAGE_BYTES;
      else if (b?.type === 'tool_result') n += contentBytes(b.content);
      else if (b?.type === 'tool_use') n += Buffer.byteLength(JSON.stringify(b.input ?? {})) + 32;
      else if (b?.type === 'thinking') n += 0; // thinking is generally not re-sent as context
      else n += Buffer.byteLength(JSON.stringify(b ?? ''));
    }
    return n;
  }
  if (c && typeof c === 'object') return Buffer.byteLength(JSON.stringify(c));
  return 0;
}

export class ContextAccumulator {
  bytes = new Map<ContextSegmentKind, { b: number; items: number }>();
  add(kind: ContextSegmentKind, b: number) {
    if (b <= 0) return;
    const cur = this.bytes.get(kind) ?? { b: 0, items: 0 };
    cur.b += b;
    cur.items++;
    this.bytes.set(kind, cur);
  }
  reset() {
    this.bytes.clear();
  }
  /** Estimate segment tokens (bytes/4), scale so the sum equals the native total; residual → system_and_tools. */
  snapshot(requestId: string, ts: string, model: string | undefined, u: Usage, contextWindow?: number): ContextComposition {
    const total = promptTokens(u);
    const est: { kind: ContextSegmentKind; tokens: number; items: number }[] = [];
    let sum = 0;
    for (const [kind, v] of this.bytes) {
      const tok = v.b / 4;
      est.push({ kind, tokens: tok, items: v.items });
      sum += tok;
    }
    const scale = sum > total && sum > 0 ? total / sum : 1;
    const segs: ContextComposition['segments'] = [];
    let assigned = 0;
    for (const e of est) {
      const tok = Math.floor(e.tokens * scale);
      assigned += tok;
      segs.push({ kind: e.kind, tokens: tok, provenance: 'estimate', items: e.items });
    }
    const residual = Math.max(0, total - assigned);
    const sys = segs.find((s) => s.kind === 'system_and_tools');
    if (sys) sys.tokens += residual;
    else segs.unshift({ kind: 'system_and_tools', tokens: residual, provenance: 'estimate' });
    return {
      requestId,
      ts,
      model,
      totalInputTokens: total,
      contextWindow,
      segments: segs,
      method:
        'native total input (input+cacheRead+cacheWrite); segment sizes estimated as transcript bytes/4 since the last compaction, scaled down if they exceed the native total; the residual is attributed to system_and_tools (system prompt, tool schemas, unlogged context)',
    };
  }
}

/** Full parse of one transcript for the detail view (timeline, deduplicated requests, context composition). */
export async function parseClaudeDetail(file: string): Promise<ClaudeDetail> {
  const timeline: TimelineEvent[] = [];
  const requests: ReqRec[] = [];
  const contexts: ContextComposition[] = [];
  const seen = new Set<string>();
  const toolUses = new Map<string, { name: string; t: number; ev: TimelineEvent }>();
  const links = subagentLinks(file);
  const acc = new ContextAccumulator();
  let n = 0;
  await readAppendedLines(file, 0, (line) => {
    const head = line.slice(0, 64);
    if (head.startsWith('{"type":"api-request-blob"') || head.startsWith('{"type":"api-request-shape"') || head.startsWith('{"type":"file-history')) return;
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return;
    const ts = toIso(o.timestamp) ?? '';
    const t = ms(ts);
    const baseId = String(o.uuid ?? `l${n}`);
    n++;
    switch (o.type) {
      case 'attachment': {
        const a = o.attachment ?? {};
        const r = Array.isArray(o.rendered) ? o.rendered.join('\n') : undefined;
        acc.add('attachments', r !== undefined ? Buffer.byteLength(r) : Math.min(Buffer.byteLength(JSON.stringify(a)), 200_000));
        return;
      }
      case 'system': {
        if (o.subtype === 'compact_boundary') {
          acc.reset();
          timeline.push({ id: baseId, ts, kind: 'compaction', text: snippet(o.content, 400) ?? 'compaction' });
        } else if (o.subtype === 'api_error') {
          const err = o.error?.message ?? o.error?.error?.message ?? o.content ?? 'API error';
          timeline.push({ id: baseId, ts, kind: 'error', text: typeof err === 'string' ? err : JSON.stringify(err) });
        } else if (o.subtype !== 'stop_hook_summary') {
          const text = typeof o.content === 'string' ? o.content : undefined;
          if (text) timeline.push({ id: baseId, ts, kind: 'system', text });
        }
        return;
      }
      case 'assistant': {
        const m = o.message ?? {};
        const model = typeof m.model === 'string' && !SKIP_MODELS.has(m.model) ? m.model : undefined;
        const mid: string = m.id || o.requestId || baseId;
        let usage: Usage | undefined;
        if (!seen.has(mid)) {
          seen.add(mid);
          if (m.usage) {
            usage = fromClaudeUsage(m.usage);
            requests.push({ id: mid, t, m: model, u: usage });
            contexts.push(acc.snapshot(mid, ts, model, usage, contextWindowFor(model)));
          }
        }
        const blocks = Array.isArray(m.content) ? m.content : [];
        blocks.forEach((b: any, i: number) => {
          const id = `${baseId}:${i}`;
          let ev: TimelineEvent | undefined;
          if (b?.type === 'thinking' || b?.type === 'redacted_thinking') {
            ev = { id, ts, kind: 'reasoning', text: typeof b.thinking === 'string' ? b.thinking : '' };
          } else if (b?.type === 'text') {
            ev = { id, ts, kind: 'assistant', text: b.text ?? '' };
            acc.add('assistant', Buffer.byteLength(b.text ?? ''));
          } else if (b?.type === 'tool_use') {
            const name = String(b.name ?? 'tool');
            const input = o.wireToolInputs?.[b.id] ?? b.input;
            const isAgent = AGENT_TOOLS.has(name);
            ev = {
              id,
              ts,
              kind: isAgent ? 'subagent_spawn' : 'tool_call',
              text: isAgent ? input?.description : undefined,
              tool: { name, id: b.id, input, childSessionId: isAgent ? links.get(b.id) : undefined },
            };
            toolUses.set(b.id, { name, t, ev });
            acc.add('assistant', Buffer.byteLength(JSON.stringify(input ?? {})) + 32);
          }
          if (ev) {
            ev.requestId = mid;
            ev.model = model;
            if (usage) {
              ev.usage = usage;
              usage = undefined;
            }
            timeline.push(ev);
          }
        });
        if (usage) timeline.push({ id: `${baseId}:u`, ts, kind: 'assistant', text: '', requestId: mid, usage, model });
        return;
      }
      case 'user': {
        const c = o.message?.content;
        const blocks = Array.isArray(c) ? c : [];
        const results = blocks.filter((b: any) => b?.type === 'tool_result');
        if (results.length) {
          results.forEach((r: any, i: number) => {
            const use = toolUses.get(r.tool_use_id);
            const raw = textOfContent(r.content);
            const out = capText(raw, TOOL_OUTPUT_CAP);
            const isAgent = use ? AGENT_TOOLS.has(use.name) : false;
            acc.add(isAgent ? 'subagent_results' : 'tool_results', contentBytes(r.content));
            const durationMs = use && t ? Math.max(0, t - use.t) : undefined;
            if (use?.ev.tool) {
              use.ev.tool.durationMs = durationMs;
              if (r.is_error) use.ev.tool.isError = true;
              if (isAgent && !use.ev.tool.childSessionId && o.toolUseResult?.agentId) use.ev.tool.childSessionId = o.toolUseResult.agentId;
            }
            timeline.push({
              id: `${baseId}:r${i}`,
              ts,
              kind: 'tool_result',
              tool: {
                name: use?.name ?? 'tool',
                id: r.tool_use_id,
                output: out.text,
                outputTruncated: out.truncated || undefined,
                isError: r.is_error ? true : undefined,
                durationMs,
                childSessionId: use?.ev.tool?.childSessionId,
              },
            });
          });
          return;
        }
        const text = textOfContent(c);
        const bytes = contentBytes(c);
        if (o.isCompactSummary) {
          acc.add('compaction_summary', bytes);
          timeline.push({ id: baseId, ts, kind: 'compaction', text });
        } else if (o.origin?.kind === 'task-notification') {
          acc.add('subagent_results', bytes);
          timeline.push({ id: baseId, ts, kind: 'subagent_done', text });
        } else if (o.isMeta) {
          acc.add('other', bytes);
          timeline.push({ id: baseId, ts, kind: 'system', text });
        } else {
          acc.add('user', bytes);
          timeline.push({ id: baseId, ts, kind: 'user', text });
        }
        return;
      }
      default:
        return;
    }
  });
  return { timeline, requests, contexts };
}
