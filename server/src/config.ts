import { DEFAULT_BACKEND_PLUGINS, DEFAULT_HANDOFF, DEFAULT_IDENTITY, DEFAULT_OBSERVATORY_PORT, DEFAULT_WISH_LOOP, resolveObservatoryHome } from '../../shared/defaults.mjs';
import { sentinelFaultTripsCircuit } from '../../shared/api.ts';
import type { BackendCapabilities, WishLoopPolicy } from '../../shared/api.ts';
import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './util/misc.ts';
import type { CheckpointKind } from './wish/loop.ts';
import type { WakeConfig } from './wish/wake.ts';
import type { SentinelErrorCode } from './wish/evaluator.ts';
import { clientKinds } from './wish/dispatcher.ts';
import type { ClientKind } from './wish/dispatcher.ts';

export type WishReasoningEffort = 'disabled' | 'low' | 'medium' | 'high';
export type FrontendWishClient = Exclude<ClientKind, 'unknown'>;
export const frontendWishClientKinds = clientKinds.filter(kind => kind !== 'unknown');

export const wishLoopTunableBounds = {
  compaction_limit: [DEFAULT_WISH_LOOP.compactionLimit, 1, 1000],
  max_rework: [DEFAULT_WISH_LOOP.maxRework, 0, 1000],
  max_wakes: [DEFAULT_WISH_LOOP.maxWakes, 1, 1000],
  sentinel_error_threshold: [DEFAULT_WISH_LOOP.sentinelErrorThreshold, 1, 1000],
  status_cooldown_ms: [DEFAULT_WISH_LOOP.statusCooldownMs, 0, Number.MAX_SAFE_INTEGER],
  idle_wait_softlock_ms: [DEFAULT_WISH_LOOP.idleWaitSoftlockMs, 0, 2_147_483_647],
  ds_reason_max_bytes: [DEFAULT_WISH_LOOP.dsReasonMaxBytes, 1, Number.MAX_SAFE_INTEGER],
  ds_memento_item_max_bytes: [DEFAULT_WISH_LOOP.dsMementoItemMaxBytes, 1, Number.MAX_SAFE_INTEGER],
  ds_memento_max_items: [DEFAULT_WISH_LOOP.dsMementoMaxItems, 1, Number.MAX_SAFE_INTEGER],
  ds_format_retries: [DEFAULT_WISH_LOOP.dsFormatRetries, 0, DEFAULT_WISH_LOOP.dsFormatRetries],
  summary_field_max_chars: [DEFAULT_WISH_LOOP.summaryFieldMaxChars, 1, Number.MAX_SAFE_INTEGER],
  context_prep_timeout_ms: [DEFAULT_WISH_LOOP.contextPrepTimeoutMs, 1, 30_000],
  context_prep_max_index_bytes: [DEFAULT_WISH_LOOP.contextPrepMaxIndexBytes, 1, 1024 * 1024],
  memory_maintenance_timeout_ms: [DEFAULT_WISH_LOOP.memoryMaintenanceTimeoutMs, 1, 30_000],
  memory_maintenance_min_changed_lines: [DEFAULT_WISH_LOOP.memoryMaintenanceMinChangedLines, 0, Number.MAX_SAFE_INTEGER],
} as const;

