import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Overview } from '../../shared/api.ts';
import { createApp } from '../src/http/server.ts';
import { configuredRelayDriver } from '../src/wish/relay-drivers.ts';
import { WishRelay } from '../src/wish/relay.ts';
import type { RelayBinding, RelayDriver, RelayOutcome, RelayPacket } from '../src/wish/relay.ts';
import { WishWake, wishSessionKey } from '../src/wish/wake.ts';
import type { Delivery } from '../src/wish/wake.ts';
import { buildWorld, rmrf } from './helpers.ts';

const complete = (id: string, result: string): RelayOutcome => ({ status: 'completed', session_id: id, result, desktop_visibility: 'openable' });

async function chat(home: string, args: string[], text?: string) {
  const script = fileURLToPath(new URL('../../scripts/wish-chat.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, ...args], { windowsHide: true, env: { ...process.env, OBSERVATORY_HOME: home }, stdio: 'pipe' });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  child.stdin.end(text);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(Buffer.concat(err).toString('utf8'))));
  });
  return JSON.parse(Buffer.concat(out).toString('utf8'));
}

test('a binding queues user, system and Desktop operations in order while another binding advances', async () => {
  const w = buildWorld();
  const first: RelayBinding = { workspace: w.workspace, session: 'main', threadId: 'controller-main' };
  const second: RelayBinding = { workspace: w.workspace, session: 'other', threadId: 'controller-other' };
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<RelayOutcome>();
  const calls: string[] = [];
  const driver: RelayDriver = { async send(packet) {
    calls.push(packet.relay.text);
    if (packet.relay.text === 'first') { started.resolve(); return pending.promise; }
    return complete(`${packet.session}-ag`, packet.relay.text);
  }, async open(peer) { calls.push('open'); return { status: 'handoff', peer, conversation_id: peer.session_id }; } };
  const relay = new WishRelay(w.appHome, { driver: () => driver, fallback: () => [], emit() {}, guard: () => undefined, save() {}, dispatch: (_, run) => run() });
  try {
    const firstSend = relay.send(first, { sender: 'user', text: 'first', switch_to: 'antigravity' });
    await started.promise;
    const system = relay.send(first, { sender: 'system', text: 'second' });
    const open = relay.open(first);
    const independent = await relay.send(second, { sender: 'user', text: 'other', switch_to: 'antigravity' });
    assert.equal(independent.status, 'completed');
    assert.deepEqual(calls, ['first', 'other']);
    pending.resolve(complete('main-ag', 'full first result'));
    assert.equal((await firstSend).status, 'completed');
    assert.equal((await system).status, 'completed');
    const handoff = await open;
    assert.equal(handoff.conversation_id, 'main-ag');
    assert.deepEqual(calls, ['first', 'other', 'second', 'open']);
    assert.notEqual(first.relay_transcript, second.relay_transcript);
  } finally { pending.resolve(complete('main-ag', '')); relay.close(); rmrf(w.root); }
});

test('restart deduplicates an unresolved event and a stale result cannot take over the binding', async () => {
  const w = buildWorld();
  const b: RelayBinding = { workspace: w.workspace, session: 'main', threadId: 'controller-main' };
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<RelayOutcome>();
  let sendCount = 0;
  const open = () => new WishRelay(w.appHome, {
    driver: () => ({ async send() { sendCount++; started.resolve(); return pending.promise; } }),
    fallback: () => [], emit() {}, guard: () => undefined, save() {}, dispatch: (_, run) => run(),
  });
  const original = open();
  const restarted = open();
  try {
    const input = { sender: 'user', text: 'one bounded dispatch', switch_to: 'dsh', event_id: randomUUID() } as const;
    const running = original.send(b, input);
    await started.promise;
    original.close();
    const replay = await restarted.send({ ...b }, input);
    assert.deepEqual(replay, { event_id: input.event_id, status: 'unknown', reason: 'prior_dispatch_outcome_unknown', deduplicated: true });
    await assert.rejects(restarted.send(b, { ...input, text: 'changed' }), /different message/);
    assert.equal(sendCount, 1);
    pending.resolve(complete('late-target', 'late output'));
    await running;
    assert.equal(restarted.activePeer(b), undefined);
    const replies = restarted.history(b).filter((entry) => entry.sender === 'peer');
    assert.equal(replies[0].text, 'late output');
    assert.equal(replies[0].superseded, true);
  } finally { pending.resolve(complete('late-target', '')); original.close(); restarted.close(); rmrf(w.root); }
});

