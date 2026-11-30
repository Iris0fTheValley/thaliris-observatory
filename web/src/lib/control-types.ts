import type { CollectorStatus, HandoffReason, IndexProgress, RunStatus, WishLoopPolicy, WorkbenchContinuityIndex, WorkbenchStagedHandoff } from '../../../shared/api.ts';

export type WishTarget = { workspace: string; session: string };
export type RelayKind = 'claude-code' | 'antigravity' | 'codex-desktop' | 'dsh';
export const fallbackHosts = ['antigravity', 'claude-code', 'codex-desktop', 'codex-cli', 'claude-desktop', 'dsh'] as const;
export type FallbackHost = typeof fallbackHosts[number];
type ClientKind = FallbackHost | 'gemini-cli' | 'unknown';
type DesktopVisibility = 'visible' | 'openable' | 'unknown' | 'unavailable';
type ActivePeer = { kind: RelayKind; session_id: string; workspace: string; updated_at: string; desktop_visibility: DesktopVisibility };
type Dispatcher = { client_kind: ClientKind; client_name?: string; caller_session_id?: string; caller_cwd?: string;
  dispatched_at: string; session_source?: 'caller' | 'index'; deduplicated?: true };
export type RelayEntry = { event_id: string; ts: string } & (
  | { sender: 'user' | 'system'; text: string; switch_to?: RelayKind }
  | { sender: 'fallback'; from: RelayKind; to: RelayKind; reason: string; may_have_executed?: true }
  | { sender: 'peer'; kind: RelayKind; session_id: string; text: string; desktop_visibility: DesktopVisibility; source_sequence?: number; superseded?: true; delivery_state?: 'accepted' }
  | { sender: 'relay'; kind?: RelayKind; target_session_id?: string; status: 'sending' | 'failed' | 'unknown' | 'blocked';
      reason?: string; http_status?: number; terminal_code?: string; final?: true }
);
export type RelayHistory = WishTarget & { active_wish_peer: ActivePeer | null; history: RelayEntry[] };
export type RelaySendInput = WishTarget & { text: string; switch_to?: RelayKind; event_id?: string };
export type RelaySendResult = { event_id: string; kind?: RelayKind; deduplicated?: true; status: 'completed' | 'accepted';
  session_id: string; result: string; desktop_visibility: DesktopVisibility };
export type RelayDesktopResult = { status: 'opened' | 'handoff' | 'unavailable'; reason?: string; peer: ActivePeer;
  desktop_project_id?: string; conversation_id?: string; controller_thread_id?: string; wish_peer_thread_id?: string;
  controller_release?: 'unsubscribed' | 'released' };
type Release = { state: 'unsubscribed' | 'released'; turnId?: string; manual: boolean };
type LoopState = { enabled: boolean; circuit_open: string | null; rework_count: number; wake_count: number;
  sentinel?: import('../../../shared/api.ts').OverviewSystemStatus['loop']['sentinel'];
  wake_event_id: string | null; audit_dispatch: 'unknown' | null };
export type WishReleaseResult = WishTarget & { thread_id: string; controller_thread_id: string; binding_ready: boolean;
  turn_id?: string; audit_threads: string[]; status: RunStatus | 'idle'; delta: string | null;
  evidence: { source: string; run_id?: string; event_count: number; observatory_path: string | null };
  risks: string[]; release: Release; loop?: LoopState };
export type WorkbenchAttention = WishTarget & { threadId: string | null; runId: string | null;
  reason?: string; eventId?: string; type: 'relay_failed' | 'circuit_open' | 'waiting_approval' | 'waiting_input' | 'audit_failed' | 'stalled' | 'desktop_trust' | 'authentication' };
export type AntigravitySession = WishTarget & { session_id: string; updated_at: string; active: boolean; desktop_visibility: DesktopVisibility };
export type WorkbenchAudit = { runId: string | null; status: 'fresh' | 'stale' | 'unknown'; verdict: 'PASS' | 'FAIL' | null };
export type WorkbenchRetiredThread = {
  threadId: string; retiredAt: string; retirementKind: 'new-session' | 'failed-new-session' | 'failed-empty';
  replacementReason: string | null; runId: string | null; priorArchiveId: string | null; handoffArchiveId: string | null;
  goal: string | null; latestAudit: WorkbenchAudit | null;
};
export type WorkbenchPendingNewSession = {
  prepared: true; automaticHandoff: boolean; replacementReason: string | null; archiveId: string | null;
  reason: HandoffReason | null; goal: string | null; remainingCount: number; contextPointerCount: number; newMemoryCount: number;
  pluginId: string | null; firstTurnFailure: { threadId: string; reason: string } | null;
};
export type WorkbenchBinding = WishTarget & {
  threadId: string; runId: string | null; status: RunStatus | 'idle'; binding_ready: boolean; loop: LoopState; release: Release | null;
  last_dispatcher: Dispatcher | null; active_wish_peer: ActivePeer | null; relayAvailable: boolean;
  latestAudit: (WorkbenchAudit & { threadId: string }) | null;
  recentMessages: { runId: string; ts: string; text: string }[];
  pendingSession: { threadId: string; runId: string | null; status: RunStatus | 'idle' } | null;
  retiredThreads: WorkbenchRetiredThread[];
  pendingNewSession: WorkbenchPendingNewSession | null;
  handoff: { scheduled: boolean; reason: HandoffReason | null; milestone: boolean; priorArchiveId: string | null;
    contextTokens: number | null; contextWindow: number | null; completedAt: number | null;
    compacting: boolean; memoryAtStart: string[] | null } | null;
  contract: { goal: string; acceptanceTotal: number; acceptanceVerified: number; acceptanceFailed: number;
    acceptanceUnknown: number; contextPointers: string[] } | null;
};
export type Workbench = WorkbenchContinuityIndex & { loopPolicy?: WishLoopPolicy; bindings: WorkbenchBinding[]; attention: WorkbenchAttention[]; antigravitySessions: AntigravitySession[];
  stagedHandoffs: WorkbenchStagedHandoff[] };