export function wishLoopTunable(config: Config['wish_loop'], key: keyof typeof wishLoopTunableBounds) {
  const [fallback, min, max] = wishLoopTunableBounds[key];
  const value = config?.[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const sentinelImmediateCodes: readonly string[] = [
  'timeout', 'http_401', 'http_403', 'http_429', 'http_4xx', 'http_5xx', 'invalid_json', 'incomplete_stop',
  'connection_failed', 'invalid_config', 'credential_leak', 'packet_too_large', 'unknown',
] satisfies Exclude<SentinelErrorCode, 'keyless'>[];

export function validSentinelImmediateCodes(codes: unknown): codes is readonly string[] {
  return Array.isArray(codes) && codes.length <= sentinelImmediateCodes.length &&
    codes.length === new Set(codes).size && [...codes].every(code => sentinelImmediateCodes.includes(code));
}

export function effectiveWishLoopPolicy(config: Config['wish_loop']): WishLoopPolicy {
  const codes = config?.sentinel_immediate_codes;
  return {
    compaction_limit: wishLoopTunable(config, 'compaction_limit'),
    max_rework: wishLoopTunable(config, 'max_rework'),
    max_wakes: wishLoopTunable(config, 'max_wakes'),
    sentinel_error_threshold: wishLoopTunable(config, 'sentinel_error_threshold'),
    sentinel_immediate_codes: validSentinelImmediateCodes(codes) ? codes : DEFAULT_WISH_LOOP.sentinelImmediateCodes,
  };
}

export { sentinelFaultTripsCircuit };

export function frontendWishClients(config: Config['wish_loop']): readonly FrontendWishClient[] {
  const clients = config?.frontend_wish_clients;
  return Array.isArray(clients) && clients.length === new Set(clients).size && clients.every(kind => frontendWishClientKinds.includes(kind)) ?
    clients : DEFAULT_WISH_LOOP.frontendWishClients;
}

export interface WishRelayConfig {
  timeout_ms?: number;
  claude_executable?: string;
  antigravity_url?: string;
  dsh_url?: string;
}

export type BackendDriver = keyof typeof DEFAULT_BACKEND_PLUGINS;
export type BackendPluginConfig = {
  id?: string;
  driver?: BackendDriver;
  label?: string;
  enabled?: boolean;
  modes?: Array<'wish' | 'direct'>;
  capabilities?: Partial<BackendCapabilities>;
  options?: { endpoint?: string; executable?: string; timeout_ms?: number };
};
export type WorkbenchConfig = { -readonly [K in keyof typeof DEFAULT_HANDOFF]: (typeof DEFAULT_HANDOFF)[K] };

export function workbenchConfig(config: Config): WorkbenchConfig {
  const c = config;
  const positiveInteger = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max;
  return {
    handoff_enabled: typeof c.handoff_enabled === 'boolean' ? c.handoff_enabled : DEFAULT_HANDOFF.handoff_enabled,
    handoff_on_audit_pass: typeof c.handoff_on_audit_pass === 'boolean' ? c.handoff_on_audit_pass : DEFAULT_HANDOFF.handoff_on_audit_pass,
    handoff_idle_ms: c.handoff_idle_ms === 0 || positiveInteger(c.handoff_idle_ms, Number.MAX_SAFE_INTEGER) ? c.handoff_idle_ms : DEFAULT_HANDOFF.handoff_idle_ms,
    handoff_context_ratio: typeof c.handoff_context_ratio === 'number' && c.handoff_context_ratio > 0 && c.handoff_context_ratio <= 1 ? c.handoff_context_ratio : DEFAULT_HANDOFF.handoff_context_ratio,
    handoff_fallback_token_budget: positiveInteger(c.handoff_fallback_token_budget, Number.MAX_SAFE_INTEGER) ? c.handoff_fallback_token_budget : DEFAULT_HANDOFF.handoff_fallback_token_budget,
    handoff_fallback_message_limit: positiveInteger(c.handoff_fallback_message_limit, Number.MAX_SAFE_INTEGER) ? c.handoff_fallback_message_limit : DEFAULT_HANDOFF.handoff_fallback_message_limit,
    upload_max_bytes: positiveInteger(c.upload_max_bytes, 256 * 1024 * 1024) ? c.upload_max_bytes : DEFAULT_HANDOFF.upload_max_bytes,
    upload_dir_name: typeof c?.upload_dir_name === 'string' && /^[a-z0-9_-]{1,64}$/i.test(c.upload_dir_name) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(c.upload_dir_name) ? c.upload_dir_name : DEFAULT_HANDOFF.upload_dir_name,
  };
}

export interface Config extends Partial<WorkbenchConfig> {
  port: number;
  claudeHome: string;
  codexHome: string;
  antigravityHome: string;
  thalirisHome: string;
  thalirisWorkspaces: string[];
  thaliris_runner?: string;
  identity_draft_max_bytes?: number;
  identity_draft_timeout_ms?: number;
  identity_cli_timeout_ms?: number;
  /** Also treat any ancestor of an indexed session cwd that holds a Thaliris task ledger as a workspace. */
  thalirisAutoDiscover: boolean;
  codexIncludeZst: boolean;
  maxCodexFileMB: number;
  /** Optional budget for the Claude 5h-block ESTIMATE; when absent the percentage is unknown. */
  claudeBlockBudget?: { tokens?: number; usd?: number };
  /** Command (argv prefix) used to launch headless runs. */
  claudeCommand: string[];
  codexCommand: string[];
  /** Dangerous modes (bypassPermissions / danger-full-access) are refused unless this is true. */
  allowDangerousRunModes: boolean;
  loop_enabled?: boolean;
  desktop_notifications_enabled?: boolean;
  wish_relay?: WishRelayConfig;
  plugins?: Record<string, BackendPluginConfig | false>;
  wish_loop?: {
    checkpoint_kinds?: CheckpointKind[];
    batch_ms?: number;
    cadence_steps?: number;
    /** Retained for existing configurations. Independent audits cannot be bypassed. */
    skip_cold_audit_on_internal_review?: boolean;
    cross_module_files?: number;
    stalled_tools?: number;
    idle_wait_softlock_ms?: number;
    max_rework?: number;
    max_wakes?: number;
    compaction_limit?: number;
    sentinel_error_threshold?: number;
    sentinel_immediate_codes?: readonly string[];
    max_packet_bytes?: number;
    status_cooldown_ms?: number;
    frontend_wish_clients?: FrontendWishClient[];
    ds_reason_max_bytes?: number;
    ds_memento_item_max_bytes?: number;
    ds_memento_max_items?: number;
    ds_format_retries?: number;
    summary_field_max_chars?: number;
    ds_timeout_ms?: number;
    context_prep_enabled?: boolean;
    context_prep_timeout_ms?: number;
    context_prep_max_index_bytes?: number;
    memory_maintenance_enabled?: boolean;
    memory_maintenance_timeout_ms?: number;
    memory_maintenance_min_changed_lines?: number;
    ds_model?: string;
    ds_base_url?: string;
    ds_reasoning_effort?: WishReasoningEffort;
    ds_max_tokens?: number;
    wake?: WakeConfig;
  };
}

export interface Runtime {
  home: string; // OBSERVATORY_HOME
  configPath: string;
  config: Config;
  pluginSettings?: () => Config['plugins'];
}

export function defaultConfig(): Config {
  return {
    port: DEFAULT_OBSERVATORY_PORT,
    claudeHome: '~/.claude',
    codexHome: '~/.codex',
    antigravityHome: '~/.gemini/antigravity',
    thalirisHome: '~/.thaliris',
    thalirisWorkspaces: [],
    thaliris_runner: DEFAULT_IDENTITY.thalirisRunner,
    identity_draft_max_bytes: DEFAULT_IDENTITY.draftMaxBytes,
    identity_draft_timeout_ms: DEFAULT_IDENTITY.draftTimeoutMs,
    identity_cli_timeout_ms: DEFAULT_IDENTITY.cliTimeoutMs,
    thalirisAutoDiscover: true,
    codexIncludeZst: true,
    maxCodexFileMB: 200,
    claudeCommand: ['claude'],
    codexCommand: ['codex'],
    allowDangerousRunModes: false,
    loop_enabled: false,
    plugins: Object.fromEntries(Object.entries(DEFAULT_BACKEND_PLUGINS).map(([id, definition]) =>
      [id, { ...definition, modes: [...definition.modes], capabilities: { ...definition.capabilities } }])),
    ...DEFAULT_HANDOFF,
    wish_loop: {
      context_prep_enabled: DEFAULT_WISH_LOOP.contextPrepEnabled,
      context_prep_timeout_ms: DEFAULT_WISH_LOOP.contextPrepTimeoutMs,
      context_prep_max_index_bytes: DEFAULT_WISH_LOOP.contextPrepMaxIndexBytes,
      memory_maintenance_enabled: DEFAULT_WISH_LOOP.memoryMaintenanceEnabled,
      memory_maintenance_timeout_ms: DEFAULT_WISH_LOOP.memoryMaintenanceTimeoutMs,
      memory_maintenance_min_changed_lines: DEFAULT_WISH_LOOP.memoryMaintenanceMinChangedLines,
      wake: { mode: 'last_dispatcher' },
    },
  };
}

function asArgv(v: unknown, fallback: string[]): string[] {
  if (typeof v === 'string' && v.trim()) return [v];
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return v as string[];
  return fallback;
}

/** Load (and create with defaults if absent) the app's own config. Only writes inside OBSERVATORY_HOME. */
export function loadRuntime(overrides: Partial<Config> = {}, homeOverride?: string): Runtime {
  const home = resolveObservatoryHome(homeOverride);
  fs.mkdirSync(home, { recursive: true });
  const configPath = path.join(home, 'config.json');
  const def = defaultConfig();
  let file: Partial<Config> = {};
  if (fs.existsSync(configPath)) {
    try {
      file = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      file = {};
    }
  } else {
    const { claudeCommand: _a, codexCommand: _b, allowDangerousRunModes: _c, ...persisted } = def;
    fs.writeFileSync(configPath, JSON.stringify(persisted, null, 2) + '\n');
  }
  const merged: Config = { ...def, ...file, ...overrides } as Config;
  merged.claudeCommand = asArgv(overrides.claudeCommand ?? file.claudeCommand, def.claudeCommand);
  merged.codexCommand = asArgv(overrides.codexCommand ?? file.codexCommand, def.codexCommand);
  if (process.env.OBSERVATORY_PORT) merged.port = Number(process.env.OBSERVATORY_PORT);
  merged.claudeHome = path.resolve(expandHome(merged.claudeHome));
  merged.codexHome = path.resolve(expandHome(merged.codexHome));
  merged.antigravityHome = path.resolve(expandHome(merged.antigravityHome));
  merged.thalirisHome = path.resolve(expandHome(merged.thalirisHome));
  merged.thalirisWorkspaces = (merged.thalirisWorkspaces ?? []).map((w) => path.resolve(expandHome(w)));
  const initialPlugins = JSON.stringify(merged.plugins);
  let lastPlugins = merged.plugins;
  const pluginSettings = () => {
    if (Object.hasOwn(overrides, 'plugins') || JSON.stringify(merged.plugins) !== initialPlugins) return merged.plugins;
    try {
      const next: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
      if (next && typeof next === 'object' && !Array.isArray(next)) {
        const plugins = (next as Partial<Config>).plugins;
        if (plugins === undefined || plugins && typeof plugins === 'object' && !Array.isArray(plugins)) lastPlugins = plugins;
      }
    } catch { /* An incomplete config save keeps the last usable registry. */ }
    return lastPlugins;
  };
  return { home, configPath, config: merged, pluginSettings };
}
