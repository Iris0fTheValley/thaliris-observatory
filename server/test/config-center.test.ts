import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntime } from '../src/config.ts';
import { createApp } from '../src/http/server.ts';
import { ConfigCenter } from '../src/config-center.ts';
import { commitEdits, editSettings } from '../src/config-storage.ts';
import { readPrompt, defaultPrompts } from '../src/wish/prompts.ts';
import { inlineAndSpill } from '../src/wish/evaluator.ts';

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-center-'));
  const env = ['HOME', 'USERPROFILE', 'APPDATA', 'DEEPSEEK_API_KEY', 'OBSERVATORY_HOME', 'WISH_RELAY_ANTIGRAVITY_URL'];
  const prior = new Map(env.map(k => [k, process.env[k]]));
  Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: path.join(root, 'roaming'), OBSERVATORY_HOME: path.join(root, 'obs') });
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.WISH_RELAY_ANTIGRAVITY_URL;
  const rt = loadRuntime({ thalirisWorkspaces: [], port: 0, claudeHome: path.join(root, '.claude'), codexHome: path.join(root, '.codex'), thalirisHome: path.join(root, '.thaliris') });
  t.after(() => {
    for (const [key, value] of prior) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const center = (fetcher?: typeof fetch) => new ConfigCenter(rt, () => ({ port: 0, indexing: {}, collectors: [] }), () => {}, fetcher);
  return { root, rt, center };
}

test('HTTP config protects every section, validates before touching bytes, preserves configuration and isolates credentials', async t => {
  const { rt } = sandbox(t);
  const before = Buffer.from('\uFEFF{\r\n  "user_owned" : { "style" : "原样" },\r\n  "wish_loop": { "nested" : 12 }\r\n}\r\n');
  fs.writeFileSync(rt.configPath, before);
  const app = createApp(rt, { passive: true, noProcesses: true });
  try {
    const port = await app.listen(0), base = 'http://127.0.0.1:' + port;
    const call = (route: string, method = 'GET', body?: unknown, token = true) => fetch(base + route,
      { method, headers: { 'Content-Type': 'application/json', ...(token && { 'X-Observatory-Token': app.token }) }, body: JSON.stringify(body) });
    for (const [route, method] of [['/api/config', 'GET'], ['/api/config/section/provider', 'PUT'], ['/api/config/probe-sidecar', 'GET'],
      ['/api/config/probe-provider', 'POST'], ['/api/config/prompts/sync-rules', 'POST'], ['/api/config/prompts/reset', 'POST'],
      ['/api/wish/workbench', 'GET'], ['/api/wish/summary', 'POST']]) assert.equal((await call(route, method, undefined, false)).status, 401);
    const section = (key: string, values: unknown) => call('/api/config/section/' + key, 'PUT', values);
    const initial = fs.readdirSync(rt.home);
    for (const [key, body] of [['provider', { apiKey: 'fixture-secret', ds_reasoning_effort: 'surprise' }],
      ['provider', { ds_base_url: 'https://127.0.0.1/' }], ['provider', { ds_timeout_ms: 60001 }], ['loop', { max_packet_bytes: 4095 }],
      ['loop', { ds_format_retries: -1 }], ['loop', { ds_format_retries: 2 }], ['loop', { status_cooldown_ms: -1 }],
      ['loop', { idle_wait_softlock_ms: -1 }], ['loop', { idle_wait_softlock_ms: 2_147_483_648 }],
      ['loop', { compaction_limit: 0 }], ['loop', { sentinel_error_threshold: 1001 }],
      ['loop', { sentinel_immediate_codes: ['timeout', 'timeout'] }], ['loop', { sentinel_immediate_codes: ['invalid'] }],
      ['loop', { ds_memento_max_items: 0 }], ['loop', { summary_field_max_chars: 0 }], ['loop', { frontend_wish_clients: ['unknown'] }],
      ['wakeRelay', { antigravity_url: 'http://example.com' }], ['prompts', { dsSentinel: ' ', wakeReport: 'hello' }],
      ['environment', {}], ['harnessRoles', { claude: {} }]] as const) assert.equal((await section(key, body)).status, 400);
    assert.deepEqual(fs.readdirSync(rt.home), initial);
    assert.deepEqual(fs.readFileSync(rt.configPath), before);
    const result = await section('provider', { apiKey: 'fixture-secret', ds_model: 'new-model', ds_timeout_ms: 60000 });
    assert.equal(result.status, 200);
    const saved = await result.json() as any;
    assert.deepEqual(fs.readFileSync(saved.backups[0]), before);
    assert.ok(!JSON.stringify(saved).includes('fixture-secret'));
    const credential = 'webhook-fixture-value';
    const stored = await section('wakeRelay', { webhookSecret: credential });
    assert.equal(stored.status, 200);
    assert.ok(!(await stored.text()).includes(credential));
    const publicView = await (await call('/api/config')).text();
    assert.ok(!publicView.includes(credential));
    assert.equal(JSON.parse(publicView).secrets.webhookSecretConfigured, true);
    assert.equal(JSON.parse(publicView).wakeRelay.webhookSecretConfigured, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(rt.home, 'wish-secrets.json'), 'utf8')).wish_wake_webhook_secret, credential);
    const text = fs.readFileSync(rt.configPath, 'utf8');
    assert.ok(text.includes('"user_owned" : { "style" : "原样" }'));
    assert.ok(text.includes('"nested" : 12'));
    assert.ok(!text.includes('fixture-secret'));
    const secretFile = path.join(rt.home, 'wish-secrets.json');
    assert.equal(JSON.parse(fs.readFileSync(secretFile, 'utf8')).deepseek_api_key, 'fixture-secret');
    const initialLoop = JSON.parse(publicView).loop;
    assert.deepEqual(initialLoop.frontend_wish_clients, ['antigravity', 'claude-code', 'claude-desktop']);
    assert.equal(initialLoop.status_cooldown_ms, 15_000);
    assert.equal(initialLoop.idle_wait_softlock_ms, 30_000);
    const tunables = { status_cooldown_ms: 40, idle_wait_softlock_ms: 0, frontend_wish_clients: ['gemini-cli'], ds_reason_max_bytes: 17,
      ds_memento_item_max_bytes: 16, ds_memento_max_items: 2, ds_format_retries: 0, summary_field_max_chars: 34,
      compaction_limit: 5, sentinel_error_threshold: 3, sentinel_immediate_codes: ['http_429'] };
    assert.equal((await section('loop', { loop_enabled: true, checkpoint_kinds: ['scope', 'outcome'], max_packet_bytes: 4096, ...tunables })).status, 200);
    assert.equal(app.wish.loop.enabled, true);
    assert.equal(rt.config.wish_loop?.max_packet_bytes, 4096);
    const oversized = await app.wish.loop.evaluator.evaluate({
      contract: { goal: 'x'.repeat(4500), acceptance: ['a'], context_pointers: [], autonomy: 'test' },
      checkpoint: 'scope', messages: [], diff: '', tests: '', pointers: [],
    });
    assert.ok('unavailable' in oversized && oversized.unavailable === 'packet_too_large');
    assert.equal((await section('wakeRelay', { wake: { mode: 'relay' }, desktop_notifications_enabled: false, fallback_order: ['antigravity'], timeout_ms: 999 })).status, 200);
    assert.equal(rt.config.wish_loop?.wake?.mode, 'relay');
    assert.equal(rt.config.desktop_notifications_enabled, false);
    const snapshot = await (await call('/api/config')).json() as any;
    for (const key of ['provider', 'harnessRoles', 'prompts', 'loop', 'wakeRelay', 'environment']) {
      assert.ok(Array.isArray(snapshot[key].paths)); assert.ok(snapshot[key].applyMode);
    }
    assert.equal(snapshot.environment.diagnostics.port, port);
    assert.equal(snapshot.provider.apiKey.source, 'file');
    assert.ok(!JSON.stringify(snapshot).includes('fixture-secret'));
    assert.equal(snapshot.provider.ds_model, 'new-model');
    assert.equal(snapshot.provider.ds_timeout_ms, 60000);
    assert.equal(snapshot.loop.loop_enabled, true);
    for (const [key, value] of Object.entries(tunables)) {
      assert.deepEqual(snapshot.loop[key], value);
      assert.deepEqual(JSON.parse(fs.readFileSync(rt.configPath, 'utf8').replace(/^\uFEFF/, '')).wish_loop[key], value);
    }
    assert.equal(snapshot.environment.managedFiles.find((row: any) => row.key === 'config').backups.length, 3);
    const stream = await fetch(base + '/api/wish/notifications', {
      headers: { 'X-Observatory-Token': app.token }, signal: AbortSignal.timeout(5000),
    });
    const reader = stream.body!.getReader();
    try {
      await reader.read(); // initial SSE handshake
      app.runs.emit('wishNotice', { event_id: 'suppressed', type: 'waiting_input' });
      assert.equal((await section('wakeRelay', { desktop_notifications_enabled: true })).status, 200);
      app.runs.emit('wishNotice', { event_id: 'enabled', type: 'waiting_input' });
      const frame = new TextDecoder().decode((await reader.read()).value);
      assert.ok(frame.includes('enabled')); assert.ok(!frame.includes('suppressed'));
    } finally { await reader.cancel(); }
    process.env.DEEPSEEK_API_KEY = 'env-fixture-key';
    assert.equal((await section('provider', { clearApiKey: true })).status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(secretFile, 'utf8')), { wish_wake_webhook_secret: credential });
    const env = await (await call('/api/config')).json() as any;
    assert.equal(env.provider.apiKey.source, 'env');
    assert.ok(!JSON.stringify(env).includes('env-fixture-key'));
  } finally { await app.close(); }
});

