import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { buildWorld, IDS, rmrf } from './helpers.ts';
import type { World } from './helpers.ts';
import { createApp } from '../src/http/server.ts';
import type { App } from '../src/http/server.ts';
import type { RunInfo, RunStreamEvent } from '../../shared/api.ts';

let w: World;
let app: App;
let port: number;
let webDist: string;

/** Raw request so Host/Origin headers can be forged (fetch forbids setting Host). */
function req(method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: b, headers: res.headers }));
    });
    r.on('error', reject);
    if (body !== undefined) r.end(body);
    else r.end();
  });
}

const jsonPost = (p: string, body: unknown, extra: Record<string, string> = {}) =>
  req('POST', p, { 'content-type': 'application/json', 'x-observatory-token': app.token, ...extra }, JSON.stringify(body));

before(async () => {
  w = buildWorld();
  webDist = path.join(w.root, 'dist');
  fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><head><title>t</title></head><body>app</body></html>');
  fs.writeFileSync(path.join(webDist, 'assets', 'a.js'), 'console.log(1)');
  app = createApp(w.rt, { passive: true, noProcesses: true, webDist, token: 'test-token-123', extraOrigins: [] });
  port = await app.listen(0);
  await app.indexer.start();
});

after(async () => {
  await app.close();
  rmrf(w.root);
});

test('http: binds to 127.0.0.1 only', () => {
  const a = app.server.address();
  assert.ok(a && typeof a === 'object');
  assert.equal(a.address, '127.0.0.1');
});

test('security: mutating routes require the token header', async () => {
  const r1 = await req('POST', '/api/runs', { 'content-type': 'application/json' }, '{}');
  assert.equal(r1.status, 401);
  const r2 = await req('POST', '/api/runs', { 'content-type': 'application/json', 'x-observatory-token': 'wrong' }, '{}');
  assert.equal(r2.status, 401);
  const r3 = await req('POST', '/api/runs/xyz/stop', {});
  assert.equal(r3.status, 401);
  const r4 = await jsonPost('/api/runs', {});
  assert.equal(r4.status, 400, 'with token the request reaches validation');
});

test('security: foreign Host (DNS rebinding) and foreign Origin are refused; no CORS headers', async () => {
  const r1 = await req('GET', '/api/health', { host: 'evil.example:80' });
  assert.equal(r1.status, 421);
  const r2 = await req('GET', '/api/health', { origin: 'http://evil.example' });
  assert.equal(r2.status, 403);
  const r3 = await jsonPost('/api/runs', { harness: 'claude' }, { origin: 'http://evil.example' });
  assert.equal(r3.status, 403);
  const r4 = await req('GET', '/api/health', { origin: `http://127.0.0.1:${port}` });
  assert.equal(r4.status, 200);
  assert.equal(r4.headers['access-control-allow-origin'], undefined);
  const r5 = await req('POST', '/api/runs', { 'content-type': 'text/plain', 'x-observatory-token': app.token }, 'x');
  assert.equal(r5.status, 415, 'simple-request content types are refused');
  const r6 = await jsonPost('/api/runs', {}, { 'sec-fetch-site': 'cross-site' });
  assert.equal(r6.status, 403);
});

test('static: index.html gets the token injected; traversal refused; SPA fallback', async () => {
  const r = await req('GET', '/');
  assert.equal(r.status, 200);
  assert.match(r.body, /<meta name="observatory-token" content="test-token-123">/);
  assert.ok(r.headers['content-security-policy']);
  const spa = await req('GET', '/sessions/claude/x');
  assert.match(spa.body, /observatory-token/);
  const asset = await req('GET', '/assets/a.js');
  assert.equal(asset.status, 200);
  const trav = await req('GET', '/..%2f..%2fpackage.json');
  assert.ok(trav.status === 403 || trav.status === 404);
});

