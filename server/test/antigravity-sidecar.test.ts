import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { defaultConfig } from '../src/config.ts';
import { configuredRelayDriver } from '../src/wish/relay-drivers.ts';
import type { RelayPacket } from '../src/wish/relay.ts';

const sidecar = new URL('../../scripts/antigravity-wish-sidecar.mjs', import.meta.url);
const workspace = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const setup = fileURLToPath(new URL('../../scripts/setup-antigravity-sidecar.mjs', import.meta.url));
const stopScript = fileURLToPath(new URL('../../scripts/antigravity-wish-stop.mjs', import.meta.url));
const timeoutMs = 3000;
const secret = 'test-only-sidecar-secret';
const key = 'a'.repeat(64);
const caller = '123e4567-e89b-42d3-a456-426614174000';
const first = '42cfdbbf-515c-4dd3-adb4-d7c92bba3730';
const completedReply = 'First line of the full reply.\nSecond line containing Unicode. 完';

function tempDir() {
  return fs.mkdtempSync(path.join(process.env.WISH_SIDECAR_TEST_TEMP ?? os.tmpdir(), 'wish-sidecar-'));
}

function packet(id: string, extra: Record<string, unknown> = {}) {
  return {
    event_id: id,
    type: 'WAKE_WISH',
    workspace,
    session: 'fixture session',
    wish_session_key: key,
    git_head: 'fixture-head',
    audit_verdict: 'FAIL',
    ds_assessment: { evidence: ['src/sample.ts:17'] },
    context_pointers: ['test/fixture.ts:33'],
    memento_draft: { common_cause: 'fixture memento' },
    fallback_from: { client_kind: 'dsh', reason: 'fixture fallback' },
    relay: { sender: 'user', text: 'spaces, quotes " \' and shell metacharacters & | ; < > %PATH% $HOME\n完' },
    ...extra,
  };
}

