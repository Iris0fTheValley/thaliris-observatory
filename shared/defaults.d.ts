export const DEFAULT_LOOPBACK_HOST: string;
export const DEFAULT_OBSERVATORY_PORT: number;
export const DEFAULT_SIDECAR_PORT: number;
export const DEFAULT_VITE_PORT: number;
export const DEFAULT_SIDECAR_URL: string;
export const DEFAULT_VITE_ORIGIN: string;
export const DEFAULT_OBSERVATORY_DIRNAME: string;
export function resolveObservatoryHome(override?: string): string;

export const DEFAULT_DEEPSEEK_BASE_URL: string;
export const DEFAULT_DEEPSEEK_MODEL: string;
export const DEFAULT_ANTIGRAVITY_EXE_SEGMENTS: readonly string[];
export function defaultAntigravityExecutable(): string;

export const DEFAULT_SESSION_WINDOWS: Readonly<{ liveMs: number; idleMs: number; transcriptTailBytes: number }>;
export const DEFAULT_BACKEND_PLUGINS: Readonly<Record<'codex' | 'claude' | 'antigravity' | 'deepseek', {
  readonly id: string;
  readonly driver: 'codex' | 'claude' | 'antigravity' | 'deepseek';
  readonly label: string;
  readonly enabled: true;
  readonly modes: typeof DEFAULT_BACKEND_MODES;
  readonly capabilities: Readonly<{ nativeImage: boolean; nativeCompact: boolean; nativeOpen: boolean }>;
}>>;
export const DEFAULT_BACKEND_MODES: readonly ('wish' | 'direct')[];
export const DEFAULT_HANDOFF: Readonly<{
  handoff_enabled: boolean;
  handoff_idle_ms: number;
  handoff_context_ratio: number;
  upload_max_bytes: number;
  upload_dir_name: string;
  handoff_on_audit_pass: boolean;
}>;
export const DEFAULT_IDENTITY: Readonly<{
  thalirisRunner: string;
  draftMaxBytes: number;
  draftTimeoutMs: number;
  cliTimeoutMs: number;
}>;
export const DEFAULT_WISH_LOOP: Readonly<{
  batchMs: number;
  cadenceSteps: number;
  crossModuleFiles: number;
  stalledTools: number;
  idleWaitSoftlockMs: number;
  maxRework: number;
  maxWakes: number;
  maxPacketBytes: number;
  statusCooldownMs: number;
  frontendWishClients: readonly ('antigravity' | 'claude-code' | 'claude-desktop')[];
  dsReasonMaxBytes: number;
  dsMementoItemMaxBytes: number;
  dsMementoMaxItems: number;
  dsFormatRetries: number;
  summaryFieldMaxChars: number;
  dsTimeoutMs: number;
  contextPrepEnabled: boolean;
  contextPrepTimeoutMs: number;
  contextPrepMaxIndexBytes: number;
  memoryMaintenanceEnabled: boolean;
  memoryMaintenanceTimeoutMs: number;
  memoryMaintenanceMinChangedLines: number;
  dsMaxTokensDisabled: number;
  dsMaxTokensReasoning: number;
  summaryMaxTokensDisabled: number;
  wakeTimeoutMs: number;
  relayTimeoutMs: number;
  sidecarLockTtlMs: number;
  rpcTimeoutMs: number;
}>;
