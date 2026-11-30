import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attentionDiagnostic, attentionWhy, shouldAlertSentinel, workbenchDiagnosticIssues, workbenchIssues } from '../src/lib/statusModel.ts';
import { liveRows, loopStatus, nativeQuota, overviewAlertDiagnostic, overviewAlerts, sentinelStatus, taskStage } from '../src/views/overviewModel.ts';

const at = '2026-01-01T01:00:00Z';
const now = Date.parse(at);
const session = (id, harness, status) => ({ id, harness, status, project: 'C:/example', lastActivityAt: at });
const run = (id, status, sessionId) => ({ id, status, sessionId, harness: 'codex', cwd: 'C:/example', startedAt: at });

test('overview counts only live sessions and adds starting or running headless and native runs', () => {
  const { rows, total, counts } = liveRows({
    live: [session('c', 'codex', 'live'), session('a', 'antigravity', 'live'), session('k', 'claude', 'live'),
      session('parked', 'codex', 'idle'), session('old', 'claude', 'ended')],
    recent: [session('recent', 'codex', 'ended'), session('other-harness', 'claude', 'ended')],
    runs: [run('duplicate', 'running', 'c'), run('new', 'starting'), run('established', 'running', 'parked'),
      run('recent-run', 'running', 'recent'), run('unindexed', 'running', 'other-harness'),
      run('old-run', 'exited'), run('needs-input', 'waiting_input'), run('native-turn', 'running', 'unindexed-native'),
      run('native-duplicate', 'running', 'c'), run('native-old', 'exited', 'old-native')],
  });
  assert.equal(total, 8);
  assert.deepEqual(counts, { codex: 6, antigravity: 1, claude: 1 });
  assert.deepEqual(rows.map(row => [row.id, row.runId]), [['c', undefined], ['a', undefined], ['k', undefined],
    ['new', 'new'], ['parked', undefined], ['recent', undefined], ['other-harness', 'unindexed'], ['unindexed-native', 'native-turn']]);
  assert.equal(rows.find(row => row.runId === 'native-turn').source, 'Native 运行中');
});

test('overview surfaces each sentinel failure once and never converts it into a task outcome', () => {
  const failed = { status: 'sentinel_error', last_code: 'timeout', consecutive_errors: 2 };
  const relay = { type: 'relay_failed', threadId: 't' };
  const attention = { type: 'sentinel_error', threadId: 't' };
  const binding = { threadId: 't', loop: { sentinel: failed } };
  const loop = { sentinel: failed };
  assert.deepEqual(overviewAlerts({ attention: [relay, attention], bindings: [binding] }, loop), [relay, attention]);
  assert.deepEqual(overviewAlerts({ attention: [relay], bindings: [binding] }, loop).map(a => a.type), ['relay_failed', 'sentinel_error']);
  assert.equal(overviewAlerts(undefined, loop).length, 1);
  const status = sentinelStatus(failed, now);
  assert.equal(status.label, '哨兵异常');
  assert.equal(status.diagnosis.summary, '哨兵评估请求超时。');
  assert.equal(status.diagnosis.facts, '连续异常 2 次');
  assert.equal(status.diagnosis.info.code, 'timeout');
});

test('overview queues global sentinel failures at the binding threshold and keeps transient card diagnostics', () => {
  assert.deepEqual(overviewAlerts(undefined, undefined), []);
  assert.deepEqual(overviewAlerts(undefined, {}), []);

  const timeout = { status: 'sentinel_error', last_code: 'timeout', last_reason: 'Request timed out', consecutive_errors: 1 };
  assert.deepEqual(overviewAlerts(undefined, { sentinel: timeout }), []);
  assert.deepEqual(sentinelStatus(timeout, now).diagnosis, {
    info: { code: 'timeout', detail: 'Request timed out', ts: undefined },
    summary: '哨兵评估请求超时。',
    facts: '连续异常 1 次',
  });

  const escalated = [
    { ...timeout, consecutive_errors: 2 },
    ...['http_401', 'http_403', 'packet_too_large'].map(last_code => ({ ...timeout, last_code })),
  ];
  for (const sentinel of escalated) {
    const alerts = overviewAlerts(undefined, { sentinel });
    assert.deepEqual(alerts.map(({ type, code }) => ({ type, code })),
      [{ type: 'sentinel_error', code: sentinel.last_code }]);
  }
  assert.deepEqual(overviewAlerts(undefined, { sentinel: { ...escalated[1], status: 'healthy' } }), []);
});