function sign(body: string) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function request(port: number, method: string, url: string, body?: string, headers?: http.OutgoingHttpHeaders) {
  return new Promise<{ status: number | undefined; body: any }>((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers, agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        } catch (error) {
          reject(error);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function post(port: number, input: ReturnType<typeof packet>, requestHeaders = {}, raw = JSON.stringify(input)) {
  return request(port, 'POST', '/wish', raw, {
    'Content-Type': 'application/json',
    'X-Wish-Signature': sign(raw),
    'X-Wish-Event-Id': input.event_id,
    ...requestHeaders,
  });
}

function unlock(port: number, workspace: string | undefined, signature?: string) {
  const body = JSON.stringify({ workspace, wish_session_key: key });
  return request(port, 'POST', '/wish/unlock', body, { 'X-Wish-Signature': signature ?? sign(body) });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

function fixture(t: TestContext, useStop = false, registration?: { allowedWorkspaces: string[]; observatoryHome: string }) {
  const directory = tempDir();
  const children: ChildProcess[] = [];
  t.after(async () => {
    await Promise.all(children.map(stop));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const modeFile = path.join(directory, 'mode');
  const callLog = path.join(directory, 'calls.jsonl');
  const dataDir = path.join(directory, 'antigravity', 'sidecar_data', 'thaliris-wish-relay', 'data');
  const mock = path.join(directory, 'agentapi.mjs');
  const harness = path.join(directory, 'harness.mjs');
  fs.writeFileSync(modeFile, 'normal');
  fs.writeFileSync(callLog, '');
  fs.writeFileSync(mock, fakeAgentApi);
  fs.writeFileSync(harness, `
    import { createAgentApiDriver, createWishSidecar } from ${JSON.stringify(sidecar.href)};
    const driver = createAgentApiDriver({
      executable: process.execPath, argvPrefix: [${JSON.stringify(mock)}], timeoutMs: ${timeoutMs},
      ${useStop ? 'dataDir: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,' : `
        interpretResult(stdout) {
          const result = JSON.parse(stdout);
          return result.status === 'completed' ? result : undefined;
        },
      `}
    });
    const server = createWishSidecar({
      secret: process.env.WISH_WAKE_WEBHOOK_SECRET,
      dataDir: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
      workspace: ${JSON.stringify(workspace)},
      ...${JSON.stringify(registration ?? {})},
      driver,
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `);

  async function start() {
    const child = spawn(process.execPath, [harness], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WISH_WAKE_WEBHOOK_SECRET: secret,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
        FIXTURE_MODE_FILE: modeFile,
        FIXTURE_CALL_LOG: callLog,
        FIXTURE_CONVERSATION: first,
        FIXTURE_STOP_SCRIPT: stopScript,
      },
    });
    children.push(child);
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
    const lines = createInterface({ input: child.stdout });
    const port = await Promise.race([
      once(lines, 'line').then(([line]) => Number(line)),
      once(child, 'exit').then(() => { throw new Error(`Sidecar exited before listening: ${errors}`); }),
    ]);
    lines.close();
    assert.ok(port > 0);
    return { child, port, stderr: () => errors };
  }

  const calls = () => fs.readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dataDir, start, calls, callLog, mode: (mode: string) => fs.writeFileSync(modeFile, mode) };
}

function setupAt(home: string, ...args: string[]) {
  return spawnSync(process.execPath, [setup, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, OBSERVATORY_HOME: path.join(home, '.thaliris-observatory'),
      WISH_WAKE_WEBHOOK_SECRET: secret, WISH_SIDECAR_PORT: '8123' },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

test('signs original bytes and matches the event header before sending safe argv', async (t) => {
  const fixtureState = fixture(t);
  const { port, stderr } = await fixtureState.start();
  const input = packet('auth-event');
  const raw = JSON.stringify(input, null, 2);
  const originalSignature = sign(raw);
  assert.deepEqual(await request(port, 'GET', '/health'), { status: 200, body: { status: 'ok' } });
  assert.equal((await request(port, 'GET', '/wish')).status, 404);
  assert.equal((await request(port, 'POST', '/health')).status, 404);
  assert.equal((await post(port, input, { 'X-Wish-Signature': '' }, raw)).status, 401);
  assert.equal((await post(port, input, { 'X-Wish-Signature': originalSignature.slice(0, -2) }, raw)).status, 401);
  assert.equal((await post(port, input, { 'X-Wish-Signature': [originalSignature, originalSignature] }, raw)).status, 401);
  assert.equal((await post(port, input, { 'X-Wish-Signature': originalSignature }, `${raw}\n`)).status, 401);
  assert.equal((await post(port, input, { 'X-Wish-Event-Id': 'different-event' }, raw)).status, 400);
  assert.equal((await post(port, input, { 'X-Wish-Event-Id': [input.event_id, input.event_id] }, raw)).status, 400);
  assert.equal((await post(port, packet('unsafe-id', { caller_session_id: '--workspace' }))).status, 400);
  assert.equal((await post(port, packet('wrong-host', { wake_target: { client_kind: 'dsh' } }))).status, 400);
  assert.equal((await post(port, packet('wrong-project', { workspace: fixtureState.dataDir }))).status, 403);
  assert.equal((await unlock(port, fixtureState.dataDir)).body.code, 'workspace_mismatch');
  assert.equal((await unlock(port, undefined)).status, 200);
  assert.deepEqual(fixtureState.calls(), []);

  const { status, body } = await post(port, input, {}, raw);
  assert.equal(status, 200);
  assert.equal(body.event_id, input.event_id);
  assert.equal(body.status, 'completed');
  assert.equal(body.conversation_id, first);
  assert.equal(body.result, completedReply);
  const [invocation] = fixtureState.calls();
  assert.equal(invocation.argv[0], 'new-conversation');
  const prompt = invocation.argv.at(-1);
  assert.equal(invocation.secretPresent, false);
  const promptData = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
  assert.equal(promptData.event_id, input.event_id);
  assert.deepEqual(promptData.relay, input.relay);
  assert.deepEqual(promptData.ds_assessment, input.ds_assessment);
  assert.deepEqual(promptData.context_pointers, input.context_pointers);
  assert.deepEqual(promptData.memento_draft, input.memento_draft);
  assert.deepEqual(promptData.fallback_from, input.fallback_from);
  assert.ok(!stderr().includes(secret));
  const alias = `${workspace}${path.sep}scripts${path.sep}..`;
  assert.equal((await post(port, packet('workspace-alias', { workspace: alias }))).status, 200);
});

test('signed Sidecar routes authorize normalized registered workspaces and reread registrations', async (t) => {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bindings = path.join(home, 'wish-bindings.json');
  const config = path.join(home, 'config.json');
  const [explicit, registered, configured, unregistered] = ['explicit', 'registered', 'configured', 'unregistered'].map(name => path.join(home, name));
  for (const cwd of [explicit, registered, configured, unregistered]) fs.mkdirSync(path.join(cwd, 'child'), { recursive: true });
  const missing = path.join(home, 'missing');
  const relative = path.relative(process.cwd(), workspace) || '.';
  const file = path.join(home, 'file');
  fs.writeFileSync(file, 'fixture');
  const state = fixture(t, false, { allowedWorkspaces: [explicit, file, missing, relative], observatoryHome: home });
  const { port } = await state.start();
  let event = 0;
  const send = (cwd: string | undefined) => post(port, packet(`workspace-${++event}`, { workspace: cwd }));
  const rejected = async (cwd: string | undefined) => {
    for (const result of [await send(cwd), await unlock(port, cwd)]) {
      assert.equal(result.status, 403);
      assert.equal(result.body.code, 'workspace_mismatch');
    }
  };
  await rejected(registered);
  await rejected(configured);
  assert.equal(state.calls().length, 0);
  fs.writeFileSync(bindings, JSON.stringify({ bindings: { main: { workspace: registered }, malformed: null, invalid: { workspace: file } },
    retiredBindings: { old: { workspace: unregistered, history: 'x'.repeat(1024 * 1024) } } }));
  fs.writeFileSync(config, JSON.stringify({ thalirisWorkspaces: [configured, file, missing, relative, 42] }));
  for (const cwd of [workspace, `${explicit}${path.sep}child${path.sep}..`, registered, configured]) {
    assert.equal((await send(cwd)).status, 200);
    assert.equal((await unlock(port, cwd)).status, 200);
  }
  for (const cwd of [unregistered, file, missing, relative, undefined]) await rejected(cwd);
  assert.equal((await unlock(port, registered, sign('tampered'))).status, 401);
  assert.equal((await post(port, packet('registered-bad-signature', { workspace: registered }), { 'X-Wish-Signature': sign('tampered') })).status, 401);
  fs.writeFileSync(bindings, '{broken');
  await rejected(registered);
  assert.equal((await send(configured)).status, 200);
  fs.writeFileSync(config, JSON.stringify({ thalirisWorkspaces: [] }));
  await rejected(configured);
  assert.equal(state.calls().length, 5);
});

test('Sidecar CLI accepts a path-delimited allowlist without a bound workspace', async (t) => {
  const home = tempDir();
  const roots = ['first workspace', 'second workspace'].map(name => path.join(home, name));
  const configured = path.join(home, 'configured');
  for (const root of [...roots, configured]) fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ thalirisWorkspaces: [configured] }));
  fs.writeFileSync(path.join(home, 'wish-secrets.json'), JSON.stringify({ wish_wake_webhook_secret: secret }));
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OBSERVATORY_HOME: home,
    WISH_SIDECAR_WORKSPACES: roots.join(path.delimiter), WISH_SIDECAR_PORT: String(port),
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(home, 'data') };
  for (const name of ['WISH_WAKE_WEBHOOK_SECRET', 'WISH_SIDECAR_WORKSPACE', 'WISH_SIDECAR_AGENTAPI_EXE', 'WISH_SIDECAR_SECRETS_HOME', 'WISH_SIDECAR_MANIFEST']) {
    delete env[name];
  }
  const child = spawn(process.execPath, [fileURLToPath(sidecar)], { windowsHide: true, stdio: 'ignore', env });
  t.after(async () => { await stop(child); fs.rmSync(home, { recursive: true, force: true }); });
  const deadline = Date.now() + 5000;
  while ((await request(port, 'GET', '/health').catch(() => undefined))?.status !== 200) {
    assert.ok(child.exitCode === null && Date.now() < deadline, 'local Sidecar failed to start');
    await delay(20);
  }
  for (const root of [...roots, configured]) assert.equal((await unlock(port, root)).status, 200);
  const rejected = await unlock(port, home);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, 'workspace_mismatch');
});

