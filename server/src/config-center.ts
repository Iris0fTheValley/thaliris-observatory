import { DEFAULT_DEEPSEEK_BASE_URL, DEFAULT_DEEPSEEK_MODEL, DEFAULT_WISH_LOOP, DEFAULT_SIDECAR_URL, DEFAULT_VITE_ORIGIN } from '../../shared/defaults.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { effectiveWishLoopPolicy, frontendWishClients, frontendWishClientKinds, validSentinelImmediateCodes, wishLoopTunableBounds } from './config.ts';
import type { Runtime } from './config.ts';
import { commitEdits, editSettings, InvalidConfig, object } from './config-storage.ts';
import type { Fields, Setting } from './config-storage.ts';
import { editHarness, harnessRoles, keys } from './config-harness.ts';
import { bounded, completionEndpoint, localKey } from './wish/evaluator.ts';
import { checkpointKinds } from './wish/loop.ts';
import { clientKinds } from './wish/dispatcher.ts';
import { trustedLoopback } from './wish/wake.ts';
import { defaultPrompts, promptKeys, readPrompt } from './wish/prompts.ts';
import type { PromptKey } from './wish/prompts.ts';

import { resolveWebhookSecret } from './wish/webhook-secret.ts';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = path.join(repo, 'scripts', 'setup-wish.mjs');
const labels = { wishRules: '许愿层规则', dsSentinel: '只读哨兵', coldSummary: '会话状态摘要', wakeReport: '唤醒汇报' };
const loopBounds: Record<string, readonly [number, number, number]> = {
  cadence_steps: [DEFAULT_WISH_LOOP.cadenceSteps, 1, 10000], batch_ms: [DEFAULT_WISH_LOOP.batchMs, 1000, 30000], cross_module_files: [DEFAULT_WISH_LOOP.crossModuleFiles, 2, 10000],
  stalled_tools: [DEFAULT_WISH_LOOP.stalledTools, 2, 10000], max_packet_bytes: [DEFAULT_WISH_LOOP.maxPacketBytes, 4096, 65536],
  ...wishLoopTunableBounds,
};
const providerFields = ['ds_base_url', 'ds_model', 'ds_reasoning_effort', 'ds_max_tokens', 'ds_timeout_ms', 'apiKey', 'clearApiKey'];
const wakeModes = ['notify_only', 'webhook', 'command', 'last_dispatcher', 'relay'];
const wakeKeys = ['wake', 'fallback_order', 'antigravity_url', 'dsh_url', 'claude_executable', 'timeout_ms', 'desktop_notifications_enabled'];
const pathsFor = (rt: Runtime) => ({
  config: rt.configPath, secrets: path.join(rt.home, 'wish-secrets.json'), bindings: path.join(rt.home, 'wish-bindings.json'),
  prompts: path.join(rt.home, 'wish-prompts.json'), rules: path.join(repo, 'server', 'src', 'wish', 'rules.ts'),
});
function invalid(field: string): never { throw new InvalidConfig('Invalid ' + field); }
function int(value: unknown, min: number, max: number, field: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) invalid(field);
}
function bool(value: unknown, field: string) { if (typeof value !== 'boolean') invalid(field); }
function list(value: unknown, allowed: readonly string[], field: string) {
  if (!Array.isArray(value) || value.some(v => !allowed.includes(v)) || value.length !== new Set(value).size) invalid(field);
}
function shortText(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) invalid(field);
}
function validProvider(input: unknown): asserts input is Fields {
  keys(input, providerFields);
  for (const [k, v] of Object.entries(input)) {
    switch (k) {
      case 'ds_base_url':
        if (typeof v !== 'string') invalid(k);
        try { if (!completionEndpoint(v)) invalid(k); } catch { invalid(k); }
        break;
      case 'ds_model': shortText(v, k); break;
      case 'ds_reasoning_effort': if (!['disabled', 'low', 'medium', 'high'].includes(String(v)) || typeof v !== 'string') invalid(k); break;
      case 'ds_max_tokens': int(v, 1, 8192, k); break;
      case 'ds_timeout_ms': int(v, 1, 60000, k); break;
      case 'apiKey': if (typeof v !== 'string' || (v !== '' && (v.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(v)))) invalid(k); break;
      case 'clearApiKey': bool(v, k); break;
    }
  }
  if (input.apiKey && input.clearApiKey === true) invalid('API key operation');
}
function provider(rt: Runtime) {
  const config = rt.config.wish_loop;
  const key = localKey(rt.home);
  const configured = typeof key === 'string' && key.trim().length > 0;
  return {
    ds_base_url: config?.ds_base_url ?? DEFAULT_DEEPSEEK_BASE_URL, ds_model: config?.ds_model ?? DEFAULT_DEEPSEEK_MODEL,
    ds_reasoning_effort: config?.ds_reasoning_effort ?? 'disabled', ds_timeout_ms: config?.ds_timeout_ms ?? DEFAULT_WISH_LOOP.dsTimeoutMs,
    ds_max_tokens: config?.ds_max_tokens ?? (!config?.ds_reasoning_effort || config.ds_reasoning_effort === 'disabled' ? DEFAULT_WISH_LOOP.dsMaxTokensDisabled : DEFAULT_WISH_LOOP.dsMaxTokensReasoning),
    apiKey: { configured, source: configured ? (process.env.DEEPSEEK_API_KEY?.trim() ? 'env' : 'file') : 'none',
      masked: configured ? '••••••••' : null, secretsPath: pathsFor(rt).secrets },
  };
}
function loop(rt: Runtime) {
  const c = rt.config.wish_loop;
  return { loop_enabled: rt.config.loop_enabled === true, checkpoint_kinds: c?.checkpoint_kinds ?? checkpointKinds,
    frontend_wish_clients: frontendWishClients(c),
    skip_cold_audit_on_internal_review: c?.skip_cold_audit_on_internal_review === true,
    ...Object.fromEntries(Object.entries(loopBounds).map(([key, args]) => [key, bounded((c as Fields | undefined)?.[key], ...args)])),
    ...effectiveWishLoopPolicy(c) };
}
function wakeRelay(rt: Runtime) {
  const c = rt.config;
  const wake = c.wish_loop?.wake;
  const relay = c.wish_relay;
  return { webhookSecretConfigured: !!resolveWebhookSecret(rt.home), wake: { mode: wake?.mode ?? 'last_dispatcher' }, fallback_order: wake?.fallback_order ?? [],
    antigravity_url: relay?.antigravity_url ?? (wake?.targets?.antigravity?.mode === 'webhook' ? wake.targets.antigravity.url : DEFAULT_SIDECAR_URL),
    dsh_url: relay?.dsh_url ?? (wake?.targets?.dsh?.mode === 'webhook' ? wake.targets.dsh.url : ''), claude_executable: relay?.claude_executable ?? c.claudeCommand[0],
    timeout_ms: relay?.timeout_ms ?? DEFAULT_WISH_LOOP.relayTimeoutMs, desktop_notifications_enabled: c.desktop_notifications_enabled !== false };
}
function managedFile(key: string, file: string) {
  let backups: string[] = [];
  try { backups = fs.readdirSync(path.dirname(file)).filter(n => n.startsWith(path.basename(file) + '.wish-backup-')).sort().reverse().map(n => path.join(path.dirname(file), n)); } catch { /* Not created. */ }
  return { key, path: file, exists: fs.existsSync(file), backups, latestBackup: backups[0] ?? null };
}

