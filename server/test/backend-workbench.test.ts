import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DEFAULT_HANDOFF } from '../../shared/defaults.mjs';
import { createApp } from '../src/http/server.ts';
import { NativeClient, NativeError, NativeRpcRejection } from '../src/wish/native.ts';
import { buildHandoff, contextUsage, handoffReason } from '../src/wish/handoff.ts';
import { auditSnapshot } from '../src/wish/audit-snapshot.ts';
import type { LoopFrame } from '../src/wish/loop.ts';
import type { RelayDriver } from '../src/wish/relay.ts';
import { wishSessionKey } from '../src/wish/wake.ts';
import { buildWorld, rmrf } from './helpers.ts';

class WorkbenchNative extends NativeClient {
  calls: Array<{ method: string; params: any }> = [];
  threads = new Map<string, { id: string; projectId?: string; turns: any[] }>();
  nextThreadError?: Error;
  nextTurnError?: Error;
  lateTurn?: { threadId: string; reply: NonNullable<Parameters<NativeClient['request']>[3]> };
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
  override async request(method: string, params: any, _timeout?: number, late?: Parameters<NativeClient['request']>[3]) {
    this.calls.push({ method, params });
    if (method === 'thread/start') {
      if (this.nextThreadError) {
        const error = this.nextThreadError;
        delete this.nextThreadError;
        throw error;
      }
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
      if (this.nextTurnError) {
        const error = this.nextTurnError;
        delete this.nextTurnError;
        if (late) this.lateTurn = { threadId: thread.id, reply: late };
        throw error;
      }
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

async function setup(loop = false, workbenchFetch?: typeof fetch, sendRelay?: RelayDriver['send'],
    configureNative?: (w: ReturnType<typeof buildWorld>) => void) {
  const w = buildWorld();
  configureNative?.(w);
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
    workbenchNative: configureNative ? undefined : () => native,
    workbenchFetch,
    identity: { commandAvailable: () => true },
    relayDriver: () => ({ async send(packet) {
      packets.push({ text: packet.relay.text, target: packet.target_session_id });
      if (sendRelay) return sendRelay(packet, () => true);
      return { status: 'completed', session_id: packet.target_session_id ?? 'relay-' + packets.length, result: 'peer response', desktop_visibility: 'unknown' };
    } }),
  });
  const url = 'http://127.0.0.1:' + await app.listen(0);
  const post = (route: string, body: object) => fetch(url + route, { method: 'POST',
    headers: { 'x-observatory-token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const workbench = async () => {
    const response = await fetch(url + '/api/wish/workbench', { headers: { 'x-observatory-token': app.token } });
    assert.equal(response.status, 200);
    return response.json() as Promise<any>;
  };
  return { w, workspace, native, packets, app, url, post, workbench, cleanup: async () => { await app.close(); rmrf(w.root); } };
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
    const first = await x.post('/api/workbench/turn', { ...opts, text: 'Open callback?code=bare-archive-value', attachments: [image],
      contextPointers: ['/auth?token=rooted-archive-value', 'docs/readme.md:17', image.absolutePath] });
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
    const raw = fs.readFileSync(path.join(x.w.rt.home, 'workbench-handoffs', outcome.archiveId + '.json'), 'utf8');
    assert.doesNotMatch(raw, /bare-archive-value|rooted-archive-value/);
    const archive = JSON.parse(raw);
    assert.equal(archive.goal, 'Open callback?[redacted]');
    assert.deepEqual(archive.context_pointers, ['/auth?[redacted]', 'docs/readme.md:17', image.absolutePath]);
    assert.equal(archive.prior.session_id, firstReceipt.sessionId);
    assert.equal(archive.remaining_or_unknown.length, 1);
    const projected = await fetch(x.url + '/api/wish/handoffs/' + outcome.archiveId, { headers: { 'x-observatory-token': x.app.token } });
    assert.equal(projected.status, 200);
    assert.deepEqual(await projected.json(), { ...archive, transcriptAvailable: false });
    const second = await x.post('/api/workbench/turn', { ...opts, text: 'Continue user work' });
    assert.equal(second.status, 200);
    assert.notEqual((await second.json() as any).sessionId, firstReceipt.sessionId);
    assert.equal(x.packets[1].target, undefined);
    assert.ok(x.packets[1].text.includes(outcome.archiveId));
  } finally { await x.cleanup(); }
});

test('cancel_new refuses unresolved first dispatch and persists cancellation only for the selected Wish session', async () => {
  const x = await setup();
  try {
    const route = '/api/workbench/command';
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish', session: 'target' };
    const other = { ...opts, session: 'other' };
    const create = { command: 'new', createOnly: true };
    assert.equal((await x.post(route, { ...opts, ...create })).status, 200);
    assert.equal((await x.post(route, { ...opts, ...create })).status, 409);
    assert.equal((await x.post(route, { ...opts, command: 'new' })).status, 200);
    assert.equal((await x.post(route, { ...other, ...create })).status, 200);
    const wish = x.app.wish;
    const key = Object.keys(wish.pendingNewSessions).find(k => wish.pendingNewSessions[k].session === opts.session)!;
    const staged = wish.pendingNewSessions[key];
    wish.pendingBindings[key] = { threadId: 'unresolved-first-turn', workspace: x.workspace, session: opts.session, audits: [], receipts: [] };
    await assert.rejects(wish.cancelPendingNewSession(opts), /First dispatch is unresolved/);
    assert.equal((await x.post(route, { ...opts, command: 'cancel_new' })).status, 409);
    assert.equal(wish.pendingNewSessions[key], staged);
    delete wish.pendingBindings[key];
    const cancelled = await x.post(route, { ...opts, command: 'cancel_new' });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { session: opts.session, sessionId: null, archiveId: null, outcome: 'cancelled' });
    const stored = JSON.parse(fs.readFileSync(path.join(x.w.rt.home, 'wish-bindings.json'), 'utf8'));
    assert.deepEqual(Object.values(stored.pendingNewSessions).map(intent => (intent as { session: string }).session), ['other']);
    assert.equal((await x.post(route, { ...opts, ...create })).status, 200);
    assert.deepEqual(x.native.calls, []);
  } finally { await x.cleanup(); }
});