test('deduplicates raw payloads across concurrent requests and restarts and serializes one Wish key', async (t) => {
  const fixtureState = fixture(t);
  const { child, port } = await fixtureState.start();
  fixtureState.mode('slow');
  const input = packet('first-event');
  const firstRequest = post(port, input);
  await waitForCall(fixtureState);
  const [firstResult, duplicate, next] = await Promise.all([
    firstRequest,
    post(port, input),
    post(port, packet('queued-event')),
  ]);
  assert.equal(firstResult.status, 200);
  assert.deepEqual(duplicate, firstResult);
  assert.equal(next.status, 200);
  assert.equal((await post(port, input, {}, `${JSON.stringify(input)}\n`)).status, 409);
  assert.deepEqual(fixtureState.calls().map(({ argv }) => argv.slice(0, argv[0] === 'send-message' ? 2 : 1)), [
    ['new-conversation'], ['send-message', first],
  ]);
  await stop(child);
  fixtureState.mode('normal');
  const restarted = await fixtureState.start();
  assert.deepEqual(await post(restarted.port, input), firstResult);
  assert.equal((await post(restarted.port, packet('post-restart-event'))).status, 200);
  assert.deepEqual(fixtureState.calls().at(-1).argv.slice(0, 2), ['send-message', first]);
});

test('resumes same-end IDs first and starts at most one conversation after a definitive invalid ID', async (t) => {
  const fixtureState = fixture(t);
  const { port } = await fixtureState.start();
  assert.equal((await post(port, packet('bootstrap-event'))).status, 200);
  const explicit = await post(port, packet('caller-event', { caller_session_id: caller, target_session_id: first }));
  assert.equal(explicit.status, 200);
  assert.equal(explicit.body.conversation_id, caller);
  assert.deepEqual(fixtureState.calls().at(-1).argv.slice(0, 2), ['send-message', caller]);
  fixtureState.mode('invalid');
  const recovered = await post(port, packet('invalid-event'));
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.conversation_id, first);
  assert.equal(recovered.body.replaced_conversation_id, caller);
  assert.deepEqual(fixtureState.calls().slice(-2).map(({ argv }) => argv[0]), ['send-message', 'new-conversation']);
  fixtureState.mode('always-invalid');
  assert.equal((await post(port, packet('no-second-retry'))).status, 502);
  assert.deepEqual(fixtureState.calls().slice(-2).map(({ argv }) => argv[0]), ['send-message', 'new-conversation']);
});

test('reports native failure and timeout without blocking the next event', async (t) => {
  const fixtureState = fixture(t);
  const { port, stderr } = await fixtureState.start();
  fixtureState.mode('quota');
  const rejected = await post(port, packet('quota-event', { target_session_id: caller }));
  assert.equal(rejected.status, 502);
  assert.equal(rejected.body.status, 'failed');
  assert.equal(rejected.body.code, 'agentapi_quota');
  assert.equal(fixtureState.calls().length, 1);
  assert.ok(!JSON.stringify(rejected).includes(secret));
  assert.ok(!stderr().includes(secret));
  fixtureState.mode('timeout');
  const expired = await post(port, packet('timeout-event'));
  assert.equal(expired.status, 504);
  assert.equal(expired.body.status, 'unknown');
  assert.equal(expired.body.code, 'agentapi_timeout');
  const { pid } = fixtureState.calls().at(-1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  fixtureState.mode('normal');
  assert.equal((await post(port, packet('after-timeout'))).body.code, 'key_delivery_unknown');
  assert.equal((await post(port, packet('independent-key-after-timeout', { wish_session_key: 'b'.repeat(64) }))).status, 200);
});

function waitForCall(fixtureState: ReturnType<typeof fixture>) {
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      watcher.close();
      reject(new Error('The fixture did not invoke agentapi'));
    }, timeoutMs);
    const check = () => {
      if (fs.statSync(fixtureState.callLog).size === 0) return;
      clearTimeout(timeout);
      watcher.close();
      resolve();
    };
    const watcher = fs.watch(fixtureState.callLog, check);
    check();
  });
}

test('preserves an unknown native submission across a process crash without replaying it', async (t) => {
  const fixtureState = fixture(t);
  fixtureState.mode('slow');
  const { child, port } = await fixtureState.start();
  const input = packet('crash-event');
  const pending = post(port, input).then(() => null, (error) => error);
  await waitForCall(fixtureState);
  await stop(child);
  assert.ok(await pending instanceof Error);
  const restarted = await fixtureState.start();
  const outcome = await post(restarted.port, input);
  assert.deepEqual(outcome, { status: 503, body: { event_id: input.event_id, status: 'unknown', code: 'delivery_unknown' } });
  assert.equal((await post(restarted.port, packet('blocked-after-restart'))).body.code, 'key_delivery_unknown');
  assert.equal(fixtureState.calls().length, 1);
});

