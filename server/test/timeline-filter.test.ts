import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterTimeline } from '../src/index/queries.ts';
import type { TimelineEvent } from '../../shared/api.ts';

const ev = (id: string, kind: TimelineEvent['kind'], tool?: TimelineEvent['tool']): TimelineEvent => ({ id, ts: '2026-01-01T00:00:00Z', kind, tool });
const tl: TimelineEvent[] = [
  ev('u', 'user'),
  ev('a', 'assistant'),
  ev('r', 'reasoning'),
  ev('c1', 'tool_call', { name: 'Bash', id: 't1' }),
  ev('o1', 'tool_result', { name: 'Bash', id: 't1', isError: true }),
  ev('c2', 'tool_call', { name: 'Read', id: 't2' }),
  ev('o2', 'tool_result', { name: 'Read', id: 't2' }),
  ev('c3', 'tool_call', { name: 'Agent', id: 't3', childSessionId: 'kid' }),
  ev('o3', 'tool_result', { name: 'Agent', id: 't3' }),
  ev('s', 'subagent_spawn'),
  ev('e', 'error'),
];
const ids = (f: string) => filterTimeline(tl, f).map((e) => e.id);

test('timeline filter: groups match the UI filters and keep call/result pairs together', () => {
  assert.deepEqual(ids('chat'), ['u', 'a']);
  assert.deepEqual(ids('reasoning'), ['r']);
  assert.deepEqual(ids('tools'), ['c1', 'o1', 'c2', 'o2', 'c3', 'o3']);
  // the errored result pulls in its call; the error event is included
  assert.deepEqual(ids('errors'), ['c1', 'o1', 'e']);
  // a spawning call pulls in its result
  assert.deepEqual(ids('subagents'), ['c3', 'o3', 's']);
  assert.deepEqual(ids('nonsense'), []);
});
