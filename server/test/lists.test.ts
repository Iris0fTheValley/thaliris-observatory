// Bounded list endpoints (session tree, facets, lean rows), server-side task activity and structured Thaliris facts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildWorld, IDS, rmrf } from './helpers.ts';
import type { World } from './helpers.ts';
import { createApp } from '../src/http/server.ts';
import type { App } from '../src/http/server.ts';
import { buildFactsDetail } from '../src/collectors/thaliris.ts';
import { leanRow, sessionRef, sumCosts, TITLE_MAX } from '../src/index/queries.ts';
import type { FlowGraph, ServerEvent, SessionFacets, SessionTreePage, ThalirisTaskDetail, ThalirisTaskSummary, ToolsResponse, UsagePoint } from '../../shared/api.ts';

let w: World;
let app: App;
let port: number;

function get(p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: b }));
      })
      .on('error', reject);
  });
}
const getJson = async <T>(p: string): Promise<T> => {
  const r = await get(p);
  assert.equal(r.status, 200, `${p} → ${r.status} ${r.body}`);
  return JSON.parse(r.body) as T;
};

const CS = `claude:${IDS.claudeSession}`;
const CA = `claude:${IDS.claudeAgent}`;
const XP = `codex:${IDS.codexParent}`;
const XC = `codex:${IDS.codexChild}`;
const XZ = `codex:${IDS.codexZst}`;

before(async () => {
  w = buildWorld();
  app = createApp(w.rt, { passive: true, noProcesses: true, token: 'test-token-lists', extraOrigins: [] });
  port = await app.listen(0);
  await app.indexer.start();
});

after(async () => {
  await app.close();
  rmrf(w.root);
});

test('tree: a page of root rows with subtree aggregates; children only when expanded', async () => {
  const t = await getJson<SessionTreePage>('/api/sessions/tree');
  assert.equal(t.total, 5, 'all indexed sessions incl. subagents (undecodable zst excluded)');
  assert.equal(t.roots, 3);
  assert.equal(t.filtering, false);
  assert.deepEqual(t.rows.map((r) => r.key).sort(), [CS, XP, XZ].sort());
  const cs = t.rows.find((r) => r.key === CS)!;
  assert.equal(cs.treeDepth, 0);
  assert.equal(cs.open, false);
  assert.equal(cs.children, 1);
  assert.equal(cs.visibleChildren, 1);
  assert.equal(cs.matched, true);
  assert.equal(cs.subtree.sessions, 2);
  const agent = (await getJson<any[]>(`/api/sessions?id=${IDS.claudeAgent}`))[0];
  assert.equal(cs.subtree.tokens, cs.tokens + agent.usage.total);
  // lean projection: no full usage split, no transcript path
  assert.equal((cs as any).usage, undefined);
  assert.equal((cs as any).sourcePath, undefined);
  assert.equal(t.matched.sessions, 5);

  const ex = await getJson<SessionTreePage>(`/api/sessions/tree?expand=${encodeURIComponent(CS)}`);
  const i = ex.rows.findIndex((r) => r.key === CS);
  assert.equal(ex.rows[i].open, true);
  assert.equal(ex.rows[i + 1].key, CA);
  assert.equal(ex.rows[i + 1].treeDepth, 1);
  assert.equal(ex.rows.length, 4);

  const all = await getJson<SessionTreePage>('/api/sessions/tree?expand=*');
  assert.equal(all.rows.length, 5);
});