test('wake relay saves a legacy notify_only order and preserves unrelated edits and host validation', async t => {
  const { rt } = sandbox(t);
  const hosts = ['antigravity', 'claude-code', 'dsh'];
  const legacy = [hosts[0], 'notify_only', ...hosts.slice(1)];
  const originalOrder = JSON.stringify(legacy);
  fs.writeFileSync(rt.configPath, '{"wish_loop":{"wake":{"private_setting" : 42,"mode":"relay","fallback_order":' + originalOrder + '}}}');
  const loaded = loadRuntime({ port: 0, thalirisWorkspaces: [] }, rt.home);
  const app = createApp(loaded, { passive: true, noProcesses: true });
  try {
    const base = 'http://127.0.0.1:' + await app.listen(0);
    const headers = { 'X-Observatory-Token': app.token, 'Content-Type': 'application/json' };
    const save = (value: unknown) => fetch(base + '/api/config/section/wakeRelay', { method: 'PUT', headers, body: JSON.stringify(value) });
    const read = async () => {
      const response = await fetch(base + '/api/config', { headers });
      assert.equal(response.status, 200);
      return (await response.json() as Awaited<ReturnType<ConfigCenter['get']>>).wakeRelay;
    };
    assert.deepEqual((await read()).fallback_order, legacy);
    assert.equal((await save({ desktop_notifications_enabled: false })).status, 200);
    assert.ok(fs.readFileSync(rt.configPath, 'utf8').includes(originalOrder));
    const { paths, applyMode, sidecarProbe, ...settings } = await read();
    assert.equal((await save(settings)).status, 200);
    const expected = [...hosts, 'notify_only'];
    assert.deepEqual((await read()).fallback_order, expected);
    assert.deepEqual(loadRuntime({}, rt.home).config.wish_loop?.wake?.fallback_order, expected);
    assert.ok(fs.readFileSync(rt.configPath, 'utf8').includes('"private_setting" : 42'));
    const before = fs.readFileSync(rt.configPath), entries = fs.readdirSync(rt.home);
    for (const invalid of [['unknown'], ['unlisted'], ['notify_only', hosts[0], hosts[0]]]) {
      assert.equal((await save({ timeout_ms: 100, fallback_order: invalid })).status, 400);
    }
    assert.equal((await save({ fallback_order: ['notify_only'], extra: true })).status, 400);
    assert.deepEqual(fs.readFileSync(rt.configPath), before);
    assert.deepEqual(fs.readdirSync(rt.home), entries);
    assert.deepEqual((await read()).fallback_order, expected);
    assert.equal((await save({ fallback_order: ['notify_only'] })).status, 200);
    assert.deepEqual((await read()).fallback_order, ['notify_only']);
  } finally { await app.close(); }
});

