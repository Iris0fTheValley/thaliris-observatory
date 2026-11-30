import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Overview } from '../../shared/api.ts';
import { buildWorld, rmrf } from './helpers.ts';
import { RunManager } from '../src/runs/launcher.ts';
import { WishBridge } from '../src/wish/bridge.ts';
import { wishWorkbench } from '../src/wish/workbench.ts';
import { WishSummary } from '../src/wish/summary.ts';
import { defaultPrompts } from '../src/wish/prompts.ts';
import { pathIdentity } from '../src/wish/workspace.ts';
import { wishSessionKey } from '../src/wish/wake.ts';
import { createApp } from '../src/http/server.ts';
import { archiveHandoff, archivedHandoffLinks, buildHandoff, handoffPolicy, readArchivedHandoff } from '../src/wish/handoff.ts';
import { redactDiagnosticText } from '../src/wish/wake.ts';
import { syncAcceptance } from '../src/wish/trajectory.ts';

const testKey = 'synthetic-workbench-credential';
const answer = { doing: '检查运行记录。', next_or_blocker: '等待测试结果。' };
const envelope = (content: string, finish_reason = 'stop') => Response.json({ choices: [{ finish_reason, message: { content } }] });
function withoutEnvKey(t: TestContext, key = 'DEEPSEEK_API_KEY') {
  const previous = process.env[key];
  delete process.env[key];
  t.after(() => { if (previous !== undefined) process.env[key] = previous; });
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
  const ts = '2026-11-24T01:00:00.000Z';
  b.audits.push({ threadId: 'auditor', runId: auditRun, receipts: [], auditSnapshot: { start: snapshot, sourceRun: runId,
    sourceTurn: b.turnId, result: { end: snapshot, status: 'fresh', verdict: 'FAIL' } } });
  runs.nativeEvent(runId, { kind: 'other', text: 'Client callback requires user response: approval' }, { status: 'waiting_approval' });
  runs.nativeEvent(auditRun, { kind: 'other' }, { status: 'waiting_input', lastText: 'Audit was refused: ' + testKey, endedAt: ts });
  b.loop = { circuit_open: 'rework_limit', rework_count: 3, failed_audits: 2, wake_count: 1 };
  b.humanBlock = { type: 'authentication', turnId: b.turnId, created_at: ts };
  const kinds = () => wishWorkbench(wish).attention.map(a => a.type).sort();
  const alert = (type: string) => wishWorkbench(wish).attention.find(a => a.type === type);
  assert.deepEqual(kinds(), ['audit_failed', 'authentication', 'circuit_open', 'waiting_approval', 'waiting_input']);
  assert.ok(wishWorkbench(wish).attention.every(a => a.summary && a.code && Array.isArray(a.pointers)));
  assert.equal(alert('authentication')?.ts, ts);
  assert.equal(alert('audit_failed')?.detail, 'Audit was refused: [redacted]');
  assert.equal(alert('audit_failed')?.ts, ts);
  assert.equal(alert('waiting_approval')?.detail, 'Client callback requires user response: approval');
  assert.equal(alert('waiting_input')?.threadId, 'auditor');
  assert.equal(alert('circuit_open')?.code, 'rework_limit');
  const circuit = wishWorkbench(wish).bindings[0].loop.circuit_detail;
  assert.deepEqual(circuit?.counters, { rework_count: 3, failed_audits: 2, wake_count: 1 });
  assert.deepEqual(circuit?.limits, { max_wakes: 3, max_rework: 3 });
  assert.equal(circuit?.wake_event_id, null);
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
  assert.match(alert('stalled')?.detail ?? '', /2 completed tools.*threshold 2\./);
  wish.rt.config.wish_loop!.stalled_tools = 3;
  assert.deepEqual(kinds(), []);
  observe('3', 'dir');
  assert.match(alert('stalled')?.detail ?? '', /3 completed tools.*threshold 3\./);
  observe('4', 'npm test');
  assert.deepEqual(kinds(), []);
});

