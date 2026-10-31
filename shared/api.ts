// Thaliris Observatory API contract. Imported by server (type-only) and web.
// Every numeric value that the harness did not report itself carries a Provenance.
// Additions relative to the original design are marked "(added)"; see docs/architecture.md.

export type Harness = 'claude' | 'codex';
export type Provenance = 'native' | 'estimate' | 'unknown';

export interface Num {
  value: number | null;
  provenance: Provenance;
  note?: string;
}

/** Normalized token usage. `input` is UNCACHED input; total = input + cacheRead + cacheWrite + output.
 *  `reasoning` is a subset of `output` (Claude thinking tokens / Codex reasoning_output_tokens). */
export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** (added) Subset of `cacheWrite` written to the 1-hour cache tier (Claude `cache_creation.ephemeral_1h_input_tokens`),
   *  billed at 2x input instead of the 5-minute 1.25x. Absent/0 = all of `cacheWrite` is the 5-minute tier (or unknown). */
  cacheWrite1h?: number;
  output: number;
  reasoning?: number;
  total: number;
}

/** usd === null means unknown (model not in price table). Never 0-for-unknown. */
export interface Cost {
  usd: number | null;
  provenance: Provenance;
  note?: string; // (added) e.g. "unpriced models: x"
}

export type SessionStatus = 'live' | 'idle' | 'ended' | 'unknown';

export interface SessionSummary {
  id: string; // Claude: sessionId (top level) or agentId (subagent); Codex: thread id
  harness: Harness;
  project: string; // cwd
  title?: string;
  model?: string;
  models?: string[]; // (added) all models seen
  startedAt: string;
  lastActivityAt: string;
  status: SessionStatus;
  statusSource?: string; // (added) e.g. 'claude sessions registry', 'file activity', 'open turn'
  liveDetail?: string;
  parentId?: string;
  agentRole?: string;
  agentNickname?: string;
  depth: number;
  thalirisTaskId?: string;
  thalirisRole?: string;
  thalirisHandoffId?: string; // (added)
  usage: Usage;
  cost: Cost; // estimate from vendored price table
  nativeCost?: { usd: number; provenance: 'native'; note?: string }; // (added) Claude cost-state totalCostUSD (periodic, cumulative)
  requests: number;
  toolCalls: number;
  errors: number;
  userPrompts?: number; // (added)
  childCount?: number; // (added)
  contextWindow?: number;
  contextWindowProvenance?: Provenance; // (added) Codex = native; Claude = estimate from price table
  lastContextTokens?: number;
  sourcePath?: string; // (added) transcript/rollout path on this machine
}

export interface TimelineEvent {
  id: string;
  ts: string;
  kind:
    | 'user'
    | 'assistant'
    | 'tool_call'
    | 'tool_result'
    | 'subagent_spawn'
    | 'subagent_done'
    | 'system'
    | 'compaction'
    | 'reasoning'
    | 'error';
  text?: string;
  tool?: {
    name: string;
    id: string;
    input?: unknown;
    output?: string;
    outputTruncated?: boolean; // (added) outputs are capped at 64 KiB per event
    isError?: boolean;
    durationMs?: number;
    childSessionId?: string;
  };
  requestId?: string;
  usage?: Usage;
  model?: string;
}

export type ContextSegmentKind =
  | 'system_and_tools'
  | 'user'
  | 'assistant'
  | 'tool_results'
  | 'attachments'
  | 'subagent_results'
  | 'compaction_summary'
  | 'other';

export interface ContextComposition {
  requestId: string;
  ts: string;
  model?: string;
  totalInputTokens: number; // input + cacheRead + cacheWrite (native)
  contextWindow?: number;
  segments: { kind: ContextSegmentKind; tokens: number; provenance: Provenance; items?: number }[];
  method?: string; // (added) description of the estimation heuristic
}

export interface RequestRecord {
  requestId: string;
  ts: string;
  model?: string;
  usage: Usage;
  cost: Cost;
}

export interface ToolStat {
  name: string;
  calls: number;
  errors: number;
  avgMs?: number;
  harness?: Harness; // (added) set in cross-session stats
}

/** GET /api/sessions/:h/:id?offset&limit[&filter][&timelineOnly=1]. (added) timelineOnly=1 returns children,
 *  requests and toolStats as empty arrays (for paging the timeline after the first page). */
export interface SessionDetail {
  summary: SessionSummary;
  children: SessionSummary[];
  timeline: TimelineEvent[];
  timelineTotal?: number; // (added) total events before pagination
  /** (added) Only with `?filter=chat|tools|reasoning|subagents|errors`: number of events matching the filter.
   *  offset/limit then page over the matching events; timelineTotal stays the unfiltered count. */
  timelineMatched?: number;
  requests: RequestRecord[];
  toolStats: ToolStat[];
}

export interface QuotaWindow {
  harness: Harness;
  label: string; // '5h' | '7d' | `${n}m`
  windowMinutes: number;
  usedPercent: Num;
  resetsAt?: string;
  planType?: string;
  observedAt?: string;
  source: string; // 'codex token_count' | 'claude statusline capture' | 'claude 5h block estimate'
  limitId?: string; // (added) codex limit_id ('codex' | 'premium' ...)
  stale?: boolean; // (added) resetsAt already passed without a newer observation
  tokens?: number; // (added) 5h-block estimate: tokens in the current block
  costUsd?: number | null; // (added) 5h-block estimate: estimated cost in the current block
}

export interface QuotaHistoryPoint {
  ts: string;
  harness: Harness;
  label: string;
  usedPercent: number;
  provenance: Provenance;
  limitId?: string; // (added)
}