test('a relay throw records redacted cause detail and still publishes one Desktop notification', async t => {
  const w = buildWorld();
  const localSecret = 'relay-local-secret-fixture';
  const activeSecret = process.env.WISH_WAKE_WEBHOOK_SECRET;
  delete process.env.WISH_WAKE_WEBHOOK_SECRET;
  const reason = `Connection lost. password=private-fixture-value ${localSecret}`;
  const error = new Error(reason, { cause: Object.assign(new Error('Socket closed'), { code: 'ECONNRESET' }) });
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ wish_wake_webhook_secret: localSecret }));
  const relay = new WishRelay(w.appHome, { driver: () => ({ async send() { throw error; } }),
    fallback: () => ['claude-code'], emit() {}, guard: () => undefined, save() {}, dispatch: (_, send) => send() });
  t.after(() => {
    if (activeSecret !== undefined) process.env.WISH_WAKE_WEBHOOK_SECRET = activeSecret;
    relay.close(); rmrf(w.root);
  });
  const b = { workspace: w.workspace, session: 'main', threadId: 'controller' };
  const request = { sender: 'system', switch_to: 'dsh', text: 'fixture only', event_id: randomUUID() } as const;
  const expected = 'Connection lost. password=[redacted] [redacted] · Socket closed · ECONNRESET';
  const failure = await relay.send(b, request);
  assert.equal(failure.status, 'unknown');
  assert.equal('detail' in failure && failure.detail, expected);
  assert.equal('detail' in (await relay.send(b, request)), true);
  const entries = relay.history(b);
  assert.equal(entries.some(entry => entry.sender === 'fallback'), false);
  assert.equal(entries.some(entry => entry.sender === 'relay' && entry.final && entry.detail === expected), true);

  const packet = { event_id: randomUUID(), type: 'WAKE_WISH' as const, workspace: w.workspace, session: 'main',
    wish_session_key: wishSessionKey(w.workspace, 'main'), thread_id: b.threadId, turn_id: null, git_head: null,
    ds_assessment: null, audit_verdict: null, last_3_messages: [], context_pointers: [], rework_count: 0, wake_count: 0 };
  const progress: Delivery[] = [];
  const noticeEvents: string[] = [];
  const wake = new WishWake({ mode: 'relay' }, notice => noticeEvents.push(notice.event_id), undefined, () => localSecret);
  const delivered = await wake.deliver(packet, false, {
    progress: result => progress.push(result), canRoute: () => true, async relay() { throw error; },
  });
  assert.deepEqual(noticeEvents, [packet.event_id]);
  assert.deepEqual(progress.map(item => item.result), ['sending', 'failed']);
  assert.equal(delivered.relay_status, 'unknown');
  assert.equal(delivered.attempts?.[0].result, 'notified');
  assert.equal(delivered.attempts?.[0].detail, expected);
});

test('newer acknowledged dispatcher wins by sequence across kinds and within the same harness', async () => {
  const w = buildWorld();
  const b: RelayBinding = { workspace: w.workspace, session: 'main', threadId: 'controller-main' };
  const seen: { kind: string; packet: RelayPacket }[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const relay = new WishRelay(w.appHome, { fallback: () => [], save() {}, emit() {}, guard: () => undefined, dispatch: (_, run) => run(),
    driver: (_, kind) => ({ async send(packet) {
      seen.push({ kind, packet });
      if (packet.relay.text === 'already in flight') { started.resolve(); await gate.promise; }
      return complete(packet.target_session_id ?? `${kind}-first`, 'public result');
    } }),
  });
  const source = (client_kind: 'claude-code' | 'antigravity', caller_session_id: string, sequence: number) => {
    b.last_dispatcher = { client_kind, caller_session_id, dispatched_at: '2000-01-01T00:00:00.000Z', session_source: 'caller' };
    b.dispatcher_sequence = sequence;
  };
  try {
    const first = await relay.send(b, { sender: 'user', text: 'establish Ag', switch_to: 'antigravity' });
    assert.equal(first.status, 'completed');
    source('claude-code', 'claude-b', 1);
    await relay.send(b, { sender: 'system', text: 'new acknowledged kind' });
    assert.equal(seen.at(-1)?.kind, 'claude-code');
    assert.equal(seen.at(-1)?.packet.target_session_id, 'claude-b');
    source('claude-code', 'claude-c', 2);
    await relay.send(b, { sender: 'system', text: 'new acknowledged same kind' });
    assert.equal(seen.at(-1)?.packet.target_session_id, 'claude-c');

    const old = relay.send(b, { sender: 'user', text: 'already in flight' });
    await started.promise;
    source('antigravity', 'new-ag', 3);
    gate.resolve();
    await old;
    assert.equal(relay.activePeer(b)?.session_id, 'claude-c');
    const late = relay.history(b).findLast((entry) => entry.sender === 'peer');
    assert.equal(late?.sender === 'peer' && late.superseded, true);
    await relay.send(b, { sender: 'system', text: 'use newest acknowledged binding' });
    assert.equal(seen.at(-1)?.kind, 'antigravity');
    assert.equal(seen.at(-1)?.packet.target_session_id, 'new-ag');
    await relay.send(b, { sender: 'user', text: 'user overrides source', switch_to: 'claude-code' });
    assert.equal(seen.at(-1)?.kind, 'claude-code');
  } finally { gate.resolve(); relay.close(); rmrf(w.root); }
});

test('Claude uses a one-shot process and only resumes the target ID, then verifies the official Desktop flag', async () => {
  const w = buildWorld();
  try {
    const calls: string[][] = [];
    const reply = '完整的 Claude 输出😀\n'.repeat(3200);
    const packet: RelayPacket = {
      event_id: randomUUID(), type: 'WAKE_WISH', workspace: w.workspace, session: 'main',
      wish_session_key: wishSessionKey(w.workspace, 'main'), thread_id: 'native-thread', turn_id: null, git_head: null,
      ds_assessment: null, audit_verdict: null, last_3_messages: [], context_pointers: [], rework_count: 0, wake_count: 0,
      relay: { sender: 'user', text: 'Prompt from stdin' }, target_session_id: 'claude-actual',
    };
    const env = process.env.WISH_RELAY_CLAUDE_EXECUTABLE;
    let errorOutput: string | undefined;
    let agentRows: object[] = [];
    const driver = configuredRelayDriver(w.rt.config, 'claude-code', {
      spawnClaude(executable, args, options) {
        assert.equal(executable, env ?? w.rt.config.claudeCommand[0]);
        assert.equal(options.cwd, w.workspace);
        assert.equal(options.shell, false);
        calls.push(args);
        const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1 });
        child.stdin.once('finish', () => {
          assert.equal(child.stdin.read().toString(), packet.relay.text);
          if (errorOutput) child.stderr.end(errorOutput);
          else child.stdout.end(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-actual', result: reply }));
          child.emit('close', errorOutput ? 1 : 0);
        });
        return child as never;
      },
      async commandClaude(_executable, args) {
        calls.push(args);
        return { stdout: args[0] === '--help' ? '  --desktop  Open Desktop\n  -r, --resume [value]  Resume session\n' :
          args[0] === 'agents' ? JSON.stringify(agentRows) : '' };
      },
    })!;
    const outcome = await driver.send(packet, () => true);
    assert.equal(outcome.status === 'completed' && outcome.result, reply);
    assert.deepEqual(calls[0], ['-p', '--output-format', 'json', '--resume', 'claude-actual']);
    for (const code of [403, 429]) {
      errorOutput = `Claude API Error: ${code} (api_key=fixture-cli-token)`;
      assert.deepEqual(await driver.send(packet, () => true), { status: 'failed', reason: `http_${code}`, http_status: code,
        detail: `Claude API Error: ${code} (api_key=[redacted]` });
    }
    errorOutput = 'This session is already running in the background';
    assert.deepEqual(await driver.send(packet, () => true), { status: 'blocked', reason: 'claude_session_busy', detail: errorOutput });
    const peer = { kind: 'claude-code', session_id: 'claude-actual', workspace: w.workspace,
      updated_at: new Date().toISOString(), desktop_visibility: 'unknown' } as const;
    agentRows = [{ sessionId: 'other-session', status: 'busy' }];
    const opened = await driver.open!(peer, () => true);
    assert.equal(opened.status, 'opened');
    assert.deepEqual(calls.slice(-3), [['--help'], ['agents', '--json'], ['--desktop', '--resume', 'claude-actual']]);
    agentRows = [{ sessionId: 'claude-actual', status: 'waiting' }];
    assert.equal((await driver.open!(peer, () => true)).status, 'blocked');
    assert.deepEqual(calls.at(-1), ['agents', '--json']);
  } finally { rmrf(w.root); }
});

