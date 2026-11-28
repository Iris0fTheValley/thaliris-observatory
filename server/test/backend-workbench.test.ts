import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DEFAULT_HANDOFF } from '../../shared/defaults.mjs';
import { createApp } from '../src/http/server.ts';
import { NativeClient } from '../src/wish/native.ts';
import { buildHandoff, contextUsage, handoffReason } from '../src/wish/handoff.ts';
import { auditSnapshot } from '../src/wish/audit-snapshot.ts';
import type { LoopFrame } from '../src/wish/loop.ts';
import { wishSessionKey } from '../src/wish/wake.ts';
import { buildWorld, rmrf } from './helpers.ts';

class WorkbenchNative extends NativeClient {
  calls: Array<{ method: string; params: any }> = [];
  threads = new Map<string, { id: string; projectId?: string; turns: any[] }>();
  workspace: string;
  constructor(rt: NativeClient['rt'], workspace: string) {
    super(rt);
    this.workspace = workspace;
  }
  override async listDesktopProjects() {
    return [{ id: 'desktop', nativeId: 'project', roots: [{ path: this.workspace }] }];
  }
  override async listProjects() {
    return [{ id: 'project', roots: [{ path: this.workspace }] }];
  }
  override async connect() {}
  override close() {}
  override async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (method === 'thread/start') {
      const thread = { id: 'thread-' + (this.threads.size + 1), projectId: params.projectId, turns: [] };
      this.threads.set(thread.id, thread);
      return { thread };
    }
    const thread = this.threads.get(params.threadId);
    if (method === 'thread/resume' || method === 'thread/read') return { thread };
    if (method === 'thread/unsubscribe') {
      this.emit('fixtureThreadUnsubscribe', params.threadId);
      return { status: 'unsubscribed' };
    }
    if (method === 'turn/start' && thread) {
      const turn = { id: thread.id + '-turn-' + (thread.turns.length + 1), status: 'inProgress', items: [{ type: 'userMessage', content: params.input }] };
      thread.turns.push(turn);
      this.emit('fixtureTurnStart', params);
      return { turn };
    }
    if (method === 'turn/steer') return { turnId: params.expectedTurnId };
    if (method === 'thread/compact/start') return {};
    throw new Error('Unexpected native method ' + method);
  }
  complete(threadId: string, tokens?: number) {
    const turn = this.threads.get(threadId)!.turns.at(-1)!;
    if (tokens !== undefined) this.emit('notification', { method: 'thread/tokenUsage/updated',
      params: { threadId, turnId: turn.id, tokenUsage: { last: { totalTokens: tokens }, modelContextWindow: 100 } } });
    turn.status = 'completed';
    this.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
  }
  async nextTurn() {
    const [params] = await once(this, 'fixtureTurnStart', { signal: AbortSignal.timeout(8_000) });
    return params;
  }
}

