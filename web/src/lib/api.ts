// Thin API client. Types come from the shared contract; never fork them here.
import { QueryClient, skipToken, useQuery } from '@tanstack/react-query';
import type {
  BackendPluginInfo,
  ContextComposition,
  FlowGraph,
  Harness,
  Health,
  IdentityAmendInput,
  IdentityAmendResult,
  IdentityCatalog,
  IdentityDetail,
  IdentityDraft,
  IdentityDraftInput,
  IdentityModelOptions,
  NavCounts,
  Overview,
  QuotaResponse,
  RunInfo,
  RunOptions,
  RunRequest,
  SessionDetail,
  SessionFacets,
  SessionRow,
  SessionSummary,
  SessionTreePage,
  ThalirisTaskDetail,
  ThalirisTaskSummary,
  TimelineEvent,
  ToolsResponse,
  UsagePoint,
  WorkbenchAttention,
  WorkbenchCircuitDetail,
  WorkbenchCommandInput,
  WorkbenchCommandResult,
  WorkbenchHandoffArchive,
  WorkbenchMention,
  WorkbenchTurnInput,
  WorkbenchTurnResult,
  WorkbenchUpload,
} from '../../../shared/api.ts';
import { fallbackHosts } from './control-types.ts';
import { diagnosticText } from './diagnostics.ts';
import type {
  ColdSummary, ConfigCenterData, ConfigPatches, ConfigReceipt, ProbeResult, PromptKey,
  RelayDesktopResult, RelayHistory, RelaySendInput, RelaySendResult, RulesReceipt, WishReleaseResult, WishTarget,
  Workbench as WorkbenchData, WorkbenchBinding as WorkbenchBindingData,
} from './control-types.ts';

export type * from '../../../shared/api.ts';
export type * from './control-types.ts';
export type { WorkbenchAttention } from '../../../shared/api.ts';
export type WorkbenchBinding = WorkbenchBindingData & {
  runError?: string | null;
  runErrorAt?: string | null;
  loop: WorkbenchBindingData['loop'] & { circuit_detail?: WorkbenchCircuitDetail | null };
};
export type Workbench = Omit<WorkbenchData, 'bindings' | 'attention'> & {
  bindings: WorkbenchBinding[];
  attention: WorkbenchAttention[];
};
export { fallbackHosts };

export class ApiError extends Error {
  readonly status: number;
  readonly detail?: string;
  readonly code?: string;
  readonly ts?: string;
  constructor(status: number, message: string, detail?: string, code?: string, ts?: string) {
    super(message);
    this.status = status;
    this.detail = detail;
    this.code = code;
    this.ts = ts;
  }
}

export function errorDiagnostic(error: unknown) {
  if (error instanceof ApiError) return {
    reason: diagnosticText(error.message),
    detail: diagnosticText(error.detail),
    code: diagnosticText(error.code) ?? 'HTTP ' + error.status,
    ts: error.ts,
  };
  return {
    reason: diagnosticText(error instanceof Error ? error.message : error),
    code: error instanceof Error ? diagnosticText(error.name) : undefined,
  };
}

/** The server injects a per-process token into index.html; the Vite dev server gets it from env. */
export function token(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="observatory-token"]');
  return meta?.content || (import.meta.env.VITE_OBSERVATORY_TOKEN as string | undefined) || '';
}

async function handle<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    let detail: string | undefined;
    let code: string | undefined;
    let ts = r.headers.get('Date') ?? undefined;
    try {
      const b = await r.json();
      const failure = b?.error && typeof b.error === 'object' ? b.error : b;
      msg = diagnosticText(b?.error) ?? diagnosticText(failure?.message) ?? diagnosticText(failure?.reason) ?? msg;
      detail = diagnosticText(failure?.detail) ?? diagnosticText(b?.reason);
      code = diagnosticText(failure?.code) ?? diagnosticText(b?.code);
      ts = diagnosticText(failure?.ts) ?? diagnosticText(b?.ts) ?? ts;
    } catch {
      /* not json */
    }
    throw new ApiError(r.status, msg, detail, code, ts);
  }
  return r.json() as Promise<T>;
}

export async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  if (/^\/api\/(?:config|wish)(?:[/?]|$)/.test(path)) return authGet<T>(path, signal);
  return handle<T>(await fetch(path, { signal, headers: { Accept: 'application/json' } }));
}