test('correlated webhook requires a complete result, carries signed uncertainty and allows a proved Ag ID replacement', async () => {
  const w = buildWorld();
  const b: RelayBinding = { workspace: w.workspace, session: 'main', threadId: 'controller-main', last_dispatcher: {
    client_kind: 'dsh', caller_session_id: 'dsh-actual', dispatched_at: new Date().toISOString(), session_source: 'caller',
  } };
  const secret = process.env.WISH_WAKE_WEBHOOK_SECRET;
  const dsh = process.env.WISH_RELAY_DSH_URL;
  const ag = process.env.WISH_RELAY_ANTIGRAVITY_URL;
  process.env.WISH_WAKE_WEBHOOK_SECRET = 'test-key';
  process.env.WISH_RELAY_DSH_URL = 'http://127.0.0.1:8122/wish';
  process.env.WISH_RELAY_ANTIGRAVITY_URL = 'http://127.0.0.1:8123/wish';
  const seen: RelayPacket[] = [];
  let visibility: string | undefined = 'openable';
  let agFailure: string | undefined;
  let networkFailed = false;
  const fetcher: typeof fetch = async (url, options) => {
    const body = String(options?.body);
    const packet = JSON.parse(body) as RelayPacket;
    seen.push(packet);
    const headers = options?.headers as Record<string, string>;
    assert.equal(headers['X-Wish-Event-Id'], packet.event_id);
    assert.equal(headers['X-Wish-Signature'], 'sha256=' + createHmac('sha256', 'test-key').update(body).digest('hex'));
    assert.equal(options?.redirect, 'error');
    if (new URL(String(url)).port === '8122') {
      if (networkFailed) throw new TypeError('Fetch failed with test-key', {
        cause: Object.assign(new Error('Socket reset'), { code: 'ECONNRESET' }),
      });
      if (agFailure) return Response.json({ event_id: packet.event_id, status: 'completed', session_id: packet.target_session_id ?? 'dsh-new',
        result: 'DSH handed over', desktop_visibility: 'unknown' });
      return Response.json({ event_id: packet.event_id, status: 'accepted' }, { status: 202 });
    }
    if (agFailure) return Response.json({ event_id: packet.event_id, status: 'failed', code: agFailure }, { status: 502 });
    const newId = packet.target_session_id ? 'ag-rotated' : 'ag-original';
    return Response.json({ event_id: packet.event_id, status: 'completed', conversation_id: newId,
      ...(packet.target_session_id && { replaced_conversation_id: packet.target_session_id }), result: 'exact wire reply', desktop_visibility: visibility });
  };
  const relay = new WishRelay(w.appHome, { driver: (_, kind) => kind === 'codex-desktop' ? undefined : configuredRelayDriver(w.rt.config, kind, { fetch: fetcher }),
    fallback: () => ['antigravity', 'dsh'], emit() {}, save() {}, guard: () => undefined, dispatch: (_, run) => run(),
  });
  try {
    const outcome = await relay.send(b, { sender: 'user', text: 'deliver once' });
    assert.equal(outcome.status, 'unknown');
    assert.equal(seen.length, 1);
    await relay.send(b, { sender: 'user', text: 'explicit switch', switch_to: 'antigravity' });
    assert.equal(seen[0].target_session_id, 'dsh-actual');
    assert.equal(seen[1].target_session_id, undefined);
    assert.notEqual(seen[1].event_id, seen[0].event_id);
    assert.equal(seen[1].fallback_from, undefined);
    delete b.last_dispatcher;
    assert.equal(relay.activePeer(b)?.session_id, 'ag-original');
    assert.equal((await relay.send(b, { sender: 'system', text: 'follow up' })).status, 'completed');
    assert.equal(seen[2].target_session_id, 'ag-original');
    assert.equal(relay.activePeer(b)?.session_id, 'ag-rotated');
    assert.equal((await relay.open(b)).conversation_id, 'ag-rotated');
    for (const invalid of [undefined, 'banana']) {
      visibility = invalid;
      assert.equal((await relay.send(b, { sender: 'system', text: 'reject malformed result' })).status, 'unknown');
      assert.equal(relay.activePeer(b)?.session_id, 'ag-rotated');
    }
    for (const code of ['agentapi_quota', 'agentapi_authentication']) {
      agFailure = code;
      const reply = await relay.send(b, { sender: 'user', text: 'try Ag explicitly', switch_to: 'antigravity' });
      assert.equal(reply.status, 'completed');
      assert.deepEqual(seen.at(-1)?.fallback_from, { client_kind: 'antigravity', reason: code });
      const entry = relay.history(b).find((item) => item.event_id === reply.event_id && item.sender === 'relay' && item.status === 'failed');
      assert.equal(entry?.sender === 'relay' && entry.terminal_code, code);
      assert.equal(entry?.sender === 'relay' && entry.http_status, 502);
    }
    networkFailed = true;
    const reset = await relay.send(b, { sender: 'user', text: 'network fixture', switch_to: 'dsh' });
    assert.equal(reset.status, 'unknown');
    assert.equal('detail' in reset && reset.detail, 'Fetch failed with [redacted] · Socket reset · ECONNRESET');
  } finally {
    relay.close(); rmrf(w.root);
    for (const [name, value] of [['WISH_WAKE_WEBHOOK_SECRET', secret], ['WISH_RELAY_DSH_URL', dsh], ['WISH_RELAY_ANTIGRAVITY_URL', ag]]) {
      if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
    }
  }
});