async function setup(loop = false, workbenchFetch?: typeof fetch) {
  const w = buildWorld();
  const workspace = path.join(w.root, 'work');
  fs.mkdirSync(workspace);
  const native = new WorkbenchNative(w.rt, workspace);
  const packets: Array<{ text: string; target?: string }> = [];
  w.rt.config.handoff_idle_ms = 0;
  w.rt.config.loop_enabled = loop;
  if (loop) {
    w.rt.config.wish_loop!.checkpoint_kinds = [];
    w.rt.config.wish_loop!.memory_maintenance_enabled = false;
  }
  w.rt.config.wish_loop!.context_prep_enabled = false;
  const app = createApp(w.rt, {
    passive: true, noProcesses: true, token: 'workbench-test',
    wishClients: { controller: native, auditor: new WorkbenchNative(w.rt, workspace) },
    workbenchNative: () => native,
    workbenchFetch,
    identity: { commandAvailable: () => true },
    relayDriver: () => ({ async send(packet) {
      packets.push({ text: packet.relay.text, target: packet.target_session_id });
      return { status: 'completed', session_id: packet.target_session_id ?? 'relay-' + packets.length, result: 'peer response', desktop_visibility: 'unknown' };
    } }),
  });
  const url = 'http://127.0.0.1:' + await app.listen(0);
  const post = (route: string, body: object) => fetch(url + route, { method: 'POST',
    headers: { 'x-observatory-token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { w, workspace, native, packets, app, url, post, cleanup: async () => { await app.close(); rmrf(w.root); } };
}

test('workbench registry resolves live replacement and attaches native Codex images before safe compaction', async () => {
  const x = await setup();
  try {
    const config = JSON.parse(fs.readFileSync(x.w.rt.configPath, 'utf8'));
    config.plugins = { claude: false, editor: { driver: 'codex', label: 'Local editor', modes: ['direct'] } };
    fs.writeFileSync(x.w.rt.configPath, JSON.stringify(config));
    const resources = await (await fetch(x.url + '/api/plugins')).json() as any;
    assert.ok(!resources.plugins.some((p: any) => p.id === 'claude'));
    const plugin = resources.plugins.find((p: any) => p.id === 'editor');
    assert.equal(plugin.driver, 'codex');
    assert.deepEqual(plugin.modes, ['direct']);
    assert.deepEqual(plugin.capabilities, { nativeImage: true, nativeCompact: true, nativeOpen: true });
    const upload = await x.post('/api/workbench/uploads', { name: '../sample.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' });
    assert.equal(upload.status, 201);
    const image = await upload.json() as any;
    assert.equal(image.name, 'sample.png');
    assert.equal(image.isImage, true);
    assert.equal(image.absolutePath, path.join(x.w.rt.home, 'uploads', image.id, 'sample.png'));
    assert.deepEqual(fs.readFileSync(image.absolutePath), Buffer.from('iVBORw0KGgo=', 'base64'));
    const selection = { workspace: x.workspace, pluginId: 'editor', mode: 'direct' };
    const response = await x.post('/api/workbench/turn', { ...selection, text: 'Look at the image', model: 'local-model', reasoningEffort: 'high', attachments: [image] });
    assert.equal(response.status, 200);
    const receipt = await response.json() as any;
    const send = x.native.calls.find(call => call.method === 'turn/start')!;
    assert.equal(send.params.effort, 'high');
    assert.equal(send.params.model, 'local-model');
    assert.deepEqual(send.params.input.at(-1), { type: 'localImage', path: image.absolutePath });
    assert.equal((await x.post('/api/workbench/command', { ...selection, command: 'new' })).status, 409);
    assert.equal((await x.post('/api/workbench/command', { ...selection, command: 'compact' })).status, 409);
    x.native.complete(receipt.sessionId);
    const compact = await x.post('/api/workbench/command', { ...selection, command: 'compact' });
    assert.equal(compact.status, 200);
    assert.deepEqual(x.native.calls.at(-1), { method: 'thread/compact/start', params: { threadId: receipt.sessionId } });
    assert.equal((await compact.json() as any).outcome, 'compacting');
    assert.equal((await x.post('/api/workbench/turn', { ...selection, text: 'Wait for compaction' })).status, 409);
    x.native.emit('notification', { method: 'thread/compacted', params: { threadId: receipt.sessionId } });
    assert.equal((await x.post('/api/workbench/turn', { ...selection, text: 'After native compaction' })).status, 200);
    config.plugins.editor = false;
    fs.writeFileSync(x.w.rt.configPath, JSON.stringify(config));
    assert.equal((await x.post('/api/workbench/turn', { ...selection, text: 'Disabled' })).status, 404);
  } finally { await x.cleanup(); }
});

test('workbench accepts bounded authenticated upload formats and mentions only contained sources', async () => {
  const x = await setup();
  try {
    x.w.rt.config.upload_max_bytes = 16;
    x.w.rt.config.upload_dir_name = 'test-uploads';
    const uploads = '/api/workbench/uploads';
    assert.equal((await fetch(x.url + uploads, { method: 'POST', body: 'test' })).status, 401);
    assert.equal((await x.post(uploads, { base64: Buffer.alloc(17).toString('base64') })).status, 413);
    assert.equal((await x.post(uploads, { base64: '====' })).status, 400);
    const form = new FormData();
    form.set('file', new Blob(['multipart'], { type: 'text/plain' }), 'input.txt');
    const multi = await fetch(x.url + uploads, { method: 'POST', headers: { 'x-observatory-token': x.app.token }, body: form });
    assert.equal(multi.status, 201);
    const metadata = await multi.json() as any;
    assert.equal(metadata.absolutePath, path.join(x.w.rt.home, 'test-uploads', metadata.id, 'input.txt'));
    assert.equal(fs.readFileSync(metadata.absolutePath, 'utf8'), 'multipart');
    const raw = await fetch(x.url + uploads + '?name=..%2Fraw.dat', { method: 'POST',
      headers: { 'x-observatory-token': x.app.token, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([1, 2, 3]) });
    assert.equal(raw.status, 201);
    assert.equal((await raw.json() as any).name, 'raw.dat');
    const memory = path.join(x.workspace, '.agent-memory');
    const identity = path.join(x.workspace, '.project-identity');
    fs.mkdirSync(memory);
    fs.mkdirSync(identity);
    fs.writeFileSync(path.join(memory, 'INDEX.md'), '- [Durable clue](clue.md)\n- [Outside](../escaped.md)\n');
    fs.writeFileSync(path.join(memory, 'clue.md'), 'A useful clue');
    fs.writeFileSync(path.join(identity, 'IDENTITY.md'), '# Identity\n\n## UI-12 Visible anchor\n');
    fs.writeFileSync(path.join(x.workspace, 'ok.txt'), 'okay');
    fs.mkdirSync(path.join(x.workspace, 'node_modules'));
    fs.writeFileSync(path.join(x.workspace, 'node_modules', 'private.txt'), 'hidden');
    fs.writeFileSync(path.join(x.workspace, 'escaped.md'), 'outside memory');
    const outside = path.join(x.w.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'hidden.md'), 'outside workspace');
    fs.symlinkSync(outside, path.join(x.workspace, 'symlink'), 'junction');
    const mentions = (await (await fetch(x.url + '/api/workbench/mentions?' + new URLSearchParams({ workspace: x.workspace, q: '' }))).json() as any).mentions;
    assert.deepEqual(mentions.map((item: any) => item.kind), ['identity', 'memory', 'file', 'file']);
    assert.match(mentions[0].path, /--item UI-12$/);
    assert.deepEqual(mentions.slice(1).map((item: any) => item.path), ['.agent-memory/clue.md', 'escaped.md', 'ok.txt']);
  } finally { await x.cleanup(); }
});

test('non-native compaction archives continuity and sends file paths in a fresh peer session', async () => {
  const x = await setup();
  try {
    const image = await (await x.post('/api/workbench/uploads', { name: 'image.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' })).json() as any;
    const opts = { workspace: x.workspace, pluginId: 'antigravity', mode: 'direct' };
    const first = await x.post('/api/workbench/turn', { ...opts, text: 'Initial user goal', attachments: [image] });
    assert.equal(first.status, 200);
    const firstReceipt = await first.json() as any;
    assert.ok(x.packets[0].text.includes(JSON.stringify(image.absolutePath)));
    const command = await x.post('/api/workbench/command', { workspace: x.workspace, command: 'compact' });
    assert.equal(command.status, 200);
    const outcome = await command.json() as any;
    assert.equal(outcome.outcome, 'prepared');
    const repeated = await x.post('/api/workbench/command', { workspace: x.workspace, command: 'compact' });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), outcome);
    const archive = JSON.parse(fs.readFileSync(path.join(x.w.rt.home, 'workbench-handoffs', outcome.archiveId + '.json'), 'utf8'));
    assert.equal(archive.goal, 'Initial user goal');
    assert.equal(archive.prior.session_id, firstReceipt.sessionId);
    assert.equal(archive.remaining_or_unknown.length, 1);
    const second = await x.post('/api/workbench/turn', { ...opts, text: 'Continue user work' });
    assert.equal(second.status, 200);
    assert.notEqual((await second.json() as any).sessionId, firstReceipt.sessionId);
    assert.equal(x.packets[1].target, undefined);
    assert.ok(x.packets[1].text.includes(outcome.archiveId));
  } finally { await x.cleanup(); }
});

test('Wish context pressure injects continuity in the background after native completion', async () => {
  const x = await setup();
  try {
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish' };
    const first = await x.post('/api/workbench/turn', { ...opts, text: 'Keep the active project goal',
      model: 'fixture-model', reasoningEffort: 'high', contextPointers: ['src.ts:7'] });
    assert.equal(first.status, 200, await first.clone().text());
    const receipt = await first.json() as any;
    x.native.emit('notification', { method: 'thread/tokenUsage/updated', params: {
      threadId: receipt.sessionId, turnId: receipt.turnId, tokenUsage: { last: { totalTokens: 80 }, modelContextWindow: 100 },
    } });
    const rejected = await x.post('/api/workbench/command', { ...opts, command: 'handoff' });
    assert.equal(rejected.status, 409);
    assert.equal(x.native.calls.filter(c => c.method === 'thread/start').length, 1);
    const next = x.native.nextTurn();
    x.native.complete(receipt.sessionId);
    const injected = await next;
    assert.notEqual(injected.threadId, receipt.sessionId);
    assert.equal(injected.model, 'fixture-model');
    assert.equal(injected.effort, 'high');
    const prompt = JSON.parse(injected.input[0].text);
    assert.equal(prompt.continuity.reason, 'context');
    assert.equal(prompt.continuity.goal, 'Keep the active project goal');
    assert.equal(prompt.continuity.prior.session_id, receipt.sessionId);
    assert.deepEqual(prompt.continuity.context_pointers, ['src.ts:7']);
    assert.deepEqual(readArchive(x, prompt.continuity.archive_id), prompt.continuity);
    assertContinuationInstruction(prompt.instruction);
    x.native.complete(injected.threadId, 99);
    await delay(30);
    assert.equal(x.native.calls.filter(c => c.method === 'turn/start').length, 2);
    assert.deepEqual(x.app.wish.retiredBindings.map(b => b.threadId), [receipt.sessionId]);
  } finally { await x.cleanup(); }
});

function readArchive(x: Awaited<ReturnType<typeof setup>>, archiveId: string) {
  return JSON.parse(fs.readFileSync(path.join(x.w.rt.home, 'workbench-handoffs', archiveId + '.json'), 'utf8'));
}

function assertContinuationInstruction(instruction: string) {
  assert.match(instruction, /Preserve the existing human authorization, goal, scope, constraints, autonomy and acceptance/);
  assert.match(instruction, /resume any unfinished authorized work now/);
  assert.match(instruction, /When the existing task is complete, report the result and stop/);
}

test('Wish idle expiry injects continuity in the background after the current turn completes', async () => {
  const x = await setup();
  try {
    x.w.rt.config.handoff_idle_ms = 60;
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish' };
    const receipt = await (await x.post('/api/workbench/turn', { ...opts, text: 'Keep the idle project goal' })).json() as any;
    await delay(80);
    assert.equal(x.native.calls.filter(c => c.method === 'turn/start').length, 1);
    const next = x.native.nextTurn();
    x.native.complete(receipt.sessionId);
    await delay(20);
    assert.equal(x.native.calls.filter(c => c.method === 'thread/start').length, 1);
    const injected = await next;
    assert.notEqual(injected.threadId, receipt.sessionId);
    const { continuity, instruction } = JSON.parse(injected.input[0].text);
    assertContinuationInstruction(instruction);
    assert.equal(continuity.reason, 'idle');
    assert.equal(continuity.prior.session_id, receipt.sessionId);
    assert.deepEqual(readArchive(x, continuity.archive_id), continuity);
    x.native.complete(injected.threadId);
    await delay(80);
    assert.equal(x.native.calls.filter(c => c.method === 'turn/start').length, 2);
  } finally { await x.cleanup(); }
});

test('an explicit Wish request can steer an accepted continuity turn in the fresh session', async () => {
  const x = await setup();
  try {
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish' };
    const first = await (await x.post('/api/workbench/turn', { ...opts, text: 'Preserve the project goal' })).json() as any;
    const next = x.native.nextTurn();
    x.native.complete(first.sessionId, 85);
    const injected = await next;
    const followup = await x.post('/api/workbench/turn', { ...opts, text: 'Now apply the user correction' });
    assert.equal(followup.status, 200, await followup.clone().text());
    assert.equal((await followup.json() as any).sessionId, injected.threadId);
    const steer = x.native.calls.find(c => c.method === 'turn/steer')!;
    assert.equal(steer.params.threadId, injected.threadId);
    assert.equal(JSON.parse(steer.params.input[0].text).message, 'Now apply the user correction');
    x.native.complete(injected.threadId);
    assert.equal(Object.values(x.app.wish.bindings)[0].handoffBoundary?.completedTurnId, steer.params.expectedTurnId);
  } finally { await x.cleanup(); }
});

test('Direct Codex late context usage triggers a background turn in a fresh native session', async () => {
  const x = await setup();
  try {
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'direct' };
    const receipt = await (await x.post('/api/workbench/turn', { ...opts, text: 'Keep the direct project goal' })).json() as any;
    const next = x.native.nextTurn();
    x.native.complete(receipt.sessionId);
    x.native.emit('notification', { method: 'thread/tokenUsage/updated', params: {
      threadId: receipt.sessionId, turnId: receipt.turnId, tokenUsage: { last: { totalTokens: 84 }, modelContextWindow: 100 },
    } });
    const injected = await next;
    assert.notEqual(injected.threadId, receipt.sessionId);
    assertContinuationInstruction(injected.input[0].text);
    const packet = JSON.parse(injected.input[0].text.split('\n').at(-1));
    assert.equal(packet.reason, 'context');
    assert.equal(packet.prior.session_id, receipt.sessionId);
    assert.deepEqual(readArchive(x, packet.archive_id), packet);
    x.native.complete(injected.threadId, 99);
    await delay(30);
    assert.equal(x.native.calls.filter(c => c.method === 'turn/start').length, 2);
  } finally { await x.cleanup(); }
});