test('the first transient Sentinel failure retains a localized card diagnostic and only escalates at the threshold', () => {
  const localized = new Set();
  for (const code of ['http_401', 'http_403', 'http_429', 'http_4xx', 'http_5xx', 'timeout', 'connection_failed',
    'invalid_json', 'incomplete_stop', 'packet_too_large', 'keyless', 'invalid_config', 'credential_leak', 'unknown']) {
    const immediate = ['http_401', 'http_403', 'packet_too_large'].includes(code);
    const sentinel = { status: 'sentinel_error', last_code: code, last_reason: 'Fixture diagnosis', consecutive_errors: 1 };
    const status = sentinelStatus(sentinel, now);
    const wb = { bindings: [{ threadId: 't', loop: { sentinel } }], attention: [] };
    assert.equal(workbenchDiagnosticIssues(wb).intervention.length, Number(immediate), code);
    assert.equal(status.diagnosis.info.detail, 'Fixture diagnosis');
    assert.equal(status.diagnosis.summary, attentionWhy('sentinel_error', code));
    assert.match(status.diagnosis.summary, /\p{Script=Han}/u);
    localized.add(status.diagnosis.summary);
    sentinel.consecutive_errors = 2;
    assert.equal(workbenchDiagnosticIssues(wb).intervention.length, 1, code);
  }
  assert.equal(localized.size, 14);
});

test('Overview and Workbench use the projected Sentinel threshold and replacement immediate codes', () => {
  const policy = { compaction_limit: 4, max_wakes: 3, max_rework: 3, sentinel_error_threshold: 3,
    sentinel_immediate_codes: ['http_429'] };
  for (const [code, count, queued] of [['timeout', 2, false], ['timeout', 3, true], ['http_401', 1, false],
    ['packet_too_large', 1, false], ['http_429', 1, true]]) {
    const sentinel = { status: 'sentinel_error', last_code: code, consecutive_errors: count };
    const workbench = { loopPolicy: policy, attention: [], bindings: [{ threadId: 't', loop: { sentinel } }] };
    assert.equal(workbenchDiagnosticIssues(workbench).intervention.length, Number(queued), code);
    assert.equal(overviewAlerts(undefined, { policy, sentinel }).length, Number(queued), code);
    assert.equal(shouldAlertSentinel({ ...sentinel, alerting: queued }), queued, code);
  }
});

test('Workbench and Overview preserve full circuit diagnostic text beyond 600 characters', () => {
  const workspace = 'C:/example';
  const session = 'demo';
  const reason = ['Acceptance issue 1 ' + 'a'.repeat(390), 'Acceptance issue 2 ' + 'b'.repeat(390), 'final audit evidence'].join('\n');
  const circuit = { code: 'rework_limit', reason, triggered_at: at, pointers: ['repo/evidence.ts:21'],
    wake_event_id: 'wake-1', counters: { rework_count: 3 }, limits: { max_rework: 3 } };
  const binding = { workspace, session, threadId: 'controller', loop: { circuit_open: circuit.code, circuit_detail: circuit } };
  const workbench = { attention: [], bindings: [binding] };
  const loop = { bindings: [{ workspace, session, circuitOpen: true, circuitReason: circuit.code, circuitDetail: circuit }] };
  const [workbenchAlert] = workbenchDiagnosticIssues(workbench).intervention;
  const [overviewAlert] = overviewAlerts(undefined, loop);
  for (const diagnostic of [attentionDiagnostic(workbenchAlert, binding), overviewAlertDiagnostic(overviewAlert, undefined, loop)]) {
    assert.equal(diagnostic.info.reason, reason);
    assert.equal(diagnostic.info.eventId, 'wake-1');
    assert.deepEqual(diagnostic.info.pointers, ['repo/evidence.ts:21']);
    assert.equal(diagnostic.facts, '返工 3 / 3');
  }
});

test('Workbench and Overview use the effective compaction limit when a circuit has no recorded limit', () => {
  const workspace = 'C:/example';
  const session = 'demo';
  const policy = { compaction_limit: 4, max_wakes: 3, max_rework: 3, sentinel_error_threshold: 2, sentinel_immediate_codes: [] };
  for (const code of ['multi_turn_compaction', 'repeated_compaction']) {
    for (const limits of [undefined, { compactions: 2 }]) {
      const circuit = { code, triggered_at: at, counters: { compactions: 5, compaction_turns: 2 }, limits };
      const binding = { workspace, session, threadId: 'controller', loop: { circuit_open: code, circuit_detail: circuit } };
      const workbench = { attention: [], bindings: [binding], loopPolicy: policy };
      const loop = { enabled: true, policy, bindings: [{ workspace, session, circuitOpen: true, circuitReason: code, circuitDetail: circuit }] };
      const [workbenchAlert] = workbenchDiagnosticIssues(workbench).intervention;
      const [overviewAlert] = overviewAlerts(undefined, loop);
      const expected = `上下文压缩 5 / ${limits?.compactions ?? policy.compaction_limit} · 发生压缩的回合 2 次`;
      assert.equal(attentionDiagnostic(workbenchAlert, binding, workbench.loopPolicy).facts, expected);
      assert.equal(overviewAlertDiagnostic(overviewAlert, undefined, loop).facts, expected);
      assert.equal(overviewAlertDiagnostic(workbenchAlert, workbench, undefined).facts, expected);
      assert.equal(loopStatus(loop, undefined).diagnosis.facts, expected);
    }
  }
});

