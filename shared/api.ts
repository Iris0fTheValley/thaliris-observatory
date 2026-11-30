// Thaliris Observatory API contract. Imported by server (type-only) and web.
// Every numeric value that the harness did not report itself carries a Provenance.
// Additions relative to the original design are marked "(added)"; see docs/architecture.md.

export type Harness = 'claude' | 'codex' | 'antigravity';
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

/** (added) Identity + display fields of a session, enough to name and link it (title is user text: mask it). */
export interface SessionRef {
  harness: Harness;
  id: string;
  title?: string;
  agentNickname?: string;
  agentRole?: string;
  thalirisRole?: string;
  parentId?: string;
}

/** (added) Lean projection of SessionSummary for list views: `GET /api/sessions?fields=lean` and the tree rows.
 *  `tokens` = usage.total (the full Usage split, nativeCost, sourcePath, liveDetail... are left out). */
export type SessionRow = Pick<
  SessionSummary,
  | 'id' | 'harness' | 'project' | 'title' | 'model' | 'models' | 'startedAt' | 'lastActivityAt' | 'status' | 'parentId'
  | 'agentRole' | 'agentNickname' | 'depth' | 'thalirisTaskId' | 'thalirisRole' | 'cost' | 'requests' | 'toolCalls' | 'errors'
  | 'childCount' | 'contextWindow' | 'contextWindowProvenance' | 'lastContextTokens'
> & { tokens: number };

/** (added) One row of GET /api/sessions/tree: a session placed in the parent/child tree. */
export interface SessionTreeRow extends SessionRow {
  key: string; // `${harness}:${id}`
  treeDepth: number; // depth in the displayed tree (0 = root row)
  /** Matches the filters. false = shown only because a descendant matches (render dimmed). Always true without filters. */
  matched: boolean;
  /** Direct children that are visible under the current filters (all children without filters). */
  visibleChildren: number;
  /** All direct children in the index, regardless of filters. */
  children: number;
  /** Children of this row are included in this response (directly after it). */
  open: boolean;
  /** Self + all descendants (regardless of filters). cost: estimate; usd null when nothing in the subtree is priced. */
  subtree: { sessions: number; tokens: number; cost: Cost };
}

/** (added) GET /api/sessions/tree: one page of root rows (with requested/auto expansions flattened in display order). */
export interface SessionTreePage {
  rows: SessionTreeRow[];
  /** Root rows that are visible under the filters (the paging total). */
  roots: number;
  offset: number;
  limit: number;
  /** All sessions in the index (incl. subagents), unfiltered. */
  total: number;
  /** Sessions matching the filters (incl. subagents) and their own (not subtree) tokens and cost. */
  matched: { sessions: number; tokens: number; cost: Cost };
  filtering: boolean;
}

/** (added) GET /api/sessions/facets: choices for filters and the launch form, newest first. */
export interface SessionFacets {
  projects: string[]; // cwd of top-level sessions
  models: Record<Harness, string[]>;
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
  /** (added) What runs now, from the sessions linked to the task (controller + handoff children), not from the ledger. */
  activity?: ThalirisTaskActivity;
}

/** (added) Counts are of sessions in the index whose thalirisTaskId is this task. */
export interface ThalirisTaskActivity {
  linkedSessions: number;
  liveSessions: number; // status live: running now
  idleSessions: number; // status idle
  lastActivityAt?: string; // newest lastActivityAt among linked sessions; absent = no linked session
  provenance: 'linked sessions'; // derived from transcripts / registry / file activity, never from the ledger
}

/** (added) Structured form of ThalirisTaskDetail.facts, so the UI can word them (the English strings stay for compatibility).
 *  Four separate facts; a count that was not reported is null, never 0. */
