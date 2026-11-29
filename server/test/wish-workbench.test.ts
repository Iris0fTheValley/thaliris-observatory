import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildWorld, rmrf } from './helpers.ts';
import { RunManager } from '../src/runs/launcher.ts';
import { WishBridge } from '../src/wish/bridge.ts';
import { wishWorkbench } from '../src/wish/workbench.ts';
import { WishSummary } from '../src/wish/summary.ts';
import { defaultPrompts } from '../src/wish/prompts.ts';
import { pathIdentity } from '../src/wish/workspace.ts';
import { wishSessionKey } from '../src/wish/wake.ts';
import { createApp } from '../src/http/server.ts';

const testKey = 'synthetic-workbench-credential';
const answer = { doing: '检查运行记录。', next_or_blocker: '等待测试结果。' };
const envelope = (content: string, finish_reason = 'stop') => Response.json({ choices: [{ finish_reason, message: { content } }] });
function withoutEnvKey(t: TestContext) {
  const previous = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.DEEPSEEK_API_KEY = previous; });
}

function fixture(t: TestContext) {
  withoutEnvKey(t);
  const w = buildWorld({ loop_enabled: false, wish_loop: { stalled_tools: 2, checkpoint_kinds: [] } });
  const runs = new RunManager(w.rt);
  const wish = new WishBridge(w.rt, runs);
  t.after(() => { wish.close(); rmrf(w.root); });
  const runId = runs.beginNative(w.workspace, 'controller', 'test task', 'controller');
  const b: WishBridge['bindings'][string] = { workspace: w.workspace, threadId: 'controller', session: 'main', turnId: 'turn',
    receipts: [], audits: [], runId, bindingReady: true };
  wish.bindings.binding = b;
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ deepseek_api_key: testKey }));
  return { w, wish, runs, b, runId, input: { workspace: w.workspace } };
}

test('workbench returns the last three model messages across runs, redacts the key and recovers the active peer from the relay log', t => {
  const { b, w, wish, runs, runId } = fixture(t);
  for (const text of ['one', 'two', 'three']) runs.nativeEvent(runId, { kind: 'assistant', text });
  // An observed Desktop turn has a local run but no Observatory dispatch receipt.
  b.runId = runs.beginNative(w.workspace, b.threadId, 'second', 'controller');
  const item = { id: 'final', type: 'agentMessage', text: 'four ' + testKey };
  runs.nativeEvent(b.runId, { kind: 'assistant', text: item.text, raw: { method: 'item/completed', params: { item } } });
  runs.nativeEvent(b.runId, { kind: 'other', raw: { method: 'turn/completed', params: { turn: { items: [item] } } } }, { status: 'exited' });
  b.release = { state: 'released', manual: true };
  b.last_dispatcher = { client_kind: 'antigravity', caller_session_id: 'old', dispatched_at: '2026-09-01T01:00:00Z' };
  const hash = createHash('sha256').update(JSON.stringify([pathIdentity(b.workspace), b.session, b.threadId])).digest('hex');
  const dir = path.join(w.appHome, 'relay_transcript');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, hash + '.jsonl'), JSON.stringify({
    event_id: 'relay', sender: 'peer', kind: 'antigravity', session_id: 'new', ts: '2026-09-02T01:00:00Z', text: 'relay reply', desktop_visibility: 'visible',
  }) + '\n');
  const view = wishWorkbench(wish);
  assert.deepEqual(view.attention, []);
  assert.deepEqual(view.bindings[0].recentMessages.map(m => m.text), ['two', 'three', 'four [redacted]']);
  assert.equal(view.bindings[0].runId, b.runId);
  assert.equal(view.bindings[0].active_wish_peer?.session_id, 'new');
  assert.equal(view.bindings[0].release?.state, b.release.state);
  assert.deepEqual(view.antigravitySessions.map(s => [s.session_id, s.active]), [['new', true], ['old', false]]);
  assert.equal(JSON.stringify(view).includes(testKey), false);
});

