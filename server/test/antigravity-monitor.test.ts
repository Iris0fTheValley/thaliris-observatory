import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { antigravityStatus, readAntigravitySummaries } from '../src/collectors/antigravity.ts';
import { antigravityProcessRunning } from '../src/collectors/processes.ts';
import { createApp } from '../src/http/server.ts';
import { Indexer } from '../src/index/indexer.ts';
import { buildWorld, rmrf } from './helpers.ts';
import type { FlowGraph, Health, Overview, QuotaResponse, RunOptions, SessionDetail, SessionFacets, SessionSummary, SessionTreePage, ToolsResponse, UsagePoint } from '../../shared/api.ts';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHILD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PRESENCE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const line = (row: object) => JSON.stringify(row) + '\n';

test('Antigravity indexes appended complete records with native metadata and exposes them across API views', async t => {
  const world = buildWorld();
  const home = path.join(world.root, 'antigravity');
  world.rt.config.antigravityHome = home;
  world.rt.config.wish_relay = { antigravity_url: '' };
  const dir = path.join(home, 'brain', ID, '.system_generated', 'logs');
  const file = path.join(dir, 'transcript.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, 'annotations'));
  fs.mkdirSync(path.join(home, 'presence'));
  fs.writeFileSync(path.join(home, 'presence', PRESENCE + '.lock'), '');
  fs.writeFileSync(path.join(home, 'annotations', PRESENCE + '.pbtxt'), 'title: "Open \\"conversation\\""\nlast_user_view_time: { seconds: 1700000000 }\n');
  const database = path.join(home, 'conversation_summaries.db');
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, parent_conversation_id TEXT, nesting_depth INTEGER, agent_name TEXT, last_modified_time TEXT)');
  const now = Date.now();
  const time = (ms: number) => new Date(now - ms).toISOString();
  const sqliteTime = time(1000).replace('T', ' ').replace('Z', '000000+00:00');
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run(ID, 'Native title', JSON.stringify([pathToFileURL(world.workspace).href]), 'CASCADE_RUN_STATUS_RUNNING', 0, 0, '', 0, '', sqliteTime);
  insert.run(CHILD, 'Nested summary', pathToFileURL(world.workspace).href, 'CASCADE_RUN_STATUS_IDLE', 1, 1, ID, 2, 'Scout', sqliteTime);
  db.close();
  const prompt = line({ type: 'USER_INPUT', status: 'DONE', created_at: time(1200), content: 'fixture question' });
  const turn = line({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: time(1100), model: 'gemini-2.5-pro',
    input_tokens: 17, cache_read_tokens: 230, output_tokens: 9, thinking: 'fixture reasoning', content: 'fixture answer',
    tool_calls: [{ name: 'list_dir', args: { path: '.' } }] });
  fs.writeFileSync(file, prompt + turn.slice(0, -2));
  const app = createApp(world.rt, { passive: true, noProcesses: true });
  t.after(async () => { await app.close(); rmrf(world.root); });
  const port = await app.listen(0);
  await app.indexer.start();
  const get = async <T>(route: string) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/${route}`);
    assert.equal(r.status, 200, route);
    return await r.json() as T;
  };
  assert.equal(app.indexer.findEntry('antigravity', ID)?.offset, Buffer.byteLength(prompt));
  assert.equal(app.indexer.findEntry('antigravity', ID)?.state.requests.length, 0);
  const error = line({ type: 'ERROR_MESSAGE', status: 'ERROR', created_at: time(900), error: '429 RESOURCE_EXHAUSTED' });
  fs.appendFileSync(file, turn.slice(-2) + error);
  await app.indexer.hotScan();
  await app.indexer.fullScan();
  const stat = fs.statSync(file);
  assert.equal(app.indexer.findEntry('antigravity', ID)?.offset, stat.size);
  const summary = app.indexer.summaries().find(s => s.id === ID)!;
  assert.equal(summary.title, 'Native title');
  assert.equal(summary.project, world.workspace);
  assert.equal(summary.status, 'live');
  assert.equal(summary.childCount, 1);
  assert.equal(summary.errors, 1);
  assert.deepEqual(summary.usage, { input: 17, cacheRead: 230, cacheWrite: 0, output: 9, total: 256, reasoning: 0 });
  assert.deepEqual((await get<SessionSummary[]>('sessions?harness=antigravity')).map(s => s.id).sort(), [ID, CHILD, PRESENCE].sort());
  const presence = app.indexer.summaries().find(s => s.id === PRESENCE)!;
  assert.equal(presence.status, 'idle');
  assert.equal(presence.title, 'Open "conversation"');
  const tree = await get<SessionTreePage>('sessions/tree?harness=antigravity&expand=*');
  assert.equal(tree.rows.find(r => r.id === CHILD)?.agentNickname, 'Scout');
  assert.equal(tree.rows.find(r => r.id === CHILD)?.status, 'ended');
  assert.deepEqual((await get<SessionFacets>('sessions/facets')).models.antigravity, ['gemini-2.5-pro']);
  const detail = await get<SessionDetail>(`sessions/antigravity/${ID}`);
  assert.deepEqual(detail.timeline.map(e => e.kind), ['user', 'assistant', 'reasoning', 'tool_call', 'error']);
  assert.equal(detail.requests.length, 1);
  assert.deepEqual((await get<SessionDetail>(`sessions/antigravity/${CHILD}`)).timeline, []);
  assert.equal((await get<UsagePoint[]>('usage?groupBy=harness&harness=antigravity'))[0].usage.total, 256);
  assert.equal((await get<ToolsResponse>('tools?harness=antigravity')).stats[0].name, 'list_dir');
  assert.ok((await get<FlowGraph>('flow')).nodes.some(n => n.harness === 'antigravity'));
  assert.ok((await get<Health>('health')).collectors.find(c => c.source === 'antigravity')?.ok);
  const overview = await get<Overview>('overview');
  assert.equal(overview.totals.antigravity.requests, 1);
  assert.equal(overview.system?.harnesses.antigravity.running, null);
  assert.equal(overview.system?.harnesses.antigravity.quotaStatus, 'unknown');
  const quota = (await get<QuotaResponse>('quota')).windows.find(q => q.harness === 'antigravity');
  assert.ok(quota);
  assert.equal(quota.tokens, 256);
  assert.equal(quota.resetsAt, undefined);
  assert.equal(quota.usedPercent.value, null);
  assert.equal(quota.usedPercent.provenance, 'unknown');
  assert.match(quota.usedPercent.note ?? '', /native rate-limit error was recorded/);
  assert.deepEqual((await get<RunOptions>('runs/options')).harnesses.antigravity.modes, []);
  const launch = await fetch(`http://127.0.0.1:${port}/api/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-observatory-token': app.token },
    body: JSON.stringify({ harness: 'antigravity', cwd: world.workspace, prompt: 'fixture' }),
  });
  assert.equal(launch.status, 400);
  assert.match(await launch.text(), /Antigravity headless runs are unsupported/);
  assert.deepEqual(fs.readFileSync(file, 'utf8'), prompt + turn + error);
  assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);

  const rerendered = (prompt + turn + error).replace('gemini-2.5-pro', 'gemini-3.1-pro').replace('"input_tokens":17', '"input_tokens":27');
  assert.equal(Buffer.byteLength(rerendered), stat.size);
  fs.writeFileSync(file, rerendered);
  fs.utimesSync(file, new Date(), new Date(now + 1000));
  await app.indexer.hotScan();
  assert.equal(app.indexer.summaries().find(s => s.id === ID)?.usage.input, 27);
  assert.equal((await get<SessionDetail>(`sessions/antigravity/${ID}`)).requests[0].model, 'gemini-3.1-pro');
  await app.indexer.saveCache();
  const updated = JSON.parse(fs.readFileSync(app.indexer.cacheFile, 'utf8'));
  assert.equal(updated.entries.find((e: any) => e.state.id === ID).state.usage.input, 27);

  // Replace the consumed prefix in place with a longer transcript and start from the persisted cache.
  const replacement = prompt + turn.replace('"input_tokens":17', '"input_tokens":97') + error +
    line({ type: 'GENERIC', status: 'DONE', created_at: time(800), parent_session_id: CHILD, agent_name: 'Transcript scout' });
  fs.writeFileSync(file, replacement);
  fs.writeFileSync(database, 'corrupted sqlite fixture');
  assert.match(readAntigravitySummaries(home).error ?? '', /database unreadable/);
  assert.equal(readAntigravitySummaries(home).rows.get(PRESENCE)?.title, 'Open "conversation"');
  fs.unlinkSync(database);
  assert.equal(readAntigravitySummaries(home).error, undefined);
  const reopened = new Indexer(world.rt, { passive: true, noProcesses: true });
  await reopened.start();
  const resumed = reopened.summaries().find(s => s.id === ID);
  assert.equal(resumed?.usage.input, 97);
  assert.equal(resumed?.requests, 1);
  assert.equal(resumed?.parentId, CHILD);
  assert.equal(resumed?.agentNickname, 'Transcript scout');
  await reopened.flush();
});

