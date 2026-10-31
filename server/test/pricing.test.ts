import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestCostUsd, CostAcc } from '../src/model/pricing.ts';
import { fromClaudeUsage, addUsage, emptyUsage, subUsage } from '../src/model/usage.ts';
import { ingestClaudeRecord, newClaudeState } from '../src/collectors/claude.ts';
import type { Usage } from '../../shared/api.ts';

const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-12, `${a} != ${b}`);

// claude-opus-5-5 in the snapshot: in 4e-6, out 2e-5, cache read 2e-7, 5m write 5e-6 (1.25x), 1h write 8e-6 (2x).
// Real headless run (Claude Code 2.1.312, prompt "Reply with exactly: OK"): the transcript line, Claude's own
// `cost-state` record and the stream `result.modelUsage` all reported this single request:
const REAL_USAGE = {
  input_tokens: 2,
  cache_creation_input_tokens: 39235,
  cache_read_input_tokens: 0,
  output_tokens: 4,
  cache_creation: { ephemeral_1h_input_tokens: 39235, ephemeral_5m_input_tokens: 0 },
};
const NATIVE_TOTAL_COST_USD = 0.31396799999999997;

test('pricing: 1h cache-write tokens are billed at 2x input, reconciling exactly to Claude native cost', () => {
  const u = fromClaudeUsage(REAL_USAGE);
  assert.equal(u.cacheWrite, 39235);
  assert.equal(u.cacheWrite1h, 39235);
  // 2*4e-6 + 4*2e-5 + 39235*8e-6 = 0.000008 + 0.00008 + 0.31388
  near(requestCostUsd('claude-opus-5-5', u), 0.313968);
  near(requestCostUsd('claude-opus-5-5', u), NATIVE_TOTAL_COST_USD);
});

test('pricing: 5m-only, 1h-only and mixed cache writes; missing split means 5m', () => {
  const base = { input: 0, cacheRead: 0, output: 0, total: 0 };
  const mk = (cacheWrite: number, cacheWrite1h?: number): Usage => ({ ...base, cacheWrite, ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }), total: cacheWrite });
  near(requestCostUsd('claude-opus-5-5', mk(1000)), 1000 * 5e-6); // no split info → 5m rate (previous behaviour)
  near(requestCostUsd('claude-opus-5-5', mk(1000, 0)), 1000 * 5e-6);
  near(requestCostUsd('claude-opus-5-5', mk(1000, 1000)), 1000 * 8e-6);
  near(requestCostUsd('claude-opus-5-5', mk(1000, 400)), 600 * 5e-6 + 400 * 8e-6);
  near(requestCostUsd('claude-opus-5-5', mk(1000, 5000)), 1000 * 8e-6); // 1h is clamped to the write total
});

test('pricing: 1h write rate follows the long-context tier (claude-haiku-5-5 above 100k prompt tokens)', () => {
  // snapshot: base in 1e-7, 5m write 1.25e-7, 1h write 2e-7; above 100k: in 5e-7, 5m write 6.25e-7, 1h write 1e-6, out 2.5e-6, read 5e-8
  const small: Usage = { input: 10, cacheRead: 0, cacheWrite: 1000, cacheWrite1h: 600, output: 10, total: 1020 };
  near(requestCostUsd('claude-haiku-5-5', small), 10 * 1e-7 + 400 * 1.25e-7 + 600 * 2e-7 + 10 * 5e-7);
  const big: Usage = { input: 10, cacheRead: 20_000, cacheWrite: 100_000, cacheWrite1h: 60_000, output: 10, total: 120_020 };
  near(requestCostUsd('claude-haiku-5-5', big), 10 * 5e-7 + 20_000 * 5e-8 + 40_000 * 6.25e-7 + 60_000 * 1e-6 + 10 * 2.5e-6);
});

test('usage: cacheWrite1h parsed from cache_creation, summed and subtracted; absent when no 1h tokens', () => {
  const a = fromClaudeUsage({ input_tokens: 1, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }, output_tokens: 1 });
  const b = fromClaudeUsage({ input_tokens: 1, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 0 }, output_tokens: 1 });
  assert.equal(a.cacheWrite1h, 200);
  assert.equal('cacheWrite1h' in b, false);
  assert.equal(fromClaudeUsage({ input_tokens: 1, cache_creation_input_tokens: 5 }).cacheWrite1h, undefined);
  const sum = addUsage(addUsage(emptyUsage(), a), b);
  assert.equal(sum.cacheWrite, 350);
  assert.equal(sum.cacheWrite1h, 200);
  assert.equal(subUsage(sum, a).cacheWrite1h, 0);
});

test('pricing: session estimate from a real-shaped transcript line equals Claude cost-state totalCostUSD', () => {
  const st = newClaudeState({ path: '/x/8680bf69.jsonl', kind: 'session', id: '8680bf69-a158-4f0f-83c8-cdda826b439d' } as any);
  ingestClaudeRecord(st, {
    type: 'assistant',
    timestamp: '2026-10-31T07:08:43.803Z',
    requestId: 'req_x',
    message: { id: 'msg_x', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'OK' }], usage: REAL_USAGE },
  });
  ingestClaudeRecord(st, { type: 'cost-state', totalCostUSD: NATIVE_TOTAL_COST_USD });
  const acc = new CostAcc();
  for (const r of st.requests) acc.add(r.m, r.u);
  const est = acc.result();
  assert.equal(est.provenance, 'estimate');
  near(est.usd, st.nativeCostUsd!);
  assert.equal(st.usage.cacheWrite1h, 39235);
});
