import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ANTIGRAVITY_EXE_SEGMENTS, DEFAULT_BACKEND_MODES, DEFAULT_BACKEND_PLUGINS, DEFAULT_DEEPSEEK_BASE_URL, DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_HANDOFF, DEFAULT_IDENTITY, DEFAULT_LOOPBACK_HOST,
  DEFAULT_OBSERVATORY_DIRNAME, DEFAULT_OBSERVATORY_PORT, DEFAULT_SESSION_WINDOWS, DEFAULT_SIDECAR_PORT, DEFAULT_SIDECAR_URL,
  DEFAULT_VITE_ORIGIN, DEFAULT_VITE_PORT, DEFAULT_WISH_LOOP, defaultAntigravityExecutable, resolveObservatoryHome,
} from '../../shared/defaults.mjs';
import { defaultConfig, effectiveWishLoopPolicy, loadRuntime } from '../src/config.ts';
import { completionEndpoint, evaluationPacketBytes } from '../src/wish/evaluator.ts';
import { rmrf, tmpDir } from './helpers.ts';

test('shared defaults are identical through ESM and synchronous CommonJS and drive runtime fallbacks', t => {
  const require = createRequire(import.meta.url);
  const commonjs = require('../../shared/defaults.mjs');
  assert.deepEqual(Object.keys(commonjs).sort(), [
    'DEFAULT_ANTIGRAVITY_EXE_SEGMENTS', 'DEFAULT_BACKEND_MODES', 'DEFAULT_BACKEND_PLUGINS', 'DEFAULT_DEEPSEEK_BASE_URL',
    'DEFAULT_DEEPSEEK_MODEL', 'DEFAULT_HANDOFF', 'DEFAULT_IDENTITY', 'DEFAULT_LOOPBACK_HOST',
    'DEFAULT_OBSERVATORY_DIRNAME', 'DEFAULT_OBSERVATORY_PORT', 'DEFAULT_SESSION_WINDOWS', 'DEFAULT_SIDECAR_PORT',
    'DEFAULT_SIDECAR_URL', 'DEFAULT_VITE_ORIGIN', 'DEFAULT_VITE_PORT', 'DEFAULT_WISH_LOOP',
    'defaultAntigravityExecutable', 'resolveObservatoryHome',
  ]);
  assert.equal(commonjs.DEFAULT_WISH_LOOP, DEFAULT_WISH_LOOP);
  assert.equal(commonjs.DEFAULT_IDENTITY, DEFAULT_IDENTITY);
  assert.equal(commonjs.DEFAULT_HANDOFF, DEFAULT_HANDOFF);
  assert.equal(commonjs.DEFAULT_BACKEND_MODES, DEFAULT_BACKEND_MODES);
  assert.deepEqual(defaultConfig().plugins, DEFAULT_BACKEND_PLUGINS);
  for (const [name, value] of Object.entries(DEFAULT_HANDOFF)) assert.equal(defaultConfig()[name as keyof ReturnType<typeof defaultConfig>], value);
  assert.deepEqual(Object.fromEntries(Object.entries(DEFAULT_HANDOFF).filter(([name]) => name.startsWith('handoff_fallback_'))), {
    handoff_fallback_token_budget: 64 * 1024,
    handoff_fallback_message_limit: 128,
  });
  assert.deepEqual([DEFAULT_LOOPBACK_HOST, DEFAULT_OBSERVATORY_PORT, DEFAULT_SIDECAR_PORT, DEFAULT_VITE_PORT], ['127.0.0.1', 7842, 8123, 5173]);
  assert.equal(DEFAULT_SIDECAR_URL, `http://${DEFAULT_LOOPBACK_HOST}:${DEFAULT_SIDECAR_PORT}/wish`);
  assert.equal(DEFAULT_VITE_ORIGIN, `http://${DEFAULT_LOOPBACK_HOST}:${DEFAULT_VITE_PORT}`);
  assert.equal(DEFAULT_OBSERVATORY_DIRNAME, '.thaliris-observatory');
  assert.equal(DEFAULT_DEEPSEEK_BASE_URL, 'https://api.deepseek.com');
  assert.equal(DEFAULT_DEEPSEEK_MODEL, 'deepseek-flash');
  assert.deepEqual(DEFAULT_SESSION_WINDOWS, { liveMs: 120_000, idleMs: 1_800_000, transcriptTailBytes: 4 * 1024 * 1024 });
  assert.deepEqual(DEFAULT_WISH_LOOP, {
    batchMs: 8_000, cadenceSteps: 10, crossModuleFiles: 5, stalledTools: 12, fileHotspotSingleTurnCount: 5, repeatedWorkSingleTurnCount: 4,
    idleWaitSoftlockMs: 30_000, maxRework: 3, maxWakes: 3, compactionLimit: 2, diagnosticBodyLimit: 3_000,
    sentinelErrorThreshold: 2, sentinelImmediateCodes: ['http_401', 'http_403', 'packet_too_large'],
    maxPacketBytes: 24_576, statusCooldownMs: 15_000, frontendWishClients: ['antigravity', 'claude-code', 'claude-desktop'],
    dsReasonMaxBytes: 500, dsMementoItemMaxBytes: 140, dsMementoMaxItems: 3, dsFormatRetries: 1, summaryFieldMaxChars: 160,
    dsTimeoutMs: 15_000, dsMaxTokensDisabled: 384, dsMaxTokensReasoning: 2_048,
    contextPrepEnabled: true, contextPrepTimeoutMs: 3_000, contextPrepMaxIndexBytes: 32 * 1024,
    memoryMaintenanceEnabled: true, memoryMaintenanceTimeoutMs: 10_000, memoryMaintenanceMinChangedLines: 15,
    summaryMaxTokensDisabled: 1_536, wakeTimeoutMs: 5_000, relayTimeoutMs: 125_000, sidecarLockTtlMs: 240_000,
    rpcTimeoutMs: 45_000,
  });
  assert.equal(evaluationPacketBytes, DEFAULT_WISH_LOOP.maxPacketBytes);
  assert.equal(completionEndpoint(undefined), `${DEFAULT_DEEPSEEK_BASE_URL}/chat/completions`);
  assert.equal(defaultConfig().port, DEFAULT_OBSERVATORY_PORT);
  assert.deepEqual(defaultConfig().thalirisWorkspaces, []);
  assert.equal(defaultConfig().thaliris_runner, DEFAULT_IDENTITY.thalirisRunner);
  assert.equal(defaultConfig().identity_draft_max_bytes, DEFAULT_IDENTITY.draftMaxBytes);
  assert.equal(defaultConfig().identity_draft_timeout_ms, DEFAULT_IDENTITY.draftTimeoutMs);
  assert.equal(defaultConfig().identity_cli_timeout_ms, DEFAULT_IDENTITY.cliTimeoutMs);
  assert.deepEqual(defaultConfig().wish_loop, {
    context_prep_enabled: DEFAULT_WISH_LOOP.contextPrepEnabled,
    context_prep_timeout_ms: DEFAULT_WISH_LOOP.contextPrepTimeoutMs,
    context_prep_max_index_bytes: DEFAULT_WISH_LOOP.contextPrepMaxIndexBytes,
    memory_maintenance_enabled: DEFAULT_WISH_LOOP.memoryMaintenanceEnabled,
    memory_maintenance_timeout_ms: DEFAULT_WISH_LOOP.memoryMaintenanceTimeoutMs,
    memory_maintenance_min_changed_lines: DEFAULT_WISH_LOOP.memoryMaintenanceMinChangedLines,
    wake: { mode: 'last_dispatcher' },
  });

  const root = tmpDir();
  const vars = ['OBSERVATORY_HOME', 'LOCALAPPDATA'] as const;
  const prior = vars.map(name => process.env[name]);
  t.after(() => {
    for (const [i, name] of vars.entries()) {
      if (prior[i] === undefined) delete process.env[name];
      else process.env[name] = prior[i];
    }
    rmrf(root);
  });
  delete process.env.OBSERVATORY_HOME;
  delete process.env.LOCALAPPDATA;
  assert.equal(resolveObservatoryHome(), path.join(os.homedir(), DEFAULT_OBSERVATORY_DIRNAME));
  assert.equal(resolveObservatoryHome('~'), os.homedir());
  assert.equal(resolveObservatoryHome('~/portable'), path.join(os.homedir(), 'portable'));
  assert.equal(resolveObservatoryHome('~\\portable'), path.join(os.homedir(), 'portable'));
  assert.deepEqual(DEFAULT_ANTIGRAVITY_EXE_SEGMENTS, ['Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe']);
  assert.equal(defaultAntigravityExecutable(), path.join(os.homedir(), 'AppData', 'Local', ...DEFAULT_ANTIGRAVITY_EXE_SEGMENTS));
  process.env.LOCALAPPDATA = path.join(root, 'local');
  assert.equal(defaultAntigravityExecutable(), path.join(root, 'local', ...DEFAULT_ANTIGRAVITY_EXE_SEGMENTS));
  process.env.OBSERVATORY_HOME = path.join(root, 'env');
  assert.equal(resolveObservatoryHome(), process.env.OBSERVATORY_HOME);
  const runtime = loadRuntime();
  assert.equal(path.join(runtime.home, runtime.config.upload_dir_name!), path.join(process.env.OBSERVATORY_HOME, 'uploads'));
  const override = path.join(root, 'override');
  assert.equal(loadRuntime({}, override).home, override);
});