export interface ThalirisFactsDetail {
  coreStatus: {
    state: 'reported' | 'unknown';
    /** Raw ledger status (ACTIVE, DONE, ...); null when state.json has none. */
    status: string | null;
    provenance: 'ledger state.json';
  };
  nativeCompleted: {
    /** unreported: no native dispatch record; all_terminal: every record has a terminal native status; some_open: not all. */
    state: 'unreported' | 'all_terminal' | 'some_open';
    total: number | null;
    terminal: number | null;
    /** Records with a non-terminal native status (running/started/...). */
    open: number | null;
    /** Records without any native status. */
    statusUnknown: number | null;
    byStatus: Record<string, number>;
    provenance: 'native lifecycle records';
  };
  tests: {
    /** unreported: no verification result in the ledger; passed/failed: the last result; unknown: last result has an unrecognized/missing status. */
    state: 'unreported' | 'passed' | 'failed' | 'unknown';
    results: number | null;
    passed: number | null;
    failed: number | null;
    unknown: number | null;
    lastStatus?: string; // raw last status string
    provenance: 'ledger verification_results';
  };
  productAcceptance: {
    /** unreported: no requirements; unjudged: requirements but no judgment; accepted: every requirement judged satisfied or
     *  no-current-impact; partial: some resolved, some not; not_accepted: none resolved. */
    state: 'unreported' | 'unjudged' | 'accepted' | 'partial' | 'not_accepted';
    requirements: number;
    judged: number;
    unjudged: number;
    satisfied: number;
    noCurrentImpact: number;
    repair: number;
    /** Latest judgment outcome is literally "unknown". */
    unknownOutcome: number;
    /** Other outcomes, by name. */
    other: Record<string, number>;
    provenance: 'controller judgments (latest per requirement)';
  };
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
  factsDetail?: ThalirisFactsDetail; // (added)
}

export interface FlowGraph {
  nodes: {
    id: string;
    kind: 'user' | 'session' | 'subagent' | 'model' | 'tool' | 'thaliris_task';
    label: string;
    harness?: Harness;
    session?: SessionRef; // (added) for session/subagent nodes; title omitted (it is the label)
  }[];
  edges: {
    from: string;
    to: string;
    kind: 'prompt' | 'spawn' | 'tokens_in' | 'tokens_out' | 'tool_io' | 'handoff';
    tokens?: number;
    count?: number;
  }[];
}

export type RunStatus = 'starting' | 'running' | 'waiting_input' | 'waiting_approval' | 'unknown' | 'exited' | 'stopped' | 'failed';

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
  system?: OverviewSystemStatus;
}

export interface OverviewSidecarStatus {
  configured: boolean;
  url?: string;
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  checkedAt: string;
  error?: string;
}

export interface WishLoopPolicy {
  compaction_limit: number;
  max_wakes: number;
  max_rework: number;
  sentinel_error_threshold: number;
  sentinel_immediate_codes: readonly string[];
}

type SentinelPolicy = Pick<WishLoopPolicy, 'sentinel_error_threshold' | 'sentinel_immediate_codes'>;

export function sentinelFaultTripsCircuit(policy: SentinelPolicy, consecutiveErrors: number, code?: string | null) {
  return consecutiveErrors >= policy.sentinel_error_threshold || !!code && policy.sentinel_immediate_codes?.includes(code) === true;
}

export interface OverviewSystemStatus {
  backend: { ok: boolean; startedAt: string; uptimeSec: number; pid: number; managedByElectron: boolean; canRestart: boolean; port?: number };
  sidecar: OverviewSidecarStatus;
  harnesses: Record<Harness, { installed: boolean; running: boolean | null; liveSessions: number; ok: boolean;
    quotaStatus: 'ok' | 'rate_limited' | 'unknown'; note?: string }>;
  loop: {
    enabled: boolean;
    policy?: WishLoopPolicy;
    activeBindings: number;
    runningTurns: number;
    circuitOpenCount: number;
    sentinel: { status: 'idle' | 'healthy' | 'sentinel_error' | 'keyless'; last_code?: string;
      last_reason?: string; last_at?: string; consecutive_errors: number; last_action?: string; alerting?: boolean };
    bindings: { workspace: string; session: string; status: string; taskStage: string | null;
      runId?: string | null; runError?: string | null; runErrorAt?: string | null;
      loopEnabled: boolean; circuitOpen: boolean; reworkCount: number; wakeCount: number;
      circuitReason?: string | null; circuitDetail?: WorkbenchCircuitDetail | null;
      sentinelStatus: OverviewSystemStatus['loop']['sentinel']['status']; lastAuditVerdict: 'PASS' | 'FAIL' | null;
      relayFailed?: boolean; relayError?: string; relayErrorDetail?: string; relayEventId?: string; relayErrorAt?: string }[];
  };
}