test('tree: filters keep ancestors (dimmed); auto=1 opens the path to a match; paging and sorting', async () => {
  const f = await getJson<SessionTreePage>('/api/sessions/tree?q=worker');
  assert.equal(f.filtering, true);
  assert.equal(f.roots, 1);
  assert.equal(f.matched.sessions, 1);
  assert.deepEqual(
    f.rows.map((r) => [r.key, r.matched, r.open]),
    [[XP, false, false]],
  );
  const a = await getJson<SessionTreePage>('/api/sessions/tree?q=worker&auto=1');
  assert.deepEqual(
    a.rows.map((r) => [r.key, r.matched, r.open, r.treeDepth]),
    [
      [XP, false, true, 0],
      [XC, true, false, 1],
    ],
  );
  const h = await getJson<SessionTreePage>('/api/sessions/tree?harness=claude&auto=1');
  assert.equal(h.roots, 1);
  assert.deepEqual(h.rows.map((r) => [r.key, r.matched]), [
    [CS, true],
    [CA, true],
  ], 'a parent with a matching child is opened while filtering');
  const hNo = await getJson<SessionTreePage>('/api/sessions/tree?harness=claude');
  assert.deepEqual(hNo.rows.map((r) => [r.key, r.open, r.visibleChildren]), [[CS, false, 1]], 'without auto, nothing opens');
  const task = await getJson<SessionTreePage>(`/api/sessions/tree?task=${IDS.taskCodex}&auto=1`);
  assert.deepEqual(task.rows.map((r) => [r.key, r.matched]), [
    [XP, true],
    [XC, true],
  ]);
  const proj = await getJson<SessionTreePage>(`/api/sessions/tree?project=${encodeURIComponent('/old/proj')}`);
  assert.deepEqual(proj.rows.map((r) => r.key), [XZ]);
  const since = await getJson<SessionTreePage>(`/api/sessions/tree?since=${encodeURIComponent('2026-10-01T00:00:00Z')}`);
  assert.ok(!since.rows.some((r) => r.key === XZ));
  assert.equal(since.roots, 2);
  // status depends on fresh fixture mtimes (file activity): compare with the full list instead of hardcoding
  const allS = await getJson<any[]>('/api/sessions?limit=50');
  const active = allS.filter((s) => s.status === 'live' || s.status === 'idle');
  const st = await getJson<SessionTreePage>('/api/sessions/tree?status=active&auto=1');
  assert.equal(st.matched.sessions, active.length);
  assert.ok(st.rows.filter((r) => r.matched).every((r) => r.status === 'live' || r.status === 'idle'));

  const p1 = await getJson<SessionTreePage>('/api/sessions/tree?limit=1&offset=1');
  assert.equal(p1.rows.length, 1);
  assert.equal(p1.roots, 3);
  const full = await getJson<SessionTreePage>('/api/sessions/tree');
  assert.equal(p1.rows[0].key, full.rows[1].key);
  const byTok = await getJson<SessionTreePage>('/api/sessions/tree?sort=tokens');
  const toks = byTok.rows.map((r) => r.subtree.tokens);
  assert.deepEqual(toks, [...toks].sort((x, y) => y - x));
});

test('lean rows and refs cap long titles (Codex titles can be a whole prompt); search still sees the full title', async () => {
  const full = (await getJson<any[]>(`/api/sessions?id=${IDS.claudeSession}`))[0];
  const long = { ...full, title: 'x'.repeat(5000) };
  assert.equal(leanRow(long).title!.length, TITLE_MAX);
  assert.ok(leanRow(long).title!.endsWith('…'));
  assert.equal(sessionRef(long).title!.length, TITLE_MAX);
  assert.equal(leanRow(full).title, 'Widget session');
});

test('sumCosts: unpriced parts excluded and flagged; nothing priced stays unknown, never 0', () => {
  assert.deepEqual(sumCosts([{ usd: null, provenance: 'unknown' }]), { usd: null, provenance: 'unknown', note: 'no priced session' });
  const mixed = sumCosts([{ usd: 1, provenance: 'estimate' }, { usd: null, provenance: 'unknown' }]);
  assert.equal(mixed.usd, 1);
  assert.equal(mixed.provenance, 'estimate');
  assert.match(mixed.note!, /partial/);
  assert.deepEqual(sumCosts([{ usd: 1, provenance: 'estimate' }, { usd: 2, provenance: 'estimate' }]), { usd: 3, provenance: 'estimate' });
});

test('lean list, exact id, status=active, facets', async () => {
  const lean = await getJson<any[]>('/api/sessions?fields=lean&limit=50');
  assert.equal(lean.length, 5);
  for (const r of lean) {
    assert.equal(typeof r.tokens, 'number');
    assert.equal(r.usage, undefined);
    assert.equal(r.sourcePath, undefined);
  }
  const full = await getJson<any[]>('/api/sessions?limit=50');
  assert.ok(full[0].usage && full[0].sourcePath, 'default shape unchanged');
  assert.deepEqual((await getJson<any[]>(`/api/sessions?id=${IDS.codexChild}`)).map((s) => s.id), [IDS.codexChild]);
  const act = await getJson<any[]>('/api/sessions?status=active');
  assert.deepEqual(act.map((s) => s.id).sort(), full.filter((s) => s.status === 'live' || s.status === 'idle').map((s) => s.id).sort());
  const nc = await getJson<any>('/api/counts');
  assert.deepEqual(Object.keys(nc).sort(), ['activeTasks', 'indexing', 'liveSessions', 'runningRuns']);
  assert.equal(nc.activeTasks, 1);
  assert.equal(nc.liveSessions, full.filter((s) => s.status === 'live').length);
  assert.equal(nc.runningRuns, 0);
  assert.equal(nc.indexing.phase, 'ready');
  const f = await getJson<SessionFacets>('/api/sessions/facets');
  assert.ok(f.projects.includes('/work/proj') && f.projects.includes('/old/proj'));
  assert.ok(f.models.claude.includes('claude-opus-5-5'));
  assert.ok(f.models.codex.includes('gpt-6-luna'));
});