test('Wish does not roll over detached native history with a newer active turn', async () => {
  const x = await setup(true);
  try {
    x.w.rt.config.handoff_idle_ms = 60;
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish' };
    const receipt = await (await x.post('/api/workbench/turn', { ...opts, text: 'Keep the current goal' })).json() as any;
    const signal = AbortSignal.timeout(8_000);
    const released = once(x.native, 'fixtureThreadUnsubscribe', { signal });
    const refused = once(x.app.runs, 'wishLoopError', { signal });
    x.native.complete(receipt.sessionId);
    assert.deepEqual(await released, [receipt.sessionId]);
    x.native.threads.get(receipt.sessionId)!.turns.push({ id: 'external-turn', status: 'inProgress', items: [] });
    await refused;
    assert.equal(x.native.calls.filter(c => c.method === 'thread/start').length, 1);
    assert.equal(Object.values(x.app.wish.bindings)[0].threadId, receipt.sessionId);
    assert.equal(x.app.wish.retiredBindings.length, 0);
  } finally { await x.cleanup(); }
});

test('fresh independent audit PASS injects a milestone handoff and preserves verified acceptance', async () => {
  const x = await setup(true);
  try {
    for (const args of [['init'], ['add', 'tracked.txt'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fixture']]) {
      if (args[0] === 'add') fs.writeFileSync(path.join(x.workspace, 'tracked.txt'), 'fixture');
      execFileSync('git', args, { cwd: x.workspace, stdio: 'ignore' });
    }
    fs.writeFileSync(path.join(x.workspace, 'handoff-evidence.txt'), 'milestone artifact');
    assert.equal(x.w.rt.config.handoff_on_audit_pass, true);
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish' };
    const receipt = await (await x.post('/api/workbench/turn', { ...opts, text: 'Keep the milestone goal' })).json() as any;
    const [bindingKey, binding] = Object.entries(x.app.wish.bindings)[0];
    x.native.complete(receipt.sessionId);
    const frame: LoopFrame = {
      bindingKey, wishSessionKey: wishSessionKey(x.workspace, 'main'), workspace: x.workspace, session: 'main',
      threadId: receipt.sessionId, turnId: receipt.turnId, runId: receipt.runId, contract: binding.contract!, state: binding.loop!,
    };
    const snapshot = await auditSnapshot(x.workspace);
    assert.ok(snapshot.worktree_fingerprint);
    const next = x.native.nextTurn();
    x.app.wish.loop.auditResult(frame, 'independent-fixture', 'PASS', 'fresh', snapshot, '/api/runs/audit-fixture/events', 'PASS', () => assert.fail('Audit became stale'));
    const injected = await next;
    assert.notEqual(injected.threadId, receipt.sessionId);
    const prompt = JSON.parse(injected.input[0].text);
    assert.equal(prompt.continuity.reason, 'audit_pass');
    assert.equal(prompt.continuity.goal, 'Keep the milestone goal');
    assert.equal(prompt.continuity.acceptance[0].state, 'verified');
    assert.equal(prompt.continuity.acceptance[0].evidence, '/api/runs/audit-fixture/events');
    assert.deepEqual(prompt.continuity.remaining_or_unknown, []);
    assert.equal(prompt.continuity.git_head, snapshot.git_head);
    assert.ok(prompt.continuity.changed_files.includes('handoff-evidence.txt'));
    assertContinuationInstruction(prompt.instruction);
    assert.match(prompt.instruction, /Keep the same authorization after a milestone PASS/);
    assert.deepEqual(readArchive(x, prompt.continuity.archive_id), prompt.continuity);
  } finally { await x.cleanup(); }
});

test('DeepSeek retains more than 32 messages and rotates when provider usage includes a context window', async () => {
  type Message = { role: string; content: string };
  const requests: Message[][] = [];
  const injected = Promise.withResolvers<Message[]>();
  const invalidWindows = [10.5, -100, 0, '100'];
  const x = await setup(false, async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: Message[] };
    requests.push(messages);
    if (requests.length === 19) injected.resolve(messages);
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'response ' + requests.length } }],
      usage: { total_tokens: requests.length >= 18 ? 524_288 : 32_768,
        model_context_window: requests.length >= 18 ? 1_048_576 : invalidWindows[requests.length - 1] },
    });
  });
  try {
    x.w.rt.config.handoff_context_ratio = 0.5;
    fs.writeFileSync(path.join(x.w.rt.home, 'wish-secrets.json'), '{"deepseek_api_key":"fixture-key"}');
    const opts = { workspace: x.workspace, pluginId: 'deepseek', mode: 'direct' };
    let prior;
    for (let turn = 1; turn <= 18; turn++) {
      const sent = await x.post('/api/workbench/turn', { ...opts, text: 'request ' + turn });
      assert.equal(sent.status, 200, await sent.clone().text());
      const receipt = await sent.json() as any;
      assert.equal(receipt.status, 'completed');
      prior ??= receipt.sessionId;
      assert.equal(receipt.sessionId, prior);
    }
    assert.equal(requests[17].length, 35);
    assert.deepEqual(requests[17][0], { role: 'user', content: 'request 1' });
    const background = await Promise.race([injected.promise, delay(8_000, undefined, { ref: false })]);
    assert.equal(background?.length, 1);
    assertContinuationInstruction(background![0].content);
    const packet = JSON.parse(background![0].content.split('\n').at(-1)!);
    assert.equal(packet.reason, 'context');
    assert.equal(packet.prior.session_id, prior);
    assert.deepEqual(readArchive(x, packet.archive_id), packet);
    assert.deepEqual(JSON.parse(fs.readFileSync(packet.prior.transcript_path, 'utf8')),
      [...requests[17], { role: 'assistant', content: 'response 18' }]);
    await delay(30);
    assert.equal(requests.length, 19);
    const followup = await x.post('/api/workbench/turn', { ...opts, text: 'user request after continuity' });
    assert.equal(followup.status, 200, await followup.clone().text());
    assert.notEqual((await followup.json() as any).sessionId, prior);
    assert.deepEqual(requests[19], [...background!, { role: 'assistant', content: 'response 19' },
      { role: 'user', content: 'user request after continuity' }]);
  } finally { await x.cleanup(); }
});

