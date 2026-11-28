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

export const DEFAULT_SESSION_WINDOWS: Readonly<{ liveMs: number; idleMs: number }>;
export const DEFAULT_WISH_LOOP: Readonly<{
  batchMs: number;
  cadenceSteps: number;
  crossModuleFiles: number;
  stalledTools: number;
  maxRework: number;
  maxWakes: number;
  maxPacketBytes: number;
  dsTimeoutMs: number;
  dsMaxTokensDisabled: number;
  dsMaxTokensReasoning: number;
  summaryMaxTokensDisabled: number;
  wakeTimeoutMs: number;
  relayTimeoutMs: number;
  sidecarLockTtlMs: number;
  rpcTimeoutMs: number;
}>;