test('usage/tools/flow carry a session ref so pages need no session list', async () => {
  const u = await getJson<UsagePoint[]>('/api/usage?range=3650d&groupBy=session');
  const cs = u.find((p) => p.key === CS)!;
  assert.equal(cs.session?.title, 'Widget session');
  assert.equal(u.find((p) => p.key === XP)!.session?.id, IDS.codexParent);
  assert.equal((await getJson<UsagePoint[]>('/api/usage?range=3650d&groupBy=model'))[0].session, undefined);
  const tools = await getJson<ToolsResponse>('/api/tools?range=3650d');
  assert.ok(tools.recent.length > 0 && tools.recent.every((r) => tools.sessions?.[`${r.harness}:${r.sessionId}`]?.id === r.sessionId));
  const flow = await getJson<FlowGraph>('/api/flow?range=3650d');
  const sub = flow.nodes.find((n) => n.id === `session:${CA}`)!;
  assert.equal(sub.session?.parentId, IDS.claudeSession);
  assert.equal(sub.session?.thalirisRole, 'investigator');
});

test('thaliris: task list carries activity from linked sessions (no session list needed)', async () => {
  const tasks = await getJson<ThalirisTaskSummary[]>('/api/thaliris/tasks');
  const c = tasks.find((t) => t.id === IDS.taskClaude)!;
  const linked = await getJson<any[]>(`/api/sessions?thalirisTaskId=${IDS.taskClaude}`);
  assert.equal(linked.length, 2);
  assert.deepEqual(c.activity, {
    linkedSessions: 2,
    liveSessions: linked.filter((s) => s.status === 'live').length,
    idleSessions: linked.filter((s) => s.status === 'idle').length,
    provenance: 'linked sessions',
    lastActivityAt: linked.map((s) => s.lastActivityAt).sort().at(-1),
  });
  const x = tasks.find((t) => t.id === IDS.taskCodex)!;
  assert.equal(x.activity!.linkedSessions, 2);
  const d = await getJson<ThalirisTaskDetail>(`/api/thaliris/tasks/${IDS.taskClaude}`);
  assert.deepEqual(d.activity, c.activity);
  const ov = await getJson<any>('/api/overview?range=3650d');
  assert.ok(ov.thaliris.every((t: ThalirisTaskSummary) => t.activity));
});

test('thaliris: structured facts stay four separate facts; unreported counts are null', async () => {
  const c = await getJson<ThalirisTaskDetail>(`/api/thaliris/tasks/${IDS.taskClaude}`);
  const f = c.factsDetail!;
  assert.deepEqual(f.coreStatus, { state: 'reported', status: 'ACTIVE', provenance: 'ledger state.json' });
  assert.equal(f.nativeCompleted.state, 'all_terminal');
  assert.deepEqual([f.nativeCompleted.terminal, f.nativeCompleted.total, f.nativeCompleted.statusUnknown], [1, 1, 0]);
  assert.deepEqual(f.nativeCompleted.byStatus, { stopped: 1 });
  assert.equal(f.tests.state, 'unreported');
  assert.deepEqual([f.tests.results, f.tests.passed, f.tests.failed, f.tests.unknown], [null, null, null, null]);
  assert.equal(f.productAcceptance.state, 'partial');
  assert.deepEqual(
    [f.productAcceptance.requirements, f.productAcceptance.judged, f.productAcceptance.satisfied, f.productAcceptance.unjudged],
    [2, 1, 1, 1],
  );
  // English strings kept for compatibility
  assert.equal(c.facts.nativeCompleted, '1/1 native dispatches terminal');

  const x = (await getJson<ThalirisTaskDetail>(`/api/thaliris/tasks/${IDS.taskCodex}`)).factsDetail!;
  assert.equal(x.coreStatus.status, 'DONE');
  assert.deepEqual([x.tests.state, x.tests.results, x.tests.passed, x.tests.lastStatus], ['passed', 1, 1, 'PASS']);
  assert.deepEqual([x.productAcceptance.state, x.productAcceptance.requirements, x.productAcceptance.judged], ['unjudged', 1, 0]);
  assert.equal(x.nativeCompleted.state, 'all_terminal');
});