export async function authGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  return handle<T>(await fetch(path, { signal, headers: { Accept: 'application/json', 'X-Observatory-Token': token() } }));
}

async function write<T>(method: 'POST' | 'PUT', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return handle<T>(
    await fetch(path, {
      method, signal,
      headers: { 'Content-Type': 'application/json', 'X-Observatory-Token': token(), Accept: 'application/json' },
      body: JSON.stringify(body ?? {}),
    }),
  );
}

export const post = <T>(path: string, body?: unknown, signal?: AbortSignal) => write<T>('POST', path, body, signal);
export const put = <T>(path: string, body: unknown) => write<T>('PUT', path, body);
export const restartSystem = (signal: AbortSignal) =>
  post<{ restarting: true }>('/api/system/restart', { confirm: true }, signal);

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: false,
      retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
    },
  },
});

const qs = (o: Record<string, string | number | undefined | null | false>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '' && v !== false) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

// ------------------------------------------------------------------ hooks

export const useOverview = (range = '24h') =>
  useQuery({ queryKey: ['overview', range], queryFn: ({ signal }) => get<Overview>(`/api/overview${qs({ range })}`, signal), refetchInterval: 30_000 });

export const useNavCounts = () =>
  useQuery({ queryKey: ['counts'], queryFn: ({ signal }) => get<NavCounts>('/api/counts', signal), refetchInterval: 30_000 });

export const useHealth = () => useQuery({ queryKey: ['health'], queryFn: ({ signal }) => get<Health>('/api/health', signal), refetchInterval: 30_000 });

/** No view fetches the whole session list (~1 MB on a busy machine). Lists use bounded server-side queries:
 *  the session tree (a page of roots, children only when expanded), lean search rows, facets, filtered slices. */

export interface TreeParams {
  harness?: string;
  status?: string;
  project?: string;
  task?: string;
  q?: string;
  since?: string;
  sort?: string;
  limit: number;
  /** comma-separated keys or '*' */
  expand?: string;
  auto?: boolean;
}

/** GET /api/sessions/tree: one page of root rows, aggregates computed on the server. */
export const useSessionTree = (p: TreeParams) =>
  useQuery({
    queryKey: ['sessions', 'tree', p],
    queryFn: ({ signal }) => get<SessionTreePage>(`/api/sessions/tree${qs({ ...p, auto: p.auto ? 1 : undefined })}`, signal),
    staleTime: 20_000,
    placeholderData: (prev) => prev,
  });

/** Filter / launch-form choices. Not refreshed by live session events (they change rarely). */
export const useSessionFacets = () =>
  useQuery({ queryKey: ['facets'], queryFn: ({ signal }) => get<SessionFacets>('/api/sessions/facets', signal), staleTime: 300_000 });

/** Lean rows for the command palette: running/idle sessions when the query is empty, else a server-side search. */
export const useSessionSearch = (q: string) =>
  useQuery({
    queryKey: ['sessions', 'search', q],
    queryFn: ({ signal }) => get<SessionRow[]>(`/api/sessions${qs(q ? { q, limit: 40, fields: 'lean' } : { status: 'active', limit: 60, fields: 'lean' })}`, signal),
    staleTime: 20_000,
    placeholderData: (prev) => prev,
  });

/** A filtered slice of /api/sessions (server-side filters, bounded). Shares the ['sessions'] key prefix; live events
 *  refetch it only when the event concerns it (see store.ts). */
export const useSessionsWhere = <T = SessionSummary>(where: Record<string, string | undefined>, enabled = true, limit = 1000) =>
  useQuery({
    queryKey: ['sessions', 'where', where],
    queryFn: ({ signal }) => get<T[]>(`/api/sessions${qs({ limit, ...where })}`, signal),
    staleTime: 20_000,
    enabled,
  });

export const sessionKey = (h: Harness, id: string) => ['session', h, id] as const;

export const TIMELINE_PAGE = 600;

export const isNotFound = (e: unknown) => e instanceof ApiError && e.status === 404;

/** A session that is not indexed yet (fresh run, index still building) answers 404: keep polling quietly. */
export const useSessionDetail = (h: Harness, id: string) =>
  useQuery({
    queryKey: [...sessionKey(h, id), 'head'],
    queryFn: ({ signal }) => get<SessionDetail>(`/api/sessions/${h}/${encodeURIComponent(id)}${qs({ offset: 0, limit: TIMELINE_PAGE })}`, signal),
    refetchInterval: (q) => (isNotFound(q.state.error) ? 4000 : false),
  });