export type ColdSummary = { available: true; doing: string; next_or_blocker: string }
  | { available: false; reason: 'keyless' | 'timeout' | 'failed' | 'binding_not_found' };

type SectionMeta = { applyMode: 'hot' | 'external' | 'restart'; paths: string[] };
export type ProviderSettings = { ds_base_url: string; ds_model: string; ds_reasoning_effort: 'disabled' | 'low' | 'medium' | 'high';
  ds_timeout_ms: number; ds_max_tokens: number };
export type HarnessRole = { id: string; name: string; filePath: string; model: string; reasoningEffort: string; writable: boolean };
type HarnessSettings = { detected: boolean; writable: boolean; configPath: string; defaultModel: string;
  defaultReasoningEffort: string; roles: HarnessRole[]; note: string };
export type PromptKey = 'wishRules' | 'dsSentinel' | 'coldSummary' | 'wakeReport';
type PromptInfo = { key: PromptKey; label: string; value: string; defaultValue: string; isCustomized: boolean;
  applyMode: 'external' | 'hot'; storagePath: string };
export type CheckpointKind = 'scope' | 'milestone' | 'friction' | 'outcome';
export type LoopSettings = WishLoopPolicy & { loop_enabled: boolean; checkpoint_kinds: CheckpointKind[]; skip_cold_audit_on_internal_review: boolean;
  cadence_steps: number; batch_ms: number; cross_module_files: number; stalled_tools: number; max_packet_bytes: number };
export type WakeMode = 'notify_only' | 'webhook' | 'command' | 'last_dispatcher' | 'relay';
export type WakeRelaySettings = { wake: { mode: WakeMode }; fallback_order: ClientKind[]; antigravity_url: string;
  dsh_url: string; claude_executable: string; timeout_ms: number; desktop_notifications_enabled: boolean };
type Shortcut = { path: string; exists: boolean; target: string | null; icon: string | null; targetExists: boolean | null; iconExists: boolean | null };
export type ConfigCenterData = {
  system: SectionMeta & { port: number; claudeHome: string; codexHome: string; thalirisHome: string; thalirisAutoDiscover: boolean;
    codexIncludeZst: boolean; maxCodexFileMB: number; allowDangerousRunModes: boolean };
  provider: SectionMeta & ProviderSettings & { apiKey: { configured: boolean; source: 'env' | 'file' | 'none'; masked: string | null; secretsPath: string } };
  harnessRoles: SectionMeta & Record<'codex' | 'claude' | 'antigravity', HarnessSettings>;
  prompts: SectionMeta & Record<PromptKey, PromptInfo>;
  loop: SectionMeta & LoopSettings;
  wakeRelay: SectionMeta & WakeRelaySettings & { sidecarProbe: string };
  environment: SectionMeta & { thalirisWorkspaces: string[]; managedFiles: { key: string; path: string; exists: boolean; backups: string[]; latestBackup: string | null }[];
    diagnostics: { node: string; home: string; codexExecutable: string; port: number; indexing: IndexProgress; collectors: CollectorStatus[] };
    frontendMode: 'vite-hmr' | 'static-dist'; devOrigin: string | null; shortcuts: { startMenu: Shortcut; desktop: Shortcut } };
};
export type ConfigPatches = {
  provider: Partial<ProviderSettings> & { apiKey?: string; clearApiKey?: boolean };
  harnessRoles: { codex: { defaultModel?: string; defaultReasoningEffort?: string; roles?: { id: string; model?: string; reasoningEffort?: string }[] } };
  prompts: Partial<Record<PromptKey, string>>;
  loop: Partial<LoopSettings>;
  wakeRelay: Partial<Omit<WakeRelaySettings, 'fallback_order'>> & { fallback_order?: FallbackHost[] };
};
export type ConfigReceipt = { ok: true; backups: string[] };
export type RulesReceipt = { ok: boolean; backups: string[]; stdout: string; stderr: string };
export type ProbeResult = { ok: boolean; latencyMs: number; status?: number; error?: string };