test('DeepSeek standard token usage reaches the default fallback budget and injects archived continuity', async () => {
  type Message = { role: string; content: string };
  const requests: Message[][] = [];
  const injected = Promise.withResolvers<Message[]>();
  const budget = 64 * 1024;
  const x = await setup(false, async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: Message[] };
    requests.push(messages);
    if (requests.length === 3) injected.resolve(messages);
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'response ' + requests.length } }],
      usage: { total_tokens: requests.length === 1 ? budget - 1 : budget },
    });
  });
  try {
    x.w.rt.config.handoff_idle_ms = DEFAULT_HANDOFF.handoff_idle_ms;
    fs.writeFileSync(path.join(x.w.rt.home, 'wish-secrets.json'), '{"deepseek_api_key":"fixture-key"}');
    const opts = { workspace: x.workspace, pluginId: 'deepseek', mode: 'direct' };
    const first = await x.post('/api/workbench/turn', { ...opts, text: 'Continue the provider task' });
    assert.equal(first.status, 200, await first.clone().text());
    const prior = await first.json() as { sessionId: string; status: string };
    assert.equal(prior.status, 'completed');
    const second = await x.post('/api/workbench/turn', { ...opts, text: 'Complete the remaining work' });
    assert.equal(second.status, 200, await second.clone().text());
    const receipt = await second.json() as { sessionId: string; status: string };
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.sessionId, prior.sessionId);
    assert.deepEqual(requests[1], [
      { role: 'user', content: 'Continue the provider task' },
      { role: 'assistant', content: 'response 1' },
      { role: 'user', content: 'Complete the remaining work' },
    ]);
    const background = await Promise.race([injected.promise, delay(8_000, undefined, { ref: false })]);
    assert.equal(background?.length, 1);
    assertContinuationInstruction(background![0].content);
    const packet = JSON.parse(background![0].content.split('\n').at(-1)!);
    assert.equal(packet.reason, 'context');
    assert.equal(packet.goal, 'Continue the provider task');
    assert.equal(packet.prior.session_id, prior.sessionId);
    assert.deepEqual(readArchive(x, packet.archive_id), packet);
    assert.deepEqual(JSON.parse(fs.readFileSync(packet.prior.transcript_path, 'utf8')),
      [...requests[1], { role: 'assistant', content: 'response 2' }]);
  } finally { await x.cleanup(); }
});