const linkName = 'Thaliris Observatory.lnk';
async function shortcuts() {
  const home = os.homedir();
  const startMenu = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', linkName);
  const desktop = path.join(home, 'Desktop', linkName);
  const info = (file: string) => ({ path: file, exists: fs.existsSync(file), target: null, icon: null, targetExists: null, iconExists: null });
  if (process.platform !== 'win32') return { startMenu: info(startMenu), desktop: info(desktop) };
  const inspect = `
    $ErrorActionPreference='Stop'
    [Console]::OutputEncoding=[Text.Encoding]::UTF8
    $desktop=[Environment]::GetFolderPath('DesktopDirectory')
    if (!$desktop) { $desktop=Join-Path $env:USERPROFILE 'Desktop' }
    $files=@{startMenu=$env:OBS_SHORTCUT_START;desktop=(Join-Path $desktop 'Thaliris Observatory.lnk')}
    $sh=New-Object -ComObject WScript.Shell
    $result=@{}
    foreach ($key in $files.Keys) {
      $f=$files[$key]; $e=Test-Path -LiteralPath $f -PathType Leaf
      $item=@{path=$f;exists=$e;target=$null;icon=$null;targetExists=$null;iconExists=$null}
      if ($e) {
        $lnk=$sh.CreateShortcut($f)
        $item.target=$lnk.TargetPath; $item.icon=$lnk.IconLocation
        $item.targetExists=!!($item.target -and (Test-Path -LiteralPath $item.target -PathType Leaf))
        $icon=($item.icon -replace ',\\s*-?\\d+$','').Trim('"')
        $item.iconExists=!!($icon -and (Test-Path -LiteralPath $icon -PathType Leaf))
      }
      $result[$key]=$item
    }
    $result | ConvertTo-Json -Compress -Depth 3
  `;
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', inspect],
      { env: { ...process.env, OBS_SHORTCUT_START: startMenu }, windowsHide: true, timeout: 5000 });
    return JSON.parse(stdout.replace(/^\uFEFF/, ''));
  } catch { return { startMenu: info(startMenu), desktop: info(desktop) }; }
}

