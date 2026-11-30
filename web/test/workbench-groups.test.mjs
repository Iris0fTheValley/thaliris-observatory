import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectRows, isWorkflow, projectGroups, workKey } from '../src/components/workbenchModel.ts';

const now = Date.parse('2026-11-29T12:00:00Z');
const recent = '2026-11-29T10:12:00Z';
const old = '2026-11-03T10:12:00Z';
const project = 'I:\\Projects\\Observatory';
const temp = 'I:\\Projects\\temp\\sandbox';
const stale = 'I:\\Projects\\archive';
const binding = (session, threadId, fields = {}) => ({
  workspace: project, session, threadId, status: 'idle', recentMessages: [], ...fields,
});
const indexed = (id, title, fields = {}) => ({
  id, title, harness: 'codex', project, status: 'ended', lastActivityAt: recent, ...fields,
});

function fixture() {
  const native = [
    indexed('current-thread', 'Controller Stage B'),
    indexed('old-thread', 'Old controller'),
    indexed('retired-child', 'Child of retired controller', { parentId: 'old-thread' }),
    indexed('orphan-retired', 'Failed first thread', { project: 'I:/Projects/failed-workspace' }),
    indexed('worker', 'Native worker', { parentId: 'child' }),
    indexed('child', 'Native child', { parentId: 'current-thread' }),
    indexed('claude-peer', 'Claude peer', { harness: 'claude' }),
    indexed('browser', 'Browser tooling'),
    indexed('rawls', 'Rawls native idea'),
    indexed('uuid-only', ''),
    indexed('attention-thread', 'Indexed alert discussion'),
    indexed('temps', 'Sandbox', { project: temp }),
    indexed('past', 'Last sprint', { project: stale, lastActivityAt: old }),
  ];
  const bindings = [
    binding('main', 'current-thread', {
      retiredThreads: [{ threadId: 'old-thread', retiredAt: old }],
      active_wish_peer: { kind: 'claude-code', session_id: 'claude-peer', updated_at: recent },
    }),
    binding('stage-b', '', { workspace: 'i:/projects/OBSERVATORY', pendingNewSession: { prepared: true } }),
    binding('temp-flow', '', { workspace: temp, pendingNewSession: { prepared: true } }),
    binding('stale-flow', 'past', { workspace: stale }),
  ];
  const attention = [
    { workspace: project, session: 'needs-auth', type: 'authentication', threadId: 'attention-thread' },
    { workspace: project, session: 'main', type: 'waiting_input', threadId: 'current-thread' },
  ];
  return { native, workbench: { bindings, attention, retiredThreadIds: ['old-thread', 'orphan-retired'] } };
}

test('the project rail gives bound, prepared and alerted workflow names their own rows', () => {
  const { native, workbench } = fixture();
  const rows = collectRows(native, workbench);
  const { primary, history } = projectGroups(rows, '', false, now);
  assert.equal(primary.length, 1);
  const [main] = primary;
  assert.deepEqual(main.workflows.map(row => row.workflow), ['main', 'needs-auth', 'stage-b']);
  assert.equal(main.workflows.find(row => row.workflow === 'needs-auth').id, '');
  assert.equal(main.observations.some(row => row.id === 'current-thread'), false);
  assert.deepEqual(main.observations.map(row => row.id).sort(), [
    'attention-thread', 'browser', 'child', 'claude-peer', 'rawls', 'retired-child', 'uuid-only', 'worker',
  ]);
  assert.deepEqual(history.map(group => group.workflows[0]?.workflow), ['temp-flow', 'stale-flow']);
});

test('observations retain an associated workflow without sharing its row identity', () => {
  const { native, workbench } = fixture();
  const rows = collectRows(native, workbench);
  const main = workKey({ workspace: project, session: 'main' });
  for (const id of ['retired-child', 'worker', 'child', 'claude-peer']) {
    const observation = rows.find(row => row.id === id);
    assert.equal(isWorkflow(observation), false);
    assert.equal(observation.contextKey, main);
    assert.notEqual(observation.key, main);
  }
  const alertObservation = rows.find(row => row.id === 'attention-thread');
  assert.equal(alertObservation.contextKey, workKey({ workspace: project, session: 'needs-auth' }));
  assert.equal(rows.some(row => row.id === 'old-thread'), false);
  assert.equal(rows.some(row => row.id === 'orphan-retired'), false);
  assert.equal(collectRows(native, { ...workbench, retiredThreadIds: undefined }).some(row => row.id === 'old-thread'), false);
  assert.equal(rows.find(row => row.id === 'claude-peer').activePeer, true);
});

test('one search finds normalized projects, named workflows and folded native rows', () => {
  const { native, workbench } = fixture();
  const rows = collectRows(native, workbench);
  const projectMatch = projectGroups(rows, ' I:/PROJECTS/observatory ', false, now).primary[0];
  assert.equal(projectMatch.workflows.length, 3);
  assert.equal(projectMatch.observations.length, 8);
  assert.deepEqual(projectGroups(rows, 'stage-b', false, now).primary[0].workflows.map(row => row.workflow), ['stage-b']);
  assert.deepEqual(projectGroups(rows, 'rawls', false, now).primary[0].observations.map(row => row.id), ['rawls']);
  assert.equal(projectGroups(rows, 'old-thread', false, now).primary.length, 0);
  assert.deepEqual(projectGroups(rows, 'failed-workspace', false, now), { primary: [], history: [] });
  assert.equal(projectGroups(rows, 'stale-flow', false, now).history[0]?.workflows[0]?.workflow, 'stale-flow');
});

test('attention filter intersects search and keeps unbound native items out of workflows', () => {
  const { native, workbench } = fixture();
  const rows = collectRows(native, workbench);
  const only = projectGroups(rows, '', true, now);
  assert.deepEqual(only.primary[0].workflows.map(row => row.workflow), ['main', 'needs-auth']);
  assert.deepEqual(only.primary[0].observations.map(row => row.id), ['attention-thread']);
  assert.equal(only.history.length, 0);
  assert.equal(projectGroups(rows, 'browser', true, now).primary.length, 0);
  assert.equal(projectGroups(collectRows(native), '', false, now).primary[0].workflows.length, 0);
});