test('multi-file transaction validates staged bytes and rolls back verified commits on readback failure', t => {
  const { root } = sandbox(t);
  const original = Buffer.from('{ "mine" : 7 }\r\n');
  const files = ['config', 'secrets'].map(n => path.join(root, n));
  const edits = files.map(file => { fs.writeFileSync(file, original); return editSettings(file, [{ path: ['change'], value: 1 }]); });
  const validate = edits[1].validate;
  edits[1].validate = bytes => {
    validate(bytes);
    if (fs.readFileSync(files[1]).equals(bytes)) throw new Error('injected readback failure');
  };
  assert.throws(() => commitEdits(edits), /injected readback failure/);
  for (const file of files) assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.readdirSync(root).filter(n => n.includes('.tmp-')).length, 0);
  for (const file of fs.readdirSync(root).filter(n => n.includes('.wish-backup-'))) assert.deepEqual(fs.readFileSync(path.join(root, file)), original);
});

test('Codex defaults and inherited overrides preserve exact TOML bytes, including nested and multiline impostors', async t => {
  const { rt, center } = sandbox(t);
  const agents = path.join(rt.config.codexHome, 'agents');
  fs.mkdirSync(agents, { recursive: true });
  const host = path.join(rt.config.codexHome, 'config.toml'), role = path.join(agents, 'thaliris-reviewer.toml');
  const source = '\uFEFFdescription="""\r\nmodel = "old"\r\n"""\r\nmodel = "old"   # keep\r\n[inner]\r\nmodel = "old"\r\n';
  fs.writeFileSync(host, source);
  fs.writeFileSync(role, 'name = "审查者"\r\nmodel = \'small\' # comment\r\n');
  const service = center();
  const backups = service.save('harnessRoles', { codex: { defaultModel: 'new', defaultReasoningEffort: 'high', roles: [{ id: 'thaliris-reviewer', model: '', reasoningEffort: 'medium' }] } }).backups;
  assert.equal(backups.length, 2);
  assert.equal(fs.readFileSync(backups[0], 'utf8'), source);
  assert.equal(fs.readFileSync(host, 'utf8'), source.replace('\uFEFF', '\uFEFFmodel_reasoning_effort = "high"\r\n').replace('model = "old"   # keep', 'model = "new"   # keep'));
  assert.equal(fs.readFileSync(role, 'utf8'), 'model_reasoning_effort = "medium"\r\nname = "审查者"\r\n # comment\r\n');
  const listing = (await service.get()).harnessRoles;
  assert.equal(listing.codex.roles[0].model, '');
  assert.equal(listing.codex.roles[0].name, '审查者');
  assert.equal(listing.claude.detected, false);
  assert.equal(listing.antigravity.writable, false);
  assert.throws(() => service.save('harnessRoles', { codex: { roles: [{ id: '../../anything', model: 'other' }] } }));
  assert.equal(fs.readdirSync(agents).length, 2);
});

