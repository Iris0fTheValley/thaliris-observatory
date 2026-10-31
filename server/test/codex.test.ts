import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { buildWorld, IDS, rmrf } from './helpers.ts';
import { decodeZst, ingestCodexJsonl, newCodexState, parseCodexDetail } from '../src/collectors/codex.ts';
import { codexQuota } from '../src/collectors/quota.ts';
import { Indexer } from '../src/index/indexer.ts';
import * as Q from '../src/index/queries.ts';
import type { SessionState } from '../src/index/types.ts';

test('codex: token_usage_record is the usage source; token_count is not added on top', async () => {
  const w = buildWorld();
  try {
    const st = newCodexState({ path: w.files.codexParent, zst: false, archived: false, threadIdFromName: IDS.codexParent });
    await ingestCodexJsonl(st, w.files.codexParent, 0);
    assert.equal(st.hasTUR, true);
    assert.equal(st.requests.length, 2);
    assert.equal(st.usage.total, 3300);
    assert.equal(st.usage.input, 200 + 500, 'uncached input = input_tokens - cached');
    assert.equal(st.usage.cacheRead, 2300);
    assert.equal(st.requests[0].m, 'gpt-6.1-sol', 'model joined from turn_context by turn_id');
    assert.equal(st.contextWindow, 272000);
    assert.equal(st.toolCalls, 2);
    assert.equal(st.errors, 1, 'exec output with non-zero exit_code counts as an error');
    assert.equal(st.userPrompts, 1, 'environment_context user message is not a prompt');
    assert.equal(Object.keys(st.openTurns!).length, 0, 'task_complete closes the turn');
  } finally {
    rmrf(w.root);
  }
});

test('codex: token_count deltas are used when a rollout has no token_usage_record (duplicates skipped)', async () => {
  const w = buildWorld();
  try {
    const st = newCodexState({ path: w.files.codexChild, zst: false, archived: false });
    await ingestCodexJsonl(st, w.files.codexChild, 0);
    assert.equal(st.hasTUR, false);
    assert.equal(st.requests.length, 2);
    assert.equal(st.usage.total, 800);
    assert.equal(st.requests[1].u.total, 300);
    assert.equal(st.parentId, IDS.codexParent);
    assert.equal(st.kind, 'subagent');
    assert.equal(st.depth, 1);
    assert.equal(st.agentRole, 'thaliris-investigator');
    assert.equal(st.agentNickname, 'Worker');
    assert.equal(st.agentPath, '/root/worker');
    assert.equal(st.rootSessionId, IDS.codexParent);
  } finally {
    rmrf(w.root);
  }
});

test('codex: rate limits are keyed by window_minutes, not primary/secondary', () => {
  const now = Date.parse('2026-10-30T12:00:00Z');
  const mk = (t: number, planType: string, windows: { wm: number; pct: number; resetsAt?: number }[]): SessionState =>
    ({ rateSnap: [{ t, limitId: 'codex', planType, windows }] }) as unknown as SessionState;
  // plus: primary 300 + secondary 10080
  const plus = codexQuota([mk(now - 1000, 'plus', [{ wm: 300, pct: 12.5, resetsAt: now + 3600e3 }, { wm: 10080, pct: 40, resetsAt: now + 86400e3 }])], now);
  assert.deepEqual(plus.map((w) => [w.label, w.usedPercent.value, w.usedPercent.provenance]), [['5h', 12.5, 'native'], ['7d', 40, 'native']]);
  // pro: ONLY a primary window of 10080 → must be labeled 7d (not 5h)
  const pro = codexQuota([mk(now - 1000, 'pro', [{ wm: 10080, pct: 25, resetsAt: now + 3600e3 }]), mk(now - 5000, 'plus', [{ wm: 300, pct: 99 }])], now);
  assert.equal(pro.length, 1, 'latest snapshot per limit wins; older plus windows are not mixed in');
  assert.equal(pro[0].label, '7d');
  assert.equal(pro[0].windowMinutes, 10080);
  assert.equal(pro[0].planType, 'pro');
  // reset already passed → stale flag, value kept with native provenance + note
  const stale = codexQuota([mk(now - 10e6, 'pro', [{ wm: 300, pct: 80, resetsAt: now - 1000 }])], now);
  assert.equal(stale[0].stale, true);
  assert.ok(stale[0].usedPercent.note);
});

test('codex: subagent linkage (parent_thread_id + spawn_agent output → child thread id)', async () => {
  const w = buildWorld();
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    await ix.start();
    const child = ix.summaries().find((s) => s.id === IDS.codexChild)!;
    assert.equal(child.parentId, IDS.codexParent);
    assert.equal(child.agentRole, 'thaliris-investigator');
    const parent = ix.summaries().find((s) => s.id === IDS.codexParent)!;
    assert.equal(parent.childCount, 1);
    assert.equal(parent.contextWindowProvenance, 'native');
    const d = await Q.sessionDetail(ix, 'codex', IDS.codexParent, new URLSearchParams());
    const spawn = d!.timeline.find((e) => e.kind === 'subagent_spawn')!;
    assert.equal(spawn.tool?.childSessionId, IDS.codexChild);
    assert.equal(d!.children.length, 1);
    const ctx = await Q.sessionContext(ix, 'codex', IDS.codexParent);
    assert.equal(ctx!.length, 2);
    for (const c of ctx!) assert.equal(c.segments.reduce((a, s) => a + s.tokens, 0), c.totalInputTokens);
    assert.equal(ctx![0].totalInputTokens, 1000, 'codex input_tokens already include cached tokens');
    const g = Q.flow(ix, '3650d', `codex:${IDS.codexParent}`);
    assert.ok(g.edges.some((e) => e.kind === 'spawn' && e.to === `session:codex:${IDS.codexChild}`));
    assert.ok(g.edges.some((e) => e.kind === 'tokens_in' && e.tokens === 3000));
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});

test('codex: zstd rollouts decode; corrupt ones are counted as undecodable without crashing', async () => {
  const w = buildWorld();
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    const ok = await decodeZst(w.files.zst, 1 << 20);
    assert.equal(ok.status, 'ok');
    const bad = await decodeZst(w.files.badZst, 1 << 20);
    assert.equal(bad.status, 'undecodable');
    assert.ok(bad.error);
    // truncated real zstd frame: either partial salvage or undecodable, never a throw
    const full = (zlib as any).zstdCompressSync(Buffer.from('{"a":1}\n'.repeat(5000)));
    const trunc = w.files.zst.replace('.jsonl.zst', '-trunc.jsonl.zst');
    fs.writeFileSync(trunc, full.subarray(0, Math.floor(full.length / 2)));
    const t = await decodeZst(trunc, 1 << 20);
    assert.ok(t.status === 'partial' || t.status === 'undecodable');
    fs.rmSync(trunc);
    await ix.start();
    const codex = ix.collectorStatus().find((c) => c.source === 'codex')!;
    assert.equal(codex.undecodableZst, 1);
    assert.ok(ix.summaries().some((s) => s.id === IDS.codexZst), 'decoded zst session indexed');
    assert.ok(!ix.summaries().some((s) => s.id === IDS.codexBadZst), 'undecodable file excluded from sessions/totals');
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});

test('codex: detail parse uses the same request source rule as the index', async () => {
  const w = buildWorld();
  try {
    const d = await parseCodexDetail(w.files.codexChild, 1 << 24, () => undefined);
    assert.equal(d.requests.length, 2);
    assert.equal(d.requests.reduce((a, r) => a + r.u.total, 0), 800);
  } finally {
    rmrf(w.root);
  }
});