test('DeepSeek rotates a custom model using standard token usage and the configured driver context window', async () => {
  const requests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const injected = Promise.withResolvers<void>();
  const x = await setup(false, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 2) injected.resolve();
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'custom model response' } }],
      usage: { total_tokens: 50 },
    });
  });
  try {
    x.w.rt.config.handoff_context_ratio = 0.5;
    const options = { endpoint: 'https://provider.example/v1', context_window: 100 };
    x.w.rt.config.plugins = { ...x.w.rt.config.plugins, 'custom-peer': { driver: 'deepseek', options } };
    fs.writeFileSync(path.join(x.w.rt.home, 'wish-secrets.json'), '{"deepseek_api_key":"fixture-key"}');
    const sent = await x.post('/api/workbench/turn', { workspace: x.workspace, pluginId: 'custom-peer',
      mode: 'direct', model: 'vendor/custom-model', text: 'custom model request' });
    assert.equal(sent.status, 200, await sent.clone().text());
    assert.equal((await sent.json() as any).status, 'completed');
    await Promise.race([injected.promise, delay(8_000, undefined, { ref: false })]);
    assert.deepEqual(requests.map(request => request.model), ['vendor/custom-model', 'vendor/custom-model']);
    assert.deepEqual(requests[0].messages, [{ role: 'user', content: 'custom model request' }]);
    assert.equal(requests[1].messages.length, 1);
    const packet = JSON.parse(requests[1].messages[0].content.split('\n').at(-1)!);
    assert.equal(packet.reason, 'context');
    assert.deepEqual(readArchive(x, packet.archive_id), packet);
  } finally { await x.cleanup(); }
});