type Diagnostics = () => { port: number; indexing: unknown; collectors: unknown };
export class ConfigCenter {
  private rt: Runtime;
  private diagnostic: Diagnostics;
  private refresh: (toggle?: boolean) => void;
  private fetcher: typeof fetch;
  constructor(rt: Runtime, diagnostics: Diagnostics, refresh: (toggle?: boolean) => void, fetcher: typeof fetch = fetch) {
    this.rt = rt; this.diagnostic = diagnostics; this.refresh = refresh; this.fetcher = fetcher;
  }

  async get() {
    const rt = this.rt, c = rt.config, files = pathsFor(rt);
    const meta = (applyMode: 'hot' | 'external' | 'restart', ...paths: string[]) => ({ applyMode, paths });
    const harness = harnessRoles(rt);
    const rules = ['.claude/CLAUDE.md', '.gemini/GEMINI.md', '.gemini/config/GEMINI.md'].map(n => path.join(os.homedir(), n));
    const managedFiles = [...Object.entries(files).map(([key, file]) => managedFile(key, file)),
      ...rules.map(file => managedFile('clientRules', file))];
    const mode = process.env.OBSERVATORY_UI_MODE === 'vite-hmr' ? 'vite-hmr' : 'static-dist';
    return {
      system: { port: c.port, claudeHome: c.claudeHome, codexHome: c.codexHome, thalirisHome: c.thalirisHome,
        thalirisAutoDiscover: c.thalirisAutoDiscover, codexIncludeZst: c.codexIncludeZst, maxCodexFileMB: c.maxCodexFileMB,
        allowDangerousRunModes: c.allowDangerousRunModes, ...meta('restart', files.config) },
      provider: { ...provider(rt), ...meta('hot', files.config, files.secrets) },
      harnessRoles: { ...harness, ...meta('external', harness.codex.configPath, ...harness.codex.roles.map(r => r.filePath), harness.claude.configPath, harness.antigravity.configPath) },
      prompts: { ...Object.fromEntries(promptKeys.map(key => {
        const value = readPrompt(rt.home, key), defaultValue = defaultPrompts[key];
        return [key, { key, label: labels[key], value, defaultValue, isCustomized: value !== defaultValue, applyMode: key === 'wishRules' ? 'external' : 'hot', storagePath: files.prompts }];
      })), ...meta('hot', files.prompts) },
      loop: { ...loop(rt), ...meta('hot', files.config) },
      secrets: { webhookSecretConfigured: !!resolveWebhookSecret(rt.home), ...meta('hot', files.secrets) },
      wakeRelay: { ...wakeRelay(rt), ...meta('hot', files.config), sidecarProbe: '/api/config/probe-sidecar' },
      environment: { ...meta('external', rt.home), thalirisWorkspaces: c.thalirisWorkspaces, managedFiles,
        diagnostics: { node: process.version, home: rt.home, codexExecutable: c.codexCommand[0], ...this.diagnostic() },
        frontendMode: mode, devOrigin: mode === 'vite-hmr' ? (process.env.OBSERVATORY_DEV_ORIGIN || DEFAULT_VITE_ORIGIN) : null,
        shortcuts: await shortcuts() },
    };
  }