test('HTTP Workbench and Overview project bounded diagnostics with sanitized fields and preserve raw source records', async t => {
  withoutEnvKey(t);
  withoutEnvKey(t, 'WISH_WAKE_WEBHOOK_SECRET');
  const w = buildWorld({ wish_relay: { antigravity_url: '' }, wish_loop: { max_wakes: 17, max_rework: 6 } });
  const app = createApp(w.rt, { token: 'diagnostic-projection-token', passive: true, noProcesses: true });
  t.after(async () => { await app.close(); rmrf(w.root); });
  const webhookKey = 'synthetic-webhook-credential';
  const nativeKey = 'synthetic-native-bearer-credential';
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({
    deepseek_api_key: testKey, wish_wake_webhook_secret: webhookKey,
  }));
  const runId = app.runs.beginNative(w.workspace, 'controller', 'diagnostic fixture', 'controller');
  const nativeTail = 'n'.repeat(750) + ' native-tail';
  const error = `Native authentication failed with Bearer ${nativeKey} (${testKey})\n${nativeTail}`;
  const ts = '2026-11-25T02:03:04.000Z';
  app.runs.nativeEvent(runId, { kind: 'error', text: error }, { status: 'failed', error, endedAt: ts });
  const sentinelReason = `Sentinel rejected ${webhookKey}. ${'x'.repeat(3500)}`;
  const pointer = `/logs/${testKey}`;
  const longPointer = `repo/${'nested-evidence/'.repeat(35)}result.ts:492`;
  assert.ok(longPointer.length > 400);
  const circuitTail = 'c'.repeat(750) + ' circuit-tail';
  const relayTail = 'r'.repeat(750) + ' relay-tail';
  const circuit = {
    code: 'wake_limit', summary: 'Wake limit reached', reason: `Controller wake exhausted ${testKey}\n${circuitTail}`,
    triggered_at: ts, wake_event_id: `wake-${webhookKey}`,
    pointers: [pointer, longPointer, 'repo/' + 'x'.repeat(4096) + '.ts:492', 'repo/bad\nname.ts:492'],
    counters: { wake_count: 3, [webhookKey]: 1 }, limits: { max_wakes: 3 },
    privateDiagnostic: { credential: webhookKey },
  };
  const b: WishBridge['bindings'][string] = {
    workspace: w.workspace, session: 'main', threadId: 'controller', runId, receipts: [], audits: [],
    loop: { circuit_open: 'wake_limit', circuit_detail: circuit, wake_count: 3,
      sentinel: { status: 'sentinel_error', last_code: 'http_5xx', last_reason: sentinelReason, last_at: ts, consecutive_errors: 1 } },
  };
  app.wish.bindings.binding = b;
  const hash = createHash('sha256').update(JSON.stringify([pathIdentity(b.workspace), b.session, b.threadId])).digest('hex');
  const dir = path.join(w.appHome, 'relay_transcript');
  fs.mkdirSync(dir);
  const transcript = path.join(dir, hash + '.jsonl');
  const relay = {
    sender: 'relay', final: true, status: 'failed', ts, event_id: `relay-${webhookKey}`,
    reason: `Sidecar returned ${webhookKey}`, terminal_code: `relay_code-${testKey}`, blocking_event_id: `blocker-${testKey}`,
    detail: `Connection refused (${webhookKey})\n${relayTail}`,
  };
  fs.writeFileSync(transcript, JSON.stringify(relay) + '\n');
  const base = 'http://127.0.0.1:' + await app.listen(0);
  const read = async <T>(route: string) => {
    const response = await fetch(base + route, { headers: { 'X-Observatory-Token': app.token } });
    assert.equal(response.status, 200, route);
    const json = await response.text();
    for (const secret of [testKey, webhookKey, nativeKey]) assert.equal(json.includes(secret), false, route);
    return JSON.parse(json) as T;
  };
  const view = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
  const binding = view.bindings[0];
  assert.equal(binding.runError, 'Native authentication failed with Bearer [redacted] ([redacted])\n' + nativeTail);
  assert.equal(binding.runErrorAt, ts);
  assert.deepEqual(binding.loop.circuit_detail, { code: 'wake_limit', summary: 'Wake limit reached',
    reason: 'Controller wake exhausted [redacted]\n' + circuitTail, triggered_at: ts, wake_event_id: 'wake-[redacted]',
    pointers: ['/logs/[redacted]', longPointer], counters: { wake_count: 3 }, limits: { max_wakes: 3 } });
  const alerts = Object.fromEntries(view.attention.map(a => [a.type, a]));
  assert.equal(alerts.circuit_open!.eventId, binding.loop.circuit_detail!.wake_event_id);
  assert.equal(alerts.circuit_open!.ts, ts);
  assert.deepEqual(alerts.circuit_open!.pointers, ['/logs/[redacted]', longPointer]);
  assert.equal(alerts.sentinel_error, undefined);
  assert.equal(binding.loop.sentinel.last_reason?.length, 3000);
  assert.equal(binding.loop.sentinel.last_code, 'http_5xx');
  assert.equal(alerts.relay_failed!.code, 'relay_code-[redacted]');
  assert.equal(alerts.relay_failed!.reason, 'Sidecar returned [redacted]');
  assert.equal(alerts.relay_failed!.detail, 'Connection refused ([redacted])\n' + relayTail);
  assert.equal(alerts.relay_failed!.eventId, 'relay-[redacted]');
  assert.deepEqual(alerts.relay_failed!.pointers, ['blocker-[redacted]']);

  const overview = await read<Overview>('/api/overview');
  const loop = overview.system!.loop;
  assert.equal(overview.runs.find(run => run.id === runId)?.error, binding.runError);
  assert.deepEqual(loop.sentinel, binding.loop.sentinel);
  const row = loop.bindings[0];
  assert.equal(row.runId, runId);
  assert.equal(row.runError, binding.runError);
  assert.equal(row.runErrorAt, ts);
  assert.equal(row.circuitReason, 'wake_limit');
  assert.deepEqual(row.circuitDetail, binding.loop.circuit_detail);
  assert.equal(row.relayError, alerts.relay_failed!.code);
  assert.equal(row.relayErrorDetail, alerts.relay_failed!.detail);
  assert.equal(row.relayEventId, alerts.relay_failed!.eventId);
  assert.equal(row.relayErrorAt, ts);
  assert.equal(app.runs.get(runId)?.error, error);
  assert.equal(b.loop?.circuit_detail?.pointers[0], pointer);
  app.runs.nativeEvent(runId, { kind: 'other' }, { endedAt: undefined });
  const activeError = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
  assert.equal(activeError.bindings[0].runErrorAt, app.runs.backlog(runId).find(e => e.kind === 'error')?.ts);

  for (const [code, count, queued] of [['http_5xx', 2, true], ['http_401', 1, true], ['http_403', 1, true],
    ['packet_too_large', 1, true], ['http_429', 1, false]] as const) {
    Object.assign(b.loop!.sentinel!, { last_code: code, consecutive_errors: count });
    const current = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
    assert.equal(current.attention.find(a => a.type === 'sentinel_error')?.code, queued ? code : undefined);
    assert.equal(current.bindings[0].loop.sentinel.last_code, code);
  }

  const policy = {
    compaction_limit: 4, max_wakes: 17, max_rework: 6, sentinel_error_threshold: 3, sentinel_immediate_codes: ['http_429'],
  };
  Object.assign(w.rt.config.wish_loop!, policy);
  for (const [code, count, queued] of [['http_5xx', 2, false], ['http_5xx', 3, true], ['http_401', 1, false],
    ['packet_too_large', 1, false], ['http_429', 1, true]] as const) {
    Object.assign(b.loop!.sentinel!, { last_code: code, consecutive_errors: count });
    const current = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
    const overviewLoop = (await read<Overview>('/api/overview')).system!.loop;
    assert.deepEqual(current.loopPolicy, policy);
    assert.deepEqual(overviewLoop.policy, policy);
    assert.equal(current.attention.find(a => a.type === 'sentinel_error')?.code, queued ? code : undefined);
    assert.equal(current.bindings[0].loop.sentinel.alerting, queued);
    assert.deepEqual(overviewLoop.sentinel, current.bindings[0].loop.sentinel);
  }

  b.dispatcher_sequence = 2;
  b.last_dispatcher = { client_kind: 'dsh', dispatched_at: '2026-11-25T02:03:05.000Z' };
  for (const latest of [relay, { ...relay, source_sequence: 1, ts: '2026-11-25T02:03:06.000Z' }]) {
    fs.writeFileSync(transcript, JSON.stringify(latest) + '\n');
    const current = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
    assert.equal(current.attention.some(a => a.type === 'relay_failed'), false);
    assert.equal((await read<Overview>('/api/overview')).system!.loop.bindings[0].relayFailed, undefined);
  }

  const legacy = {
    event_id: 'legacy-' + webhookKey, type: 'WAKE_WISH' as const, workspace: b.workspace, session: b.session,
    wish_session_key: 'legacy-key', thread_id: b.threadId, turn_id: 'legacy-turn', git_head: null,
    ds_assessment: { action: 'WAKE_WISH' as const, category: 'ineffective_correction' as const, reason: 'Audit reason ' + testKey },
    audit_verdict: 'FAIL' as const, last_3_messages: [], context_pointers: ['repo/file.ts', 'event-without-path', pointer],
    rework_count: 3, wake_count: 14, detail: 'rework_limit',
    memento_draft: { tried_strategies: [], failed_paths: [], current_baseline: [], common_cause: 'Common cause ' + webhookKey },
  };
  b.loop = { circuit_open: 'rework_limit', wake_count: 15, rework_count: 4, failed_audits: 2,
    wakes: [{ packet: legacy, delivery: { mode: 'notify_only', result: 'notified', attempts: [{
      mode: 'notify_only', result: 'notified', started_at: ts,
    }] } }, { packet: { ...legacy, type: 'circuit_open', detail: 'wake_limit', event_id: 'unrelated' } }] };
  const legacyView = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
  const legacyDetail = legacyView.bindings[0].loop.circuit_detail;
  assert.deepEqual(legacyDetail, { code: 'rework_limit', summary: 'Common cause [redacted]', reason: 'Audit reason [redacted]',
    triggered_at: ts, wake_event_id: 'legacy-[redacted]', pointers: ['repo/file.ts', 'event-without-path', '/logs/[redacted]'],
    counters: { wake_count: 15, rework_count: 4, failed_audits: 2 }, limits: { max_wakes: 17, max_rework: 6 } });
  assert.equal(legacyView.attention.find(a => a.type === 'circuit_open')?.eventId, legacyDetail!.wake_event_id);
  assert.deepEqual((await read<Overview>('/api/overview')).system!.loop.bindings[0].circuitDetail, legacyDetail);
  assert.equal(b.loop.circuit_detail, undefined);
  assert.equal(legacy.context_pointers[2], pointer);

  for (const code of ['multi_turn_compaction', 'repeated_compaction']) {
    b.loop = { circuit_open: code, trajectory_rollup: { compactions: 5, compaction_turns: ['legacy-turn'] },
      wakes: [{ packet: { ...legacy, type: 'circuit_open', detail: code }, ts }] };
    const readCircuit = async () => {
      const current = await read<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
      const detail = current.bindings[0].loop.circuit_detail;
      assert.deepEqual((await read<Overview>('/api/overview')).system!.loop.bindings[0].circuitDetail, detail);
      assert.equal(detail?.code, code);
      assert.equal(detail?.counters?.compactions, 5);
      return detail!;
    };
    const reconstructed = await readCircuit();
    assert.deepEqual(reconstructed.limits, { max_wakes: 17, max_rework: 6, compactions: 4 });
    assert.equal(b.loop.circuit_detail, undefined);

    if (code === 'multi_turn_compaction') delete b.loop.wakes;
    else b.loop.wakes![0].packet.detail = 'wake_limit';
    const withoutWake = await readCircuit();
    assert.deepEqual(withoutWake.limits, reconstructed.limits);
    assert.equal(withoutWake.wake_event_id, null);
    assert.equal(withoutWake.triggered_at, '');
    assert.deepEqual(withoutWake.pointers, []);
    assert.equal(b.loop.circuit_detail, undefined);

    const prior = { ...reconstructed, limits: { max_wakes: 9 } };
    b.loop.circuit_detail = prior;
    assert.deepEqual((await readCircuit()).limits, { max_wakes: 9, compactions: 4 });
    assert.deepEqual(prior.limits, { max_wakes: 9 });
    b.loop.circuit_detail = { ...prior, limits: { ...prior.limits, compactions: 2 } };
    assert.deepEqual((await readCircuit()).limits, { max_wakes: 9, compactions: 2 });
  }
});