test('api: GET endpoints answer with contract shapes', async () => {
  const health = JSON.parse((await req('GET', '/api/health')).body);
  assert.equal(health.name, 'thaliris-observatory');
  assert.equal(health.indexing.phase, 'ready');
  const ov = JSON.parse((await req('GET', '/api/overview?range=3650d')).body);
  assert.equal(ov.system.backend.port, port);
  assert.ok(ov.totals.claude.requests >= 3 && ov.totals.codex.requests >= 4);
  assert.ok(Array.isArray(ov.quota) && ov.quota.some((q: any) => q.harness === 'codex' && q.label === '5h'));
  const ss = JSON.parse((await req('GET', '/api/sessions?harness=codex')).body);
  assert.ok(ss.every((s: any) => s.harness === 'codex'));
  const top = JSON.parse((await req('GET', '/api/sessions?topLevel=1')).body);
  assert.ok(top.every((s: any) => !s.parentId));
  const d = JSON.parse((await req('GET', `/api/sessions/claude/${IDS.claudeSession}?offset=0&limit=3`)).body);
  assert.equal(d.timeline.length, 3);
  assert.ok(d.timelineTotal > 3);
  assert.equal(d.timelineMatched, undefined);
  // server-side timeline filter: pages over matching events only, total stays unfiltered
  const tf = JSON.parse((await req('GET', `/api/sessions/claude/${IDS.claudeSession}?filter=tools&offset=0&limit=1`)).body);
  assert.equal(tf.timelineTotal, d.timelineTotal);
  assert.ok(tf.timelineMatched >= 2 && tf.timelineMatched < tf.timelineTotal);
  assert.equal(tf.timeline.length, 1);
  assert.ok(['tool_call', 'tool_result'].includes(tf.timeline[0].kind));
  const tf2 = JSON.parse((await req('GET', `/api/sessions/claude/${IDS.claudeSession}?filter=tools&offset=1&limit=1000`)).body);
  assert.equal(tf2.timeline.length, tf.timelineMatched - 1);
  assert.ok(tf.requests.length > 0 && tf.toolStats.length > 0);
  const lean = JSON.parse((await req('GET', `/api/sessions/claude/${IDS.claudeSession}?filter=tools&offset=0&limit=1&timelineOnly=1`)).body);
  assert.deepEqual([lean.requests, lean.toolStats, lean.children], [[], [], []]);
  assert.deepEqual(lean.timeline, tf.timeline);
  assert.equal(lean.summary.id, IDS.claudeSession);
  const sub = JSON.parse((await req('GET', `/api/sessions/claude/${IDS.claudeSession}?filter=subagents`)).body);
  assert.ok(sub.timeline.some((e: any) => e.tool?.childSessionId === IDS.claudeAgent));
  const ctx = JSON.parse((await req('GET', `/api/sessions/codex/${IDS.codexParent}/context`)).body);
  assert.equal(ctx.length, 2);
  for (const g of ['hour', 'day', 'model', 'harness', 'project', 'session']) {
    const u = JSON.parse((await req('GET', `/api/usage?range=3650d&groupBy=${g}`)).body);
    assert.ok(u.length > 0, g);
  }
  const quota = JSON.parse((await req('GET', '/api/quota?range=3650d')).body);
  assert.ok(quota.history.length > 0);
  const flow = JSON.parse((await req('GET', '/api/flow?range=3650d')).body);
  assert.ok(flow.nodes.some((n: any) => n.kind === 'thaliris_task'));
  const tools = JSON.parse((await req('GET', '/api/tools?range=3650d')).body);
  assert.ok(tools.stats.some((s: any) => s.name === 'Bash'));
  const tasks = JSON.parse((await req('GET', '/api/thaliris/tasks')).body);
  assert.equal(tasks.length, 2);
  assert.equal((await req('GET', `/api/thaliris/tasks/${IDS.taskClaude}`)).status, 200);
  assert.equal((await req('GET', '/api/thaliris/tasks/nope')).status, 404);
  assert.equal((await req('GET', '/api/sessions/claude/nope')).status, 404);
});