test('registry /new stages the Wish peer and Direct routes independently and cancellation retains the exact peer thread', async () => {
  const x = await setup();
  try {
    const base = { workspace: x.workspace, session: 'workflow' };
    const controller = { ...base, pluginId: 'codex', mode: 'wish' };
    const command = '/api/workbench/command';
    const turn = '/api/workbench/turn';
    assert.equal((await x.post(command, { ...controller, command: 'new', createOnly: true })).status, 200);
    const routes = [{ ...base, mode: 'wish', pluginId: 'antigravity' }, { ...base, mode: 'direct', pluginId: 'antigravity' }];
    const initial: { sessionId: string; archiveId: string }[] = [];
    for (const opts of routes) {
      const first = await x.post(turn, { ...opts, text: 'Initial ' + opts.mode + ' request' });
      assert.equal(first.status, 200);
      const { sessionId } = await first.json() as any;
      const prepared = await x.post(command, { ...opts, command: 'new' });
      assert.equal(prepared.status, 200);
      const { archiveId } = await prepared.json() as { archiveId: string };
      initial.push({ sessionId, archiveId });
      assert.equal(readArchive(x, archiveId).prior.session_id, sessionId);
    }
    const stages = (await x.workbench()).stagedHandoffs;
    assert.deepEqual(stages.map((stage: any) => [stage.mode, stage.workspace, stage.session, stage.pluginId, stage.sessionId, stage.archiveId]),
      routes.map((route, index) => [route.mode, route.workspace, route.session, route.pluginId, initial[index].sessionId, initial[index].archiveId]));
    assert.equal((await x.post(command, { ...routes[0], pluginId: 'claude', command: 'cancel_new' })).status, 409);
    for (const [index, opts] of routes.entries()) {
      const cancelled = await x.post(command, { ...opts, command: 'cancel_new' });
      assert.equal(cancelled.status, 200);
      assert.equal((await cancelled.json() as any).sessionId, initial[index].sessionId);
      const second = await x.post(turn, { ...opts, text: 'Continue ' + opts.mode + ' request' });
      assert.equal(second.status, 200);
      assert.equal((await second.json() as any).sessionId, initial[index].sessionId);
      assert.deepEqual(x.packets.at(-1), { text: 'Continue ' + opts.mode + ' request', target: initial[index].sessionId });
      assert.equal(readArchive(x, initial[index].archiveId).goal, 'Initial ' + opts.mode + ' request');
      assert.equal((await x.workbench()).stagedHandoffs.length, 1 - index);
    }
    assert.equal((await x.workbench()).bindings[0].pendingNewSession.pluginId, 'codex');
  } finally { await x.cleanup(); }
});

