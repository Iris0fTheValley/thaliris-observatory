import os from 'node:os';
import path from 'node:path';

export const DEFAULT_LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_OBSERVATORY_PORT = 7842;
export const DEFAULT_SIDECAR_PORT = 8123;
export const DEFAULT_VITE_PORT = 5173;
export const DEFAULT_SIDECAR_URL = `http://${DEFAULT_LOOPBACK_HOST}:${DEFAULT_SIDECAR_PORT}/wish`;
export const DEFAULT_VITE_ORIGIN = `http://${DEFAULT_LOOPBACK_HOST}:${DEFAULT_VITE_PORT}`;
export const DEFAULT_OBSERVATORY_DIRNAME = '.thaliris-observatory';

export function resolveObservatoryHome(override) {
  const home = os.homedir();
  const configured = override ?? process.env.OBSERVATORY_HOME ?? path.join(home, DEFAULT_OBSERVATORY_DIRNAME);
  if (configured === '~') return home;
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return path.join(home, configured.slice(2));
  return path.resolve(configured);
}

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash';

export const DEFAULT_ANTIGRAVITY_EXE_SEGMENTS = Object.freeze(['Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe']);

export function defaultAntigravityExecutable() {
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), ...DEFAULT_ANTIGRAVITY_EXE_SEGMENTS);
}

export const DEFAULT_SESSION_WINDOWS = Object.freeze({ liveMs: 120_000, idleMs: 1_800_000, transcriptTailBytes: 4 * 1024 * 1024 });

export const DEFAULT_IDENTITY = Object.freeze({
  thalirisRunner: '~/.codex/thaliris-run.cmd',
  draftMaxBytes: 256 * 1024,
  draftTimeoutMs: 120_000,
  cliTimeoutMs: 30_000,
});

export const DEFAULT_WISH_LOOP = Object.freeze({
  batchMs: 8_000,
  cadenceSteps: 10,
  crossModuleFiles: 5,
  stalledTools: 12,
  idleWaitSoftlockMs: 30_000,
  maxRework: 3,
  maxWakes: 3,
  maxPacketBytes: 24_576,
  statusCooldownMs: 15_000,
  frontendWishClients: Object.freeze(['antigravity', 'claude-code', 'claude-desktop']),
  dsReasonMaxBytes: 500,
  dsMementoItemMaxBytes: 140,
  dsMementoMaxItems: 3,
  dsFormatRetries: 1,
  summaryFieldMaxChars: 160,
  dsTimeoutMs: 5_000,
  contextPrepEnabled: true,
  contextPrepTimeoutMs: 3_000,
  contextPrepMaxIndexBytes: 32 * 1024,
  memoryMaintenanceEnabled: true,
  memoryMaintenanceTimeoutMs: 10_000,
  memoryMaintenanceMinChangedLines: 15,
  dsMaxTokensDisabled: 384,
  dsMaxTokensReasoning: 2_048,
  summaryMaxTokensDisabled: 1_536,
  wakeTimeoutMs: 5_000,
  relayTimeoutMs: 125_000,
  sidecarLockTtlMs: 240_000,
  rpcTimeoutMs: 45_000,
});