test('accepts delivery without waiting for a complete reply', async (t) => {
  const fixtureState = fixture(t);
  fixtureState.mode('accepted');
  const { port } = await fixtureState.start();
  const input = packet('accepted-event');
  const result = await post(port, input);
  assert.equal(result.status, 202);
  assert.equal(result.body.status, 'accepted');
  assert.equal(result.body.delivery_state, 'accepted');
  assert.equal(result.body.conversation_id, first);
  assert.deepEqual(await post(port, input), result);
  assert.equal(fixtureState.calls().length, 1);
});

test('a late Stop supplements only its accepted event and never changes the POST receipt or reacquires the key', async t => {
  const state = fixture(t, true);
  state.mode('accepted');
  const { port } = await state.start();
  const input = packet('late-stop-after-delivery');
  const ack = await post(port, input);
  assert.equal(ack.status, 202);
  const prompt = state.calls()[0].argv.at(-1);
  const transcript = path.resolve(state.dataDir, '..', '..', '..', 'brain', first, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: prompt },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: completedReply },
  ].map(row => JSON.stringify(row)).join('\n'));
  const hook = spawnSync(process.execPath, [stopScript, state.dataDir], { windowsHide: true, encoding: 'utf8',
    input: JSON.stringify({ conversationId: first, lastUserInput: prompt, transcriptPath: transcript, fullyIdle: true, terminationReason: 'model_stop' }) });
  assert.equal(hook.status, 0);
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const proof = await request(port, 'GET', '/wish/receipt', undefined, { 'X-Wish-Event-Id': input.event_id,
    'X-Wish-Payload-SHA256': hash, 'X-Wish-Signature': sign('GET /wish/receipt\\n' + input.event_id + '\\n' + hash) });
  assert.equal(proof.body.status, 'accepted');
  assert.deepEqual(proof.body.turn_receipt, { status: 'completed', id: first, result: completedReply });
  assert.deepEqual(await post(port, input), ack);
  assert.equal(state.calls().length, 1);
});

test('a success exit with an explicit diagnostic cannot acknowledge or replace a known conversation', async t => {
  const state = fixture(t, true);
  const { port } = await state.start();
  for (const [mode, status, code] of [
    ['fatal-stdout', 'unknown', 'agentapi_error'], ['zero-quota', 'unknown', 'agentapi_quota'],
    ['zero-approval', 'blocked', 'waiting_approval'], ['zero-invalid', 'unknown', 'agentapi_invalid_session_unconfirmed'],
    ['structured-error', 'unknown', 'agentapi_error'], ['multiline-approval', 'blocked', 'waiting_approval'],
  ]) {
    state.mode(mode);
    const input = packet(mode, { target_session_id: caller, turn_id: mode });
    const count = state.calls().length;
    const reply = await post(port, input);
    assert.equal(reply.body.status, status); assert.equal(reply.body.code, code);
    assert.deepEqual(await post(port, input), reply); assert.equal(state.calls().length, count + 1);
  }
  state.mode('diagnostic-in-model-text');
  assert.equal((await post(port, packet('model-text', { target_session_id: caller, turn_id: 'model-text' }))).status, 202);
});

test('preserves a native approval gate when later requests reach the same Wish key', async (t) => {
  const fixtureState = fixture(t);
  fixtureState.mode('approval');
  const { port } = await fixtureState.start();
  for (const eventId of ['approval-event', 'still-awaiting-approval']) {
    assert.deepEqual(await post(port, packet(eventId)), { status: 423, body: {
      event_id: eventId, status: 'blocked', code: 'waiting_approval',
    } });
  }
  assert.equal(fixtureState.calls().length, 1);
});

test('an official Stop evidence without a public reply stays unknown and maps its genuine conversation ID', async (t) => {
  const fixtureState = fixture(t, true);
  fixtureState.mode('stop-unknown');
  const { port } = await fixtureState.start();
  const input = packet('stop-unknown-event');
  assert.deepEqual(await post(port, input), {
    status: 502, body: { event_id: input.event_id, status: 'unknown', code: 'agentapi_terminal_result_unconfirmed' },
  });
  assert.deepEqual(fs.readdirSync(path.join(fixtureState.dataDir, 'wish-relay-stop')), []);
  fixtureState.mode('stop-failed');
  const next = await post(port, packet('stop-failed-event'));
  assert.equal(next.status, 502);
  assert.equal(next.body.status, 'failed');
  assert.equal(next.body.code, 'agentapi_max_steps_exceeded');
  assert.deepEqual(fixtureState.calls().at(-1).argv.slice(0, 2), ['send-message', first]);
});

test('completes from a matching fully idle Stop and returns only the public reply from its turn', async (t) => {
  const fixtureState = fixture(t, true);
  fixtureState.mode('stop-done');
  const { port } = await fixtureState.start();
  const input = packet('stop-completed-event');
  assert.deepEqual(await post(port, input), { status: 200, body: {
    event_id: input.event_id, status: 'completed', conversation_id: first,
    result: completedReply, desktop_visibility: 'unknown',
  } });
  assert.deepEqual(await post(port, input), { status: 200, body: {
    event_id: input.event_id, status: 'completed', conversation_id: first,
    result: completedReply, desktop_visibility: 'unknown',
  } });
  fixtureState.mode('stop-following-user');
  const ambiguous = await post(port, packet('stop-ambiguous-turn'));
  assert.equal(ambiguous.status, 502);
  assert.equal(ambiguous.body.code, 'agentapi_terminal_result_unconfirmed');
  assert.equal(fixtureState.calls().length, 2);
});

