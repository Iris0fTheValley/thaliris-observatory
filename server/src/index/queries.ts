import type {
  ContextComposition,
  FlowGraph,
  Harness,
  HarnessTotals,
  QuotaResponse,
  QuotaWindow,
  SessionDetail,
  SessionSummary,
  ThalirisTaskDetail,
  ThalirisTaskSummary,
  ToolStat,
  ToolsResponse,
  UsagePoint,
} from '../../../shared/api.ts';
import type { Indexer } from './indexer.ts';
import type { FileEntry, ReqRec } from './types.ts';
import { parseClaudeDetail } from '../collectors/claude.ts';
import { parseCodexDetail } from '../collectors/codex.ts';
import { claudeBlockEstimate, claudeStatuslineQuota, codexQuota, codexQuotaHistory } from '../collectors/quota.ts';
import { summarizeTask, taskDetail } from '../collectors/thaliris.ts';
import { CostAcc, costOf } from '../model/pricing.ts';
import { addUsage, emptyUsage, promptTokens } from '../model/usage.ts';
import { rangeToMs } from '../util/misc.ts';

// ------------------------------------------------------------ detail cache (LRU of full parses)

interface Parsed {
  key: string;
  detail: { timeline: SessionDetail['timeline']; requests: ReqRec[]; contexts: ContextComposition[] };
}
const lru: Parsed[] = [];
const inflight = new Map<string, Promise<Parsed['detail']>>();

async function parsed(ix: Indexer, e: FileEntry): Promise<Parsed['detail']> {
  const key = `${e.path}|${e.size}|${e.mtimeMs}`;
  const hit = lru.find((p) => p.key === key);
  if (hit) return hit.detail;
  let p = inflight.get(key);
  if (!p) {
    p =
      e.harness === 'claude'
        ? parseClaudeDetail(e.path)
        : parseCodexDetail(e.path, ix.rt.config.maxCodexFileMB * 1024 * 1024, ix.codexChildResolver());
    inflight.set(key, p);
  }
  try {
    const detail = await p;
    lru.push({ key, detail });
    while (lru.length > 6) lru.shift();
    return detail;
  } finally {
    inflight.delete(key);
  }
}

// ------------------------------------------------------------ helpers

function inRange(s: SessionSummary, sinceMs: number) {
  return Date.parse(s.lastActivityAt) >= sinceMs;
}

function totalsFor(states: FileEntry[], sinceMs: number): Record<Harness, HarnessTotals> {
  const mk = (): HarnessTotals & { acc: CostAcc } => ({ usage: emptyUsage(), cost: { usd: null, provenance: 'unknown' }, requests: 0, toolCalls: 0, sessions: 0, acc: new CostAcc() });
  const t = { claude: mk(), codex: mk() };
  for (const e of states) {
    const h = t[e.harness];
    let any = false;
    for (const r of e.state.requests) {
      if (r.t < sinceMs) continue;
      addUsage(h.usage, r.u);
      h.acc.add(r.m, r.u);
      h.requests++;
      any = true;
    }
    for (const ev of e.state.toolEvents) if (ev.t >= sinceMs) h.toolCalls++;
    if (any || (e.state.lastActivityAt ?? 0) >= sinceMs) h.sessions++;
  }
  const out = {} as Record<Harness, HarnessTotals>;
  for (const k of ['claude', 'codex'] as const) {
    const { acc, ...rest } = t[k];
    out[k] = { ...rest, cost: acc.result() };
  }
  return out;
}

export function quota(ix: Indexer, historyRange = '7d'): QuotaResponse {
  const since = Date.now() - rangeToMs(historyRange, '7d');
  const states = ix.states();
  const codexStates = states.filter((e) => e.harness === 'codex').map((e) => e.state);
  const windows: QuotaWindow[] = codexQuota(codexStates);
  const cap = claudeStatuslineQuota(ix.rt.home, since);
  windows.push(...cap.windows);
  const claudeReqs: ReqRec[] = [];
  for (const e of states) if (e.harness === 'claude') for (const r of e.state.requests) if (r.t >= Date.now() - 6 * 3600e3) claudeReqs.push(r);
  windows.push(claudeBlockEstimate(claudeReqs, ix.rt.config.claudeBlockBudget));
  const history = [...codexQuotaHistory(codexStates, since), ...cap.history].sort((a, b) => a.ts.localeCompare(b.ts));
  return { windows, history };
}

