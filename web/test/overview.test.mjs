import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workbenchIssues } from '../src/lib/statusModel.ts';
import { liveRows, loopStatus, nativeQuota, overviewAlerts, sentinelStatus, taskStage } from '../src/views/overviewModel.ts';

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
  assert.deepEqual(sentinelStatus(failed, now), { label: '哨兵异常', dot: 'err', note: '错误码：timeout · 连续 2 次' });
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