  save(section: string, data: unknown) {
    const rt = this.rt, files = pathsFor(rt);
    const settings: Setting[] = [];
    const edits = [];
    const set = (keys: string[], value: unknown) => settings.push({ path: keys, value });
    if (section === 'provider') {
      validProvider(data);
      const { apiKey, clearApiKey, ...entries } = data;
      for (const [k, v] of Object.entries(entries)) set(['wish_loop', k], v);
      if (apiKey || (clearApiKey && fs.existsSync(files.secrets))) edits.push(editSettings(files.secrets,
        [{ path: ['deepseek_api_key'], value: clearApiKey ? undefined : apiKey }]));
    } else if (section === 'loop') {
      keys(data, ['loop_enabled', 'checkpoint_kinds', 'skip_cold_audit_on_internal_review', 'frontend_wish_clients',
        'sentinel_immediate_codes', ...Object.keys(loopBounds)]);
      for (const [k, v] of Object.entries(data)) {
        if (k === 'checkpoint_kinds') list(v, checkpointKinds, k);
        else if (k === 'frontend_wish_clients') list(v, frontendWishClientKinds, k);
        else if (k === 'sentinel_immediate_codes') { if (!validSentinelImmediateCodes(v)) invalid(k); }
        else if (k === 'loop_enabled' || k === 'skip_cold_audit_on_internal_review') bool(v, k);
        else int(v, loopBounds[k][1], loopBounds[k][2], k);
        set(k === 'loop_enabled' ? [k] : ['wish_loop', k], v);
      }
    } else if (section === 'wakeRelay' || section === 'secrets') {
      keys(data, [...(section === 'wakeRelay' ? wakeKeys : []), 'webhookSecret', 'webhookSecretConfigured']);
      for (const [k, v] of Object.entries(data)) {
        if (k === 'webhookSecretConfigured') { bool(v, k); continue; }
        if (k === 'webhookSecret') {
          if (typeof v !== 'string' || !v.trim() || v.length > 4096 || /[\x00-\x1f\x7f]/.test(v)) invalid(k);
          edits.push(editSettings(files.secrets, [{ path: ['wish_wake_webhook_secret'], value: v }]));
        } else if (k === 'wake') {
          keys(v, ['mode']);
          if (typeof v.mode !== 'string' || !wakeModes.includes(v.mode)) invalid('wake mode');
          set(['wish_loop', 'wake', 'mode'], v.mode);
        } else if (k === 'fallback_order') {
          if (!Array.isArray(v)) invalid(k);
          const hosts = v.filter(host => host !== 'notify_only');
          list(hosts, clientKinds.filter(kind => kind !== 'unknown'), k);
          // Both routers exhaust the hosts before issuing the local notification.
          set(['wish_loop', 'wake', k], v.includes('notify_only') ? [...hosts, 'notify_only'] : hosts);
        } else if (k === 'desktop_notifications_enabled') {
          bool(v, k); set([k], v);
        } else {
          if (k === 'timeout_ms') int(v, 1, 600000, k);
          else if (k === 'claude_executable') shortText(v, k);
          else if (k !== 'dsh_url' || v !== '') {
            if (typeof v !== 'string') invalid(k);
            try { trustedLoopback(v); } catch { invalid(k); }
          }
          set(['wish_relay', k], v === '' ? undefined : v);
        }
      }
    } else if (section === 'harnessRoles') {
      edits.push(...editHarness(rt, data));
    } else if (section === 'prompts') {
      keys(data, promptKeys);
      const changes = Object.entries(data).map(([key, value]) => {
        if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > 131072) invalid(key);
        return { path: [key], value };
      });
      if (changes.length) edits.push(editSettings(files.prompts, changes));
    } else throw new InvalidConfig('Unknown or read-only configuration section');