test('HTTP and the existing authenticated notification stream use the same isolated relay history', async () => {
  const w = buildWorld();
  const app = createApp(w.rt, { token: 'fixture-relay-token', passive: true, noProcesses: true,
    relayDriver: () => ({ async send(packet) { return complete(`${packet.session}-ag`, 'complete response'); } }) });
  const b = { workspace: w.workspace, session: 'main', threadId: 'old-binding-main', receipts: [], audits: [] };
  app.wish.bindings.main = b;
  app.wish.bindings.other = { ...b, session: 'other', threadId: 'old-binding-other' };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const port = await app.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const query = new URLSearchParams({ workspace: w.workspace, session: 'main' });
    const history = url + '/api/wish/relay/history?' + query;
    assert.equal((await fetch(history)).status, 401);
    const headers = { 'X-Observatory-Token': 'fixture-relay-token' };
    const events = url + '/api/wish/notifications?relay=true&' + query;
    assert.equal((await fetch(events)).status, 401);
    reader = (await fetch(events, { headers })).body!.getReader();
    const decode = new TextDecoder();
    assert.match(decode.decode((await reader.read()).value), /connected/);
    const send = async (session: string, text: string) => fetch(url + '/api/wish/relay/send', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: w.workspace, session, text, switch_to: 'antigravity' }),
    });
    assert.equal((await send('other', 'different-binding-private-text')).status, 200);
    assert.equal((await send('main', 'current binding message')).status, 200);
    let stream = '';
    while (!stream.includes('complete response')) stream += decode.decode((await reader.read()).value, { stream: true });
    assert.match(stream, /wish_relay/);
    assert.match(stream, /current binding message/);
    assert.doesNotMatch(stream, /different-binding-private-text/);
    const persisted = await (await fetch(history, { headers })).json() as { history: { text?: string }[] };
    assert.equal(persisted.history.at(0)?.text, 'current binding message');
    assert.equal(persisted.history.at(-1)?.text, 'complete response');
    const cli = await chat(w.appHome, ['switch', 'antigravity', '--workspace', w.workspace], 'stdin text & $() 留在消息中\n');
    assert.equal(cli.status, 'completed');
    const viaCli = await chat(w.appHome, ['history', '--workspace', w.workspace]);
    assert.ok(viaCli.history.some((entry: { text?: string }) => entry.text === 'stdin text & $() 留在消息中\n'));
    assert.ok(fs.readdirSync(path.join(w.appHome, 'relay_transcript')).length === 2);
    assert.doesNotMatch(fs.readFileSync(app.wish.file, 'utf8'), /current binding message|complete response/);
    app.wish.bindings.main = { ...b, threadId: 'replacement-main', active_wish_peer: undefined, relay_transcript: undefined };
    const replacement = await (await fetch(history, { headers })).json() as { history: unknown[] };
    assert.deepEqual(replacement.history, []);
  } finally { await reader?.cancel(); await app.close(); rmrf(w.root); }
});