test('Antigravity reads a live WAL summary without touching its source files', t => {
  const world = buildWorld();
  const home = world.appHome;
  const file = path.join(home, 'conversation_summaries.db');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmrf(world.root); });
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(ID, 'WAL conversation');
  const bytes = () => ['', '-wal', '-shm'].map(suffix => fs.readFileSync(file + suffix));
  const before = bytes();
  assert.equal(readAntigravitySummaries(home).rows.get(ID)?.title, 'WAL conversation');
  assert.deepEqual(bytes(), before);
});

test('Antigravity presence is idle without recent activity and process failures stay unknown', () => {
  const now = Date.now();
  const old = now - 3600e3;
  assert.equal(antigravityStatus(undefined, true, old, now).status, 'idle');
  assert.equal(antigravityStatus(undefined, true, now - 100, now).status, 'live');
  assert.equal(antigravityStatus({ status: 'RUNNING', running: true }, false, old, now).status, 'ended');
  assert.equal(antigravityStatus({ status: 'IDLE', modifiedAt: now - 100 }, false, 0, now).status, 'idle');
  assert.equal(antigravityStatus({ killed: true, running: true }, true, now - 100, now).status, 'ended');
  assert.equal(antigravityProcessRunning(undefined), undefined);
  assert.equal(antigravityProcessRunning({ at: now, ok: false, procs: new Map() }), undefined);
  assert.equal(antigravityProcessRunning({ at: now, ok: true, procs: new Map([[12, { pid: 12, name: 'language_server_windows_x64.exe' }]]) }), true);
});