/** Timeline filters evaluated server-side (`?filter=`), so a filtered view never downloads the whole transcript. */
export type TimelineFilter = 'all' | 'chat' | 'tools' | 'reasoning' | 'subagents' | 'errors';

export const fetchTimelinePage = (h: Harness, id: string, page: number, filter: TimelineFilter = 'all', signal?: AbortSignal) =>
  get<SessionDetail>(`/api/sessions/${h}/${encodeURIComponent(id)}${qs({ offset: page * TIMELINE_PAGE, limit: TIMELINE_PAGE, filter: filter === 'all' ? undefined : filter, timelineOnly: 1 })}`, signal);

export const useSessionContext = (h: Harness, id: string, enabled = true) =>
  useQuery({
    queryKey: [...sessionKey(h, id), 'context'],
    queryFn: ({ signal }) => get<ContextComposition[]>(`/api/sessions/${h}/${encodeURIComponent(id)}/context`, signal),
    enabled,
  });

export const useUsage = (range: string, groupBy: string, harness?: Harness) =>
  useQuery({
    queryKey: ['usage', range, groupBy, harness ?? 'all'],
    queryFn: ({ signal }) => get<UsagePoint[]>(`/api/usage${qs({ range, groupBy, harness })}`, signal),
    placeholderData: (prev) => prev,
  });

export const useQuota = (range = '7d') =>
  useQuery({ queryKey: ['quota', range], queryFn: ({ signal }) => get<QuotaResponse>(`/api/quota${qs({ range })}`, signal), refetchInterval: 60_000, placeholderData: (p) => p });

export const useFlow = (range: string, session?: string) =>
  useQuery({ queryKey: ['flow', range, session ?? ''], queryFn: ({ signal }) => get<FlowGraph>(`/api/flow${qs({ range, session })}`, signal), placeholderData: (p) => p });

export const useTools = (range: string, harness?: Harness) =>
  useQuery({ queryKey: ['tools', range, harness ?? 'all'], queryFn: ({ signal }) => get<ToolsResponse>(`/api/tools${qs({ range, harness })}`, signal), placeholderData: (p) => p });

export const useTasks = () => useQuery({ queryKey: ['thaliris', 'list'], queryFn: ({ signal }) => get<ThalirisTaskSummary[]>('/api/thaliris/tasks', signal) });

export const useIdentities = () => useQuery({
  queryKey: ['identities', 'list'], queryFn: ({ signal }) => get<IdentityCatalog>('/api/identities', signal),
});
const identityDetailKey = (workspace: string) => ['identities', 'detail', workspace] as const;
export const useIdentityDetail = (workspace: string) => useQuery({
  queryKey: identityDetailKey(workspace),
  queryFn: workspace ? ({ signal }) => get<IdentityDetail>(`/api/identities/detail${qs({ workspace })}`, signal) : skipToken,
});
export const useIdentityModels = () => useQuery({
  queryKey: ['identities', 'models'], queryFn: ({ signal }) => get<IdentityModelOptions>('/api/identities/models', signal),
});
export const draftIdentity = (input: IdentityDraftInput) => post<IdentityDraft>('/api/identities/draft', input);
export async function amendIdentity(input: IdentityAmendInput) {
  const result = await post<IdentityAmendResult>('/api/identities/amend', input);
  queryClient.setQueryData(identityDetailKey(input.workspace), result);
  queryClient.setQueryData(identityDetailKey(result.workspace), result);
  void queryClient.invalidateQueries({ queryKey: ['identities'] });
  return result;
}

export const useTask = (id: string) =>
  useQuery({ queryKey: ['thaliris', 'task', id], queryFn: ({ signal }) => get<ThalirisTaskDetail>(`/api/thaliris/tasks/${encodeURIComponent(id)}`, signal) });

export const useRuns = () => useQuery({ queryKey: ['runs'], queryFn: ({ signal }) => get<RunInfo[]>('/api/runs', signal) });

export const useRun = (id: string) => useQuery({ queryKey: ['runs', id], queryFn: ({ signal }) => get<RunInfo>(`/api/runs/${encodeURIComponent(id)}`, signal) });