test('last dispatcher retries a rotated local credential on the same signed WAKE event', async () => {
  const w = buildWorld();
  const prior = process.env.WISH_WAKE_WEBHOOK_SECRET;
  delete process.env.WISH_WAKE_WEBHOOK_SECRET;
  const manifest = path.join(w.root, 'sidecar.json'), file = path.join(w.appHome, 'wish-secrets.json');
  const signatures: string[] = [], ids: string[] = [];
  let expected: string;
  try {
    fs.writeFileSync(manifest, '// installer preserves comments\n' + JSON.stringify({ env: { WISH_WAKE_WEBHOOK_SECRET: 'manifest-secret' } }));
    const relay = new WishRelay(w.appHome, { fallback: () => ['claude-code'], save() {}, guard: () => undefined, emit() {}, dispatch: (_, run) => run(),
      driver: (_, kind) => {
        assert.equal(kind, 'antigravity');
        return configuredRelayDriver(w.rt.config, 'antigravity', { home: w.appHome, sidecarManifestPath: manifest, fetch: async (_, init) => {
          const packet = JSON.parse(String(init?.body));
          assert.equal(packet.type, 'WAKE_WISH');
          ids.push(packet.event_id);
          const sig = (init?.headers as Record<string, string>)['X-Wish-Signature'];
          signatures.push(sig);
          assert.equal(sig, 'sha256=' + createHmac('sha256', expected).update(String(init?.body)).digest('hex'));
          if (ids.length === 1) {
            expected = 'rotated-home-secret';
            fs.writeFileSync(file, JSON.stringify({ wish_wake_webhook_secret: expected }));
            return new Response(null, { status: 401 });
          }
          return Response.json({ status: 'completed', event_id: packet.event_id, conversation_id: 'same', result: 'finished', desktop_visibility: 'visible' });
        } });
      } });
    const b: RelayBinding = { workspace: w.workspace, session: 'main', threadId: 'controller', last_dispatcher: {
      client_kind: 'antigravity', caller_session_id: 'same', dispatched_at: new Date().toISOString() },
      active_wish_peer: { kind: 'claude-code', session_id: 'old', workspace: w.workspace, desktop_visibility: 'unknown', updated_at: new Date().toISOString() } };
    expected = 'manifest-secret';
    assert.equal((await relay.send(b, { sender: 'system', text: 'resume' })).status, 'completed');
    assert.deepEqual(ids, [ids[0], ids[0]]);
    assert.notEqual(signatures[0], signatures[1]);
    expected = process.env.WISH_WAKE_WEBHOOK_SECRET = 'env-secret';
    assert.equal((await relay.send(b, { sender: 'system', text: 'second' })).status, 'completed');
    assert.doesNotMatch(JSON.stringify(relay.history(b)), /manifest-secret|rotated-home-secret|env-secret/);
    relay.close();
  } finally { if (prior === undefined) delete process.env.WISH_WAKE_WEBHOOK_SECRET; else process.env.WISH_WAKE_WEBHOOK_SECRET = prior; rmrf(w.root); }
});

test('fallback records quota, exhausted recovery and human blocks distinctly', async () => {
  for (const [reason, expected, attempts] of [
    ['http_429', 'quota_exhausted', 1], ['native_transport_disconnected', 'hard_failure_after_recovery', 2],
    ['waiting_input', undefined, 1], ['event_payload_conflict', undefined, 1],
  ] as const) {
    const w = buildWorld();
    let count = 0;
    const relay = new WishRelay(w.appHome, { fallback: () => ['dsh'], save() {}, guard: () => undefined, emit() {}, dispatch: (_, run) => run(),
      driver: (_, kind) => ({ async send() {
        if (kind === 'dsh') return complete('dsh', 'ok');
        count++;
        return { status: 'failed', reason };
      } }) });
    const b: RelayBinding = { workspace: w.workspace, session: 'main', threadId: 'owner', last_dispatcher: { client_kind: 'antigravity', dispatched_at: '' } };
    try {
      const result = await relay.send(b, { sender: 'system', text: 'resume' });
      assert.equal(result.status === 'completed', !!expected);
      assert.equal(count, attempts);
      assert.equal(relay.history(b).find(e => e.sender === 'fallback')?.fallback_reason, expected);
    } finally { relay.close(); rmrf(w.root); }
  }
});