test('a persisted unknown key prevents another native new until a late correlated Stop proves release', async (t) => {
  const fixtureState = fixture(t, true);
  fixtureState.mode('no-id');
  const { child, port } = await fixtureState.start();
  const original = packet('unknown-new');
  assert.deepEqual(await post(port, original), { status: 502, body: {
    event_id: original.event_id, status: 'unknown', code: 'agentapi_terminal_result_unconfirmed',
  } });
  const [{ argv }] = fixtureState.calls();
  assert.equal(argv[0], 'new-conversation');
  const prompt = argv[1];
  assert.equal((await post(port, packet('blocked-during-first-process'))).body.code, 'key_delivery_unknown');
  await stop(child);
  const restarted = await fixtureState.start();
  assert.equal((await post(restarted.port, packet('blocked-during-second-process'))).body.code, 'key_delivery_unknown');
  assert.equal(fixtureState.calls().length, 1);

  const dataDir = fixtureState.dataDir;
  const transcript = path.resolve(dataDir, '..', '..', '..', 'brain', first, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: prompt },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: completedReply },
  ].map((entry) => JSON.stringify(entry)).join('\n'));
  const publish = (extra = {}) => spawnSync(process.execPath, [stopScript, dataDir], {
    shell: false, encoding: 'utf8', windowsHide: true,
    input: JSON.stringify({ conversationId: first, lastUserInput: prompt, transcriptPath: transcript,
      terminationReason: 'model_stop', fullyIdle: true, executionNum: 1, ...extra }),
  });
  assert.equal(publish({ lastUserInput: `${prompt} tampered` }).status, 0);
  assert.equal(publish({ fullyIdle: false }).status, 0);
  assert.equal((await post(restarted.port, packet('blocked-until-real-proof'))).body.code, 'key_delivery_unknown');
  assert.equal(fixtureState.calls().length, 1);
  assert.equal(publish().status, 0);
  const recovered = await post(restarted.port, original);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.result, completedReply);
  fixtureState.mode('stop-done');
  assert.equal((await post(restarted.port, packet('after-late-proof'))).status, 200);
  assert.deepEqual(fixtureState.calls().map(({ argv }) => argv.slice(0, argv[0] === 'send-message' ? 2 : 1)), [
    ['new-conversation'], ['send-message', first],
  ]);
});

test('setup previews required merge fragments and applies only a byte-backed-up, idempotent manifest', (t) => {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const defaultRun = setupAt(home);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.ok(!defaultRun.stdout.includes(secret));
  const preview = JSON.parse(defaultRun.stdout);
  assert.equal(preview.status, 'dry-run');
  assert.equal(preview.manifest.env.WISH_SIDECAR_WORKSPACE, undefined);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.deepEqual(preview.antigravity_config, { sidecars: { 'thaliris-wish-relay': { enabled: true, projectId: '<Antigravity project ID>' } } });
  assert.deepEqual(preview.observatory_config, { wish_relay: { antigravity_url: 'http://127.0.0.1:8123/wish', timeout_ms: 125000 } });
  assert.match(preview.antigravity_hooks['thaliris-wish-relay'].Stop[0].command, /antigravity-wish-stop\.mjs/);
  assert.deepEqual(preview.shared_environment, ['WISH_WAKE_WEBHOOK_SECRET']);
  const agConfig = path.join(home, '.gemini', 'config', 'config.json');
  const hooks = path.join(home, '.gemini', 'config', 'hooks.json');
  const obsConfig = path.join(home, '.thaliris-observatory', 'config.json');
  const manifest = path.join(path.dirname(agConfig), 'sidecars', 'thaliris-wish-relay', 'sidecar.json');
  assert.equal(preview.file, manifest);
  const original = Buffer.from('\uFEFF{\r\n  "command": "obsolete-node",\r\n  "restart_policy": "never",\r\n  "env": {"KEEP": "future env"},\r\n  "future":   { "exact": 1e+12 }\r\n}\r\n');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(manifest, original);
  for (const file of [agConfig, hooks, obsConfig]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"custom": 4}');
  }
  assert.equal(setupAt(home, '--dry-run').status, 0);
  assert.deepEqual(fs.readFileSync(manifest), original);
  const applied = setupAt(home, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const outcome = JSON.parse(applied.stdout);
  assert.equal(outcome.status, 'written');
  assert.deepEqual(fs.readFileSync(outcome.backup), original);
  const after = fs.readFileSync(manifest, 'utf8');
  const current = parse(after.replace(/^\uFEFF/, ''));
  assert.equal(current.command, process.execPath);
  assert.deepEqual(current.args, [fileURLToPath(sidecar)]);
  assert.equal(current.restart_policy, 'always');
  assert.equal(current.env.WISH_SIDECAR_PORT, '8123');
  assert.equal(current.env.WISH_SIDECAR_WORKSPACE, undefined);
  assert.equal(current.env.OBSERVATORY_HOME, path.dirname(obsConfig));
  assert.equal(current.env.WISH_SIDECAR_SECRETS_HOME, path.dirname(obsConfig));
  assert.equal(current.env.KEEP, 'future env');
  assert.match(after, /"future":   \{ "exact": 1e\+12 \}/);
  for (const file of [agConfig, hooks, obsConfig]) assert.equal(fs.readFileSync(file, 'utf8'), '{"custom": 4}');
  const again = setupAt(home, '--apply');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).status, 'unchanged');
  assert.equal(fs.readFileSync(manifest, 'utf8'), after);
  assert.equal(fs.readdirSync(path.dirname(manifest)).length, 2);
  const pinned = setupAt(home, '--apply', '--workspace', workspace);
  assert.equal(pinned.status, 0, pinned.stderr);
  const pinnedManifest = fs.readFileSync(manifest, 'utf8');
  assert.equal(parse(pinnedManifest.replace(/^\uFEFF/, '')).env.WISH_SIDECAR_WORKSPACE, fs.realpathSync.native(workspace));
  assert.equal(JSON.parse(setupAt(home, '--apply').stdout).status, 'unchanged');
  assert.equal(fs.readFileSync(manifest, 'utf8'), pinnedManifest);
});