test('provider probes use saved defaults or candidate keys, sidecar stays on loopback, neither writes', async t => {
  const { rt, center } = sandbox(t);
  let status = 200;
  const calls: { url: string; init?: RequestInit }[] = [];
  const service = center(async (url, init) => { calls.push({ url: String(url), init }); return new Response('ignored', { status }); });
  service.save('provider', { apiKey: 'stored-fixture', ds_model: 'test-model' });
  const config = fs.readFileSync(rt.configPath), secrets = fs.readFileSync(path.join(rt.home, 'wish-secrets.json')), entries = fs.readdirSync(rt.home);
  const makeTimeout = AbortSignal.timeout;
  const timeouts = t.mock.method(AbortSignal, 'timeout', (ms: number) => makeTimeout(ms));
  assert.equal((await service.probeProvider({})).ok, true);
  assert.equal(new Headers(calls[0].init?.headers).get('Authorization'), 'Bearer stored-fixture');
  status = 403;
  const failed = await service.probeProvider({ apiKey: 'candidate-fixture', ds_timeout_ms: 60000 });
  assert.ok('status' in failed); assert.equal(failed.status, 403); assert.ok(!JSON.stringify(failed).includes('fixture'));
  assert.equal(calls[1].init?.redirect, 'error');
  assert.deepEqual(timeouts.mock.calls.map(call => call.arguments), [[15000], [60000]]);
  assert.equal(calls[1].init?.signal, timeouts.mock.calls[1].result);
  assert.equal(new Headers(calls[1].init?.headers).get('Authorization'), 'Bearer candidate-fixture');
  await assert.rejects(service.probeProvider({ ds_timeout_ms: 60001 }), /ds_timeout_ms/);
  await assert.rejects(service.probeProvider({ ds_base_url: 'https://metadata.internal' }));
  delete process.env.WISH_RELAY_ANTIGRAVITY_URL;
  const sidecar = await service.probeSidecar();
  assert.ok('status' in sidecar); assert.equal(sidecar.status, 403);
  assert.equal(calls[2].url, 'http://127.0.0.1:8123/health');
  process.env.WISH_RELAY_ANTIGRAVITY_URL = 'http://evil.example';
  assert.equal((await service.probeSidecar()).ok, false);
  assert.equal(calls.length, 3);
  assert.deepEqual(fs.readdirSync(rt.home), entries);
  assert.deepEqual(fs.readFileSync(rt.configPath), config);
  assert.deepEqual(fs.readFileSync(path.join(rt.home, 'wish-secrets.json')), secrets);
});