test('loop policy bounds invalid file values and preserves deliberate empty Sentinel overrides', () => {
  const defaults = effectiveWishLoopPolicy(undefined);
  assert.deepEqual(defaults, {
    compaction_limit: 2, max_wakes: 3, max_rework: 3, sentinel_error_threshold: 2,
    sentinel_immediate_codes: ['http_401', 'http_403', 'packet_too_large'],
  });
  assert.deepEqual(effectiveWishLoopPolicy({
    compaction_limit: 1.5, max_wakes: Infinity, max_rework: -1, sentinel_error_threshold: 1001,
    sentinel_immediate_codes: ['timeout', 'unknown_code'],
  }), defaults);
  assert.deepEqual(effectiveWishLoopPolicy({
    compaction_limit: 1, max_rework: 0, sentinel_error_threshold: 1000, sentinel_immediate_codes: [],
  }), { ...defaults, compaction_limit: 1, max_rework: 0, sentinel_error_threshold: 1000, sentinel_immediate_codes: [] });
});

test('server version reads root package metadata at module initialization', async t => {
  const packageFile = fileURLToPath(new URL('../../package.json', import.meta.url));
  const originalRead = fs.readFileSync;
  let packageReads = 0;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof originalRead>) => {
    if (typeof args[0] === 'string' && path.resolve(args[0]) === packageFile) {
      packageReads++;
      return '{"version":"91.12.34-fixture"}';
    }
    return originalRead(...args);
  });
  const server = await import(new URL('../src/http/server.ts?version-fixture', import.meta.url).href);
  assert.equal(server.VERSION, '91.12.34-fixture');
  assert.equal(packageReads, 1);
});
