import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWorld, IDS, rmrf } from './helpers.ts';
import { Indexer } from '../src/index/indexer.ts';
import * as Q from '../src/index/queries.ts';

test('thaliris: Claude handoff ↔ subagent via claude-lifecycle agent_id/tool_use_id; controller via session hash', async () => {
  const w = buildWorld();
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    await ix.start();
    const sub = ix.summaries().find((s) => s.id === IDS.claudeAgent)!;
    assert.equal(sub.thalirisTaskId, IDS.taskClaude);
    assert.equal(sub.thalirisRole, 'investigator');
    assert.equal(sub.thalirisHandoffId, 'H00000001');
    const root = ix.summaries().find((s) => s.id === IDS.claudeSession)!;
    assert.equal(root.thalirisTaskId, IDS.taskClaude);
    assert.equal(root.thalirisRole, 'controller');

    const t = Q.thalirisTask(ix, IDS.taskClaude)!;
    assert.equal(t.harness, 'claude');
    assert.equal(t.controllerSessionId, IDS.claudeSession);
    assert.equal(t.milestone, 'M1');
    assert.equal(t.updatedAtProvenance, 'file mtime');
    const h = t.handoffs.find((x) => x.id === 'H00000001')!;
    assert.equal(h.sessionId, IDS.claudeAgent);
    assert.equal(h.nativeStatus, 'stopped');
    assert.equal(h.model, 'claude-sonnet-5-5');
    assert.equal(h.requestedModel, 'sonnet');
    assert.ok(h.startedAt && h.endedAt);
    assert.deepEqual(t.counts, { requirements: 2, handoffs: 1, openObservations: 1, unresolvedJudgments: 0 });
    assert.equal(t.observations.find((o) => o.id === 'H00000001.O1')!.incorporated, true);
    assert.equal(t.requirements.find((r) => r.id === 'R1')!.latestOutcome, 'satisfied');
    // distinct facts, never merged into one "done"
    assert.equal(t.facts.coreStatus, 'ACTIVE');
    assert.equal(t.facts.nativeCompleted, '1/1 native dispatches terminal');
    assert.equal(t.facts.tests, undefined);
    assert.match(t.facts.productAcceptance!, /1 satisfied/);
    assert.match(t.facts.productAcceptance!, /1 requirement\(s\) unjudged/);
    // authority files are never read (the planted unreadable file would add an error)
    assert.equal(ix.collectorStatus().find((c) => c.source === 'thaliris')!.errors, 0);
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});

test('thaliris: Codex children linked to rollouts via sha256(thread_id); owner session via hash', async () => {
  const w = buildWorld();
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    await ix.start();
    const child = ix.summaries().find((s) => s.id === IDS.codexChild)!;
    assert.equal(child.thalirisTaskId, IDS.taskCodex);
    assert.equal(child.thalirisRole, 'investigator');
    assert.equal(child.thalirisHandoffId, 'H00000002');
    const t = Q.thalirisTask(ix, IDS.taskCodex)!;
    assert.equal(t.harness, 'codex');
    assert.equal(t.controllerSessionId, IDS.codexParent);
    const h = t.handoffs.find((x) => x.id === 'H00000002')!;
    assert.equal(h.sessionId, IDS.codexChild);
    assert.equal(h.harness, 'codex');
    assert.equal(h.model, 'gpt-6-luna');
    assert.equal(h.nativeStatus, 'completed');
    assert.equal(t.facts.coreStatus, 'DONE');
    assert.equal(t.facts.tests, '1 verification result(s); last: PASS');
    const list = Q.thalirisSummaries(ix);
    assert.equal(list[0].status, 'ACTIVE', 'active tasks first');
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});

test('thaliris: workspaces are auto-discovered from session cwds when enabled', async () => {
  const w = buildWorld({ thalirisWorkspaces: [], thalirisAutoDiscover: true });
  const ix = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    await ix.start();
    assert.equal(Q.thalirisSummaries(ix).length, 0, 'fixture cwds (/work/proj) contain no ledger');
    // a session whose cwd lies inside the workspace makes it discoverable
    for (const e of ix.entries.values()) if (e.state.id === IDS.codexParent) e.state.cwd = w.workspace + '/sub/dir';
    ix.refreshThaliris();
    assert.equal(Q.thalirisSummaries(ix).length, 2);
  } finally {
    ix.stop();
    rmrf(w.root);
  }
});
