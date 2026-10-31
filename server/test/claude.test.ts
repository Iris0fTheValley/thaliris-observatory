import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildWorld, claudeSessionLines, IDS, rmrf } from './helpers.ts';
import { discoverClaudeFiles, ingestClaudeFile, newClaudeState, parseClaudeDetail } from '../src/collectors/claude.ts';
import { Indexer } from '../src/index/indexer.ts';
import * as Q from '../src/index/queries.ts';

test('claude: usage is deduplicated by message.id (one API response split over several lines)', async () => {
  const w = buildWorld();
  try {
    const f = discoverClaudeFiles(w.claudeHome).find((x) => x.kind === 'session')!;
    const st = newClaudeState(f);
    await ingestClaudeFile(st, f.path, 0);
    assert.equal(st.requests.length, 2, 'msg_A (3 lines) + msg_B');
    // msg_A: 100+1000+200+50 once, msg_B: 10+2000+0+20
    assert.equal(st.usage.total, 1350 + 2030);
    assert.equal(st.usage.input, 110);
    assert.equal(st.usage.cacheRead, 3000);
    assert.equal(st.usage.cacheWrite, 200);
    assert.equal(st.usage.output, 70);
    assert.equal(st.usage.reasoning, 10);
    assert.equal(st.toolCalls, 2);
    assert.equal(st.userPrompts, 1);
    assert.equal(st.nativeCostUsd, 0.5);
    assert.equal(st.title, 'Widget session');
    assert.equal(st.toolEvents.find((e) => e.n === 'Bash')!.d, 2000, 'tool duration from tool_use → tool_result timestamps');
  } finally {
    rmrf(w.root);
  }
});

test('claude: incremental ingest only parses appended bytes and waits for a partial trailing line', async () => {
  const w = buildWorld();
  try {
    const f = discoverClaudeFiles(w.claudeHome).find((x) => x.kind === 'session')!;
    const all = claudeSessionLines().map((r) => JSON.stringify(r));
    const firstPart = all.slice(0, 4).join('\n') + '\n';
    const partial = all[4].slice(0, 30);
    fs.writeFileSync(f.path, firstPart + partial);
    const st = newClaudeState(f);
    const r1 = await ingestClaudeFile(st, f.path, 0);
    assert.equal(r1.offset, Buffer.byteLength(firstPart), 'partial line not consumed');
    assert.equal(st.requests.length, 1);
    fs.writeFileSync(f.path, all.join('\n') + '\n');
    const r2 = await ingestClaudeFile(st, f.path, r1.offset);
    assert.equal(r2.offset, fs.statSync(f.path).size);
    assert.equal(st.requests.length, 2, 'msg_A not double counted after resume');
    assert.equal(st.usage.total, 1350 + 2030);
  } finally {
    rmrf(w.root);
  }
});

test('claude: subagent linkage via meta.toolUseId, parent/child summaries and timeline child link', async () => {
  const w = buildWorld();
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    await ix.start();
    const sums = ix.summaries();
    const child = sums.find((s) => s.harness === 'claude' && s.id === IDS.claudeAgent)!;
    assert.ok(child, 'subagent session present');
    assert.equal(child.parentId, IDS.claudeSession);
    assert.equal(child.agentRole, 'thaliris:investigator');
    assert.equal(child.title, 'sub task');
    assert.equal(child.depth, 1);
    assert.equal(child.status, 'ended', 'meta.finished → ended');
    assert.equal(child.userPrompts, 0, 'delegated prompt is not a human prompt');
    const detail = await Q.sessionDetail(ix, 'claude', IDS.claudeSession, new URLSearchParams());
    assert.ok(detail);
    assert.equal(detail.children.length, 1);
    const spawn = detail.timeline.find((e) => e.kind === 'subagent_spawn')!;
    assert.equal(spawn.tool?.childSessionId, IDS.claudeAgent);
    const res = detail.timeline.find((e) => e.kind === 'tool_result' && e.tool?.name === 'Bash')!;
    assert.equal(res.tool?.durationMs, 2000);
    assert.equal(detail.requests.length, 2);
    // bookkeeping records with prompt copies are not part of the timeline
    assert.ok(!detail.timeline.some((e) => (e.text ?? '').includes('SECRET')));
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});

test('claude: context composition per request sums exactly to the native input total', async () => {
  const w = buildWorld();
  try {
    const d = await parseClaudeDetail(w.files.claudeSession);
    assert.equal(d.contexts.length, 2);
    for (const c of d.contexts) {
      const sum = c.segments.reduce((a, s) => a + s.tokens, 0);
      assert.equal(sum, c.totalInputTokens);
      for (const s of c.segments) assert.equal(s.provenance, 'estimate');
    }
    assert.equal(d.contexts[0].totalInputTokens, 1300);
    assert.equal(d.contexts[1].totalInputTokens, 2010);
    const kinds = new Set(d.contexts[1].segments.map((s) => s.kind));
    for (const k of ['user', 'attachments', 'tool_results', 'subagent_results', 'system_and_tools']) assert.ok(kinds.has(k as any), `segment ${k}`);
  } finally {
    rmrf(w.root);
  }
});