/** (added) GET /api/counts: the few numbers the navigation shows on every page (instead of the whole Overview). */
export interface NavCounts {
  liveSessions: number; // status live
  activeTasks: number; // ledger status ACTIVE
  runningRuns: number; // runs starting/running
  indexing: IndexProgress;
}

export interface UsagePoint {
  key: string;
  session?: SessionRef; // (added) groupBy=session: the top-level session the key names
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
  /** (added) The sessions named in `recent`, keyed `${harness}:${sessionId}` (one entry per session, not per row). */
  sessions?: Record<string, SessionRef>;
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
  source: Harness | 'thaliris' | 'processes' | 'quota' | 'sidecar';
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
  pid?: number;
  indexing: IndexProgress;
  collectors: CollectorStatus[];
  home: string;
}

export interface MemoryUpdatedEvent {
  type: 'memory_updated';
  id: string;
  workspace: string;
  action: 'created' | 'updated';
  relativePath: string;
  title: string;
  timestamp: string;
}

export interface IdentityItem { id: string; title: string }
export type IdentityState = 'ABSENT' | 'CURRENT' | 'DRIFTED' | 'INVALID';
export interface IdentityStatus {
  workspace: string;
  name: string;
  state: IdentityState;
  version: number | null;
  items: IdentityItem[];
  last_amendment: { id: string; recorded_at: string; summary: string } | null;
  on_disk_sha256: string | null;
  recorded_sha256: string | null;
}
export interface IdentityDetail extends IdentityStatus {
  text: string | null;
  // Additional diagnostics from Core's identity-status response.
  [field: string]: unknown;
}
export interface IdentityCatalog {
  projects: IdentityStatus[];
  unavailable: { workspace: string; name: string; error: string }[];
}

export function identityItems(text: string, { columnOneOnly = false } = {}): IdentityItem[] {
  const items: IdentityItem[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r\n|\n|\r/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      continue;
    }
    const heading = /^( {0,3})#{1,6}[ \t]+(.*)$/.exec(line);
    if (!heading || (columnOneOnly && heading[1])) continue;
    const title = heading[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
    const anchor = /^([A-Z][A-Z0-9]{0,15}-[0-9]{1,4})(?![A-Za-z0-9_-])(.*)$/.exec(title);
    if (anchor) items.push({ id: anchor[1], title: anchor[2].replace(/^[\s:.)\]\-–—]+/, '').trim().slice(0, 200) });
  }
  return items;
}
export type IdentityProvider = 'codex' | 'claude' | 'deepseek';
export interface BackendCapabilities { nativeImage: boolean; nativeCompact: boolean; nativeOpen: boolean }
export interface BackendPluginInfo {
  id: string;
  driver: string;
  label: string;
  enabled: true;
  modes: Array<'wish' | 'direct'>;
  capabilities: BackendCapabilities;
  models: IdentityModelOption[];
  defaultModel: string | null;
}
export interface WorkbenchUpload { id: string; name: string; mimeType: string; size: number; isImage: boolean; absolutePath: string }
export interface WorkbenchMention { kind: 'file' | 'memory' | 'identity'; label: string; path: string; itemId?: string }
export interface WorkbenchSessionInput {
  workspace: string;
  session?: string;
  mode: 'wish' | 'direct';
  pluginId: string;
  model?: string;
  reasoningEffort?: string;
  effort?: string;
}
export interface WorkbenchTurnInput extends WorkbenchSessionInput {
  text: string;
  attachments?: Array<Pick<WorkbenchUpload, 'id'>>;
  contextPointers?: string[];
}
export interface WorkbenchCommandInput extends Omit<WorkbenchSessionInput, 'mode' | 'pluginId'> {
  command: 'new' | 'handoff' | 'compact' | 'cancel_new';
  createOnly?: boolean;
  mode?: WorkbenchSessionInput['mode'];
  pluginId?: string;
}
export interface WorkbenchTurnResult {
  session: string; sessionId: string | null; runId?: string; turnId?: string; status: string; result?: string;
  firstTurnState?: 'acknowledged' | 'rejected' | 'unknown';
}
export interface WorkbenchCommandResult {
  session: string;
  sessionId: string | null;
  archiveId: string | null;
  outcome: 'prepared' | 'compacting' | 'cancelled';
}
export type HandoffReason = 'idle' | 'context' | 'audit_pass' | 'new' | 'handoff' | 'compact' | 'backend_changed';
export interface WorkbenchStagedHandoff extends Pick<WorkbenchSessionInput, 'workspace' | 'mode' | 'pluginId'> {
  session: string;
  pluginLabel: string;
  sessionId: string | null;
  archiveId: string | null;
  reason: HandoffReason;
  goal: string | null;
  remainingCount: number;
  contextPointerCount: number;
  firstTurnState?: Exclude<WorkbenchTurnResult['firstTurnState'], 'acknowledged'>;
  firstTurnError?: { code: string; nativeCategory?: string; detail: string; ts: string; runId?: string };
}
export interface WorkbenchHandoffArchive {
  version: 1;
  archive_id: string;
  prior: { workspace: string; session: string; session_id: string; run_id: string | null; archive_id: string | null; transcript_path?: string };
  reason: HandoffReason;
  goal: string;
  autonomy: string;
  acceptance: { criterion: string; state: 'unknown' | 'in_progress' | 'reported' | 'verified' | 'failed'; evidence: string | null }[];
  remaining_or_unknown: string[];
  git_head: string | null;
  changed_files: string[] | null;
  changed_files_incomplete: boolean;
  context_pointers: string[];
  memento: { progress: string[]; tried_strategies: string[]; pitfalls: string[]; new_memory_entries: string[] | null };
  transcriptAvailable: boolean;
}
export interface WorkbenchHandoffPolicy {
  enabled: boolean;
  contextRatio: number;
  idleMs: number;
  onAuditPass: boolean;
  fallbackTokenBudget: number;
  fallbackMessageLimit: number;
}
export interface WorkbenchCircuitDetail {
  code: string;
  summary: string;
  reason: string;
  triggered_at: string;
  wake_event_id: string | null;
  pointers: string[];
  counters?: Record<string, number>;
  limits?: Record<string, number>;
}