test('workbench attention tracks current blocks and fresh audits, and clears resolved conditions', t => {
  const { b, wish, runs, runId } = fixture(t);
  const snapshot = { git_head: null, worktree_fingerprint: null };
  const auditRun = runs.beginNative(b.workspace, 'auditor', 'check', 'read-only');
  b.audits.push({ threadId: 'auditor', runId: auditRun, receipts: [], auditSnapshot: { start: snapshot, sourceRun: runId,
    sourceTurn: b.turnId, result: { end: snapshot, status: 'fresh', verdict: 'FAIL' } } });
  runs.nativeEvent(runId, { kind: 'other' }, { status: 'waiting_approval' });
  runs.nativeEvent(auditRun, { kind: 'other' }, { status: 'waiting_input' });
  b.loop = { circuit_open: 'rework_limit' };
  b.humanBlock = { type: 'authentication', turnId: b.turnId };
  const kinds = () => wishWorkbench(wish).attention.map(a => a.type).sort();
  assert.deepEqual(kinds(), ['audit_failed', 'authentication', 'circuit_open', 'waiting_approval', 'waiting_input']);
  assert.equal(wishWorkbench(wish).bindings[0].latestAudit?.verdict, 'FAIL');
  assert.equal(wishWorkbench(wish).bindings[0].latestAudit?.status, 'fresh');
  runs.nativeEvent(auditRun, { kind: 'other' }, { status: 'exited' });
  runs.nativeEvent(runId, { kind: 'other' }, { status: 'running' });
  b.turnId = 'next-turn';
  b.loop = {};
  b.humanBlock = { type: 'desktop_trust', turnId: b.turnId };
  assert.deepEqual(kinds(), ['desktop_trust']);
  assert.equal(wishWorkbench(wish).bindings[0].latestAudit?.status, 'stale');
  b.turnId = 'new-turn';
  assert.deepEqual(kinds(), []);
  b.contract = { goal: 'measure', autonomy: '', acceptance: [], context_pointers: [] };
  const frame = { bindingKey: 'binding', wishSessionKey: 'session', workspace: b.workspace, session: b.session, threadId: b.threadId,
    turnId: b.turnId, runId, contract: b.contract, state: b.loop };
  wish.loop.setEnabled(true);
  const observe = (id: string, command: string) => wish.loop.ingest(frame, { method: 'item/completed',
    params: { item: { id, type: 'commandExecution', command, exitCode: 0 } } });
  observe('1', 'dir');
  observe('2', 'dir');
  assert.deepEqual(kinds(), ['stalled']);
  observe('3', 'npm test');
  assert.deepEqual(kinds(), []);
});

test('workbench projects prepared, in-flight, and retired threads by logical workspace and session', t => {
  const { b, wish } = fixture(t);
  const retiredAt = '2026-11-01T10:00:00Z';
  const replacementReason = 'initial thread ended';
  wish.retiredBindings.push({ ...b, threadId: 'retired', retiredAt, retirement_kind: 'new-session', replacement_reason: replacementReason });
  wish.retiredBindings.push({ ...b, threadId: 'different-session', session: 'other', retiredAt });
  b.handoffBoundary = { scheduled: 'audit_pass', milestone: true };
  wish.pendingNewSessions.binding = { workspace: b.workspace, session: b.session, projectId: 'test', replacementReason, automaticHandoff: false };
  const view = () => wishWorkbench(wish).bindings.find(row => row.session === b.session)!;
  assert.deepEqual(view().retiredThreads, [{ threadId: 'retired', retiredAt, retirementKind: 'new-session', replacementReason }]);
  assert.deepEqual(view().handoff, { scheduled: true, milestone: true });
  assert.deepEqual(view().pendingNewSession, { prepared: true, replacementReason, automaticHandoff: false });
  assert.equal(view().pendingSession, null);
  wish.pendingBindings.binding = { ...b, threadId: 'replacement', runId: undefined };
  assert.deepEqual(view().pendingSession, { threadId: 'replacement', runId: null, status: 'idle' });
  wish.bindings.binding = { ...wish.pendingBindings.binding, handoffBoundary: undefined, priorArchiveId: 'archive' };
  delete wish.pendingNewSessions.binding;
  delete wish.pendingBindings.binding;
  assert.equal(view().threadId, 'replacement');
  assert.equal(view().pendingNewSession, null);
  assert.deepEqual(view().handoff, { scheduled: false, priorArchiveId: 'archive' });
  wish.pendingNewSessions.first = { workspace: b.workspace, session: 'first', projectId: 'test' };
  const first = wishWorkbench(wish).bindings.find(row => row.session === 'first');
  assert.equal(first?.threadId, '');
  assert.deepEqual(first?.pendingNewSession, { prepared: true });
});

