// Thin API client. Types come from the shared contract; never fork them here.
import { QueryClient, useQuery } from '@tanstack/react-query';
import type {
  ContextComposition,
  FlowGraph,
  Harness,
  Health,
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
  ToolsResponse,
  UsagePoint,
} from '../../../shared/api.ts';

export type * from '../../../shared/api.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The server injects a per-process token into index.html; the Vite dev server gets it from env. */
export function token(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="observatory-token"]');
  return meta?.content || (import.meta.env.VITE_OBSERVATORY_TOKEN as string | undefined) || '';
}

async function handle<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      const b = await r.json();
      if (b?.error) msg = String(b.error);
    } catch {
      /* not json */
    }
    throw new ApiError(r.status, msg);
  }
  return r.json() as Promise<T>;
}

export async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  return handle<T>(await fetch(path, { signal, headers: { Accept: 'application/json' } }));
}

export async function post<T>(path: string, body?: unknown): Promise<T> {
  return handle<T>(
    await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Observatory-Token': token(), Accept: 'application/json' },
      body: JSON.stringify(body ?? {}),
    }),
  );
}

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

export const useTask = (id: string) =>
  useQuery({ queryKey: ['thaliris', 'task', id], queryFn: ({ signal }) => get<ThalirisTaskDetail>(`/api/thaliris/tasks/${encodeURIComponent(id)}`, signal) });

export const useRuns = () => useQuery({ queryKey: ['runs'], queryFn: ({ signal }) => get<RunInfo[]>('/api/runs', signal) });

export const useRun = (id: string) => useQuery({ queryKey: ['runs', id], queryFn: ({ signal }) => get<RunInfo>(`/api/runs/${encodeURIComponent(id)}`, signal) });

export const useRunOptions = () =>
  useQuery({ queryKey: ['runs', 'options'], queryFn: ({ signal }) => get<RunOptions>('/api/runs/options', signal), staleTime: 300_000, retry: false });

export const startRun = (req: RunRequest) => post<RunInfo>('/api/runs', req);
export const stopRun = (id: string) => post<RunInfo>(`/api/runs/${encodeURIComponent(id)}/stop`);