test('Direct Codex keeps its native subscription after /handoff cancellation and replaces it after /new acknowledgement', async () => {
  const x = await setup();
  try {
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'direct' };
    const command = '/api/workbench/command';
    const turn = '/api/workbench/turn';
    const first = await x.post(turn, { ...opts, text: 'Initial Direct goal' });
    assert.equal(first.status, 200);
    const { sessionId } = await first.json() as any;
    x.native.complete(sessionId);
    const prepared = await x.post(command, { ...opts, command: 'handoff' });
    assert.equal(prepared.status, 200);
    assert.equal(x.native.calls.filter(call => call.method === 'thread/unsubscribe').length, 0);
    assert.equal((await x.post(command, { ...opts, command: 'cancel_new' })).status, 200);
    const second = await x.post(turn, { ...opts, text: 'Stay on this thread' });
    assert.equal(second.status, 200);
    assert.equal((await second.json() as any).sessionId, sessionId);
    assert.equal(x.native.calls.at(-1)?.params.input[0].text, 'Stay on this thread');
    assert.equal(x.native.calls.filter(call => call.method === 'thread/unsubscribe').length, 0);
    x.native.complete(sessionId);
    const restaged = await x.post(command, { ...opts, command: 'new' });
    assert.equal(restaged.status, 200);
    const { archiveId } = await restaged.json() as any;
    const third = await x.post(turn, { ...opts, text: 'Open the replacement thread' });
    assert.equal(third.status, 200);
    const replacement = await third.json() as any;
    assert.notEqual(replacement.sessionId, sessionId);
    assert.equal(replacement.firstTurnState, 'acknowledged');
    assert.deepEqual(x.native.calls.slice(-3).map(call => call.method), ['thread/start', 'turn/start', 'thread/unsubscribe']);
    assert.match(x.native.calls.at(-2)?.params.input[0].text, new RegExp(archiveId));
    assert.equal(x.native.calls.at(-1)?.params.threadId, sessionId);
    assert.equal((await x.workbench()).stagedHandoffs.length, 0);
  } finally { await x.cleanup(); }
});