test('handoff packet is stable and carries Phase 2A memory and identity evidence', async () => {
  const x = await setup();
  try {
    x.w.rt.config.wish_loop!.context_prep_enabled = true;
    x.w.rt.config.handoff_idle_ms = 100;
    x.w.rt.config.handoff_on_audit_pass = true;
    assert.equal(handoffReason(x.w.rt, { completedAt: 100 }, 200), 'idle');
    assert.equal(handoffReason(x.w.rt, { completedAt: 100, milestone: true }, 100), 'audit_pass');
    assert.equal(handoffReason(x.w.rt, { contextTokens: 90, contextWindow: 100 }, 200), undefined);
    const tokensOnly = contextUsage({ last: { totalTokens: 50 } });
    assert.deepEqual(tokensOnly, { contextTokens: 50 });
    Object.assign(x.w.rt.config, { handoff_fallback_token_budget: 50, handoff_fallback_message_limit: 4 });
    assert.equal(handoffReason(x.w.rt, { completedAt: 100, ...tokensOnly, contextMessageCount: 2 }, 100), 'context');
    assert.equal(handoffReason(x.w.rt, { completedAt: 100, contextMessageCount: 4 }, 100), 'context');
    assert.equal(handoffReason(x.w.rt, { completedAt: 100, ...tokensOnly, contextWindow: 100, contextMessageCount: 4 }, 100), undefined);
    const memory = path.join(x.workspace, '.agent-memory');
    const identity = path.join(x.workspace, '.project-identity');
    fs.mkdirSync(memory);
    fs.mkdirSync(identity);
    fs.writeFileSync(path.join(memory, 'INDEX.md'), '- [Prior context](prior.md)\n');
    fs.writeFileSync(path.join(memory, 'prior.md'), 'Preserved prior context');
    fs.writeFileSync(path.join(identity, 'IDENTITY.md'), '## UI-12 Preserve identity\n');
    const source = { workspace: x.workspace, session: 'main', sessionId: 'prior-session', runId: 'prior-run',
      contract: { goal: 'Keep goal', autonomy: 'Existing bounds', acceptance: ['Inspect unresolved acceptance'], context_pointers: ['src.ts:7'] },
      memoryAtStart: [], trajectory: { failures: ['Keep the close barrier'] } };
    const adapters = { getKey: () => 'test-key', fetcher: async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify({ memory_paths: ['.agent-memory/prior.md'], identity_items: ['UI-12'] }) } }] })) };
    const first = await buildHandoff(x.w.rt, source, 'audit_pass', adapters);
    assert.deepEqual(await buildHandoff(x.w.rt, source, 'audit_pass', adapters), first);
    assert.deepEqual(first.memento.new_memory_entries, ['.agent-memory/prior.md']);
    assert.ok(first.context_pointers.includes('.agent-memory/prior.md'));
    assert.ok(first.context_pointers.some(pointer => pointer.includes('--item UI-12')));
    assert.ok(first.context_pointers.includes('src.ts:7'));
  } finally { await x.cleanup(); }
});
