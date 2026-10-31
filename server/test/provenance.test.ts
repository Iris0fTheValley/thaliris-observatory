import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWorld, rmrf } from './helpers.ts';
import { CostAcc, costOf, requestCostUsd } from '../src/model/pricing.ts';
import { claudeBlockEstimate, fiveHourBlocks } from '../src/collectors/quota.ts';
import { Indexer } from '../src/index/indexer.ts';
import * as Q from '../src/index/queries.ts';
import type { Usage } from '../../shared/api.ts';

const u = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({ input, output, cacheRead, cacheWrite, reasoning: 0, total: input + output + cacheRead + cacheWrite });

test('provenance: unknown model cost is null/unknown, never 0', () => {
  const c = costOf('mystery-model-9', u(1000, 100));
  assert.equal(c.usd, null);
  assert.equal(c.provenance, 'unknown');
  assert.equal(requestCostUsd(undefined, u(1, 1)), null);
  const acc = new CostAcc();
  acc.add('mystery-model-9', u(10, 10));
  assert.deepEqual([acc.result().usd, acc.result().provenance], [null, 'unknown']);
  acc.add('claude-opus-5-5', u(10, 10));
  const r = acc.result();
  assert.equal(r.provenance, 'estimate');
  assert.ok(r.usd! > 0);
  assert.match(r.note!, /partial/);
});

test('provenance: known model cost is an estimate from the vendored price table (tiers applied)', () => {
  const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  // gpt-6.1-sol (snapshot): base in 2e-6, read 1e-7, out 1e-5; above 272k prompt tokens: in 4e-6, read 2e-7, out 1.5e-5
  near(requestCostUsd('gpt-6.1-sol', u(5000, 1000, 25000)), 5000 * 2e-6 + 25000 * 1e-7 + 1000 * 1e-5);
  near(requestCostUsd('gpt-6.1-sol', u(50_000, 1000, 250_000)), 50_000 * 4e-6 + 250_000 * 2e-7 + 1000 * 1.5e-5);
  // claude-opus-5-5: in 4e-6, cache read 2e-7, cache write 5e-6, out 2e-5
  near(requestCostUsd('claude-opus-5-5', u(100, 50, 1000, 200)), 100 * 4e-6 + 1000 * 2e-7 + 200 * 5e-6 + 50 * 2e-5);
  assert.equal(costOf('claude-sonnet-5-5', u(1, 1)).provenance, 'estimate');
});

test('provenance: Claude 5h block without a configured budget reports tokens but percent unknown', () => {
  const now = Date.parse('2026-10-30T12:30:00Z');
  const reqs = [
    { id: 'a', t: Date.parse('2026-10-30T10:10:00Z'), m: 'claude-opus-5-5', u: u(100, 100) },
    { id: 'b', t: Date.parse('2026-10-30T12:00:00Z'), m: 'claude-opus-5-5', u: u(50, 50) },
  ];
  const w = claudeBlockEstimate(reqs, undefined, now);
  assert.equal(w.usedPercent.value, null);
  assert.equal(w.usedPercent.provenance, 'unknown');
  assert.equal(w.tokens, 300);
  assert.equal(w.resetsAt, '2026-10-30T15:00:00.000Z', 'block starts at floored hour of first request');
  const wb = claudeBlockEstimate(reqs, { tokens: 1000 }, now);
  assert.equal(wb.usedPercent.provenance, 'estimate');
  assert.equal(wb.usedPercent.value, 30);
  // gap beyond block end starts a new block
  const blocks = fiveHourBlocks([...reqs, { id: 'c', t: Date.parse('2026-10-30T16:00:00Z'), m: 'claude-opus-5-5', u: u(1, 1) }]);
  assert.equal(blocks.length, 2);
  // no activity → unknown, not 0
  const idle = claudeBlockEstimate(reqs, undefined, Date.parse('2026-10-31T12:00:00Z'));
  assert.equal(idle.usedPercent.value, null);
});

test('provenance: session and totals never report 0 for unpriced usage', async () => {
  const w = buildWorld();
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    await ix.start();
    // inject a request from an unpriced model into the codex parent
    const e = [...ix.entries.values()].find((x) => x.state.id === '01a00000-0000-7000-8000-0000000000b2')!;
    e.state.requests = [{ id: 'x', t: Date.now(), m: 'mystery-model-9', u: u(10, 10) }];
    ix.version++;
    const s = ix.summaries().find((x) => x.id === e.state.id)!;
    assert.equal(s.cost.usd, null);
    assert.equal(s.cost.provenance, 'unknown');
    const claudeRoot = ix.summaries().find((x) => x.harness === 'claude' && !x.parentId)!;
    assert.equal(claudeRoot.nativeCost?.provenance, 'native');
    assert.equal(claudeRoot.nativeCost?.usd, 0.5);
    assert.equal(claudeRoot.cost.provenance, 'estimate');
    const q = Q.quota(ix, '3650d');
    for (const win of q.windows) if (win.usedPercent.value === null) assert.notEqual(win.usedPercent.provenance, 'native');
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});

test('quota: opt-in statusline capture script output is read back as native Claude windows', async () => {
  const { execFileSync } = await import('node:child_process');
  const path = await import('node:path');
  const { tmpDir, here } = await import('./helpers.ts');
  const { claudeStatuslineQuota } = await import('../src/collectors/quota.ts');
  const home = tmpDir();
  try {
    const resets = Math.floor(Date.now() / 1000) + 3600;
    const input = JSON.stringify({ session_id: 's', model: { id: 'claude-opus-5-5', display_name: 'Opus' }, rate_limits: { five_hour: { used_percentage: 42, resets_at: resets }, seven_day: { used_percentage: 7, resets_at: resets + 86400 } } });
    const out = execFileSync(process.execPath, [path.join(here, '..', '..', 'scripts', 'claude-statusline-capture.mjs')], { input, env: { ...process.env, OBSERVATORY_HOME: home, OBSERVATORY_STATUSLINE_CHAIN: '' }, encoding: 'utf8' });
    assert.match(out, /5h 42%/);
    const q = claudeStatuslineQuota(home, 0);
    assert.equal(q.present, true);
    const five = q.windows.find((w) => w.label === '5h')!;
    assert.equal(five.usedPercent.value, 42);
    assert.equal(five.usedPercent.provenance, 'native');
    assert.equal(five.source, 'claude statusline capture');
    assert.equal(q.windows.find((w) => w.label === '7d')!.usedPercent.value, 7);
    // malformed stdin never breaks the statusline
    execFileSync(process.execPath, [path.join(here, '..', '..', 'scripts', 'claude-statusline-capture.mjs')], { input: 'not json', env: { ...process.env, OBSERVATORY_HOME: home } });
  } finally {
    rmrf(home);
  }
});