test('overview reports task stage and loop status from active telemetry', () => {
  const loopBinding = { workspace: 'c:/example', session: 'demo', status: 'running', taskStage: 'readonly_review',
    lastAuditVerdict: 'PASS', reworkCount: 2, wakeCount: 3 };
  const loop = { enabled: true, activeBindings: 1, runningTurns: 1, bindings: [loopBinding] };
  const workbench = { attention: [], bindings: [{ workspace: 'C:\\example', session: 'demo', status: 'running',
    threadId: 'thread-1', latestAudit: null, loop: { rework_count: 2, wake_count: 3 } }] };
  const overview = { system: { loop }, thaliris: [{ id: 'task-1', status: 'ACTIVE', controllerSessionId: 'thread-1' }], live: [] };
  assert.deepEqual(taskStage(overview, workbench),
    { label: '只读审查中', note: 'example · 尚无验收', href: '/thaliris/task-1' });
  assert.equal(loopStatus(loop, workbench).note, '返工 2 · 唤醒 3');
  assert.equal(loopStatus({ ...loop, runningTurns: 0 }, workbench).label, '自动循环就绪');
  assert.equal(loopStatus({ ...loop, runningTurns: 0, circuitOpenCount: 1 }, workbench).label, '熔断暂停');
  assert.equal(loopStatus({ ...loop, enabled: false }, workbench).label, '循环已关闭');
});

test('overview shows scoped audit freshness and counts only fresh failures as rework', () => {
  const loop = { enabled: true, activeBindings: 1, runningTurns: 1, bindings: [
    { workspace: 'c:/example', session: 'demo', status: 'running', taskStage: 'readonly_review', lastAuditVerdict: 'PASS',
      reworkCount: 0, wakeCount: 0 },
  ] };
  const binding = { workspace: 'C:\\example', session: 'demo', status: 'running', threadId: 'thread-1',
    latestAudit: null, loop: { rework_count: 0, wake_count: 0 } };
  const workbench = { attention: [], bindings: [binding] };
  const overview = { system: { loop }, thaliris: [{ id: 'task-1', status: 'ACTIVE', controllerSessionId: 'thread-1' }], live: [] };
  const stageNote = () => taskStage(overview, workbench).note;
  const audit = (status, verdict) => ({ threadId: 'thread-1', runId: 'run-1', status, verdict });

  binding.latestAudit = audit('fresh', 'PASS');
  assert.equal(stageNote(), 'example · 验收通过 · 当前回合');
  assert.equal(workbenchIssues(workbench).failures.length, 0);

  binding.latestAudit = audit('fresh', 'FAIL');
  assert.equal(stageNote(), 'example · 验收未通过 · 待返工 · 当前回合');
  assert.equal(workbenchIssues(workbench).failures.length, 1);

  binding.latestAudit = audit('stale', 'FAIL');
  assert.equal(stageNote(), 'example · 验收未通过 · 历史结果（已过期）');
  assert.equal(workbenchIssues(workbench).failures.length, 0);

  binding.latestAudit = audit('unknown', 'FAIL');
  assert.equal(stageNote(), 'example · 验收未通过 · 时效未知');
  assert.equal(workbenchIssues(workbench).failures.length, 0);

  binding.latestAudit = { ...audit('unknown', null) };
  assert.equal(stageNote(), 'example · 尚无验收 · 时效未知');
  assert.equal(workbenchIssues(workbench).failures.length, 0);
});

test('overview localizes terminal stages and shows rework for a fresh failure after execution', () => {
  const binding = { workspace: 'C:/example', session: 'demo', status: 'exited', threadId: 'thread-1' };
  const loopBinding = { ...binding, taskStage: 'DONE' };
  const overview = { system: { loop: { bindings: [loopBinding] } },
    thaliris: [{ id: 'task-1', status: 'ACTIVE', controllerSessionId: binding.threadId }], live: [] };
  const workbench = { bindings: [binding] };
  const label = () => taskStage(overview, workbench).label;
  for (const [stage, expected] of [['DONE', '已完成'], ['completed', '已完成'], ['REWORK', '待返工']]) {
    loopBinding.taskStage = stage;
    assert.equal(label(), expected);
  }

  loopBinding.taskStage = 'DONE';
  binding.latestAudit = { status: 'fresh', verdict: 'FAIL' };
  assert.equal(label(), '待返工');
  for (const status of ['running', 'starting', 'waiting_input', 'waiting_approval']) {
    binding.status = status;
    assert.equal(label(), '已完成', status);
  }

  binding.status = 'exited';
  for (const status of ['stale', 'unknown']) {
    binding.latestAudit.status = status;
    assert.equal(label(), '已完成', status);
  }
});

test('overview quota uses current native observations and exposes unknown values', () => {
  const window = { harness: 'codex', label: '5h', windowMinutes: 300, usedPercent: { provenance: 'native', value: 42 }, observedAt: at };
  assert.equal(nativeQuota([window], 'codex', now), '5h 42%');
  assert.equal(nativeQuota([{ ...window, stale: true }], 'codex', now), '额度未知');
  assert.equal(nativeQuota([{ ...window, resetsAt: at }], 'codex', now), '额度未知');
  assert.equal(nativeQuota([{ ...window, usedPercent: { provenance: 'estimate', value: 42 } }], 'codex', now), '额度未知');
});