export interface QuotaResponse {
  windows: QuotaWindow[];
  history: QuotaHistoryPoint[];
}

export interface ThalirisTaskSummary {
  id: string;
  workspace: string;
  status: string;
  revision: number;
  goal?: string;
  milestone?: string;
  executionMode?: string;
  counts: { requirements: number; handoffs: number; openObservations: number; unresolvedJudgments: number };
  harness?: Harness;
  controllerSessionId?: string;
  updatedAt?: string; // (added) state.json mtime (file-system time, not a ledger timestamp)
  updatedAtProvenance?: 'file mtime'; // (added)
}

export interface ThalirisHandoff {
  id: string;
  role?: string;
  model?: string;
  requestedModel?: string;
  effort?: string;
  nativeStatus?: string;
  candidate?: string;
  requirementRefs: string[];
  sessionId?: string; // Observatory session id of the child (Claude agentId / Codex thread id)
  agentId?: string;
  startedAt?: string;
  endedAt?: string;
  harness?: Harness; // (added)
  parentHandoffId?: string; // (added)
}

export interface ThalirisTaskDetail extends ThalirisTaskSummary {
  requirements: { id: string; label: string; latestOutcome?: string }[];
  handoffs: ThalirisHandoff[];
  observations: { id: string; text: string; sources: string[]; handoffId?: string; incorporated: boolean }[];
  judgments: { id: string; requirement: string; candidate: string; outcome: string; reasoning?: string }[];
  records: { id: string; kind: string; text: string }[];
  activeWork: string[];
  pending: string[];
  facts: { coreStatus: string; nativeCompleted?: string; tests?: string; productAcceptance?: string };
}

export interface FlowGraph {
  nodes: {
    id: string;
    kind: 'user' | 'session' | 'subagent' | 'model' | 'tool' | 'thaliris_task';
    label: string;
    harness?: Harness;
  }[];
  edges: {
    from: string;
    to: string;
    kind: 'prompt' | 'spawn' | 'tokens_in' | 'tokens_out' | 'tool_io' | 'handoff';
    tokens?: number;
    count?: number;
  }[];
}

export type RunStatus = 'starting' | 'running' | 'exited' | 'stopped' | 'failed';

export interface RunInfo {
  id: string;
  harness: Harness;
  cwd: string;
  prompt: string;
  model?: string;
  mode: string; // claude permission mode | codex sandbox
  pid?: number;
  status: RunStatus;
  exitCode?: number;
  startedAt: string;
  endedAt?: string;
  sessionId?: string;
  error?: string; // (added) launch / parse failure reason
  usage?: Usage; // (added) from the stream's final result (native)
  costUsd?: Num; // (added) claude result.total_cost_usd (native) else unknown
  lastText?: string; // (added) last assistant text seen in the stream
  eventCount?: number; // (added)
}

export interface RunRequest {
  harness: Harness;
  cwd: string;
  prompt: string;
  model?: string;
  mode?: string;
}

/** (added) GET /api/runs/options: launch-form choices exactly as the server validates them. */
export interface RunOptions {
  harnesses: Record<Harness, { modes: string[]; defaultMode: string; dangerousModes: string[] }>;
  /** config.allowDangerousRunModes; when false, dangerousModes are refused by POST /api/runs. */
  allowDangerousRunModes: boolean;
}

/** Normalized event emitted on GET /api/runs/:id/events (added detail). */
export interface RunStreamEvent {
  seq: number;
  ts: string;
  kind: 'status' | 'init' | 'assistant' | 'reasoning' | 'tool_call' | 'tool_result' | 'result' | 'error' | 'stderr' | 'other';
  text?: string;
  tool?: { name: string; id?: string; input?: unknown; output?: string; isError?: boolean };
  usage?: Usage;
  run?: RunInfo; // present on kind === 'status'
  raw?: unknown; // the parsed JSON line as emitted by the CLI
}

export interface HarnessTotals {
  usage: Usage;
  cost: Cost;
  requests: number;
  toolCalls: number;
  sessions: number; // (added)
}

export interface Overview {
  range: string;
  live: SessionSummary[];
  recent: SessionSummary[];
  totals: Record<Harness, HarnessTotals>;
  quota: QuotaWindow[];
  thaliris: ThalirisTaskSummary[];
  runs: RunInfo[];
  indexing: IndexProgress; // (added)
}

export interface UsagePoint {
  key: string;
  usage: Usage;
  cost: Cost;
  requests: number;
}

export interface ToolsResponse {
  stats: ToolStat[];
  recent: {
    ts: string;
    harness: Harness;
    sessionId: string;
    name: string;
    target?: string;
    isError?: boolean;
    durationMs?: number;
  }[];
}

export interface IndexProgress {
  phase: 'starting' | 'indexing' | 'ready';
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  startedAt: string;
  readyAt?: string;
  durationMs?: number;
}

export interface CollectorStatus {
  source: 'claude' | 'codex' | 'thaliris' | 'processes' | 'quota';
  ok: boolean;
  filesIndexed: number;
  errors: number;
  undecodableZst?: number;
  partialZst?: number;
  lastScan?: string;
  lastError?: string;
  notes?: string[];
}

export interface Health {
  name: 'thaliris-observatory';
  version: string;
  node: string;
  startedAt: string;
  indexing: IndexProgress;
  collectors: CollectorStatus[];
  home: string;
}

/** Server-sent events on GET /api/events. */
export type ServerEvent =
  | { type: 'session_updated'; harness: Harness; id: string; status?: SessionStatus }
  | { type: 'quota' }
  | { type: 'run'; run: RunInfo }
  | { type: 'thaliris_task'; id: string }
  | { type: 'index_progress'; progress: IndexProgress };
