import assert from 'node:assert/strict';
import { test } from 'node:test';
import { antigravityStatus } from '../src/collectors/antigravity.ts';

test('Antigravity falls back to recent transcript activity without a summary or presence', () => {
  const now = 1_700_000_000_000;
  const idleWindow = 30 * 60_000;

  assert.deepEqual(antigravityStatus(undefined, false, now - idleWindow + 1, now), {
    status: 'idle', source: 'Antigravity recent activity',
  });
  assert.deepEqual(antigravityStatus(undefined, false, now - idleWindow, now), {
    status: 'ended', source: 'Antigravity inactive',
  });
  assert.deepEqual(antigravityStatus(undefined, false, now - idleWindow - 1, now), {
    status: 'ended', source: 'Antigravity inactive',
  });
});