test('Direct /handoff preserves the old thread through stdio rejections and retries with fresh native options', async () => {
  const localKey = 'specific-local-native-key';
  const x = await setup(false, undefined, undefined, w => {
    const script = path.join(w.root, 'direct-native-fixture.mjs');
    fs.writeFileSync(script, `
import fs from 'node:fs';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const release = process.argv[2];
const threadId = 'native-' + process.pid;
const send = message => console.log(JSON.stringify(message));
const input = readline.createInterface({ input: process.stdin });
input.once('close', () => process.exit(0));
for await (const line of input) {
  const { id, method, params } = JSON.parse(line);
  if (['thread/start', 'turn/start', 'thread/unsubscribe'].includes(method)) {
    fs.appendFileSync(release + '-rpc.log', line + '\\n');
  }
  if (method === 'initialize') send({ id, result: { codexHome: process.env.CODEX_HOME } });
  if (method === 'thread/start') {
    if (fs.existsSync(release + '-block-thread')) {
      send({ id, error: { code: -32000, message: '403 Forbidden while opening replacement for ${localKey}' } });
    } else {
      send({ id, result: { thread: { id: threadId, turns: [] } } });
    }
  }
  if (method === 'thread/unsubscribe') send({ id, result: { status: 'unsubscribed' } });
  if (method !== 'turn/start') continue;
  const prompt = params.input[0].text;
  if (prompt.endsWith('Immediate refusal')) {
    send({ id, error: { code: -32000, message: '403 Forbidden: blocked model for ${localKey}, callback?code=native-query-value' } });
  } else if (prompt.endsWith('Late refusal')) {
    while (!fs.existsSync(release)) await delay(10);
    send({ id, error: { code: -32001, message: 'Authentication expired during preflight. Refresh at /auth?token=native-late-value' } });
  } else {
    const turn = { id: threadId + '-turn', status: 'completed' };
    send({ id, result: { turn } });
    send({ method: 'turn/completed', params: { threadId, turn } });
  }
}
`);
    w.rt.config.codexCommand = [process.execPath, script, path.join(w.root, 'release-late-rpc')];
    w.rt.config.codexHome = path.join(os.homedir(), '.codex');
    const config = JSON.parse(fs.readFileSync(w.rt.configPath, 'utf8'));
    config.plugins = { codex: { options: { timeout_ms: 750 } } };
    fs.writeFileSync(w.rt.configPath, JSON.stringify(config));
    fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ deepseek_api_key: localKey }));
  });
  try {
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'direct', session: 'native-staged-rpc' };
    const command = (command: string) => x.post('/api/workbench/command', { ...opts, command });
    const turn = (text: string, route?: { model: string; reasoningEffort: string }) =>
      x.post('/api/workbench/turn', { ...opts, ...route, text });
    const stage = async () => (await x.workbench()).stagedHandoffs[0];
    const release = path.join(x.w.root, 'release-late-rpc');
    const rpcs = (): Array<{ method: string; params: any }> =>
      fs.readFileSync(release + '-rpc.log', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const opens = () => rpcs().filter(rpc => rpc.method === 'thread/start').map(rpc => rpc.params.model);
    const dispatches = () => rpcs().filter(rpc => rpc.method === 'turn/start').map(rpc => rpc.params);
    const closed = () => rpcs().filter(rpc => rpc.method === 'thread/unsubscribe').map(rpc => rpc.params.threadId);
    const original = await (await turn('Original Direct goal')).json() as any;
    assert.ok(original.sessionId);
    if (x.app.runs.get(original.runId)?.status !== 'exited') {
      await once(x.app.runs, 'event:' + original.runId, { signal: AbortSignal.timeout(3000) });
    }
    const prepared = await (await command('handoff')).json() as any;
    assert.equal(prepared.outcome, 'prepared');
    assert.ok(prepared.archiveId);
    assert.equal((await stage()).reason, 'handoff');
    assert.deepEqual(closed(), []);
    const blockThread = release + '-block-thread';
    fs.writeFileSync(blockThread, '');
    assert.equal((await (await turn('Thread refusal', { model: 'blocked-open-model', reasoningEffort: 'low' })).json() as any).firstTurnState, 'rejected');
    const refusedThread = await stage();
    assert.equal(refusedThread.sessionId, original.sessionId);
    assert.equal(refusedThread.firstTurnError.code, 'thread_start_rejected');
    assert.equal(refusedThread.firstTurnError.nativeCategory, 'http_403');
    assert.equal(refusedThread.firstTurnError.detail, '403 Forbidden while opening replacement for [redacted]');
    fs.unlinkSync(blockThread);
    const immediate = await (await turn('Immediate refusal', { model: 'blocked-turn-model', reasoningEffort: 'medium' })).json() as any;
    assert.equal(immediate.firstTurnState, 'rejected');
    const immediateStage = await stage();
    assert.equal(immediateStage.sessionId, original.sessionId);
    assert.equal(immediateStage.firstTurnError.code, 'http_403');
    assert.equal(immediateStage.firstTurnError.detail, '403 Forbidden: blocked model for [redacted], callback?[redacted]');
    const late = await (await turn('Late refusal', { model: 'late-model', reasoningEffort: 'high' })).json() as any;
    assert.equal(late.firstTurnState, 'unknown');
    assert.equal((await stage()).firstTurnError.code, 'first_turn_transport_unconfirmed');
    const [, refused, unresolved] = dispatches();
    assert.deepEqual(closed(), [refused.threadId]);
    const unresolvedWire = rpcs();
    assert.equal((await command('cancel_new')).status, 409);
    const redispatch = await turn('Do not duplicate', { model: 'ignored-model', reasoningEffort: 'low' });
    assert.equal((await redispatch.json() as any).firstTurnState, 'unknown');
    assert.deepEqual(rpcs(), unresolvedWire);
    fs.writeFileSync(release, '');
    const signal = AbortSignal.timeout(3000);
    let lateStage = await stage();
    while (lateStage.firstTurnState === 'unknown') {
      await delay(20, undefined, { signal });
      lateStage = await stage();
    }
    assert.equal(lateStage.firstTurnState, 'rejected');
    assert.equal(lateStage.sessionId, original.sessionId);
    assert.equal(lateStage.firstTurnError.code, 'authentication_failed');
    assert.equal(lateStage.firstTurnError.detail, 'Authentication expired during preflight. Refresh at /auth?[redacted]');
    assert.deepEqual(closed(), [refused.threadId, unresolved.threadId]);
    const response = await turn('Retry after confirmed rejection', { model: 'replacement-model', reasoningEffort: 'xhigh' });
    assert.equal(response.status, 200);
    const replacement = await response.json() as any;
    assert.equal(replacement.firstTurnState, 'acknowledged');
    assert.notEqual(replacement.sessionId, original.sessionId);
    assert.equal(await stage(), undefined);
    assert.deepEqual(opens(), [undefined, 'blocked-open-model', 'blocked-turn-model', 'late-model', 'replacement-model']);
    const [, ...attempts] = dispatches();
    assert.deepEqual(attempts.map(({ model, effort }) => [model, effort]),
      [['blocked-turn-model', 'medium'], ['late-model', 'high'], ['replacement-model', 'xhigh']]);
    for (const attempt of attempts) assert.ok(attempt.input[0].text.includes(prepared.archiveId));
    assert.equal(attempts.at(-1)?.threadId, replacement.sessionId);
    assert.deepEqual(closed(), [refused.threadId, unresolved.threadId, original.sessionId]);
    assert.deepEqual(rpcs().slice(-3).map(rpc => rpc.method), ['thread/start', 'turn/start', 'thread/unsubscribe']);
  } finally { await x.cleanup(); }
});