test('registration failures surface before a binding exists and clear after registration', t => {
  const w = buildWorld({ loop_enabled: false });
  const packet = { type: 'desktop_trust', workspace: w.workspace, session: 'main', wish_session_key: wishSessionKey(pathIdentity(w.workspace), 'main') };
  fs.writeFileSync(path.join(w.appHome, 'wish-bindings.json'), JSON.stringify({ version: 1, bindings: {}, loop_notices: [{ packet }] }));
  const wish = new WishBridge(w.rt, new RunManager(w.rt));
  t.after(() => { wish.close(); rmrf(w.root); });
  assert.deepEqual(wishWorkbench(wish).attention.map(a => a.type), ['desktop_trust']);
  wish.bindings.binding = { workspace: w.workspace, session: 'main', threadId: 'c', receipts: [], audits: [] };
  assert.deepEqual(wishWorkbench(wish).attention, []);
});

test('summary uses current prompts, deduplicates concurrent calls, and invalidates on new work or changed settings', async t => {
  const { w, wish, runs, runId, input } = fixture(t);
  const requests: { url: string; body: any; redirect?: string }[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const summary = new WishSummary(wish, async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)), redirect: init?.redirect });
    await gate;
    return envelope(JSON.stringify(answer));
  });
  runs.nativeEvent(runId, { kind: 'assistant', text: 'evidence ' + testKey }, { status: 'running' });
  runs.nativeEvent(runId, { kind: 'tool_result', tool: { name: 'reader', output: 'private tool output' } });
  const first = summary.summarize(input), second = summary.summarize(input);
  assert.equal(requests.length, 1);
  release();
  const expected = { available: true, ...answer };
  assert.deepEqual(await Promise.all([first, second]), [expected, expected]);
  assert.deepEqual(await summary.summarize(input), expected);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(requests[0].redirect, 'error');
  assert.equal(requests[0].body.max_tokens, 1536);
  assert.equal(requests[0].body.messages[0].content, defaultPrompts.coldSummary);
  const packet = JSON.parse(requests[0].body.messages[1].content);
  assert.deepEqual(packet.messages, ['evidence [redacted]']);
  assert.equal(packet.tools[0].name, 'reader');
  assert.equal(JSON.stringify(packet).includes('private tool output'), false);
  runs.nativeEvent(runId, { kind: 'assistant', text: 'new fact' });
  await summary.summarize(input);
  fs.writeFileSync(path.join(w.appHome, 'wish-prompts.json'), JSON.stringify({ coldSummary: 'custom system text' }));
  await summary.summarize(input);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.messages[0].content, 'custom system text');
  w.rt.config.wish_loop!.ds_max_tokens = 512;
  await summary.summarize(input);
  assert.equal(requests[3].body.max_tokens, 512);
  w.rt.config.wish_loop!.summary_field_max_chars = 4;
  assert.deepEqual(await summary.summarize(input), {
    available: true, doing: [...answer.doing].slice(0, 4).join(''), next_or_blocker: [...answer.next_or_blocker].slice(0, 4).join(''),
  });
  assert.equal(requests.length, 5);
});

test('summary silently degrades for missing credentials, timeout, invalid output, and unsafe endpoints without caching failures', async t => {
  const { w, wish, input } = fixture(t);
  const config = w.rt.config.wish_loop!;
  const longAnswer = { doing: '查'.repeat(159) + '。', next_or_blocker: '🚲'.repeat(159) + '。' };
  const wrapped = 'Here is the summary:\n```json\n' + JSON.stringify({
    doing: longAnswer.doing + '字'.repeat(5000), next_or_blocker: longAnswer.next_or_blocker + '🚲', extra: null,
  }) + '\n```\nDone.';
  const outputs = [
    new Response('error', { status: 500 }), envelope('{'), envelope('{}'), envelope(JSON.stringify(answer), 'length'),
    envelope(JSON.stringify({ ...answer, doing: '长'.repeat(161) + testKey })),
    envelope(JSON.stringify({ ...answer, next_or_blocker: null })), envelope(wrapped),
  ];
  const count = outputs.length;
  const summary = new WishSummary(wish, async () => outputs.shift()!);
  config.ds_base_url = 'https://127.0.0.1';
  assert.deepEqual(await summary.summarize(input), { available: false, reason: 'failed' });
  assert.equal(outputs.length, count);
  delete config.ds_base_url;
  for (let i = 1; i < count; i++) assert.deepEqual(await summary.summarize(input), { available: false, reason: 'failed' });
  assert.deepEqual(await summary.summarize(input), { available: true, ...longAnswer });
  assert.deepEqual(await summary.summarize(input), { available: true, ...longAnswer });
  assert.equal(outputs.length, 0);
  config.ds_timeout_ms = 10;
  const slow = new WishSummary(wish, async () => { await new Promise(resolve => setTimeout(resolve, 60)); return envelope(JSON.stringify(answer)); });
  assert.deepEqual(await slow.summarize(input), { available: false, reason: 'timeout' });
  fs.unlinkSync(path.join(w.appHome, 'wish-secrets.json'));
  assert.deepEqual(await summary.summarize(input), { available: false, reason: 'keyless' });
});