async function sidecarRecoveryFixture(t: TestContext) {
  const w = buildWorld();
  const envNames = ['USERPROFILE', 'HOME', 'LOCALAPPDATA', 'OBSERVATORY_HOME', 'WISH_RELAY_ANTIGRAVITY_URL', 'WISH_WAKE_WEBHOOK_SECRET', 'NODE_OPTIONS'];
  const old = new Map(envNames.map(k => [k, process.env[k]]));
  let owned: ChildProcess | undefined;
  const portProbe = createServer();
  t.after(async () => {
    if (portProbe.listening) await new Promise<void>(resolve => portProbe.close(() => resolve()));
    if (owned && owned.exitCode === null && owned.signalCode === null) {
      const closed = once(owned, 'close');
      owned.kill(); await closed;
    }
    for (const [k, v] of old) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmrf(w.root);
  });
  process.env.USERPROFILE = process.env.HOME = w.root;
  process.env.LOCALAPPDATA = path.join(w.root, 'AppData', 'Local');
  delete process.env.OBSERVATORY_HOME;
  delete process.env.WISH_WAKE_WEBHOOK_SECRET;
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const address = portProbe.address();
  assert.ok(address && typeof address === 'object');
  const port = String(address.port);
  await new Promise<void>(resolve => portProbe.close(() => resolve()));
  const endpoint = process.env.WISH_RELAY_ANTIGRAVITY_URL = 'http://127.0.0.1:' + port + '/wish';
  const manifest = path.join(w.root, 'sidecar.json');
  const validScript = fileURLToPath(new URL('../../scripts/antigravity-wish-sidecar.mjs', import.meta.url));
  const workspaceB = fs.mkdirSync(path.join(w.root, 'second-workspace'), { recursive: true })!;
  const unknown = fs.mkdirSync(path.join(w.root, 'unknown-workspace'), { recursive: true })!;
  const writeManifest = (env: Record<string, unknown> = {}, script = validScript) =>
    fs.writeFileSync(manifest, JSON.stringify({ command: process.execPath, args: [script],
      env: { WISH_SIDECAR_PORT: port, WISH_WAKE_WEBHOOK_SECRET: 'sidecar-test', ...env } }));
  const recovery = (home?: string) => {
    const driver = configuredRelayDriver(w.rt.config, 'antigravity', { home, sidecarManifestPath: manifest, ownSidecar: child => { owned = child; } })!;
    const failure = { status: 'unknown', reason: 'webhook_connection_failed' } as const;
    return (workspace = workspaceB) => driver.recover!({ workspace } as RelayPacket, failure, () => true);
  };
  const unlock = async (workspace: string) => {
    const body = JSON.stringify({ workspace, wish_session_key: wishSessionKey(workspace, 'main') });
    const response = await fetch(new URL('/wish/unlock', endpoint), { method: 'POST', body,
      headers: { 'X-Wish-Signature': 'sha256=' + createHmac('sha256', 'sidecar-test').update(body).digest('hex') } });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const assertHealthy = async () => {
    assert.ok(owned, 'the recovery driver spawned the Sidecar CLI');
    const health = await fetch(new URL('/health', endpoint));
    assert.equal(health.status, 200);
    await health.text();
  };
  return { w, endpoint, manifest, workspaceB, unknown, writeManifest, recovery, unlock, assertHealthy, owned: () => owned };
}

const workspaceMismatch = { status: 403, body: { status: 'failed', code: 'workspace_mismatch' } };

test('recovery starts only the pinned Sidecar and preserves its manifest workspace for a second registered workspace', async (t) => {
  const { w, endpoint, manifest, workspaceB, unknown, writeManifest, recovery, unlock, assertHealthy, owned } = await sidecarRecoveryFixture(t);
  process.env.OBSERVATORY_HOME = path.join(w.root, 'unrelated-app-home');
  const recover = recovery(w.appHome);
  const bound = { WISH_SIDECAR_WORKSPACE: w.workspace };
  writeManifest(bound, path.join(w.root, 'untrusted.mjs'));
  await recover();
  assert.equal(owned(), undefined);
  writeManifest({ ...bound, WISH_SIDECAR_AGENTAPI_EXE: path.join(w.root, 'language_server.exe') });
  await recover();
  assert.equal(owned(), undefined);
  writeManifest({ WISH_SIDECAR_WORKSPACE: manifest });
  await recover();
  assert.equal(owned(), undefined);
  writeManifest(bound);
  for (const workspace of [manifest, path.join(w.root, 'missing-workspace'), '.']) {
    await recover(workspace);
    assert.equal(owned(), undefined);
  }
  process.env.NODE_OPTIONS = '--invalid-sidecar-inheritance-test';
  await recover();
  await assertHealthy();
  assert.equal((await unlock(w.workspace)).status, 200);
  assert.deepEqual(await unlock(workspaceB), workspaceMismatch);
  fs.writeFileSync(path.join(w.appHome, 'wish-bindings.json'), JSON.stringify({ bindings: { second: { workspace: workspaceB } } }));
  assert.equal((await unlock(workspaceB)).status, 200);
  assert.deepEqual(await unlock(unknown), workspaceMismatch);
  const rejectsMalformedSignedPacket = async (key: string) => (await fetch(endpoint, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Wish-Event-Id': 'fixture',
      'X-Wish-Signature': 'sha256=' + createHmac('sha256', key).update('{}').digest('hex') }, body: '{}' })).status;
  assert.equal(await rejectsMalformedSignedPacket('sidecar-test'), 400);
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ wish_wake_webhook_secret: 'new-sidecar-key' }));
  assert.equal(await rejectsMalformedSignedPacket('sidecar-test'), 401);
  assert.equal(await rejectsMalformedSignedPacket('new-sidecar-key'), 400);
});

test('recovery starts no Sidecar when either optional workspace setting is malformed', async (t) => {
  const { w, manifest, workspaceB, writeManifest, recovery, owned } = await sidecarRecoveryFixture(t);
  const recover = recovery();
  const list = [w.workspace, workspaceB].join(path.delimiter);
  const invalid = ['', 42, path.join(w.root, 'missing-workspace'), manifest, '.'];
  for (const value of invalid) {
    writeManifest({ WISH_SIDECAR_WORKSPACE: value, WISH_SIDECAR_WORKSPACES: list });
    await recover();
    assert.equal(owned(), undefined, 'invalid bound workspace: ' + JSON.stringify(value));
  }
  for (const value of [...invalid, [w.workspace, '', workspaceB].join(path.delimiter), [w.workspace, '.'].join(path.delimiter)]) {
    writeManifest({ WISH_SIDECAR_WORKSPACE: w.workspace, WISH_SIDECAR_WORKSPACES: value });
    await recover();
    assert.equal(owned(), undefined, 'invalid workspace allowlist: ' + JSON.stringify(value));
  }
});

test('recovery starts the real Sidecar with only a workspace allowlist', async (t) => {
  const { w, workspaceB, unknown, writeManifest, recovery, unlock, assertHealthy } = await sidecarRecoveryFixture(t);
  const defaultHome = path.join(w.root, '.thaliris-observatory');
  fs.mkdirSync(defaultHome);
  fs.writeFileSync(path.join(defaultHome, 'wish-secrets.json'), JSON.stringify({ wish_wake_webhook_secret: 'sidecar-test' }));
  writeManifest({ WISH_SIDECAR_WORKSPACES: [w.workspace, workspaceB].join(path.delimiter), WISH_WAKE_WEBHOOK_SECRET: undefined });
  const recover = recovery();
  await recover();
  await assertHealthy();
  assert.equal((await unlock(w.workspace)).status, 200);
  assert.equal((await unlock(workspaceB)).status, 200);
  assert.deepEqual(await unlock(unknown), workspaceMismatch);
});