test('Opening a staged Direct thread projects the native refusal with credentials removed', async () => {
  const x = await setup();
  try {
    const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'direct', session: 'workflow' };
    const command = (command: string) => x.post('/api/workbench/command', { ...opts, command });
    const turn = (text: string) => x.post('/api/workbench/turn', { ...opts, text });
    const { sessionId: original } = await (await turn('Original Direct goal')).json() as any;
    x.native.complete(original);
    const { archiveId } = await (await command('new')).json() as any;
    const localKey = 'local-staged-thread-test-key';
    fs.writeFileSync(path.join(x.w.appHome, 'wish-secrets.json'), JSON.stringify({ deepseek_api_key: localKey }));
    x.native.nextThreadError = new NativeRpcRejection('Replacement workspace unavailable for ' + localKey + ', password=fixture-password');
    assert.equal((await (await turn('First turn')).json() as any).firstTurnState, 'rejected');
    const [stage] = (await x.workbench()).stagedHandoffs;
    assert.deepEqual([stage.sessionId, stage.archiveId, stage.firstTurnState], [original, archiveId, 'rejected']);
    assert.deepEqual([stage.firstTurnError.code, stage.firstTurnError.detail, stage.firstTurnError.runId],
      ['thread_start_rejected', 'Replacement workspace unavailable for [redacted], password=[redacted]', undefined]);
    assert.ok(Number.isFinite(Date.parse(stage.firstTurnError.ts)));
    assert.equal((await (await command('cancel_new')).json() as any).sessionId, original);
  } finally { await x.cleanup(); }
});