test('api: run options mirror validation (safe defaults; dangerous modes listed but not allowed by default)', async () => {
  const o = JSON.parse((await req('GET', '/api/runs/options')).body);
  assert.equal(o.allowDangerousRunModes, false);
  assert.equal(o.harnesses.claude.defaultMode, 'default');
  assert.equal(o.harnesses.codex.defaultMode, 'read-only');
  assert.ok(o.harnesses.claude.dangerousModes.includes('bypassPermissions'));
  assert.ok(!o.harnesses.claude.modes.includes('bypassPermissions'));
  assert.ok(!o.harnesses.codex.modes.includes('danger-full-access'));
  for (const h of ['claude', 'codex'] as const) assert.ok(o.harnesses[h].modes.includes(o.harnesses[h].defaultMode));
  // a dangerous mode the options do not offer is refused by validation (no process is spawned)
  const bad = await jsonPost('/api/runs', { harness: 'codex', cwd: w.root, prompt: 'x', mode: 'danger-full-access' });
  assert.equal(bad.status, 400);
});

// ------------------------------------------------------------ headless runs with a fake CLI

async function waitRun(id: string, pred: (r: RunInfo) => boolean, ms = 15000): Promise<RunInfo> {
  const t0 = Date.now();
  for (;;) {
    const r = JSON.parse((await req('GET', `/api/runs/${id}`)).body) as RunInfo;
    if (pred(r)) return r;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for run ${id}: ${JSON.stringify(r)}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

function readSse(p: string, until: (evs: any[]) => boolean, ms = 15000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const evs: any[] = [];
    const r = http.get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split('\n').find((l) => l.startsWith('data: '));
          if (data) evs.push(JSON.parse(data.slice(6)));
        }
        if (until(evs)) {
          r.destroy();
          resolve(evs);
        }
      });
    });
    r.on('error', () => undefined);
    setTimeout(() => {
      r.destroy();
      reject(new Error('sse timeout ' + JSON.stringify(evs.map((e) => e.kind ?? e.type))));
    }, ms).unref();
  });
}

