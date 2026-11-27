import type {
  ContextComposition,
  Cost,
  SessionFacets,
  SessionRef,
  SessionRow,
  SessionTreePage,
  SessionTreeRow,
  ThalirisTaskActivity,
  FlowGraph,
  Harness,
  HarnessTotals,
  NavCounts,
  Overview,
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
import { readAntigravityTimeline } from '../collectors/antigravity.ts';
import { antigravityQuota, claudeBlockEstimate, claudeStatuslineQuota, codexQuota, codexQuotaHistory } from '../collectors/quota.ts';
import { summarizeTask, taskDetail } from '../collectors/thaliris.ts';
import { CostAcc, costOf } from '../model/pricing.ts';
import { addUsage, emptyUsage, promptTokens } from '../model/usage.ts';
import { rangeToMs } from '../util/misc.ts';
import { latestAntigravitySession } from '../wish/antigravity-session.ts';
import type { CallMetadata, ClientKind } from '../wish/dispatcher.ts';
import { identifyWorkspace, matchingWorkspace } from '../wish/workspace.ts';

/** Resolve only clients whose own transcripts the Observatory indexes. */
export function latestDispatcherSession(ix: Pick<Indexer, 'states' | 'statusOf'>, workspace: string, kind: ClientKind,
  excluded: ReadonlySet<string>): Pick<CallMetadata, 'caller_session_id' | 'caller_cwd'> | undefined {
  if (kind === 'antigravity') return latestAntigravitySession(workspace, excluded);
  const harness = kind === 'claude-code' ? 'claude' : kind === 'codex-cli' || kind === 'codex-desktop' ? 'codex' : undefined;
  if (!harness) return;
  const identity = identifyWorkspace(workspace);
  const now = Date.now();
  const candidates = ix.states().filter((entry) => {
    const state = entry.state;
    if (entry.harness !== harness || state.kind !== 'session' || state.parentId || excluded.has(state.id) || !state.userPrompts ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(state.id) ||
        !state.cwd || !state.lastActivityAt || ix.statusOf(entry, now).status === 'ended') return false;
    if (kind === 'codex-cli') return state.source === 'cli' && state.originator !== 'Codex Desktop';
    if (kind === 'codex-desktop') return state.originator === 'Codex Desktop';
    return true;
  }).sort((a, b) => b.state.lastActivityAt! - a.state.lastActivityAt!);
  let result: { caller_session_id: string; caller_cwd: string } | undefined;
  let lastActivity: number | undefined;
  for (const { state } of candidates) {
    if (result && state.lastActivityAt !== lastActivity) break;
    let caller_cwd: string | undefined;
    try { caller_cwd = matchingWorkspace(identity, [state.cwd!]); } catch { continue; }
    if (!caller_cwd) continue;
    if (result) return;
    result = { caller_session_id: state.id, caller_cwd };
    lastActivity = state.lastActivityAt;
  }
  return result;
}

// ------------------------------------------------------------ detail cache (LRU of full parses)

interface Parsed {
  key: string;
  detail: { timeline: SessionDetail['timeline']; requests: ReqRec[]; contexts: ContextComposition[] };
}
const lru: Parsed[] = [];
const inflight = new Map<string, Promise<Parsed['detail']>>();

async function parsed(ix: Indexer, e: FileEntry): Promise<Parsed['detail']> {
  if (!e.path) return { timeline: [], requests: [], contexts: [] };
  const key = `${e.path}|${e.size}|${e.mtimeMs}|${e.antigravityFile?.identity ?? ''}|${e.antigravityFile?.anchors ?? ''}`;
  const hit = lru.find((p) => p.key === key);
  if (hit) return hit.detail;
  let p = inflight.get(key);
  if (!p) {
    p =
      e.harness === 'claude'
        ? parseClaudeDetail(e.path)
        : e.harness === 'antigravity' ? readAntigravityTimeline(e.path)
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
  const t = { claude: mk(), codex: mk(), antigravity: mk() };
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
  for (const k of ['claude', 'codex', 'antigravity'] as const) {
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
  windows.push(antigravityQuota(states.map(e => e.state)));
  const claudeReqs: ReqRec[] = [];
  const weekSince = Date.now() - 7 * 24 * 3600e3;
  for (const e of states) if (e.harness === 'claude') for (const r of e.state.requests) if (r.t >= weekSince) claudeReqs.push(r);
  windows.push(claudeBlockEstimate(claudeReqs.filter((r) => r.t >= Date.now() - 6 * 3600e3), ix.rt.config.claudeBlockBudget));
  // Claude's native 7d percentage only exists when statusline capture is enabled.
  // Keep a visible weekly token total even without that opt-in, instead of rendering
  // an empty card and making the monitor look broken.
  if (!cap.windows.some((w) => w.label === '7d')) {
    windows.push({
      harness: 'claude', label: '7d', windowMinutes: 10080,
      usedPercent: { value: null, provenance: 'unknown', note: 'Claude 套餐百分比需 statusline capture；以下显示转录累计 token' },
      observedAt: new Date().toISOString(), source: 'claude transcript weekly total',
      tokens: claudeReqs.reduce((n, r) => n + r.u.total, 0),
    });
  }
  const history = [...codexQuotaHistory(codexStates, since), ...cap.history].sort((a, b) => a.ts.localeCompare(b.ts));
  return { windows, history };
}

/** (added) Per task: sessions linked by thalirisTaskId (controller + handoff children) and what of them runs now. */
export function taskActivity(sums: SessionSummary[]): Map<string, ThalirisTaskActivity> {
  const m = new Map<string, ThalirisTaskActivity>();
  for (const s of sums) {
    if (!s.thalirisTaskId) continue;
    const a = m.get(s.thalirisTaskId) ?? noActivity();
    a.linkedSessions++;
    if (s.status === 'live') a.liveSessions++;
    if (s.status === 'idle') a.idleSessions++;
    if (!a.lastActivityAt || s.lastActivityAt > a.lastActivityAt) a.lastActivityAt = s.lastActivityAt;
    m.set(s.thalirisTaskId, a);
  }
  return m;
}

const noActivity = (): ThalirisTaskActivity => ({ linkedSessions: 0, liveSessions: 0, idleSessions: 0, provenance: 'linked sessions' });

export function thalirisSummaries(ix: Indexer): ThalirisTaskSummary[] {
  const th = ix.thaliris;
  if (!th) return [];
  const look = ix.lookup();
  const act = taskActivity(ix.summaries());
  const list = [...th.tasks.values()].map((t) => ({ ...summarizeTask(t, th, look), activity: act.get(t.id) ?? noActivity() }));
  const rank = (s: string) => (s === 'ACTIVE' ? 0 : s === 'DONE' ? 2 : 1);
  return list.sort((a, b) => rank(a.status) - rank(b.status) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

export function thalirisTask(ix: Indexer, id: string): ThalirisTaskDetail | undefined {
  const th = ix.thaliris;
  const t = th?.tasks.get(id);
  if (!th || !t) return undefined;
  return { ...taskDetail(t, th, ix.lookup()), activity: taskActivity(ix.summaries().filter((s) => s.thalirisTaskId === id)).get(id) ?? noActivity() };
}

// ------------------------------------------------------------ endpoints

/** GET /api/counts (added): navigation badges without the whole overview. */
export function navCounts(ix: Indexer, runs: { status: string }[]): NavCounts {
  let activeTasks = 0;
  for (const t of ix.thaliris?.tasks.values() ?? []) if (String(t.state?.status ?? '') === 'ACTIVE') activeTasks++;
  return {
    liveSessions: ix.summaries().filter((s) => s.status === 'live').length,
    activeTasks,
    runningRuns: runs.filter((r) => r.status === 'running' || r.status === 'starting').length,
    indexing: ix.progress,
  };
}

export function overview(ix: Indexer, range: string, runs: Overview['runs']): Overview {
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

export function listSessions(ix: Indexer, q: URLSearchParams): SessionSummary[] | SessionRow[] {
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
  if (status === 'active') list = list.filter((s) => s.status === 'live' || s.status === 'idle'); // (added)
  else if (status) list = list.filter((s) => s.status === status);
  if (parent) list = list.filter((s) => s.parentId === parent);
  if (topLevel === '1' || topLevel === 'true') list = list.filter((s) => !s.parentId);
  if (task) list = list.filter((s) => s.thalirisTaskId === task);
  const id = q.get('id'); // (added) exact session id
  if (id) list = list.filter((s) => s.id === id);
  if (since) {
    const t = /^\d+[hdm]$/.test(since) ? Date.now() - rangeToMs(since) : Date.parse(since);
    if (Number.isFinite(t)) list = list.filter((s) => Date.parse(s.lastActivityAt) >= t);
  }
  if (text)
    list = list.filter((s) =>
      [s.id, s.title, s.project, s.model, s.agentRole, s.agentNickname, s.thalirisTaskId].some((v) => v && v.toLowerCase().includes(text)),
    );
  const limit = Math.min(Math.max(Number(q.get('limit') ?? 200) || 200, 1), 5000);
  const page = list.slice(0, limit);
  return q.get('fields') === 'lean' ? page.map(leanRow) : page;
}

// ------------------------------------------------------------ (added) lean rows, session tree, facets

/** Codex titles are often the whole first prompt (KBs). List views show one ellipsized line, so lean rows and refs
 *  carry at most TITLE_MAX characters (search still matches the full title on the server). */
export const TITLE_MAX = 160;
const shortTitle = (t: string | undefined) => (t && t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t);

export function leanRow(s: SessionSummary): SessionRow {
  return {
    id: s.id,
    harness: s.harness,
    project: s.project,
    title: shortTitle(s.title),
    model: s.model,
    models: s.models,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    status: s.status,
    parentId: s.parentId,
    agentRole: s.agentRole,
    agentNickname: s.agentNickname,
    depth: s.depth,
    thalirisTaskId: s.thalirisTaskId,
    thalirisRole: s.thalirisRole,
    cost: s.cost,
    requests: s.requests,
    toolCalls: s.toolCalls,
    errors: s.errors,
    childCount: s.childCount,
    contextWindow: s.contextWindow,
    contextWindowProvenance: s.contextWindowProvenance,
    lastContextTokens: s.lastContextTokens,
    tokens: s.usage.total,
  };
}

export function sessionRef(s: SessionSummary): SessionRef {
  return { harness: s.harness, id: s.id, title: shortTitle(s.title), agentNickname: s.agentNickname, agentRole: s.agentRole, thalirisRole: s.thalirisRole, parentId: s.parentId };
}

/** Sum of per-session estimates. Unpriced parts are excluded and the note says so; when nothing is priced the
 *  result stays null/unknown (never 0). */
export function sumCosts(costs: Cost[]): Cost {
  let usd = 0;
  let known = 0;
  let unknown = 0;
  let partial = false;
  for (const c of costs) {
    if (c.usd === null) unknown++;
    else {
      usd += c.usd;
      known++;
      if (c.note?.startsWith('partial')) partial = true;
    }
  }
  if (!known) return unknown ? { usd: null, provenance: 'unknown', note: 'no priced session' } : { usd: 0, provenance: 'estimate', note: 'no sessions' };
  if (unknown || partial) return { usd, provenance: 'estimate', note: 'partial: unpriced sessions/requests excluded' };
  return { usd, provenance: 'estimate' };
}

const SINCE_MS: Record<string, number> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5 };
const keyOf = (s: { harness: string; id: string }) => `${s.harness}:${s.id}`;
const parentKey = (s: SessionSummary) => (s.parentId ? `${s.harness}:${s.parentId}` : undefined);

/** GET /api/sessions/tree (added). Filters: harness, status (live|idle|ended|active), project (exact cwd), thalirisTaskId
 *  (alias task), q (substring of id/title/project/model/role/nickname/task), since (24h|7d|30d|<n>h|ISO). sort:
 *  recent (own lastActivityAt) | tokens | cost (subtree). Paging is over root rows (offset, limit: default 100, max 500).
 *  expand: comma-separated row keys, or "*" for every row of the page; auto=1 also opens every ancestor of a match
 *  while filtering. Children of a row are only included when the row is open. */
export function sessionTree(ix: Indexer, q: URLSearchParams): SessionTreePage {
  const all = ix.summaries();
  const byKey = new Map(all.map((s) => [keyOf(s), s]));
  const kids = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const s of all) {
    const pk = parentKey(s);
    if (pk && byKey.has(pk)) {
      const l = kids.get(pk);
      if (l) l.push(s);
      else kids.set(pk, [s]);
    } else roots.push(s);
  }
  const subtree = new Map<string, SessionTreeRow['subtree']>();
  const sub = (s: SessionSummary, guard = 0): SessionTreeRow['subtree'] => {
    const k = keyOf(s);
    const hit = subtree.get(k);
    if (hit) return hit;
    let sessions = 1;
    let tokens = s.usage.total;
    const costs: Cost[] = [s.cost];
    if (guard < 64)
      for (const c of kids.get(k) ?? []) {
        const r = sub(c, guard + 1);
        sessions += r.sessions;
        tokens += r.tokens;
        costs.push(r.cost);
      }
    const out = { sessions, tokens, cost: sumCosts(costs) };
    subtree.set(k, out);
    return out;
  };

  const opt = (k: string) => {
    const v = q.get(k);
    return v && v !== 'all' ? v : undefined;
  };
  const h = opt('harness');
  const st = opt('status');
  const project = opt('project');
  const task = opt('thalirisTaskId') ?? opt('task');
  const text = q.get('q')?.trim().toLowerCase() || undefined;
  const sinceP = opt('since');
  let sinceT = 0;
  if (sinceP) {
    const t = SINCE_MS[sinceP] ? Date.now() - SINCE_MS[sinceP] : /^\d+[hdm]$/.test(sinceP) ? Date.now() - rangeToMs(sinceP) : Date.parse(sinceP);
    if (Number.isFinite(t)) sinceT = t;
  }
  const filtering = !!(h || st || project || task || text || sinceT);
  const match = (s: SessionSummary) =>
    (!h || s.harness === h) &&
    (!st || s.status === st || (st === 'active' && (s.status === 'live' || s.status === 'idle'))) &&
    (!project || s.project === project) &&
    (!task || s.thalirisTaskId === task) &&
    (!sinceT || Date.parse(s.lastActivityAt) >= sinceT) &&
    (!text || [s.id, s.title, s.project, s.model, s.agentRole, s.agentNickname, s.thalirisTaskId].some((v) => v?.toLowerCase().includes(text)));

  // matched rows, plus every ancestor of a match (shown dimmed)
  const matched = new Set<string>();
  const shown = new Set<string>();
  const ancestors = new Set<string>();
  const mCosts: Cost[] = [];
  let mTokens = 0;
  for (const s of all) {
    if (filtering && !match(s)) continue;
    const k = keyOf(s);
    matched.add(k);
    shown.add(k);
    mTokens += s.usage.total;
    mCosts.push(s.cost);
    let cur = s;
    for (let i = 0; i < 64; i++) {
      const pk = parentKey(cur);
      const p = pk ? byKey.get(pk) : undefined;
      if (!p || ancestors.has(pk!)) break;
      ancestors.add(pk!);
      shown.add(pk!);
      cur = p;
    }
  }

  const sort = q.get('sort') ?? 'recent';
  const sortFn = (a: SessionSummary, b: SessionSummary) =>
    sort === 'tokens'
      ? sub(b).tokens - sub(a).tokens
      : sort === 'cost'
        ? (sub(b).cost.usd ?? -1) - (sub(a).cost.usd ?? -1)
        : b.lastActivityAt.localeCompare(a.lastActivityAt);
  const visibleKids = (k: string) => (kids.get(k) ?? []).filter((c) => shown.has(keyOf(c)));
  const shownRoots = roots.filter((r) => shown.has(keyOf(r))).sort(sortFn);
  const offset = Math.max(0, Number(q.get('offset') ?? 0) || 0);
  const limit = Math.min(Math.max(Number(q.get('limit') ?? 100) || 100, 1), 500);
  const expandP = q.get('expand') ?? '';
  const expandAll = expandP === '*';
  const expand = new Set(expandAll ? [] : expandP.split(',').filter(Boolean));
  const auto = filtering && (q.get('auto') === '1' || q.get('auto') === 'true');
  const isOpen = (k: string) => expandAll || expand.has(k) || (auto && ancestors.has(k));

  const rows: SessionTreeRow[] = [];
  const seen = new Set<string>();
  const walk = (list: SessionSummary[], depth: number) => {
    for (const s of list) {
      const k = keyOf(s);
      if (seen.has(k)) continue;
      seen.add(k);
      const vk = visibleKids(k);
      const open = vk.length > 0 && isOpen(k);
      rows.push({ ...leanRow(s), key: k, treeDepth: depth, matched: matched.has(k), visibleChildren: vk.length, children: kids.get(k)?.length ?? 0, open, subtree: sub(s) });
      if (open && depth < 64) walk([...vk].sort(sortFn), depth + 1);
    }
  };
  walk(shownRoots.slice(offset, offset + limit), 0);
  return {
    rows,
    roots: shownRoots.length,
    offset,
    limit,
    total: all.length,
    matched: { sessions: matched.size, tokens: mTokens, cost: sumCosts(mCosts) },
    filtering,
  };
}

/** GET /api/sessions/facets (added): cwds of top-level sessions and models per harness, most recently used first. */
export function sessionFacets(ix: Indexer): SessionFacets {
  const projects: string[] = [];
  const seenP = new Set<string>();
  const models: SessionFacets['models'] = { claude: [], codex: [], antigravity: [] };
  const seenM = { claude: new Set<string>(), codex: new Set<string>(), antigravity: new Set<string>() };
  for (const s of ix.summaries()) {
    if (!s.parentId && s.project && !seenP.has(s.project)) {
      seenP.add(s.project);
      projects.push(s.project);
    }
    for (const m of s.models ?? (s.model ? [s.model] : []))
      if (!seenM[s.harness].has(m)) {
        seenM[s.harness].add(m);
        models[s.harness].push(m);
      }
  }
  return { projects: projects.slice(0, 300), models: {
    claude: models.claude.slice(0, 60), codex: models.codex.slice(0, 60), antigravity: models.antigravity.slice(0, 60),
  } };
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
  const out: UsagePoint[] = [...groups].map(([key, g]) => {
    const s = groupBy === 'session' ? byKey.get(key) : undefined;
    return { key, ...(s ? { session: sessionRef(s) } : {}), usage: g.usage, cost: g.acc.result(), requests: g.requests };
  });
  if (groupBy === 'hour' || groupBy === 'day' || !groupBy) out.sort((a, b) => a.key.localeCompare(b.key));
  else out.sort((a, b) => b.usage.total - a.usage.total);
  return out;
}

export function tools(ix: Indexer, range: string, harnessFilter?: string | null): ToolsResponse {
  const since = Date.now() - rangeToMs(range, '7d');
  const stats = new Map<string, { harness: Harness; calls: number; errors: number; ms: number; timed: number }>();
  const recent: ToolsResponse['recent'] = [];
  const byKey = new Map(ix.summaries().map((s) => [keyOf(s), s]));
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
  const top = recent.slice(0, 200);
  const sessions: Record<string, SessionRef> = {};
  for (const r of top) {
    const k = `${r.harness}:${r.sessionId}`;
    const s = byKey.get(k);
    if (s && !sessions[k]) sessions[k] = sessionRef(s);
  }
  return {
    stats: [...stats].map(([k, s]) => ({ name: k.split('|')[1], harness: s.harness, calls: s.calls, errors: s.errors, avgMs: s.timed ? Math.round(s.ms / s.timed) : undefined })).sort((a, b) => b.calls - a.calls),
    recent: top,
    sessions,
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
    nodes.set(nid, { id: nid, kind: s.parentId ? 'subagent' : 'session', label: shortTitle(s.title) ?? s.agentNickname ?? s.id.slice(0, 8), harness: s.harness, session: { ...sessionRef(s), title: undefined } });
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