test('four prompt overrides hot-read, reset, preserve unrelated bytes and sync only into a sandbox user profile', async t => {
  const { root, rt, center } = sandbox(t);
  // setup-wish resolves its target user profile via os.homedir().
  assert.equal(os.homedir(), root);
  const service = center(), file = path.join(rt.home, 'wish-prompts.json');
  fs.writeFileSync(file, '{ "future" : true }\n');
  service.save('prompts', { wishRules: '测试规则\n', dsSentinel: '自定义哨兵', coldSummary: 'summary', wakeReport: 'wake' });
  assert.equal(readPrompt(rt.home, 'dsSentinel'), '自定义哨兵');
  const claude = path.join(root, '.claude', 'CLAUDE.md');
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.writeFileSync(claude, 'user rules\n');
  const sync = await service.syncRules();
  assert.equal(sync.ok, true);
  assert.ok(fs.readFileSync(claude, 'utf8').includes('测试规则'));
  assert.ok(sync.backups.some(file => fs.readFileSync(file, 'utf8') === 'user rules\n'));
  assert.equal(service.reset({ key: 'dsSentinel' }).backups.length, 1);
  assert.equal(readPrompt(rt.home, 'dsSentinel'), defaultPrompts.dsSentinel);
  assert.equal(readPrompt(rt.home, 'wakeReport'), 'wake');
  service.reset({ key: 'all' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { future: true });
  assert.ok(fs.readFileSync(file, 'utf8').includes('"future" : true'));
  const contract = { goal: 'x'.repeat(4500), acceptance: ['a'], context_pointers: [], autonomy: 'a' };
  const packet = { contract, messages: [], checkpoint: 'scope', diff: '', tests: '', pointers: [] };
  assert.throws(() => inlineAndSpill(packet, p => p, 4096), /4096/);
  assert.ok(inlineAndSpill(packet, p => p, 65536).includes(contract.goal));
});