export const useRunOptions = () =>
  useQuery({ queryKey: ['runs', 'options'], queryFn: ({ signal }) => get<RunOptions>('/api/runs/options', signal), staleTime: 300_000, retry: false });

export const startRun = (req: RunRequest) => post<RunInfo>('/api/runs', req);
export const stopRun = (id: string) => post<RunInfo>(`/api/runs/${encodeURIComponent(id)}/stop`);

const workbenchKey = ['workbench'] as const;
export const configKey = ['configCenter'] as const;
const historyKey = (target: WishTarget | null) => ['relayHistory', target?.workspace, target?.session] as const;

export const useWorkbench = () => useQuery({
  queryKey: workbenchKey, queryFn: ({ signal }) => authGet<Workbench>('/api/wish/workbench', signal), refetchInterval: 15_000,
});
export const useHandoffArchive = (archiveId: string | null | undefined) => useQuery({
  queryKey: ['handoffArchive', archiveId],
  queryFn: archiveId ? ({ signal }) => authGet<WorkbenchHandoffArchive>(`/api/wish/handoffs/${encodeURIComponent(archiveId)}`, signal) : skipToken,
  retry: false,
});
export const usePlugins = () => useQuery({
  queryKey: ['plugins'], queryFn: ({ signal }) => get<{ plugins: BackendPluginInfo[] }>('/api/plugins', signal),
  select: data => data.plugins,
});
export async function uploadWorkbenchFile(file: File, signal?: AbortSignal) {
  const body = new FormData();
  body.append('file', file);
  return handle<WorkbenchUpload>(await fetch('/api/workbench/uploads', {
    method: 'POST', signal, body, headers: { Accept: 'application/json', 'X-Observatory-Token': token() },
  }));
}
export async function fetchWorkbenchMentions(workspace: string, q: string, signal?: AbortSignal) {
  const result = await get<{ mentions: WorkbenchMention[] }>(`/api/workbench/mentions${qs({ workspace, q })}`, signal);
  return result.mentions;
}
export async function sendWorkbenchTurn(input: WorkbenchTurnInput) {
  try {
    return await post<WorkbenchTurnResult>('/api/workbench/turn', input);
  } finally {
    await refresh(workbenchKey);
    void refresh(['relayHistory'], ['runs']);
  }
}
export async function runWorkbenchCommand(input: WorkbenchCommandInput) {
  try {
    return await post<WorkbenchCommandResult>('/api/workbench/command', input);
  } finally {
    await refresh(workbenchKey);
  }
}
export const useConfigCenter = () => useQuery({
  queryKey: configKey, queryFn: ({ signal }) => authGet<ConfigCenterData>('/api/config', signal),
});
export const useRelayHistory = (target: WishTarget | null) => useQuery({
  queryKey: historyKey(target), enabled: !!target,
  queryFn: target ? ({ signal }) => authGet<RelayHistory>(`/api/wish/relay/history${qs({ ...target })}`, signal) : skipToken,
  refetchInterval: 10_000,
});
export const summarizeWish = (target: WishTarget, signal?: AbortSignal) => post<ColdSummary>('/api/wish/summary', target, signal);
export const useColdSummary = (target: WishTarget | null, statusKey: string) => useQuery({
  queryKey: ['coldSummary', target?.workspace, target?.session, statusKey], enabled: !!target,
  queryFn: target ? ({ signal }) => summarizeWish(target, signal) : skipToken,
  // Re-selecting an earlier target/status must consult the server's content-aware cache.
  staleTime: 0, retry: false, refetchOnReconnect: false,
});
export const useWishLoop = () => useQuery({
  queryKey: ['wishLoop'], queryFn: ({ signal }) => authGet<{ loop_enabled: boolean }>('/api/wish/loop', signal),
});

