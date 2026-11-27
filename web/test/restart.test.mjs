import assert from 'node:assert/strict';
import { test } from 'node:test';
import { restartAndReconnect } from '../src/lib/restart.ts';

const original = { name: 'thaliris-observatory', pid: 1, startedAt: '2026-01-01T01:03:00Z' };

function fixture(t, handle) {
  const prior = globalThis.document;
  globalThis.document = { querySelector: () => ({ content: 'fixture-only' }) };
  t.after(() => {
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
  });
  return t.mock.method(globalThis, 'fetch', handle);
}

test('restart sends exactly one authenticated confirmation and ignores a 200 from the old backend', async t => {
  let reads = 0;
  let writes = 0;
  const start = performance.now();
  fixture(t, async (path, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    if (path === '/api/system/restart') {
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['X-Observatory-Token'], 'fixture-only');
      assert.deepEqual(JSON.parse(options.body), { confirm: true });
      writes++;
      return Response.json({ restarting: true }, { status: 202 });
    }
    assert.equal(path, '/api/health');
    reads++;
    if (reads === 3) return Response.json({}, { status: 503 });
    return Response.json(reads <= 2 ? original : { ...original, pid: 2 });
  });
  await restartAndReconnect(new AbortController().signal);
  assert.equal(writes, 1);
  assert.equal(reads, 4);
  assert.ok(performance.now() - start >= 1_700);
});

test('restart rejects immediately when its POST fails', async t => {
  const mock = fixture(t, async (path) => path === '/api/health' ? Response.json(original) : Response.json({}, { status: 503 }));
  await assert.rejects(restartAndReconnect(new AbortController().signal), { status: 503 });
  assert.equal(mock.mock.callCount(), 2);
});

test('restart abort propagates into an in-flight health poll', async t => {
  const controller = new AbortController();
  let reads = 0;
  fixture(t, async (path, { signal }) => {
    if (path === '/api/system/restart') return Response.json({ restarting: true }, { status: 202 });
    if (++reads === 1) return Response.json(original);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      controller.abort();
    });
  });
  await assert.rejects(restartAndReconnect(controller.signal), { name: 'AbortError' });
  assert.equal(reads, 2);
});