test('buildFactsDetail: no records → unreported (null, not 0); mixed outcomes; missing native status', () => {
  const term = (s?: string) => s === 'completed' || s === 'stopped';
  const none = buildFactsDetail({ status: undefined, nativeStatuses: [], isTerminal: term, verificationResults: [], requirementIds: [], latestOutcomes: new Map() });
  assert.deepEqual(none.coreStatus, { state: 'unknown', status: null, provenance: 'ledger state.json' });
  assert.equal(none.nativeCompleted.state, 'unreported');
  assert.equal(none.nativeCompleted.total, null);
  assert.equal(none.nativeCompleted.terminal, null);
  assert.equal(none.tests.state, 'unreported');
  assert.equal(none.productAcceptance.state, 'unreported');

  const mixed = buildFactsDetail({
    status: 'ACTIVE',
    nativeStatuses: ['completed', 'running', undefined, 'stopped'],
    isTerminal: term,
    verificationResults: [{ status: 'PASS' }, { outcome: 'failed' }, { note: 'no status' }, 'weird'],
    requirementIds: ['R1', 'R2', 'R3', 'R4'],
    latestOutcomes: new Map<string, any>([
      ['R1', { outcome: 'repair' }],
      ['R2', { outcome: 'unknown' }],
      ['R3', { outcome: 'deferred' }],
    ]),
  });
  assert.deepEqual(
    [mixed.nativeCompleted.state, mixed.nativeCompleted.total, mixed.nativeCompleted.terminal, mixed.nativeCompleted.open, mixed.nativeCompleted.statusUnknown],
    ['some_open', 4, 2, 1, 1],
  );
  assert.deepEqual([mixed.tests.state, mixed.tests.results, mixed.tests.passed, mixed.tests.failed, mixed.tests.unknown, mixed.tests.lastStatus], ['unknown', 4, 1, 1, 2, 'weird']);
  const pa = mixed.productAcceptance;
  assert.deepEqual([pa.state, pa.judged, pa.unjudged, pa.repair, pa.unknownOutcome, pa.other.deferred], ['not_accepted', 3, 1, 1, 1, 1]);

  const ok = buildFactsDetail({
    status: 'DONE',
    nativeStatuses: ['completed'],
    isTerminal: term,
    verificationResults: [{ status: 'fail' }, { status: 'passed' }],
    requirementIds: ['R1', 'R2'],
    latestOutcomes: new Map<string, any>([
      ['R1', { outcome: 'satisfied' }],
      ['R2', { outcome: 'no-current-impact' }],
    ]),
  });
  assert.equal(ok.productAcceptance.state, 'accepted');
  assert.equal(ok.tests.state, 'passed', 'the last result decides the state; counts keep the earlier failure');
  assert.equal(ok.tests.failed, 1);
});

test('sse: session_updated carries parentId and thalirisTaskId so the UI can scope refetches', async () => {
  const ev = await new Promise<ServerEvent>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        for (const block of buf.split('\n\n')) {
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const e = JSON.parse(line.slice(6)) as ServerEvent;
          if (e.type === 'session_updated') {
            req.destroy();
            resolve(e);
            return;
          }
        }
      });
      setTimeout(() => app.indexer.emit('session_updated', { harness: 'claude', id: IDS.claudeAgent }), 50);
    });
    req.on('error', (e: any) => (e.code === 'ECONNRESET' ? undefined : reject(e)));
    setTimeout(() => reject(new Error('no session_updated event')), 5000).unref();
  });
  assert.equal(ev.type, 'session_updated');
  if (ev.type !== 'session_updated') return;
  assert.equal(ev.parentId, IDS.claudeSession);
  assert.equal(ev.thalirisTaskId, IDS.taskClaude);
  assert.equal(ev.status, 'ended');
});