test('recovery starts the real Sidecar with only an explicitly configured workspace registry', async (t) => {
  const { w, workspaceB, unknown, writeManifest, recovery, unlock, assertHealthy, owned } = await sidecarRecoveryFixture(t);
  writeManifest();
  const recover = recovery();
  await recover();
  assert.equal(owned(), undefined, 'the implicit secrets home alone does not enable recovery');
  process.env.OBSERVATORY_HOME = w.appHome;
  fs.writeFileSync(path.join(w.appHome, 'config.json'), JSON.stringify({ thalirisWorkspaces: [w.workspace] }));
  fs.writeFileSync(path.join(w.appHome, 'wish-bindings.json'), JSON.stringify({ bindings: { second: { workspace: workspaceB } } }));
  await recover();
  await assertHealthy();
  assert.equal((await unlock(w.workspace)).status, 200);
  assert.equal((await unlock(workspaceB)).status, 200);
  assert.deepEqual(await unlock(unknown), workspaceMismatch);
});

test('overview reports the exact structured failure code and reason for the latest relay', async (t) => {
  const w = buildWorld({ wish_relay: { antigravity_url: '' } });
  const token = 'test-overview-token';
  let outcome: RelayOutcome = { status: 'failed', reason: 'http_403', terminal_code: 'workspace_mismatch', http_status: 403 };
  const app = createApp(w.rt, { passive: true, noProcesses: true, token,
    relayDriver: () => ({ async send() { return outcome; } }) });
  t.after(async () => { await app.close(); rmrf(w.root); });
  const binding = app.wish.bindings.main = { workspace: w.workspace, session: 'main', threadId: 'controller', receipts: [], audits: [] };
  const base = 'http://127.0.0.1:' + await app.listen(0);
  const status = async () => {
    const response = await fetch(base + '/api/overview', { headers: { 'X-Observatory-Token': token } });
    assert.equal(response.status, 200);
    return (await response.json() as Overview).system?.loop.bindings.find(row => row.session === binding.session);
  };
  const send = () => app.wish.relay.send(binding, { sender: 'user', text: 'test overview relay', switch_to: 'antigravity' });
  assert.equal((await status())?.relayFailed, undefined);
  assert.equal((await send()).status, 'failed');
  assert.equal((await status())?.relayFailed, true);
  assert.equal((await status())?.relayError, 'workspace_mismatch');
  assert.equal((await status())?.relayErrorDetail, 'http_403');
  outcome = { status: 'unknown', reason: 'agentapi_timeout' };
  assert.equal((await send()).status, 'unknown');
  assert.equal((await status())?.relayError, 'agentapi_timeout');
  outcome = complete('peer', 'done');
  assert.equal((await send()).status, 'completed');
  assert.equal((await status())?.relayFailed, undefined);
});

test('a webhook with an uncertain first POST never hands its event to another endpoint', async () => {
  for (const [kind, later] of [['dsh', 'http_429'], ['antigravity', 'http_401'], ['antigravity', 'http_429']] as const) {
    const w = buildWorld();
    let count = 0;
    const relay = new WishRelay(w.appHome, { fallback: () => ['claude-code'], guard: () => undefined, save() {}, emit() {},
      dispatch: (_, run) => run(), driver: (_, selected) => ({ async send() {
        assert.equal(selected, kind); count++;
        return count === 1 ? { status: 'unknown', reason: 'timeout' } : { status: 'failed', reason: later };
      } }) });
    try {
      assert.equal((await relay.send({ workspace: w.workspace, session: 'main', threadId: 'owner', last_dispatcher: {
        client_kind: kind, dispatched_at: '' } }, { sender: 'system', text: 'continue' })).status, 'unknown');
      assert.equal(count, 1);
    } finally { relay.close(); rmrf(w.root); }
  }
});