for (const action of ['retry', 'cancel', 'late acceptance', 'late rejection', 'generic transport failure'] as const) {
  test('Direct staged first-turn handling preserves ownership through ' + action, async () => {
    const x = await setup();
    try {
      const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'direct', session: 'workflow' };
      const command = (command: string, route = {}) => x.post('/api/workbench/command', { ...opts, ...route, command });
      const turn = (text: string, route = {}) => x.post('/api/workbench/turn', { ...opts, ...route, text });
      const { sessionId: original } = await (await turn('Original Direct goal')).json() as any;
      x.native.complete(original);
      const { archiveId } = await (await command('new')).json() as any;
      const stage = async () => (await x.workbench()).stagedHandoffs[0];
      const explicitlyRejected = action === 'retry' || action === 'cancel';
      x.native.nextTurnError = explicitlyRejected ? new NativeRpcRejection('Native refused first-turn input: api_key=fixture-private')
        : action === 'generic transport failure' ? new NativeError('Native transport unavailable')
        : new NativeError('Synthetic turn timeout', true);
      const failed = await (await turn('First turn draft', { model: 'chosen-model', reasoningEffort: 'high' })).json() as any;
      assert.deepEqual(failed, { session: opts.session, sessionId: original,
        status: explicitlyRejected ? 'failed' : 'unknown', firstTurnState: explicitlyRejected ? 'rejected' : 'unknown' });
      const failedStage = await stage();
      assert.deepEqual([failedStage.sessionId, failedStage.archiveId, failedStage.firstTurnState], [original, archiveId, failed.firstTurnState]);
      assert.equal(failedStage.firstTurnError.code, explicitlyRejected ? 'first_turn_rejected' : 'first_turn_transport_unconfirmed');
      assert.match(failedStage.firstTurnError.detail, explicitlyRejected ? /Native refused first-turn input: api_key=\[redacted\]/ :
        action === 'generic transport failure' ? /Native transport unavailable/ : /Synthetic turn timeout/);
      assert.doesNotMatch(failedStage.firstTurnError.detail, /fixture-private/);
      assert.ok(failedStage.firstTurnError.runId);
      assert.ok(Number.isFinite(Date.parse(failedStage.firstTurnError.ts)));
      const attempted = x.native.calls.filter(call => call.method === 'turn/start').at(-1)!;
      const candidate = attempted.params.threadId;
      assert.notEqual(candidate, original);
      assert.equal(attempted.params.model, 'chosen-model');
      assert.equal(attempted.params.effort, 'high');
      assert.ok(attempted.params.input[0].text.includes(archiveId));
      const unsubscribed = () => x.native.calls.filter(call => call.method === 'thread/unsubscribe').map(call => call.params.threadId);
      assert.deepEqual(unsubscribed(), explicitlyRejected ? [candidate] : []);
      assert.equal((await turn('Wrong plugin', { pluginId: 'antigravity' })).status, 409);
      if (!explicitlyRejected) {
        const blockedCalls = x.native.calls.length;
        assert.equal((await command('cancel_new')).status, 409);
        assert.equal((await command('new')).status, 409);
        assert.equal((await (await turn('Do not redispatch')).json() as any).firstTurnState, 'unknown');
        assert.equal(x.native.calls.length, blockedCalls);
        assert.deepEqual((await stage()).firstTurnError, failedStage.firstTurnError);
        if (action === 'generic transport failure') return;
        const released = once(x.native, 'fixtureThreadUnsubscribe');
        const late = x.native.lateTurn!;
        assert.equal(late.threadId, candidate);
        if (action === 'late acceptance') {
          late.reply({ turn: { id: 'late-confirmed-turn' } });
          assert.deepEqual(await released, [original]);
          assert.equal(await stage(), undefined);
          assert.equal((await turn('Candidate still running')).status, 409);
          return;
        }
        late.reply(undefined, new NativeRpcRejection('Native reported a late refusal: Bearer fixture-late-key'));
        assert.deepEqual(await released, [candidate]);
        assert.equal((await stage()).firstTurnState, 'rejected');
        assert.equal((await stage()).firstTurnError.code, 'first_turn_rejected');
        assert.equal((await stage()).firstTurnError.detail, 'Native reported a late refusal: Bearer [redacted]');
      }
      if (action === 'retry') {
        const retried = await (await turn('First turn draft', { model: 'different-model', reasoningEffort: 'low' })).json() as any;
        assert.equal(retried.firstTurnState, 'acknowledged');
        assert.notEqual(retried.sessionId, original);
        assert.notEqual(retried.sessionId, candidate);
        assert.deepEqual(x.native.calls.at(-2)?.params.input, attempted.params.input);
        assert.equal(x.native.calls.at(-2)?.params.model, 'different-model');
        assert.equal(x.native.calls.at(-2)?.params.effort, 'low');
        assert.deepEqual(unsubscribed(), [candidate, original]);
      } else {
        const cancelled = await (await command('cancel_new')).json() as any;
        assert.equal(cancelled.sessionId, original);
        const continued = await (await turn('First turn draft')).json() as any;
        assert.equal(continued.sessionId, original);
        assert.equal(x.native.calls.at(-1)?.params.input[0].text, 'First turn draft');
        assert.deepEqual(unsubscribed(), [candidate]);
      }
      assert.equal(await stage(), undefined);
    } finally { await x.cleanup(); }
  });
}