export interface WorkbenchAttention {
  type: 'circuit_open' | 'sentinel_error' | 'waiting_approval' | 'waiting_input' | 'audit_failed' | 'stalled' |
    'desktop_trust' | 'authentication' | 'relay_failed';
  workspace: string;
  session: string;
  threadId: string | null;
  runId: string | null;
  reason?: string;
  eventId?: string;
  code?: string;
  summary?: string;
  detail?: string | null;
  pointers?: string[];
  ts?: string | null;
}

export interface WorkbenchContinuityIndex {
  handoffPolicy: WorkbenchHandoffPolicy;
  /** Includes retired threads whose logical binding is no longer present. */
  retiredThreadIds: string[];
}
export interface IdentityModelOption {
  id: string;
  efforts: string[];
  defaultEffort: string | null;
}
export interface IdentityModelOptions {
  providers: {
    id: IdentityProvider;
    label: string;
    models: IdentityModelOption[];
    defaultModel: string | null;
  }[];
  defaultProvider: IdentityProvider | null;
  maxBytes: number;
}
export interface IdentityDraftSelection {
  provider?: IdentityProvider;
  model?: string;
  effort?: string;
}
export type IdentityDraftInput = IdentityDraftSelection & { workspace: string } & (
  | { mode: 'session_doc'; filename?: string; content: string }
  | { mode: 'questions'; answers: { coreGoal: string; boundaries: string; evolvingDirections: string } }
);
export interface IdentityDraft {
  text: string;
  items: IdentityItem[];
  source: 'model' | 'questions';
}
export interface IdentityAmendInput {
  workspace: string;
  text: string;
  summary: string;
  rationale: string;
  humanInstruction: string;
  baseVersion: number;
  baseSha256: string | null;
}
export interface IdentityAmendResult extends IdentityDetail {
  amendedVersion: number;
}

/** Server-sent events on GET /api/events. */
export type ServerEvent =
  | { type: 'session_updated'; harness: Harness; id: string; status?: SessionStatus; parentId?: string; thalirisTaskId?: string /* (added) */ }
  | { type: 'quota' }
  | { type: 'run'; run: RunInfo }
  | { type: 'thaliris_task'; id: string }
  | { type: 'index_progress'; progress: IndexProgress }
  | { type: 'identity_updated'; workspace: string }
  | MemoryUpdatedEvent;