test('workbench projects continuity, contract evidence and retired audits by logical workspace and session', async t => {
  const { b, wish, w } = fixture(t);
  const retiredAt = '2026-11-01T10:00:00Z';
  const replacementReason = 'initial thread ended ' + testKey;
  const contract = { goal: 'Continue ' + testKey, autonomy: 'bounded', acceptance: ['verified', 'failed', 'unknown'], context_pointers: [testKey] };
  const retired = { ...b, contract, threadId: 'retired', retiredAt, retirement_kind: 'new-session' as const, replacement_reason: replacementReason };
  const snapshot = { git_head: null, worktree_fingerprint: null };
  retired.audits = [{ threadId: 'audit', runId: 'audit-run', receipts: [], auditSnapshot: { start: snapshot, sourceRun: retired.runId,
    sourceTurn: retired.turnId, result: { end: snapshot, status: 'fresh', verdict: 'FAIL' } } }];
  wish.retiredBindings.push(retired);
  wish.retiredBindings.push({ ...b, threadId: 'different-session', session: 'other', retiredAt });
  assert.deepEqual(wishWorkbench(wish).retiredThreadIds, ['retired', 'different-session']);
  assert.equal(wishWorkbench(wish).bindings.some(binding => binding.session === 'other'), false);
  w.rt.config.wish_loop!.context_prep_enabled = false;
  const packet = await buildHandoff(w.rt, { workspace: b.workspace, session: b.session, sessionId: retired.threadId, runId: retired.runId, contract }, 'new');
  archiveHandoff(w.rt, packet);
  b.contract = contract;
  b.loop = { trajectory_rollup: {} };
  const ledger = syncAcceptance(b.loop.trajectory_rollup!, contract);
  ledger.items[0].state = 'verified';
  ledger.items[1].state = 'failed';
  b.handoffBoundary = { scheduled: 'audit_pass', milestone: true, contextTokens: 90, contextWindow: 100, completedAt: 55 };
  b.memoryAtStart = [testKey];
  b.compacting = {};
  wish.pendingNewSessions.binding = { workspace: b.workspace, session: b.session, projectId: 'test', replacementReason, automaticHandoff: false, handoff: packet };
  const view = () => wishWorkbench(wish).bindings.find(row => row.session === b.session)!;
  const checkRetired = () => assert.deepEqual(view().retiredThreads, [{ threadId: 'retired', retiredAt, retirementKind: 'new-session',
    replacementReason: 'initial thread ended [redacted]', runId: b.runId, priorArchiveId: null, handoffArchiveId: packet.archive_id,
    goal: 'Continue [redacted]', latestAudit: { runId: 'audit-run', status: 'fresh', verdict: 'FAIL' } }]);
  checkRetired();
  assert.deepEqual(view().contract, { goal: 'Continue [redacted]', acceptanceTotal: 3, acceptanceVerified: 1, acceptanceFailed: 1,
    acceptanceUnknown: 1, contextPointers: ['[redacted]'] });
  assert.deepEqual(view().handoff, { scheduled: true, reason: 'audit_pass', milestone: true, priorArchiveId: null,
    contextTokens: 90, contextWindow: 100, completedAt: 55, compacting: true, memoryAtStart: ['[redacted]'] });
  assert.deepEqual(view().pendingNewSession, { prepared: true, replacementReason: 'initial thread ended [redacted]', automaticHandoff: false,
    archiveId: packet.archive_id, reason: 'new', goal: 'Continue [redacted]', remainingCount: 3, contextPointerCount: 1, newMemoryCount: 0,
    pluginId: null, firstTurnFailure: null });
  Object.assign(w.rt.config, { handoff_enabled: false, handoff_context_ratio: .5, handoff_idle_ms: 15, handoff_on_audit_pass: false,
    handoff_fallback_token_budget: 13, handoff_fallback_message_limit: 7 });
  assert.deepEqual(wishWorkbench(wish).handoffPolicy, { enabled: false, contextRatio: .5, idleMs: 15, onAuditPass: false,
    fallbackTokenBudget: 13, fallbackMessageLimit: 7 });
  assert.equal(view().pendingSession, null);
  wish.pendingBindings.binding = { ...b, threadId: 'replacement', runId: undefined };
  assert.deepEqual(view().pendingSession, { threadId: 'replacement', runId: null, status: 'idle' });
  const cancelledPacket = await buildHandoff(w.rt, { workspace: b.workspace, session: b.session, sessionId: retired.threadId, runId: retired.runId, contract }, 'handoff');
  archiveHandoff(w.rt, cancelledPacket);
  wish.bindings.binding = { ...wish.pendingBindings.binding, handoffBoundary: undefined, priorArchiveId: packet.archive_id };
  delete wish.pendingNewSessions.binding;
  delete wish.pendingBindings.binding;
  assert.equal(view().threadId, 'replacement');
  assert.equal(view().pendingNewSession, null);
  assert.equal(view().handoff?.scheduled, false);
  assert.equal(view().handoff?.priorArchiveId, packet.archive_id);
  checkRetired();
  delete wish.retiredBindings[0].replacement_reason;
  assert.equal(view().retiredThreads[0].replacementReason, 'new');
  wish.pendingNewSessions.first = { workspace: b.workspace, session: 'first', projectId: 'test' };
  const first = wishWorkbench(wish).bindings.find(row => row.session === 'first');
  assert.equal(first?.threadId, '');
  assert.equal(first?.relayAvailable, false);
  assert.equal(view().relayAvailable, true);
  assert.deepEqual(first?.pendingNewSession, { prepared: true, automaticHandoff: false, replacementReason: null,
    archiveId: null, reason: null, goal: null, remainingCount: 0, contextPointerCount: 0, newMemoryCount: 0,
    pluginId: null, firstTurnFailure: null });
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
  assert.deepEqual(await hot.json(), { attention: [], bindings: [], antigravitySessions: [], handoffPolicy: handoffPolicy(w.rt),
    loopPolicy: { compaction_limit: 2, max_wakes: 3, max_rework: 3, sentinel_error_threshold: 2,
      sentinel_immediate_codes: ['http_401', 'http_403', 'packet_too_large'] },
    retiredThreadIds: [], stagedHandoffs: [] });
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

test('handoff archive read and authenticated route redact nested credentials and report transcript presence', async t => {
  withoutEnvKey(t);
  withoutEnvKey(t, 'WISH_WAKE_WEBHOOK_SECRET');
  const w = buildWorld({ loop_enabled: false, wish_loop: { context_prep_enabled: false } });
  const app = createApp(w.rt, { passive: true, noProcesses: true, token: 'handoff-archive-test' });
  t.after(async () => { await app.close(); rmrf(w.root); });
  const hookSecret = 'synthetic-handoff-webhook-credential';
  fs.writeFileSync(path.join(w.appHome, 'wish-secrets.json'), JSON.stringify({ deepseek_api_key: testKey, wish_wake_webhook_secret: hookSecret }));
  const messages = [
    { role: 'user' as const, content: `transcript contents 🧪 ${testKey}\nAuthorization: Bearer fixture-header-secret` },
    { role: 'assistant' as const, content: `${hookSecret} callback?flag&code=fixture-secret repo/file.ts:343` },
  ];
  const source = { workspace: w.workspace, session: 'main', sessionId: 'prior', runId: 'prior-run', priorArchiveId: 'a'.repeat(64), messages,
    contract: { goal: testKey, autonomy: hookSecret, acceptance: [testKey], context_pointers: [hookSecret] } };
  const packet = await buildHandoff(w.rt, source, 'new');
  const expectedMessages = [
    { role: 'user', content: 'transcript contents 🧪 [redacted]\nAuthorization: [redacted]' },
    { role: 'assistant', content: '[redacted] callback?[redacted] repo/file.ts:343' },
  ];
  const expectedBytes = Buffer.from(JSON.stringify(expectedMessages, null, 2) + '\n');
  const transcript = path.join(w.appHome, 'workbench-handoffs',
    createHash('sha256').update(expectedBytes).digest('hex') + '.messages.json');
  assert.deepEqual(packet.prior, { workspace: w.workspace, session: 'main', session_id: 'prior', run_id: 'prior-run',
    archive_id: 'a'.repeat(64), transcript_path: transcript });
  const repeated = await buildHandoff(w.rt, source, 'new');
  assert.deepEqual(repeated, packet);
  const id = archiveHandoff(w.rt, packet, messages);
  assert.deepEqual(fs.readFileSync(transcript), expectedBytes);
  assert.equal(archiveHandoff(w.rt, repeated, messages), id);
  assert.throws(() => archiveHandoff(w.rt, packet, [...messages, { role: 'user', content: 'changed' }]),
    /Handoff transcript changed during archive preparation/);
  const archive = readArchivedHandoff(w.rt, id);
  assert.deepEqual(archive?.prior, packet.prior);
  assert.equal(archive?.goal, '[redacted]');
  assert.equal(archive?.autonomy, '[redacted]');
  assert.deepEqual(archive?.acceptance.map(item => item.criterion), ['[redacted]']);
  assert.equal(archive?.transcriptAvailable, true);
  assert.equal(JSON.stringify(archive).includes('transcript contents'), false);
  assert.equal(readArchivedHandoff(w.rt, id + '\n'), undefined);
  assert.equal(readArchivedHandoff(w.rt, id.toUpperCase()), undefined);
  assert.equal(readArchivedHandoff(w.rt, '../' + id), undefined);
  const url = 'http://127.0.0.1:' + await app.listen(0) + '/api/wish/handoffs/';
  const headers = { 'X-Observatory-Token': app.token };
  assert.equal((await fetch(url + id)).status, 401);
  assert.equal((await fetch(url + id, { headers: { ...headers, Origin: 'https://foreign.example' } })).status, 403);
  const response = await fetch(url + id, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), archive);
  const collision = Buffer.from(expectedBytes);
  collision[collision.length - 1] = 0x20;
  fs.writeFileSync(transcript, collision);
  assert.deepEqual(JSON.parse(collision.toString('utf8')), expectedMessages);
  assert.equal(readArchivedHandoff(w.rt, id)?.transcriptAvailable, false);
  const tamperedTranscript = await fetch(url + id, { headers });
  assert.equal(tamperedTranscript.status, 200);
  assert.deepEqual(await tamperedTranscript.json(), { ...archive, transcriptAvailable: false });
  assert.throws(() => archiveHandoff(w.rt, packet, messages), /Handoff archive collision/);
  assert.deepEqual(fs.readFileSync(transcript), collision);
  fs.unlinkSync(transcript);
  assert.equal(readArchivedHandoff(w.rt, id)?.transcriptAvailable, false);
  for (const invalid of ['A'.repeat(64), 'a'.repeat(64), '%2e%2e%2f' + id, id + '.messages', '']) {
    assert.equal((await fetch(url + invalid, { headers })).status, 404);
  }
});

test('handoff HTTP archive validates nested schema and projects only sanitized known fields', async t => {
  withoutEnvKey(t);
  withoutEnvKey(t, 'WISH_WAKE_WEBHOOK_SECRET');
  const w = buildWorld({ loop_enabled: false, wish_loop: { context_prep_enabled: false } });
  const app = createApp(w.rt, { passive: true, noProcesses: true, token: 'handoff-schema-test' });
  t.after(async () => { await app.close(); rmrf(w.root); });
  const secretsFile = path.join(w.appHome, 'wish-secrets.json');
  const hookSecret = 'configured-archive-hook-value';
  fs.writeFileSync(secretsFile, JSON.stringify({ deepseek_api_key: testKey, wish_wake_webhook_secret: hookSecret }));
  const packet = await buildHandoff(w.rt, { workspace: w.workspace, session: 'main', sessionId: 'prior',
    contract: { goal: 'Verified archive fixture', autonomy: '', acceptance: ['Run checks'], context_pointers: [] } }, 'new');
  const { archive_id: id, ...originalBody } = packet;
  archiveHandoff(w.rt, packet);
  const dir = path.join(w.appHome, 'workbench-handoffs');
  const file = path.join(dir, id + '.json');
  const legacyMessages = JSON.stringify([{ role: 'user', content: testKey }], null, 2) + '\n';
  const transcriptName = createHash('sha256').update(legacyMessages).digest('hex') + '.messages.json';
  const outsideTranscript = path.join(w.root, transcriptName);
  fs.writeFileSync(outsideTranscript, legacyMessages);
  const writeFixture = (body: object) => {
    const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    fs.writeFileSync(path.join(dir, digest + '.json'), JSON.stringify({ ...body, archive_id: digest }, null, 2) + '\n');
    return digest;
  };
  const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-key-body\n-----END OPENSSH PRIVATE KEY-----';
  const unknown = { unpublishedArchiveSecret: 'secret in an unknown field' };
  const legacyBody = {
    ...originalBody,
    prior: { ...packet.prior, archive_id: 'a'.repeat(64), transcript_path: outsideTranscript,
      workspace: 'repo/' + testKey, session: 'username password=generic-password', session_id: 'Basic abcdefghi',
      run_id: 'secret: "generic run secret"' },
    goal: 'Authentication token=generic-goal-secret',
    autonomy: 'private key\n' + privateKey,
    acceptance: [{ criterion: 'access_token: generic-criterion-secret', state: 'verified',
      evidence: 'https://name:private@archive.invalid/file?flag&opaque=private-query#private-fragment' }],
    remaining_or_unknown: ['Bearer generic-remaining-secret'], git_head: 'c'.repeat(40),
    changed_files: ['repo/' + hookSecret], changed_files_incomplete: true,
    context_pointers: ['/archive?flag&value=generic-pointer-secret', 'callback?flag&code=fixture-secret', 'repo/file.ts:343'],
    memento: { progress: ['signature=generic-progress-secret'], tried_strategies: ['ghp_synthetic-token-fixture'],
      pitfalls: ['API Key: "generic pitfall secret"'], new_memory_entries: ['credential=generic-memory-secret'] },
  };
  const url = 'http://127.0.0.1:' + await app.listen(0) + '/api/wish/handoffs/';
  const read = (archiveId: string) => fetch(url + archiveId, { headers: { 'X-Observatory-Token': app.token } });
  assert.deepEqual([...archivedHandoffLinks(w.rt)].map(link => link.id), [id]);
  for (const tampered of [{ ...packet, goal: 'Tampered goal' }, { ...packet, ...unknown }]) {
    fs.writeFileSync(file, JSON.stringify(tampered));
    assert.equal(readArchivedHandoff(w.rt, id), undefined);
    assert.equal((await read(id)).status, 404);
    assert.deepEqual([...archivedHandoffLinks(w.rt)], []);
  }

  const legacyTranscript = path.join(dir, transcriptName);
  fs.writeFileSync(legacyTranscript, legacyMessages);
  const legacyId = writeFixture({ ...legacyBody, prior: { ...legacyBody.prior, transcript_path: legacyTranscript } });
  const legacy = readArchivedHandoff(w.rt, legacyId);
  assert.equal(legacy?.goal, 'Authentication token=[redacted]');
  assert.equal(legacy?.transcriptAvailable, true);

  const extendedBody = { ...legacyBody, ...unknown, transcriptAvailable: true,
    prior: { ...legacyBody.prior, ...unknown }, acceptance: legacyBody.acceptance.map(item => ({ ...item, ...unknown })),
    memento: { ...legacyBody.memento, ...unknown } };
  const extendedId = writeFixture(extendedBody);
  const response = await read(extendedId);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    version: 1, archive_id: extendedId,
    prior: { workspace: 'repo/[redacted]', session: 'username password=[redacted]', session_id: 'Basic [redacted]',
      run_id: 'secret: [redacted]', archive_id: 'a'.repeat(64), transcript_path: outsideTranscript },
    reason: 'new', goal: 'Authentication token=[redacted]', autonomy: 'private key\n[redacted]',
    acceptance: [{ criterion: 'access_token: [redacted]', state: 'verified', evidence: 'https://[redacted]@archive.invalid/file?[redacted]' }],
    remaining_or_unknown: ['Bearer [redacted]'], git_head: 'c'.repeat(40),
    changed_files: ['repo/[redacted]'], changed_files_incomplete: true,
    context_pointers: ['/archive?[redacted]', 'callback?[redacted]', 'repo/file.ts:343'],
    memento: { progress: ['signature=[redacted]'], tried_strategies: ['[redacted]'],
      pitfalls: ['API Key: [redacted]'], new_memory_entries: ['credential=[redacted]'] },
    transcriptAvailable: false,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, extendedId + '.json'), 'utf8')),
    { ...extendedBody, archive_id: extendedId });

  // A configured credential can share bytes with an archive identity while free text still needs filtering.
  const identityId = writeFixture({ ...legacyBody, goal: legacyBody.prior.archive_id });
  fs.writeFileSync(secretsFile, JSON.stringify({ deepseek_api_key: identityId, wish_wake_webhook_secret: legacyBody.prior.archive_id }));
  const identity = readArchivedHandoff(w.rt, identityId);
  assert.equal(identity?.archive_id, identityId);
  assert.equal(identity?.prior.archive_id, legacyBody.prior.archive_id);
  assert.equal(identity?.goal, '[redacted]');

  fs.writeFileSync(file, JSON.stringify({ ...packet, archive_id: 'd'.repeat(64) }));
  assert.equal((await read(id)).status, 404);
  const invalidPackets = {
    version: { version: 2 }, reason: { reason: 'unknown-reason' },
    goal: { goal: null }, autonomy: { autonomy: 0 }, prior: { prior: [] },
    workspace: { prior: { ...packet.prior, workspace: {} } },
    session: { prior: { ...packet.prior, session: 12 } },
    sessionId: { prior: { ...packet.prior, session_id: null } },
    runId: { prior: { ...packet.prior, run_id: false } },
    missingRunId: { prior: { ...packet.prior, run_id: undefined } },
    priorArchiveId: { prior: { ...packet.prior, archive_id: '../archive' } },
    missingPriorArchiveId: { prior: { ...packet.prior, archive_id: undefined } },
    transcriptPath: { prior: { ...packet.prior, transcript_path: null } },
    acceptance: { acceptance: {} }, criterion: { acceptance: [{ criterion: [], state: 'unknown', evidence: null }] },
    evidence: { acceptance: [{ criterion: 'Run checks', state: 'unknown', evidence: {} }] },
    state: { acceptance: [{ criterion: 'Run checks', state: 'unknown-state', evidence: null }] },
    remaining: { remaining_or_unknown: [1] }, gitHead: { git_head: 'invalid-head' },
    changedFiles: { changed_files: [false] }, incomplete: { changed_files_incomplete: 'false' },
    pointers: { context_pointers: 'repo/file.ts' }, memento: { memento: null },
    progress: { memento: { ...packet.memento, progress: [1] } },
    pitfalls: { memento: { ...packet.memento, pitfalls: null } },
    tried: { memento: { ...packet.memento, tried_strategies: 'strategy' } },
    newEntries: { memento: { ...packet.memento, new_memory_entries: {} } },
  };
  for (const [field, patch] of Object.entries(invalidPackets)) {
    const invalidId = writeFixture({ ...originalBody, ...patch });
    assert.equal(readArchivedHandoff(w.rt, invalidId), undefined, field);
    assert.equal((await read(invalidId)).status, 404, field);
  }
});

test('diagnostic redaction is stable across repeated persistence and API boundaries', () => {
  const raw = 'Bearer unlabelled-bearer Basic abc123 Authorization: Bearer header-secret\n' +
    'https://username:password@relay.invalid/wake?request=secret#fragment /api/wake?request=secret\n' +
    'callback?flag&code=fixture-secret ./api/wake?flag&debug&code=fixture-secret /callback?flag&code=fixture-secret\n' +
    'Expected repo/file.ts:343. Ready? status=waiting_approval\n' +
    '-----BEGIN PRIVATE KEY-----\nsecret material\n-----END PRIVATE KEY-----';
  const clean = 'Bearer [redacted] Basic [redacted] Authorization: [redacted]\n' +
    'https://[redacted]@relay.invalid/wake?[redacted] /api/wake?[redacted]\n' +
    'callback?[redacted] ./api/wake?[redacted] /callback?[redacted]\n' +
    'Expected repo/file.ts:343. Ready? status=waiting_approval\n[redacted]';
  assert.equal(redactDiagnosticText(raw), clean);
  assert.equal(redactDiagnosticText(clean), clean);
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