test('Direct relay preserves the previous conversation on explicit refusal and locks ambiguous failures', async () => {
  const x = await setup(false, undefined, async packet => {
    const text = packet.relay.text;
    if (text.endsWith('Definite refusal')) return { status: 'failed', reason: 'http_429', http_status: 429,
      detail: 'Relay rate limited at /v1/chat; Bearer fixture-relay-key' };
    if (text.endsWith('Generic peer failure')) return { status: 'failed', reason: 'peer_terminal_failure',
      detail: 'Peer run exited with status 1; password=fixture-peer-key' };
    return { status: 'completed', session_id: packet.target_session_id ?? packet.event_id, result: 'completed', desktop_visibility: 'unknown' };
  });
  try {
    const opts = { workspace: x.workspace, pluginId: 'antigravity', mode: 'direct', session: 'workflow' };
    const command = (command: string) => x.post('/api/workbench/command', { ...opts, command });
    const turn = (text: string) => x.post('/api/workbench/turn', { ...opts, text });
    const { sessionId: original } = await (await turn('Original relay conversation')).json() as any;
    const { archiveId } = await (await command('new')).json() as any;
    assert.equal((await (await turn('Definite refusal')).json() as any).firstTurnState, 'rejected');
    const [rejectedStage] = (await x.workbench()).stagedHandoffs;
    assert.equal(rejectedStage.firstTurnError.code, 'http_429');
    assert.equal(rejectedStage.firstTurnError.detail, 'Relay rate limited at /v1/chat; Bearer [redacted]');
    assert.ok(x.packets.at(-1)?.text.includes(archiveId));
    assert.equal(x.packets.at(-1)?.target, undefined);
    assert.equal((await (await command('cancel_new')).json() as any).sessionId, original);
    assert.equal((await (await turn('Continue the same relay conversation')).json() as any).sessionId, original);
    assert.deepEqual(x.packets.at(-1), { text: 'Continue the same relay conversation', target: original });
    await command('new');
    assert.equal((await (await turn('Generic peer failure')).json() as any).firstTurnState, 'unknown');
    const [failedStage] = (await x.workbench()).stagedHandoffs;
    assert.equal(failedStage.firstTurnError.code, 'peer_terminal_failure');
    assert.equal(failedStage.firstTurnError.detail, 'Peer run exited with status 1; password=[redacted]');
    assert.equal((await command('cancel_new')).status, 409);
    const dispatched = x.packets.length;
    assert.equal((await (await turn('Do not duplicate')).json() as any).firstTurnState, 'unknown');
    assert.equal(x.packets.length, dispatched);
  } finally { await x.cleanup(); }
});