test('overview timestamps pending, failed and unconfigured sidecar states without forwarding credential material', { timeout: 5000 }, async t => {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer(req => { requests.push(req); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const world = buildWorld();
  const previousUrl = process.env.WISH_RELAY_ANTIGRAVITY_URL;
  process.env.WISH_RELAY_ANTIGRAVITY_URL = `http://127.0.0.1:${address.port}/wish?secret=fixture`;
  const app = createApp(world.rt, { passive: true, noProcesses: true });
  t.after(async () => {
    if (previousUrl === undefined) delete process.env.WISH_RELAY_ANTIGRAVITY_URL;
    else process.env.WISH_RELAY_ANTIGRAVITY_URL = previousUrl;
    await app.close();
    rmrf(world.root);
  });
  const port = await app.listen(0);
  const get = async <T>(route: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${route}`);
    assert.equal(response.status, 200, route);
    return await response.json() as T;
  };
  const getSidecar = async () => {
    const status = (await get<Overview>('overview')).system?.sidecar;
    assert.ok(status);
    assert.equal(typeof status.checkedAt, 'string');
    assert.equal(new Date(status.checkedAt).toISOString(), status.checkedAt);
    return status;
  };
  const getHealth = async () => (await get<Health>('health')).collectors.find(c => c.source === 'sidecar');
  const pending = await getSidecar();
  assert.equal(pending.configured, true);
  assert.equal(pending.ok, false);
  assert.equal(pending.error, undefined);
  assert.equal(pending.url, `http://127.0.0.1:${address.port}/health`);
  const pendingHealth = await getHealth();
  assert.deepEqual(pendingHealth?.notes, ['Sidecar probe pending']);
  assert.equal(pendingHealth?.lastScan, undefined);

  await delay(2000);
  const result = await getSidecar();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/health');
  assert.equal(result.error, 'sidecar_unreachable');
  assert.ok(result.checkedAt > pending.checkedAt);
  assert.equal((await getHealth())?.lastScan, result.checkedAt);

  process.env.WISH_RELAY_ANTIGRAVITY_URL = '';
  const disabled = await getSidecar();
  assert.equal(disabled.configured, false);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.url, undefined);
  assert.equal(disabled.error, undefined);
  const disabledHealth = await getHealth();
  assert.deepEqual(disabledHealth?.notes, ['Sidecar is unconfigured']);
  assert.equal(disabledHealth?.lastScan, undefined);
});
