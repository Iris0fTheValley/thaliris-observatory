import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { QueryClientProvider } from '@tanstack/react-query';
import * as api from '../src/lib/api.ts';

const target = { workspace: 'C:/fixture work', session: 'main & test' };
const fixtureToken = 'fixture-only';
afterEach(() => api.queryClient.clear());

function mount(hook) {
  let observer;
  function View() { observer = hook(); return null; }
  renderToString(createElement(QueryClientProvider, { client: api.queryClient }, createElement(View)));
  return observer;
}

function mockRequests(t, reply) {
  const before = globalThis.document;
  globalThis.document = { querySelector: () => ({ content: fixtureToken }) };
  t.after(() => {
    if (before === undefined) delete globalThis.document;
    else globalThis.document = before;
  });
  return t.mock.method(globalThis, 'fetch', async (path, options) => reply(new URL(path, 'http://localhost'), options));
}

test('HTTP and fetch failures retain concrete diagnostics with credentials redacted', async t => {
  const at = '2026-10-22T13:09:05.123Z';
  mockRequests(t, url => {
    if (url.pathname === '/api/health') throw new TypeError('Failed to fetch, authorization=network-secret');
    return Response.json({ error: 'Index read failed for ' + fixtureToken, reason: 'upstream returned Bearer auth-secret',
      code: 'index_unavailable', ts: at }, { status: 503 });
  });
  await assert.rejects(api.get('/api/sessions'), error => {
    assert.equal(error.status, 503);
    assert.deepEqual(api.errorDiagnostic(error), { reason: 'Index read failed for [redacted]',
      detail: 'upstream returned Bearer [redacted]', code: 'index_unavailable', ts: at });
    return true;
  });
  await assert.rejects(api.get('/api/health'), error => {
    assert.deepEqual(api.errorDiagnostic(error), { reason: 'Failed to fetch, authorization=[redacted]', code: 'TypeError' });
    return true;
  });
});

test('config and wish requests send the token, target and exact method; disabled summary stays silent', async t => {
  const requests = [];
  mockRequests(t, (url, options) => {
    assert.equal(options.headers['X-Observatory-Token'], fixtureToken);
    requests.push({ url, method: options.method ?? 'GET', body: options.body && JSON.parse(options.body), signal: options.signal });
    return Response.json({});
  });
  assert.equal(mount(() => api.useColdSummary(null, 'idle')).isEnabled, false);
  assert.equal(requests.length, 0);
  const action = async (run, method, path, body) => {
    const n = requests.length;
    await run();
    assert.equal(requests.length, n + 1);
    const entry = requests.at(-1);
    assert.equal(entry.method, method);
    assert.equal(entry.url.pathname, '/api/' + path);
    assert.deepEqual(entry.body, body);
    return entry;
  };
  const retry = { ...target, eventId: '4adbc0ce-10cb-4cd5-bfea-5b16e03ee016' };
  await action(() => api.unlockRetryRelay(retry), 'POST', 'wish/relay/unlock-retry', retry);
  const fetchMounted = hook => mount(hook).refetch({ throwOnError: true });
  await action(() => fetchMounted(api.useConfigCenter), 'GET', 'config');
  await action(() => fetchMounted(api.useWorkbench), 'GET', 'wish/workbench');
  await action(() => fetchMounted(api.useWishLoop), 'GET', 'wish/loop');
  const history = await action(() => fetchMounted(() => api.useRelayHistory(target)), 'GET', 'wish/relay/history');
  assert.deepEqual(Object.fromEntries(history.url.searchParams), target);
  const summary = await action(() => fetchMounted(() => api.useColdSummary(target, 'idle')), 'POST', 'wish/summary', target);
  assert.ok(summary.signal instanceof AbortSignal);
  await action(() => api.saveConfigSection('provider', { ds_model: 'fixture' }), 'PUT', 'config/section/provider', { ds_model: 'fixture' });
  await action(() => api.probeProvider({ ds_model: 'fixture' }), 'POST', 'config/probe-provider', { ds_model: 'fixture' });
  await action(api.probeSidecar, 'GET', 'config/probe-sidecar');
  await action(() => api.resetPrompt('all'), 'POST', 'config/prompts/reset', { key: 'all' });
  await action(api.syncWishRules, 'POST', 'config/prompts/sync-rules', {});
  await action(() => api.releaseWish(target), 'POST', 'wish/release', target);
  await action(() => api.openRelayDesktop(target), 'POST', 'wish/relay/open-desktop', target);
  await action(() => api.setWishLoop(true), 'POST', 'wish/loop', { loop_enabled: true });
  await action(() => api.resetWishCircuit(target), 'POST', 'wish/loop/reset', { ...target, confirm: true });
  const message = { ...target, text: 'fixture', switch_to: 'antigravity' };
  await action(() => api.sendRelay(message), 'POST', 'wish/relay/send', message);
  await assert.rejects(api.saveConfigSection('wakeRelay', { fallback_order: ['unrecognized'] }), /宿主/);
});

test('a non-2xx relay receipt retains its reason and invalidates only the relevant transcript', async t => {
  mockRequests(t, () => Response.json({ status: 'unknown', reason: 'fixture-reason' }, { status: 503 }));
  const history = ['relayHistory', target.workspace, target.session];
  const other = ['relayHistory', target.workspace, 'another'];
  for (const key of [history, other, ['workbench']]) api.queryClient.setQueryData(key, {});
  await assert.rejects(api.sendRelay({ ...target, text: 'fixture' }), { message: 'fixture-reason', status: 503 });
  for (const key of [history, ['workbench']]) assert.equal(api.queryClient.getQueryState(key).isInvalidated, true);
  assert.equal(api.queryClient.getQueryState(other).isInvalidated, false);
});

test('workbench fetches the latest three assistant replies after long stretches of user messages', async t => {
  const replies = [631, 655, 675];
  const chat = Array.from({ length: 700 }, (_, i) => ({ id: String(i), text: 'message ' + i, kind: replies.includes(i) ? 'assistant' : 'user' }));
  const tools = Array.from({ length: 53 }, (_, i) => ({ id: String(i), kind: 'tool_result', tool: { id: String(i), output: 'result ' + i } }));
  mockRequests(t, url => {
    assert.equal(url.searchParams.get('timelineOnly'), '1');
    const rows = url.searchParams.get('filter') === 'chat' ? chat : tools;
    const offset = Number(url.searchParams.get('offset')), limit = Number(url.searchParams.get('limit'));
    assert.ok(limit <= 128);
    return Response.json({ timelineMatched: rows.length, timeline: rows.slice(offset, offset + limit) });
  });
  const { data: result } = await mount(() => api.useWorkbenchTimeline('codex', 'fixture')).refetch({ throwOnError: true });
  assert.deepEqual(result.messages.map(e => e.id), replies.map(String));
  assert.deepEqual(result.chat.map(e => e.id), [...replies, ...Array.from({ length: 12 }, (_, i) => 688 + i)].map(String));
  assert.deepEqual(result.tools, tools.slice(-12));
});