test('Sidecar recovery accepts a workspace-free managed manifest with an Observatory home', async (t) => {
  const directory = tempDir();
  let child: ChildProcess | undefined;
  const names = ['OBSERVATORY_HOME', 'WISH_SIDECAR_SECRETS_HOME', 'WISH_RELAY_ANTIGRAVITY_URL', 'WISH_WAKE_WEBHOOK_SECRET'] as const;
  const previous = names.map(name => process.env[name]);
  for (const name of names) delete process.env[name];
  t.after(async () => {
    for (const [i, name] of names.entries()) if (previous[i] !== undefined) process.env[name] = previous[i]; else delete process.env[name];
    if (child) await stop(child);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const reservation = net.createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address() as net.AddressInfo;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const manifest = path.join(directory, 'sidecar.json');
  fs.writeFileSync(path.join(directory, 'wish-secrets.json'), JSON.stringify({ wish_wake_webhook_secret: secret }));
  fs.writeFileSync(manifest, JSON.stringify({
    command: process.execPath, args: [fileURLToPath(sidecar)],
    env: { WISH_SIDECAR_PORT: String(port), WISH_SIDECAR_SECRETS_HOME: directory },
  }));
  const endpoint = `http://127.0.0.1:${port}`;
  const relay = configuredRelayDriver({ ...defaultConfig(), wish_relay: { antigravity_url: endpoint + '/wish' } }, 'antigravity', {
    sidecarManifestPath: manifest, ownSidecar: owned => { child = owned; },
  });
  await relay?.recover?.(packet('home-only') as unknown as RelayPacket, { status: 'failed', reason: 'sidecar_unreachable' }, () => true);
  assert.ok(child);
  assert.equal((await fetch(endpoint + '/health')).status, 200);
});

test('Sidecar setup removes a recognized legacy checkout default and preserves a distinct existing pin', (t) => {
  for (const legacyDefault of [true, false]) {
    const home = tempDir();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const preview = JSON.parse(setupAt(home).stdout);
    const legacy = preview.manifest;
    delete legacy.env.OBSERVATORY_HOME;
    const pin = fs.realpathSync.native(legacyDefault ? workspace : home);
    legacy.env.WISH_SIDECAR_WORKSPACE = pin;
    legacy.env.KEEP = 'untouched';
    fs.mkdirSync(path.dirname(preview.file), { recursive: true });
    const before = Buffer.from(JSON.stringify(legacy, null, 2) + '\n');
    fs.writeFileSync(preview.file, before);
    const run = setupAt(home, '--apply');
    assert.equal(run.status, 0, run.stderr);
    const receipt = JSON.parse(run.stdout);
    assert.deepEqual(fs.readFileSync(receipt.backup), before);
    const installed = parse(fs.readFileSync(preview.file, 'utf8'));
    assert.equal(installed.env.KEEP, 'untouched');
    assert.equal(installed.env.WISH_SIDECAR_WORKSPACE, legacyDefault ? undefined : pin);
    assert.equal(JSON.parse(setupAt(home, '--apply').stdout).status, 'unchanged');
  }
});

const fakeAgentApi = `
  import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
  import { spawnSync } from 'node:child_process';
  import path from 'node:path';
  import { setTimeout } from 'node:timers/promises';
  const argv = process.argv.slice(2);
  appendFileSync(process.env.FIXTURE_CALL_LOG, JSON.stringify({ argv, pid: process.pid,
    secretPresent: Object.hasOwn(process.env, 'WISH_WAKE_WEBHOOK_SECRET') }) + '\\n');
  const mode = readFileSync(process.env.FIXTURE_MODE_FILE, 'utf8');
  const isResume = argv[0] === 'send-message';
  const id = isResume ? argv[1] : process.env.FIXTURE_CONVERSATION;
  const prompt = argv.at(-1);
  if ((isResume && mode === 'invalid') || mode === 'always-invalid') {
    console.error('Error: conversation not found');
    process.exit(1);
  }
  if (mode === 'fatal-stdout') { console.log('Fatal: native write failed'); process.exit(0); }
  if (mode === 'zero-quota') { console.error('quota exhausted'); process.exit(0); }
  if (mode === 'multiline-approval') { console.error('native info'); console.error('waiting for human approval'); process.exit(0); }
  if (mode === 'zero-approval') { console.error('waiting for human approval'); process.exit(0); }
  if (mode === 'zero-invalid') { console.error('invalid conversation id'); process.exit(0); }
  if (mode === 'structured-error') { console.log(JSON.stringify({ error:'failed to submit', id })); process.exit(0); }
  if (mode === 'diagnostic-in-model-text') { console.log(JSON.stringify({ id, result:'Fatal: example mentioned by user' })); process.exit(0); }
  if (mode === 'quota') {
    console.error('quota exhausted');
    process.exit(1);
  }
  if (mode === 'approval') {
    console.error('Error: waiting for human approval');
    process.exit(1);
  }
  if (mode === 'slow') await setTimeout(400);
  if (mode === 'timeout') await setTimeout(10_000);
  if (mode === 'stderr-auth') { console.error('Task output discussed HTTP 403'); process.exit(1); }
  if (mode.startsWith('stop-')) {
    const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    const transcript = path.resolve(dataDir, '..', '..', '..', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(path.dirname(transcript), { recursive: true });
    const notes = [
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'previous user turn' },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'previous turn public reply' },
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: prompt },
      { source: 'MODEL', type: 'THOUGHT', status: 'DONE', content: 'private model reasoning' },
      { source: 'TOOL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'non-model output' },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: ${JSON.stringify(completedReply)} },
    ];
    if (mode === 'stop-following-user') notes.push({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'later turn' });
    const rows = mode === 'stop-unknown' ? [{ unverified: 'private demo' }] : notes;
    writeFileSync(transcript, rows.map((entry) => JSON.stringify(entry)).join('\\n') + '\\n');
    const hook = spawnSync(process.execPath, [process.env.FIXTURE_STOP_SCRIPT, dataDir], {
      shell: false, encoding: 'utf8', windowsHide: true,
      input: JSON.stringify({ conversationId: id, lastUserInput: prompt, transcriptPath: transcript,
        terminationReason: mode === 'stop-failed' ? 'max_steps_exceeded' : 'model_stop', fullyIdle: true, executionNum: 1 }),
    });
    if (hook.status !== 0 || JSON.parse(hook.stdout).decision !== 'allow') process.exit(2);
    if (mode === 'stop-stderr-auth') { console.error('Task output discussed HTTP 403'); process.exit(1); }
  }
  if (mode.startsWith('stop-')) process.exit(1); // Exercise asynchronous evidence for a command with uncertain native exit.
  if (mode === 'no-id') process.exit(0);
  if (mode === 'accepted') console.log(JSON.stringify({ status: 'accepted', id }));
  else console.log(JSON.stringify({ status: 'completed', id, result: ${JSON.stringify(completedReply)}, desktopVisibility: 'unknown' }));
`;

test('Sidecar corroborates a Stop before classifying auth-looking command output and never redispatches uncertain work', async t => {
  const state = fixture(t, true);
  const { port } = await state.start();
  state.mode('stop-stderr-auth');
  const complete = await post(port, packet('proved-stop'));
  assert.equal(complete.status, 200);
  assert.equal(complete.body.result, completedReply);
  state.mode('stderr-auth');
  const input = packet('ambiguous-auth');
  const unknown = await post(port, input);
  assert.equal(unknown.body.status, 'unknown');
  assert.equal(unknown.body.code, 'agentapi_authentication');
  assert.deepEqual(await post(port, input), unknown);
  assert.equal(state.calls().length, 2);
});

test('production Sidecar CLI acknowledges without Stop, fences audit_pass new-turn generations and deduplicates native dispatch', async t => {
  const home = tempDir();
  const project = path.join(home, 'workspace');
  const data = path.join(home, 'data');
  fs.mkdirSync(project);
  fs.mkdirSync(data);
  const db = new DatabaseSync(path.join(data, 'wish-relay.sqlite'), { timeout: 5000 });
  // Start with the exact old lock schema. Sidecar startup must upgrade the existing database in place.
  db.exec('CREATE TABLE native_attempts (wish_key TEXT PRIMARY KEY, event_id TEXT NOT NULL, nonce TEXT NOT NULL, id TEXT, invalid_id TEXT)');
  const log = path.join(home, 'native.jsonl');
  fs.writeFileSync(log, '');
  const filename = path.join(project, 'agentapi');
  const script = [
    '#!/usr/bin/env node', "const fs = require('node:fs');",
    "const [op,target,prompt] = process.argv.slice(2);",
    "fs.appendFileSync(process.env.NATIVE_LOG, JSON.stringify([op,target,prompt])+'\\n');",
    "const reply = () => console.log(JSON.stringify(op === 'send-message' ? {} : {conversationId:process.env.CONVERSATION}));",
    "if ((prompt || target).includes('held-generation')) {",
    "  const expires = Date.now()+15000; const timer=setInterval(()=>{ if (fs.existsSync(process.env.RELEASE_GATE) || Date.now()>expires) {clearInterval(timer);reply();} },20);",
    "} else if ((prompt || target).includes('slow-generation')) setTimeout(reply, 1200); else reply();",
  ].join('\n');
  fs.writeFileSync(filename, script, { mode: 0o700 });
  const exe = path.join(project, 'language_server.exe');
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, exe);
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const ttl = 5000;
  const child = spawn(process.execPath, [fileURLToPath(sidecar)], { cwd: project, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, HOME: home, USERPROFILE: home, OBSERVATORY_HOME: home, WISH_SIDECAR_SECRETS_HOME: home,
      WISH_SIDECAR_WORKSPACE: project, WISH_SIDECAR_PORT: String(port), ANTIGRAVITY_EXECUTABLE_DATA_DIR: data,
      WISH_WAKE_WEBHOOK_SECRET: secret, WISH_SIDECAR_LOCK_TTL_MS: String(ttl), NATIVE_LOG: log, CONVERSATION: first, RELEASE_GATE: path.join(home, 'release'),
      ...(process.platform === 'win32' ? { WISH_SIDECAR_AGENTAPI_EXE: exe } : { PATH: project + path.delimiter + process.env.PATH }) } });
  t.after(async () => { await stop(child); db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const until = async (check: () => Promise<boolean> | boolean) => {
    const deadline = Date.now() + 5000;
    while (!await check()) {
      assert.ok(Date.now() < deadline, 'local fixture deadline');
      await delay(20);
    }
  };
  await until(async () => (await request(port, 'GET', '/health').catch(() => null))?.status === 200);
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length;
  const locks = () => db.prepare('SELECT * FROM native_attempts').all();
  const conv = () => db.prepare('SELECT id FROM conversations WHERE wish_key=?').get(key)?.id;
  const send = (event: string, turn: string, extra = {}) => post(port, packet(event, { workspace: project, turn_id: turn, ...extra }));
  const input = packet('no-stop', { workspace: project, turn_id: 't1' });
  const start = performance.now();
  const ack = await post(port, input); // This CLI fixture never publishes a Stop, at any time.
  const elapsed = Math.round(performance.now() - start);
  assert.ok(elapsed < 5000);
  assert.deepEqual(ack, { status: 202, body: { event_id: input.event_id, status: 'accepted', delivery_state: 'accepted',
    conversation_id: first, desktop_visibility: 'unknown', result: '已送达' } });
  assert.equal(conv(), first); assert.equal(locks().length, 0); assert.equal(calls(), 1);
  t.diagnostic(JSON.stringify({ probe: 'no_stop', elapsed_ms: elapsed, http: ack.status, conversation: conv(), locks: 0, calls: calls() }));
  const replayStart = performance.now();
  for (let i = 0; i < 2; i++) assert.deepEqual(await post(port, input), ack);
  assert.equal((await send('no-stop', 'different')).status, 409); assert.equal(calls(), 1);
  t.diagnostic(JSON.stringify({ probe: 'replay_twice', elapsed_ms: Math.round(performance.now() - replayStart), calls: calls() }));

  const insert = db.prepare('INSERT INTO native_attempts(wish_key,event_id,nonce,created_at,turn_id) VALUES(?,?,?,?,?)');
  const nonce = 'f'.repeat(32);
  const pending = path.join(data, 'wish-relay-stop', nonce + '.request.json');
  const seed = (turn: string, age: number) => {
    insert.run(key, 'old-event', nonce, Date.now() - age, turn); fs.writeFileSync(pending, '{}');
  };
  for (const [event, type, oldTurn, newTurn, age] of [
    ['new-turn', 'WAKE_WISH', 't1', 't2', 0],
    ['audit-pass-new-turn', 'audit_pass', 't1', 't2', 0],
    ['ttl', 'WAKE_WISH', 't2', 't2', ttl + 1],
  ] as const) {
    seed(oldTurn, age);
    const before = calls(), started = performance.now();
    const receipt = await send(event, newTurn, { type });
    assert.equal(receipt.status, 202); assert.equal(calls(), before + 1);
    assert.deepEqual(await send(event, newTurn, { type }), receipt);
    assert.equal((await send(event, newTurn + '-conflict', { type })).status, 409);
    assert.equal(calls(), before + 1);
    assert.equal(locks().length, 0); assert.equal(fs.existsSync(pending), false);
    t.diagnostic(JSON.stringify({ probe: event, elapsed_ms: Math.round(performance.now() - started), calls: calls() - before, locks: 0 }));
  }
  seed('t2', 0);
  const [blocked, concurrent] = await Promise.all([send('unsent', 't2'), send('another-unsent', 't2', { type: 'audit_pass' })]);
  for (const reply of [blocked, concurrent]) {
    assert.equal(reply.status, 503); assert.equal(reply.body.code, 'key_delivery_unknown');
    assert.equal(reply.body.blocking_event_id, 'old-event');
    const saved = db.prepare('SELECT response FROM events WHERE id=?').get(reply.body.event_id);
    assert.deepEqual(JSON.parse(String(saved?.response)), reply.body);
  }
  const body = JSON.stringify({ workspace: project, wish_session_key: key });
  assert.equal((await request(port, 'POST', '/wish/unlock', body)).status, 401);
  assert.equal(locks().length, 1);
  assert.equal((await request(port, 'POST', '/wish/unlock', body, { 'X-Wish-Signature': sign(body) })).status, 200);
  assert.equal(locks().length, 0); assert.equal(fs.existsSync(pending), false);
  assert.equal((await send('unsent', 't2')).status, 202);
  const count = calls();
  const old = send('slow-generation', 't3');
  await until(() => calls() === count + 1);
  const oldUnlock = JSON.stringify({ workspace: project, wish_session_key: key, blocking_event_id: 'old-event' });
  const staleUnlock = await request(port, 'POST', '/wish/unlock', oldUnlock, { 'X-Wish-Signature': sign(oldUnlock) });
  assert.equal(staleUnlock.body.cleared, false);
  assert.equal(locks()[0].event_id, 'slow-generation');
  assert.equal(locks()[0].turn_id, 't3'); assert.equal(typeof locks()[0].created_at, 'number');
  const nextAudit = { type: 'audit_pass', caller_session_id: caller };
  const fresh = await send('next-generation', 't4', nextAudit);
  assert.equal(fresh.status, 202);
  assert.equal((await old).body.code, 'delivery_unknown');
  assert.equal((await send('slow-generation', 't3')).body.code, 'delivery_unknown');
  assert.deepEqual(await send('next-generation', 't4', nextAudit), fresh);
  assert.equal((await send('next-generation', 't5', nextAudit)).status, 409);
  assert.equal(conv(), caller); assert.equal(locks().length, 0); assert.equal(calls(), count + 2);
  const beforeTtl = calls();
  let finished = false;
  const held = send('held-generation', 'same-turn').finally(() => { finished = true; });
  let oldResult;
  try {
    await until(() => calls() === beforeTtl + 1);
    const active = locks()[0];
    assert.equal(active.event_id, 'held-generation');
    await delay(Math.max(1, Number(active.created_at) + ttl + 1 - Date.now()));
    const afterExpiry = await send('same-turn-after-ttl', 'same-turn', { caller_session_id: first });
    assert.equal(afterExpiry.status, 202);
    assert.equal(finished, false, 'fresh receipt must arrive before releasing the old native call');
    assert.equal(conv(), first); assert.equal(locks().length, 0);
  } finally {
    fs.writeFileSync(path.join(home, 'release'), 'release');
    oldResult = await held;
  }
  assert.equal(oldResult.body.code, 'delivery_unknown');
  assert.equal((await send('held-generation', 'same-turn')).body.code, 'delivery_unknown');
  assert.equal(conv(), first); assert.equal(locks().length, 0); assert.equal(calls(), beforeTtl + 2);
});