for (const recovery of ['retry', 'cancel', 'cancel after backend switch', 'unknown'] as const) {
  test('Wish first-turn rejection history and original binding survive ' + recovery, async () => {
    const x = await setup();
    try {
      const opts = { workspace: x.workspace, pluginId: 'codex', mode: 'wish', session: 'workflow' };
      const command = '/api/workbench/command';
      const turn = '/api/workbench/turn';
      const first = await x.post(turn, { ...opts, text: 'Initial Wish goal' });
      assert.equal(first.status, 200);
      const { sessionId } = await first.json() as any;
      x.native.complete(sessionId);
      if (recovery === 'cancel after backend switch') {
        const peer = await x.post(turn, { ...opts, pluginId: 'antigravity', text: 'Send once on a different backend' });
        assert.equal(peer.status, 200, await peer.clone().text());
      }
      const prepared = await x.post(command, { ...opts, command: 'new' });
      assert.equal(prepared.status, 200);
      const { archiveId } = await prepared.json() as any;
      const text = 'Preserve this draft on rejection';
      x.native.nextTurnError = new NativeError('Synthetic rejection includes private-token=example-fixture-secret', recovery === 'unknown');
      const failure = await x.post(turn, { ...opts, text });
      assert.equal(failure.status, 409);
      const key = Object.keys(x.app.wish.bindings)[0];
      const saved = JSON.parse(fs.readFileSync(path.join(x.w.rt.home, 'wish-bindings.json'), 'utf8'));
      const binding = (await x.workbench()).bindings[0];
      assert.equal(binding.threadId, sessionId);
      assert.equal(saved.bindings[key].threadId, sessionId);
      assert.equal(binding.pendingNewSession.archiveId, archiveId);
      if (recovery === 'unknown') {
        assert.equal(binding.pendingSession.status, 'unknown');
        assert.equal(binding.pendingNewSession.firstTurnFailure, null);
        assert.deepEqual(saved.retiredBindings, []);
        assert.equal((await x.post(command, { ...opts, command: 'cancel_new' })).status, 409);
        const duplicate = await x.post(turn, { ...opts, text });
        assert.equal(duplicate.status, 200);
        assert.equal((await duplicate.json() as any).status, 'unknown');
        assert.equal(x.native.calls.filter(call => call.method === 'turn/start').length, 2);
        return;
      }
      assert.doesNotMatch(await failure.text(), /example-fixture-secret/);
      assert.equal(binding.pendingSession, null);
      assert.equal(binding.pendingNewSession.pluginId, opts.pluginId);
      assert.equal(binding.retiredThreads[0].retirementKind, 'failed-new-session');
      assert.equal(binding.pendingNewSession.firstTurnFailure.threadId, binding.retiredThreads[0].threadId);
      assert.match(binding.retiredThreads[0].replacementReason, /rejected .*first turn/i);
      assert.equal(binding.pendingNewSession.firstTurnFailure.reason, binding.retiredThreads[0].replacementReason);
      assert.doesNotMatch(JSON.stringify(saved.retiredBindings), /example-fixture-secret/);
      assert.equal(saved.pendingBindings[key], undefined);
      if (recovery.startsWith('cancel')) {
        assert.equal((await x.post(command, { ...opts, command: 'cancel_new' })).status, 200);
      }
      const next = await x.post(turn, { ...opts, text });
      assert.equal(next.status, 200, await next.clone().text());
      const receipt = await next.json() as any;
      const prompt = JSON.parse(x.native.calls.at(-1)?.params.input[0].text);
      assert.equal(prompt.message, text);
      assert.equal(x.native.calls.filter(call => call.method === 'turn/start').length, 3);
      if (recovery === 'retry') {
        assert.notEqual(receipt.sessionId, sessionId);
        assert.notEqual(receipt.sessionId, binding.retiredThreads[0].threadId);
        assert.equal(prompt.continuity.archive_id, archiveId);
      } else {
        assert.equal(receipt.sessionId, sessionId);
        assert.equal(prompt.continuity, undefined);
      }
      const resolved = (await x.workbench()).bindings[0];
      assert.equal(resolved.pendingNewSession, null);
      assert.equal(resolved.retiredThreads.filter((entry: any) => entry.retirementKind === 'failed-new-session').length, 1);
    } finally { await x.cleanup(); }
  });
}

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
    assert.equal(x.app.wish.retiredBindings[0].handoffArchiveId, prompt.continuity.archive_id);
    assert.equal(x.app.wish.retiredBindings[0].replacement_reason, 'context');
    assert.equal(x.app.wish.retiredBindings[0].retirement_kind, 'new-session');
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