test('token-protected unlock retry surfaces the latest failure, retries the original endpoint once and preserves uncertain dispatch', async t => {
  const w = buildWorld({ wish_loop: { wake: { fallback_order: ['dsh'] } } });
  execFileSync('git', ['init', '--quiet'], {cwd: w.workspace, windowsHide: true});
  const subdir = path.join(w.workspace, 'subdir');
  fs.mkdirSync(subdir);
  const security = 'fixture-relay-ui-token', hmac = 'fixture-relay-signing-key';
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ webhook_secret: hmac }));
  const priorSecret = process.env.WISH_WAKE_WEBHOOK_SECRET;
  process.env.WISH_WAKE_WEBHOOK_SECRET = hmac;
  let mode: 'locked' | 'failed' | 'unknown' | 'accepted' | 'uncorrelated-lock' | 'quota' = 'locked';
  let afterUnlock: 'accepted' | 'locked' | 'quota' = 'accepted';
  let reportedBlocker: string | undefined;
  const paths: string[] = [], packets: RelayPacket[] = [];
  const fetcher: typeof fetch = async (url, options) => {
    const route = new URL(String(url)).pathname;
    paths.push(route);
    if (route === '/wish/receipt') return Response.json({}, { status: 404 });
    const bytes = String(options?.body);
    const packet = JSON.parse(bytes);
    assert.equal((options?.headers as Record<string, string>)['X-Wish-Signature'], 'sha256=' + createHmac('sha256', hmac).update(bytes).digest('hex'));
    if (route === '/wish/unlock') {
      assert.equal(packet.action, 'unlock');
      assert.equal(packet.wish_session_key, wishSessionKey(w.workspace, 'main'));
      if (mode === 'locked') assert.equal(packet.blocking_event_id, 'previous');
      mode = afterUnlock;
      return Response.json({ event_id: packet.event_id, status: 'unlocked', cleared: true });
    }
    packets.push(packet);
    if (mode === 'quota') return Response.json({event_id: packet.event_id, status: 'failed', code: 'agentapi_quota'}, {status: 429});
    if (mode === 'uncorrelated-lock') return Response.json({ event_id: packet.event_id, status: 'unknown', code: 'key_delivery_unknown',
      blocking_event_id: reportedBlocker === 'same' ? packet.event_id : reportedBlocker }, { status: 503 });
    if (mode === 'locked') return Response.json({ event_id: packet.event_id, status: 'unknown', code: 'key_delivery_unknown',
      blocking_event_id: 'previous' }, { status: 503 });
    if (mode === 'unknown') return Response.json({ event_id: packet.event_id, status: 'unknown', code: 'agentapi_timeout' }, { status: 504 });
    if (mode === 'failed') return Response.json({ event_id: packet.event_id, status: 'failed', code: 'workspace_mismatch' }, { status: 403 });
    return Response.json({ event_id: packet.event_id, conversation_id: 'peer-id', status: 'accepted', delivery_state: 'accepted',
      result: '已送达', desktop_visibility: 'unknown' }, { status: 202 });
  };
  const app = createApp(w.rt, { passive: true, noProcesses: true, token: security,
    relayDriver: kind => kind === 'antigravity' ? configuredRelayDriver(w.rt.config, kind, { fetch: fetcher }) :
      { async send() { paths.push('unexpected-fallback'); return complete('other', 'wrong endpoint'); } } });
  t.after(async () => {
    await app.close(); rmrf(w.root);
    if (priorSecret === undefined) delete process.env.WISH_WAKE_WEBHOOK_SECRET; else process.env.WISH_WAKE_WEBHOOK_SECRET = priorSecret;
  });
  app.wish.bindings.main = { workspace: subdir, session: 'main', threadId: 'controller', turnId: 'original-turn', receipts: [], audits: [] };
  const base = 'http://127.0.0.1:' + await app.listen(0) + '/api/wish';
  const address = { workspace: subdir, session: 'main' };
  const headers = { 'X-Observatory-Token': security, 'Content-Type': 'application/json' };
  const write = (route: string, body: object) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify({ ...address, ...body }) });
  const send = (event_id: string) => write('/relay/send', { event_id, switch_to: 'antigravity', text: 'wake fixture' });
  const attention = async () => (await (await fetch(base + '/workbench', { headers })).json() as { attention: any[] }).attention;
  const retry = (eventId: string) => write('/relay/unlock-retry', { eventId });
  const original = randomUUID();
  assert.equal((await send(original)).status, 202);
  assert.deepEqual(paths, ['/wish', '/wish/unlock', '/wish']);
  assert.deepEqual(packets[0], packets[1]);
  assert.equal((await (await send(original)).json() as any).status, 'accepted');
  assert.equal(paths.length, 3);
  for (const blocker of [undefined, '--invalid', 'same']) {
    paths.length = 0;
    mode = 'uncorrelated-lock'; reportedBlocker = blocker;
    assert.equal((await send(randomUUID())).status, 503);
    assert.deepEqual(paths, ['/wish']);
  }
  const failure = randomUUID(); mode = 'failed';
  assert.equal((await send(failure)).status, 502);
  const failureAlert = (await attention()).find(a => a.type === 'relay_failed');
  assert.equal(typeof failureAlert?.ts, 'string');
  assert.deepEqual(failureAlert, { ...address, runId: null, threadId: 'controller',
    type: 'relay_failed', reason: 'workspace_mismatch', eventId: failure, code: 'workspace_mismatch',
    summary: 'Wish relay delivery failed', detail: 'workspace_mismatch', pointers: [], ts: failureAlert.ts });
  assert.equal((await fetch(base + '/relay/unlock-retry', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await retry(original)).status, 409);
  paths.length = 0;
  const results = await Promise.all([retry(failure), retry(failure)]);
  assert.deepEqual(results.map(x => x.status).sort(), [202, 409]);
  assert.deepEqual(paths, ['/wish/unlock', '/wish']);
  assert.equal(packets.at(-1)?.turn_id, 'original-turn');
  assert.equal(packets.at(-1)?.wish_session_key, wishSessionKey(w.workspace, 'main'));
  assert.equal(packets.at(-1)?.workspace, subdir);
  assert.equal((await attention()).some(a => a.type === 'relay_failed'), false);
  for (const refusal of ['locked', 'quota'] as const) {
    const event = randomUUID(); mode = 'failed'; afterUnlock = refusal;
    assert.equal((await send(event)).status, 502);
    paths.length = 0;
    assert.equal((await retry(event)).status, 502);
    assert.deepEqual(paths, ['/wish/unlock', '/wish']);
    const alert = (await attention()).find(a => a.type === 'relay_failed');
    assert.equal(alert?.eventId, packets.at(-1)?.event_id);
    assert.equal(alert?.reason, refusal === 'locked' ? 'key_delivery_unknown' : 'agentapi_quota');
  }
  afterUnlock = 'accepted';
  const unknown = randomUUID(); mode = 'unknown'; paths.length = 0;
  assert.equal((await send(unknown)).status, 503);
  assert.deepEqual(paths, ['/wish', '/wish/receipt']);
  assert.equal((await attention()).find(a => a.type === 'relay_failed')?.eventId, unknown);
  assert.equal((await (await retry(unknown)).json() as any).status, 'unlocked');
  assert.equal((await (await send(unknown)).json() as any).status, 'unknown');
  assert.deepEqual(paths, ['/wish', '/wish/receipt', '/wish/unlock']);
  app.wish.bindings.main.turnId = undefined;
  const idleFailure = randomUUID(); mode = 'failed';
  assert.equal((await send(idleFailure)).status, 502);
  app.wish.bindings.main.turnId = 'new-turn';
  paths.length = 0;
  assert.equal((await retry(idleFailure)).status, 409);
  assert.deepEqual(paths, []);
});