    if (settings.length) edits.push(editSettings(files.config, settings));
    const backups = commitEdits(edits);
    for (const change of settings) {
      let parent: Fields = rt.config as unknown as Fields;
      for (const k of change.path.slice(0, -1)) {
        if (!object(parent[k])) parent[k] = {};
        parent = parent[k] as Fields;
      }
      const k = change.path.at(-1)!;
      if (change.value === undefined) delete parent[k]; else parent[k] = change.value;
    }
    const toggle = settings.find(change => change.path.length === 1 && change.path[0] === 'loop_enabled');
    this.refresh(toggle?.value as boolean | undefined);
    return { ok: true, section, backups };
  }

  reset(data: unknown) {
    keys(data, ['key']);
    if (data.key !== 'all' && !promptKeys.includes(data.key as PromptKey)) invalid('prompt key');
    const file = pathsFor(this.rt).prompts;
    const targets = data.key === 'all' ? promptKeys : [data.key as PromptKey];
    const backups = fs.existsSync(file) ? commitEdits([editSettings(file, targets.map(k => ({ path: [k], value: undefined })))]) : [];
    return { ok: true, backups };
  }

  async syncRules() {
    try {
      const { stdout, stderr } = await exec(process.execPath, [script, '--rules-only'], {
        env: { ...process.env, OBSERVATORY_HOME: this.rt.home }, windowsHide: true, timeout: 30000, encoding: 'utf8',
      });
      return { ok: true, stdout, stderr, backups: [...stdout.matchAll(/^Backup (.+?)\r?$/gm)].map(m => m[1]) };
    } catch {
      // Child failures can contain user-authored settings or credentials.
      return { ok: false, stdout: '', stderr: 'Rule synchronization failed', backups: [] };
    }
  }

  async probeProvider(data: unknown) {
    const input = data ?? {};
    validProvider(input);
    const saved = provider(this.rt);
    const candidate = { ...saved, ...input };
    const model = candidate.ds_model;
    const start = Date.now(), elapsed = () => Date.now() - start;
    const key = input.apiKey || (!input.clearApiKey && localKey(this.rt.home));
    if (typeof key !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(key)) return { ok: false, model, latencyMs: elapsed(), error: 'keyless' };
    try {
      const endpoint = completionEndpoint(candidate.ds_base_url);
      if (!endpoint) return { ok: false, model, latencyMs: elapsed(), error: 'invalid_endpoint' };
      const response = await this.fetcher(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(bounded(candidate.ds_timeout_ms, DEFAULT_WISH_LOOP.dsTimeoutMs, 1, 60000)),
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 1, ...(candidate.ds_reasoning_effort === 'disabled' ? { thinking: { type: 'disabled' } } : { reasoning_effort: candidate.ds_reasoning_effort }),
          messages: [{ role: 'user', content: 'ping' }] }) });
      await response.body?.cancel();
      return { ok: response.ok, model, status: response.status, latencyMs: elapsed(), ...(!response.ok && { error: 'provider_http_error' }) };
    } catch { return { ok: false, model, latencyMs: elapsed(), error: 'provider_unreachable' }; }
  }

  async probeSidecar() {
    const start = Date.now();
    let url = '';
    try {
      const base = trustedLoopback(process.env.WISH_RELAY_ANTIGRAVITY_URL ?? wakeRelay(this.rt).antigravity_url);
      url = new URL('/health', base.origin).href;
      const response = await this.fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      return { ok: response.ok, url, status: response.status, latencyMs: Date.now() - start, ...(!response.ok && { error: 'sidecar_http_error' }) };
    } catch { return { ok: false, url, latencyMs: Date.now() - start, error: 'sidecar_unreachable' }; }
  }
}