// Filters and offsets apply server-side. The first row supplies timelineMatched, even on very long sessions.
async function latestTimeline(harness: Harness, id: string, filter: 'chat' | 'tools', signal: AbortSignal) {
  const page = (offset: number, limit: number) => get<SessionDetail>(
    `/api/sessions/${harness}/${encodeURIComponent(id)}${qs({ filter, offset, limit, timelineOnly: 1 })}`, signal);
  const head = await page(0, 1);
  let end = head.timelineMatched ?? 0;
  const events: TimelineEvent[] = [];
  const count = filter === 'chat' ? 3 : 12;
  let pageSize = filter === 'chat' ? 16 : count;
  while (end > 0) {
    const start = Math.max(0, end - pageSize);
    const batch = end === 1 ? head : await page(start, end - start);
    const matches = filter === 'chat' ? batch.timeline.filter((event, index) => event.text?.trim() &&
      (event.kind === 'assistant' || event.kind === 'user' && !events.length && end === head.timelineMatched && index >= batch.timeline.length - 12)) : batch.timeline;
    events.unshift(...matches);
    end = start;
    pageSize = Math.min(pageSize * 2, 128);
    if (filter === 'chat' && events.filter(event => event.kind === 'assistant' && event.text?.trim()).length < count) continue;
    break;
  }
  return events;
}

export const useWorkbenchTimeline = (harness: Harness, id: string, enabled = true, live = false) => useQuery({
  queryKey: [...sessionKey(harness, id), 'workbenchTimeline'], enabled: enabled && !!id,
  queryFn: async ({ signal }) => {
    const [chat, tools] = await Promise.all([
      latestTimeline(harness, id, 'chat', signal), latestTimeline(harness, id, 'tools', signal),
    ]);
    const messages = chat.filter(event => event.kind === 'assistant' && event.text?.trim()).slice(-3);
    const visible = new Set(messages);
    return { messages, chat: chat.filter(event => event.kind === 'user' || visible.has(event)), tools: tools.slice(-12) };
  },
  refetchInterval: q => live || isNotFound(q.state.error) ? 4_000 : false,
});

async function refresh(...keys: (readonly unknown[])[]) {
  await Promise.all(keys.map(queryKey => queryClient.invalidateQueries({ queryKey })));
}

export async function saveConfigSection<K extends keyof ConfigPatches>(section: K, patch: ConfigPatches[K]) {
  if (section === 'wakeRelay' && 'fallback_order' in patch && patch.fallback_order?.some(host => !fallbackHosts.includes(host))) {
    throw new Error('备用接力顺序包含不支持的宿主');
  }
  const result = await put<ConfigReceipt & { section: K }>(`/api/config/section/${section}`, patch);
  await refresh(configKey, workbenchKey, ['wishLoop']);
  return result;
}

export const probeProvider = (patch: ConfigPatches['provider'] = {}) =>
  post<ProbeResult & { model: string }>('/api/config/probe-provider', patch);
export const probeSidecar = () => authGet<ProbeResult & { url: string }>('/api/config/probe-sidecar');
export async function resetPrompt(key: PromptKey | 'all') {
  const result = await post<ConfigReceipt>('/api/config/prompts/reset', { key });
  await refresh(configKey);
  return result;
}
export async function syncWishRules() {
  const result = await post<RulesReceipt>('/api/config/prompts/sync-rules');
  await refresh(configKey);
  return result;
}
export async function sendRelay(input: RelaySendInput) {
  try {
    return await post<RelaySendResult>('/api/wish/relay/send', input);
  } finally {
    // A failed/unknown delivery also writes a terminal transcript entry.
    await refresh(historyKey(input), workbenchKey);
  }
}
export async function unlockRetryRelay(target: WishTarget & { eventId: string }) {
  try {
    return await post<{ status: 'accepted' | 'completed' | 'unlocked'; cleared?: boolean }>('/api/wish/relay/unlock-retry', target);
  } finally {
    await refresh(workbenchKey, historyKey(target));
  }
}
export async function openRelayDesktop(target: WishTarget) {
  const result = await post<RelayDesktopResult>('/api/wish/relay/open-desktop', target);
  await refresh(workbenchKey, historyKey(target));
  return result;
}
export async function releaseWish(target: WishTarget) {
  const result = await post<WishReleaseResult>('/api/wish/release', target);
  await refresh(workbenchKey);
  return result;
}
export async function setWishLoop(loop_enabled: boolean) {
  const result = await post<{ loop_enabled: boolean }>('/api/wish/loop', { loop_enabled });
  await refresh(workbenchKey, configKey, ['wishLoop']);
  return result;
}
export async function resetWishCircuit(target: WishTarget) {
  const result = await post<{ circuit_open: false }>('/api/wish/loop/reset', { ...target, confirm: true });
  await refresh(workbenchKey);
  return result;
}