export function thalirisSummaries(ix: Indexer): ThalirisTaskSummary[] {
  const th = ix.thaliris;
  if (!th) return [];
  const look = ix.lookup();
  const list = [...th.tasks.values()].map((t) => summarizeTask(t, th, look));
  const rank = (s: string) => (s === 'ACTIVE' ? 0 : s === 'DONE' ? 2 : 1);
  return list.sort((a, b) => rank(a.status) - rank(b.status) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

export function thalirisTask(ix: Indexer, id: string): ThalirisTaskDetail | undefined {
  const th = ix.thaliris;
  const t = th?.tasks.get(id);
  if (!th || !t) return undefined;
  return taskDetail(t, th, ix.lookup());
}

// ------------------------------------------------------------ endpoints

export function overview(ix: Indexer, range: string, runs: unknown[]) {
  const since = Date.now() - rangeToMs(range, '24h');
  const all = ix.summaries();
  const live = all.filter((s) => s.status === 'live' || s.status === 'idle');
  const recent = all.filter((s) => !s.parentId && inRange(s, since)).slice(0, 50);
  return {
    range,
    live,
    recent,
    totals: totalsFor(ix.states(), since),
    quota: quota(ix).windows,
    thaliris: thalirisSummaries(ix),
    runs,
    indexing: ix.progress,
  };
}

export function listSessions(ix: Indexer, q: URLSearchParams): SessionSummary[] {
  let list = ix.summaries();
  const harness = q.get('harness');
  const project = q.get('project');
  const text = q.get('q')?.toLowerCase();
  const since = q.get('since');
  const status = q.get('status');
  const parent = q.get('parentId');
  const topLevel = q.get('topLevel');
  const task = q.get('thalirisTaskId');
  if (harness) list = list.filter((s) => s.harness === harness);
  if (project) list = list.filter((s) => s.project.toLowerCase().includes(project.toLowerCase()));
  if (status) list = list.filter((s) => s.status === status);
  if (parent) list = list.filter((s) => s.parentId === parent);
  if (topLevel === '1' || topLevel === 'true') list = list.filter((s) => !s.parentId);
  if (task) list = list.filter((s) => s.thalirisTaskId === task);
  if (since) {
    const t = /^\d+[hdm]$/.test(since) ? Date.now() - rangeToMs(since) : Date.parse(since);
    if (Number.isFinite(t)) list = list.filter((s) => Date.parse(s.lastActivityAt) >= t);
  }
  if (text)
    list = list.filter((s) =>
      [s.id, s.title, s.project, s.model, s.agentRole, s.agentNickname, s.thalirisTaskId].some((v) => v && v.toLowerCase().includes(text)),
    );
  const limit = Math.min(Math.max(Number(q.get('limit') ?? 200) || 200, 1), 5000);
  return list.slice(0, limit);
}

export async function sessionDetail(ix: Indexer, harness: Harness, id: string, q: URLSearchParams): Promise<SessionDetail | undefined> {
  const e = ix.findEntry(harness, id);
  if (!e) return undefined;
  const summary = ix.summarize(e, ix.thaliris);
  // (added) timelineOnly=1: paging requests skip the per-session extras the first page already delivered
  const timelineOnly = q.get('timelineOnly') === '1';
  const children = timelineOnly ? [] : ix.summaries().filter((s) => s.harness === harness && s.parentId === id);
  const d = await parsed(ix, e);
  const offset = Math.max(0, Number(q.get('offset') ?? 0) || 0);
  const limit = Math.min(Math.max(Number(q.get('limit') ?? 2000) || 2000, 1), 20000);
  const filter = q.get('filter');
  const matched = filter && filter !== 'all' ? filterTimeline(d.timeline, filter) : undefined;
  const timeline = (matched ?? d.timeline).slice(offset, offset + limit);
  const tools = new Map<string, { calls: number; errors: number; ms: number; timed: number }>();
  for (const ev of e.state.toolEvents) {
    const t = tools.get(ev.n) ?? { calls: 0, errors: 0, ms: 0, timed: 0 };
    t.calls++;
    if (ev.e) t.errors++;
    if (typeof ev.d === 'number') {
      t.ms += ev.d;
      t.timed++;
    }
    tools.set(ev.n, t);
  }
  const toolStats: ToolStat[] = [...tools].map(([name, t]) => ({ name, calls: t.calls, errors: t.errors, avgMs: t.timed ? Math.round(t.ms / t.timed) : undefined })).sort((a, b) => b.calls - a.calls);
  return {
    summary,
    children,
    timeline,
    timelineTotal: d.timeline.length,
    ...(matched ? { timelineMatched: matched.length } : {}),
    requests: timelineOnly ? [] : d.requests.map((r) => ({ requestId: r.id, ts: new Date(r.t).toISOString(), model: r.m, usage: r.u, cost: costOf(r.m, r.u) })),
    toolStats: timelineOnly ? [] : toolStats,
  };
}

type TL = SessionDetail['timeline'];
/** Timeline filters used by the session view (`?filter=`). Paging (offset/limit) applies to the filtered list.
 *  A tool_call and its tool_result are kept together so the UI can fold them into one row. Unknown names match nothing. */
export const TIMELINE_FILTERS = ['chat', 'tools', 'reasoning', 'subagents', 'errors'] as const;
export function filterTimeline(tl: TL, filter: string): TL {
  switch (filter) {
    case 'chat':
      return tl.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    case 'tools':
      return tl.filter((e) => e.kind === 'tool_call' || e.kind === 'tool_result');
    case 'reasoning':
      return tl.filter((e) => e.kind === 'reasoning');
    case 'subagents': {
      const ids = new Set<string>();
      for (const e of tl) if (e.tool?.childSessionId && e.tool.id) ids.add(e.tool.id);
      return tl.filter((e) => e.kind === 'subagent_spawn' || e.kind === 'subagent_done' || !!e.tool?.childSessionId || (!!e.tool?.id && ids.has(e.tool.id)));
    }
    case 'errors': {
      const bad = new Set<string>();
      for (const e of tl) if (e.tool?.isError && e.tool.id) bad.add(e.tool.id);
      return tl.filter((e) => e.kind === 'error' || !!e.tool?.isError || (e.kind === 'tool_call' && !!e.tool?.id && bad.has(e.tool.id)));
    }
    default:
      return [];
  }
}

export async function sessionContext(ix: Indexer, harness: Harness, id: string): Promise<ContextComposition[] | undefined> {
  const e = ix.findEntry(harness, id);
  if (!e) return undefined;
  return (await parsed(ix, e)).contexts;
}

function localKey(t: number, kind: 'hour' | 'day'): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return kind === 'day' ? day : `${day}T${p(d.getHours())}:00`;
}

export function usage(ix: Indexer, range: string, groupBy: string, harnessFilter?: string | null): UsagePoint[] {
  const since = Date.now() - rangeToMs(range, '7d');
  const groups = new Map<string, { usage: ReturnType<typeof emptyUsage>; acc: CostAcc; requests: number }>();
  const sums = ix.summaries();
  const byKey = new Map(sums.map((s) => [`${s.harness}:${s.id}`, s]));
  for (const e of ix.states()) {
    if (harnessFilter && e.harness !== harnessFilter) continue;
    for (const r of e.state.requests) {
      if (r.t < since) continue;
      let key: string;
      switch (groupBy) {
        case 'hour':
          key = localKey(r.t, 'hour');
          break;
        case 'model':
          key = r.m ?? '(unknown model)';
          break;
        case 'harness':
          key = e.harness;
          break;
        case 'project':
          key = e.state.cwd ?? '(unknown)';
          break;
        case 'session': {
          const s = byKey.get(`${e.harness}:${e.state.id}`);
          key = `${e.harness}:${e.state.id}`;
          if (s?.parentId) key = `${e.harness}:${s.parentId}`;
          break;
        }
        case 'day':
        default:
          key = localKey(r.t, 'day');
      }
      const g = groups.get(key) ?? { usage: emptyUsage(), acc: new CostAcc(), requests: 0 };
      addUsage(g.usage, r.u);
      g.acc.add(r.m, r.u);
      g.requests++;
      groups.set(key, g);
    }
  }
  const out = [...groups].map(([key, g]) => ({ key, usage: g.usage, cost: g.acc.result(), requests: g.requests }));
  if (groupBy === 'hour' || groupBy === 'day' || !groupBy) out.sort((a, b) => a.key.localeCompare(b.key));
  else out.sort((a, b) => b.usage.total - a.usage.total);
  return out;
}

export function tools(ix: Indexer, range: string, harnessFilter?: string | null): ToolsResponse {
  const since = Date.now() - rangeToMs(range, '7d');
  const stats = new Map<string, { harness: Harness; calls: number; errors: number; ms: number; timed: number }>();
  const recent: ToolsResponse['recent'] = [];
  for (const e of ix.states()) {
    if (harnessFilter && e.harness !== harnessFilter) continue;
    for (const ev of e.state.toolEvents) {
      if (ev.t < since) continue;
      const k = `${e.harness}|${ev.n}`;
      const s = stats.get(k) ?? { harness: e.harness, calls: 0, errors: 0, ms: 0, timed: 0 };
      s.calls++;
      if (ev.e) s.errors++;
      if (typeof ev.d === 'number') {
        s.ms += ev.d;
        s.timed++;
      }
      stats.set(k, s);
    }
    for (const r of e.state.recentTools)
      if (r.t >= since)
        recent.push({ ts: new Date(r.t).toISOString(), harness: e.harness, sessionId: e.state.id, name: r.n, target: r.target, isError: r.e ? true : undefined, durationMs: r.d });
  }
  recent.sort((a, b) => b.ts.localeCompare(a.ts));
  return {
    stats: [...stats].map(([k, s]) => ({ name: k.split('|')[1], harness: s.harness, calls: s.calls, errors: s.errors, avgMs: s.timed ? Math.round(s.ms / s.timed) : undefined })).sort((a, b) => b.calls - a.calls),
    recent: recent.slice(0, 200),
  };
}

export function flow(ix: Indexer, range: string, sessionKey?: string | null): FlowGraph {
  const since = Date.now() - rangeToMs(range, '24h');
  const sums = ix.summaries();
  const byKey = new Map(sums.map((s) => [`${s.harness}:${s.id}`, s]));
  let chosen: Set<string>;
  if (sessionKey) {
    // accept "harness:id" or a bare id
    const root = byKey.get(sessionKey) ?? sums.find((s) => s.id === sessionKey);
    chosen = new Set();
    if (root) {
      const add = (s: SessionSummary) => {
        const k = `${s.harness}:${s.id}`;
        if (chosen.has(k)) return;
        chosen.add(k);
        for (const c of sums) if (c.harness === s.harness && c.parentId === s.id) add(c);
      };
      add(root);
    }
  } else {
    chosen = new Set(sums.filter((s) => Date.parse(s.lastActivityAt) >= since).map((s) => `${s.harness}:${s.id}`));
  }
  const nodes = new Map<string, FlowGraph['nodes'][number]>();
  const edges = new Map<string, FlowGraph['edges'][number]>();
  const edge = (from: string, to: string, kind: FlowGraph['edges'][number]['kind'], tokens?: number, count?: number) => {
    const k = `${from}>${to}>${kind}`;
    const e = edges.get(k) ?? { from, to, kind };
    if (tokens !== undefined) e.tokens = (e.tokens ?? 0) + tokens;
    if (count !== undefined) e.count = (e.count ?? 0) + count;
    edges.set(k, e);
  };
  nodes.set('user', { id: 'user', kind: 'user', label: 'User' });
  const toolTotals = new Map<string, number>();
  const sessionTools = new Map<string, Map<string, number>>();
  for (const e of ix.states()) {
    const key = `${e.harness}:${e.state.id}`;
    if (!chosen.has(key)) continue;
    const s = byKey.get(key);
    if (!s) continue;
    const nid = `session:${key}`;
    nodes.set(nid, { id: nid, kind: s.parentId ? 'subagent' : 'session', label: s.title ?? s.agentNickname ?? s.id.slice(0, 8), harness: s.harness });
    if (s.userPrompts) edge('user', nid, 'prompt', undefined, s.userPrompts);
    if (s.parentId) {
      const pk = `session:${s.harness}:${s.parentId}`;
      edge(pk, nid, 'spawn', s.usage.total, 1);
    }
    const perModel = new Map<string, { inT: number; outT: number; n: number }>();
    for (const r of e.state.requests) {
      if (!sessionKey && r.t < since) continue;
      const m = r.m ?? '(unknown model)';
      const x = perModel.get(m) ?? { inT: 0, outT: 0, n: 0 };
      x.inT += promptTokens(r.u);
      x.outT += r.u.output;
      x.n++;
      perModel.set(m, x);
    }
    for (const [m, x] of perModel) {
      const mid = `model:${m}`;
      nodes.set(mid, { id: mid, kind: 'model', label: m, harness: e.harness });
      edge(nid, mid, 'tokens_in', x.inT, x.n);
      edge(mid, nid, 'tokens_out', x.outT, x.n);
    }
    const tc = new Map<string, number>();
    for (const ev of e.state.toolEvents) {
      if (!sessionKey && ev.t < since) continue;
      tc.set(ev.n, (tc.get(ev.n) ?? 0) + 1);
      toolTotals.set(ev.n, (toolTotals.get(ev.n) ?? 0) + 1);
    }
    sessionTools.set(nid, tc);
    if (s.thalirisTaskId) {
      const tid = `task:${s.thalirisTaskId}`;
      const task = ix.thaliris?.tasks.get(s.thalirisTaskId);
      nodes.set(tid, { id: tid, kind: 'thaliris_task', label: (typeof task?.state?.goal === 'string' ? task.state.goal.slice(0, 60) : '') || s.thalirisTaskId.slice(0, 8) });
      edge(tid, nid, 'handoff', undefined, 1);
    }
  }
  // Keep the graph readable: top 15 tools individually, the rest folded into "other tools".
  const top = new Set([...toolTotals].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([n]) => n));
  for (const [nid, tc] of sessionTools) {
    for (const [n, c] of tc) {
      const name = top.has(n) ? n : 'other tools';
      const tid = `tool:${name}`;
      nodes.set(tid, { id: tid, kind: 'tool', label: name });
      edge(nid, tid, 'tool_io', undefined, c);
    }
  }
  // Drop spawn edges whose parent is outside the chosen set.
  for (const [k, e] of edges) if (!nodes.has(e.from) || !nodes.has(e.to)) edges.delete(k);
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}