test('runs: claude stream-json is parsed into RunInfo + events; safe default mode; logs persisted', async () => {
  const r = await jsonPost('/api/runs', { harness: 'claude', cwd: w.root, prompt: 'hello there' });
  assert.equal(r.status, 201, r.body);
  const info = JSON.parse(r.body) as RunInfo;
  assert.equal(info.mode, 'default');
  const done = await waitRun(info.id, (x) => x.status === 'exited');
  assert.equal(done.exitCode, 0);
  assert.equal(done.sessionId, '11111111-2222-4333-8444-555555555555');
  assert.equal(done.costUsd?.provenance, 'native');
  assert.equal(done.costUsd?.value, 0.0123);
  assert.equal(done.usage?.total, 142);
  assert.equal(done.lastText, 'echo: hello there');
  const evs = await readSse(`/api/runs/${info.id}/events`, (e) => e.some((x: RunStreamEvent) => x.kind === 'result'));
  const kinds = evs.map((e: RunStreamEvent) => e.kind);
  for (const k of ['status', 'init', 'tool_call', 'tool_result', 'assistant', 'result']) assert.ok(kinds.includes(k as any), k);
  const argvEv = evs.find((e: RunStreamEvent) => (e.raw as any)?.type === 'debug_argv');
  const argv: string[] = (argvEv.raw as any).argv;
  assert.deepEqual(argv.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
  assert.ok(!argv.includes('--permission-mode'), 'default mode passes no permission flag');
  assert.ok(!argv.includes('bypassPermissions'));
  const dir = path.join(w.appHome, 'runs', info.id);
  assert.ok(fs.existsSync(path.join(dir, 'run.json')) && fs.existsSync(path.join(dir, 'events.jsonl')));
});

test('runs: codex exec --json defaults to the read-only sandbox and parses usage', async () => {
  const r = await jsonPost('/api/runs', { harness: 'codex', cwd: w.root, prompt: 'list files', model: 'gpt-6-luna' });
  assert.equal(r.status, 201, r.body);
  const info = JSON.parse(r.body) as RunInfo;
  assert.equal(info.mode, 'read-only');
  const done = await waitRun(info.id, (x) => x.status === 'exited');
  assert.equal(done.sessionId, '00000000-0000-7000-8000-00000000c0de');
  assert.equal(done.usage?.total, 1250);
  assert.equal(done.usage?.cacheRead, 1000);
  assert.equal(done.costUsd?.provenance, 'unknown');
  assert.equal(done.costUsd?.value, null);
  const evs = await readSse(`/api/runs/${info.id}/events`, (e) => e.some((x: RunStreamEvent) => x.kind === 'result'));
  const argv: string[] = (evs.find((e: RunStreamEvent) => (e.raw as any)?.type === 'debug_argv').raw as any).argv;
  const i = argv.indexOf('--sandbox');
  assert.equal(argv[i + 1], 'read-only');
  assert.equal(argv[argv.length - 1], '-', 'prompt via stdin');
  assert.ok(argv.includes('--json'));
  assert.ok(argv.includes('--skip-git-repo-check'), 'real codex refuses non-git cwd without it');
});

test('runs: dangerous modes and bad input are refused', async () => {
  assert.equal((await jsonPost('/api/runs', { harness: 'claude', cwd: w.root, prompt: 'x', mode: 'bypassPermissions' })).status, 400);
  assert.equal((await jsonPost('/api/runs', { harness: 'codex', cwd: w.root, prompt: 'x', mode: 'danger-full-access' })).status, 400);
  assert.equal((await jsonPost('/api/runs', { harness: 'claude', cwd: 'relative/dir', prompt: 'x' })).status, 400);
  assert.equal((await jsonPost('/api/runs', { harness: 'claude', cwd: path.join(w.root, 'missing'), prompt: 'x' })).status, 400);
  assert.equal((await jsonPost('/api/runs', { harness: 'claude', cwd: w.root, prompt: '   ' })).status, 400);
  assert.equal((await jsonPost('/api/runs', { harness: 'claude', cwd: w.root, prompt: 'x', model: 'a b; rm -rf' })).status, 400);
  assert.equal((await jsonPost('/api/runs', { harness: 'gemini', cwd: w.root, prompt: 'x' })).status, 400);
  const plan = await jsonPost('/api/runs', { harness: 'claude', cwd: w.root, prompt: 'x', mode: 'plan' });
  assert.equal(plan.status, 201, 'explicitly chosen allowed mode is accepted');
  await waitRun(JSON.parse(plan.body).id, (x) => x.status === 'exited');
});

test('runs: stop kills the process tree', async () => {
  const r = await jsonPost('/api/runs', { harness: 'claude', cwd: w.root, prompt: 'please SLEEP' });
  const info = JSON.parse(r.body) as RunInfo;
  const evs = await readSse(`/api/runs/${info.id}/events`, (e) => e.some((x: RunStreamEvent) => (x.raw as any)?.type === 'debug_grandchild'));
  const gpid = (evs.find((e: RunStreamEvent) => (e.raw as any)?.type === 'debug_grandchild').raw as any).pid as number;
  const stop = await req('POST', `/api/runs/${info.id}/stop`, { 'x-observatory-token': app.token });
  assert.equal(stop.status, 200);
  const done = await waitRun(info.id, (x) => x.status === 'stopped');
  assert.equal(done.status, 'stopped');
  // grandchild must be gone too
  const t0 = Date.now();
  let alive = true;
  while (Date.now() - t0 < 5000) {
    try {
      process.kill(gpid, 0);
    } catch {
      alive = false;
      break;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(alive, false, 'grandchild process killed with the tree');
  const list = JSON.parse((await req('GET', '/api/runs')).body) as RunInfo[];
  assert.ok(list.some((x) => x.id === info.id));
});