test('authenticated HTTP workbench costs no model calls and summary returns HTTP 200 through failure and recovery', async t => {
  withoutEnvKey(t);
  const w = buildWorld({ loop_enabled: false });
  const httpFetch = globalThis.fetch;
  let behavior: 'failed' | 'timeout' | 'success' = 'failed';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    calls++;
    if (behavior === 'timeout') await new Promise(resolve => setTimeout(resolve, 65));
    return behavior === 'failed' ? new Response('failed', { status: 503 }) : envelope(JSON.stringify(answer));
  });
  const app = createApp(w.rt, { token: 'local-workbench-test' });
  const port = await app.listen(0);
  t.after(async () => { await app.close(); rmrf(w.root); });
  const base = 'http://127.0.0.1:' + port;
  const headers = { 'X-Observatory-Token': app.token, 'Content-Type': 'application/json' };
  assert.equal((await httpFetch(base + '/api/wish/workbench')).status, 401);
  assert.equal((await httpFetch(base + '/api/wish/summary', { method: 'POST' })).status, 401);
  assert.equal((await httpFetch(base + '/api/wish/workbench', { headers: { ...headers, Origin: 'https://foreign.example' } })).status, 403);
  const hot = await httpFetch(base + '/api/wish/workbench', { headers });
  assert.equal(hot.status, 200);
  assert.deepEqual(await hot.json(), { attention: [], bindings: [], antigravitySessions: [] });
  const cold = async () => {
    const r = await httpFetch(base + '/api/wish/summary', { method: 'POST', headers, body: JSON.stringify({ workspace: w.workspace }) });
    assert.equal(r.status, 200);
    return r.json();
  };
  assert.deepEqual(await cold(), { available: false, reason: 'keyless' });
  assert.equal(calls, 0);
  app.wish.bindings.one = { workspace: w.workspace, session: 'main', threadId: 'one', receipts: [], audits: [] };
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ deepseek_api_key: testKey }));
  w.rt.config.wish_loop = { ds_timeout_ms: 15 };
  assert.deepEqual(await cold(), { available: false, reason: 'failed' });
  behavior = 'timeout';
  assert.deepEqual(await cold(), { available: false, reason: 'timeout' });
  behavior = 'success';
  assert.deepEqual(await cold(), { available: true, ...answer });
  assert.deepEqual(await cold(), { available: true, ...answer });
  assert.equal(calls, 3);
});

test('attention follows the current dispatcher, success and confirmed native recovery', t => {
  const { b, wish } = fixture(t);
  const ts = '2026-01-02T00:00:00Z';
  const failure = { event_id: 'e', ts, sender: 'relay', kind: 'codex-desktop', status: 'failed', reason: 'http_403', final: true } as const;
  wish.relay.history = () => [failure];
  const auth = () => wishWorkbench(wish).attention.some(item => item.type === 'authentication');
  b.last_dispatcher = { client_kind: 'antigravity', dispatched_at: '2026-01-01' };
  assert.equal(auth(), false);
  b.last_dispatcher.client_kind = 'codex-desktop';
  assert.equal(auth(), true);
  b.authRecoveredAt = '2026-01-03';
  assert.equal(auth(), false);
  delete b.authRecoveredAt;
  b.last_dispatcher.dispatched_at = '2026-01-04';
  assert.equal(auth(), false);
  b.humanBlock = { type: 'authentication', turnId: b.turnId, created_at: '2026-01-05' };
  assert.equal(auth(), true);
  wish.relay.history = () => [failure, { sender: 'peer', kind: 'codex-desktop', event_id: 's', ts: '2026-01-06',
    text: 'ok', session_id: 'codex', desktop_visibility: 'openable' }];
  assert.equal(auth(), false);
});
