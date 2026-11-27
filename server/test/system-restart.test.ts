import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/http/server.ts';
import { buildWorld, rmrf } from './helpers.ts';
import type { Health, Overview } from '../../shared/api.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const backend = path.join(root, 'server', 'src', 'main.ts');
const bridge = path.join(root, 'electron', 'child-lifecycle.cjs');
const { observeBackendRestart } = createRequire(import.meta.url)('../../electron/backend-restart.cjs');
const token = 'owned-fixture-token';
const url = (port: number, route: string) => `http://127.0.0.1:${port}/api/${route}`;
const post = (port: number, body = '{"confirm":true}', headers: Record<string, string> = {}) => fetch(url(port, 'system/restart'), {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Observatory-Token': token, ...headers }, body,
});

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(50);
  }
  throw new Error('Owned fixture condition did not arrive');
}

async function getHealth(port: number, home: string) {
  try {
    const res = await fetch(url(port, 'health'), { signal: AbortSignal.timeout(300) });
    const body = await res.json() as Health;
    if (res.ok && body.name === 'thaliris-observatory' && body.home === home && typeof body.pid === 'number')
      return { ...body, pid: body.pid };
  } catch { /* Listener is coming up or shutting down. */ }
}

async function freePort() {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function fixtureEnv(home: string, port: number, managed: boolean) {
  return {
    ...process.env, OBSERVATORY_HOME: home, OBSERVATORY_PORT: String(port), OBSERVATORY_TOKEN: token,
    OBSERVATORY_ELECTRON_BACKEND: managed ? '1' : '', WISH_RELAY_ANTIGRAVITY_URL: '',
  };
}

test('restart route rejects foreign Host, Origin, wrong token and unconfirmed input, and dispatches once', async t => {
  const world = buildWorld();
  world.rt.config.wish_relay = { antigravity_url: '' };
  let dispatches = 0;
  let rejectDispatch!: () => void;
  let releaseDispatch!: () => void;
  const pending = new Promise<void>((resolve, reject) => {
    releaseDispatch = resolve;
    rejectDispatch = () => reject(new Error('private fixture failure'));
  });
  const app = createApp(world.rt, { token, passive: true, noProcesses: true,
    onRestart: () => ++dispatches === 1 ? pending : undefined });
  t.after(async () => { releaseDispatch(); await app.close(); rmrf(world.root); });
  const port = await app.listen(0);
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = http.request(url(port, 'system/restart'), {
      method: 'POST', headers: { host: 'foreign.example', 'x-observatory-token': token },
    }, res => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end('{"confirm":true}');
  });
  assert.equal(badHost, 421);
  assert.equal((await post(port, undefined, { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await post(port, undefined, { 'X-Observatory-Token': 'wrong' })).status, 401);
  assert.equal((await post(port, '{"confirm":"true"}')).status, 400);
  assert.equal((await post(port, '{')).status, 400);
  assert.equal(dispatches, 0);
  const accepted = await post(port);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { restarting: true, mode: 'self-respawn' });
  assert.equal((await post(port)).status, 409);
  assert.equal(dispatches, 1);
  rejectDispatch();
  await waitFor(async () => {
    const res = await fetch(url(port, 'overview'));
    return (await res.json() as Overview).system?.backend.canRestart === true || undefined;
  });
  assert.equal((await post(port)).status, 202);
  await waitFor(() => dispatches === 2 || undefined);
});

test('standalone restart flushes its index, closes SSE and respawns on the same isolated port', { timeout: 15000 }, async t => {
  const world = buildWorld();
  // Persist fixture roots for the real entry point and its detached successor.
  fs.writeFileSync(world.rt.configPath, JSON.stringify({ ...world.rt.config, antigravityHome: path.join(world.root, 'ag') }));
  const port = await freePort();
  const child = spawn(process.execPath, [backend], {
    cwd: world.root, env: fixtureEnv(world.appHome, port, false), stdio: 'ignore', windowsHide: true,
  });
  let replacementPid: number | undefined;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    const owner = await getHealth(port, world.appHome);
    if (owner && owner.pid === replacementPid) {
      try { process.kill(owner.pid, 'SIGTERM'); } catch { /* Already exited. */ }
      await waitFor(() => {
        try { process.kill(owner.pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; }
      });
    }
    await fs.promises.rm(world.root, { recursive: true, force: true, maxRetries: 10 });
  });
  await waitFor(async () => {
    const h = await getHealth(port, world.appHome);
    return h && h.pid === child.pid && h.indexing.phase === 'ready' ? h : undefined;
  });
  const old = await getHealth(port, world.appHome);
  assert.ok(old);
  const validConfig = fs.readFileSync(world.rt.configPath, 'utf8');
  fs.writeFileSync(world.rt.configPath, JSON.stringify({ ...JSON.parse(validConfig), antigravityHome: null }));
  const failedReplacement = await post(port);
  assert.equal(failedReplacement.status, 202);
  await failedReplacement.arrayBuffer();
  await waitFor(async () => {
    const h = await getHealth(port, world.appHome);
    return h?.pid === child.pid && h?.startedAt !== old.startedAt && h?.indexing.phase === 'ready' ? h : undefined;
  });
  fs.writeFileSync(world.rt.configPath, validConfig);
  const events = await fetch(url(port, 'events'));
  const streamEnd = events.text();
  const exited = once(child, 'exit');
  const accepted = await post(port);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { restarting: true, mode: 'self-respawn' });
  assert.deepEqual(await exited, [0, null]);
  assert.match(await streamEnd, /index_progress/);
  const fresh = await waitFor(async () => {
    const h = await getHealth(port, world.appHome);
    if (!h || h.pid === child.pid) return;
    replacementPid = h.pid;
    if (h.indexing.phase === 'ready') return h;
  });
  assert.notEqual(fresh.pid, child.pid);
  assert.ok(fs.readdirSync(path.join(world.appHome, 'cache')).some(n => /^index-v\d+\.json$/.test(n)));
  const connection = JSON.parse(fs.readFileSync(path.join(world.appHome, 'wish-connection.json'), 'utf8'));
  assert.equal(connection.token === token, true);
});

test('Electron restart coordinator uses real backend IPC, waits for replacement health and handles startup failure', { timeout: 20000 }, async t => {
  const world = buildWorld();
  fs.writeFileSync(world.rt.configPath, JSON.stringify({ ...world.rt.config, antigravityHome: path.join(world.root, 'ag') }));
  const port = await freePort();
  const live = new Set<ChildProcess>();
  let current: ChildProcess;
  let restarting = false;
  let failNext = false;
  const stages: string[] = [];
  const stop = async (child: ChildProcess) => {
    if (!live.has(child)) return;
    const done = once(child, 'exit');
    if (child.connected) child.disconnect();
    await done;
  };
  const start = () => {
    const child = spawn(process.execPath, ['--require', bridge, backend], {
      cwd: world.root, env: fixtureEnv(world.appHome, port, true), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    live.add(child);
    child.once('exit', () => live.delete(child));
    observeBackendRestart(child, {
      canRestart: (old: ChildProcess) => old === current && !restarting,
      quitting: () => false,
      begin: () => { restarting = true; stages.push('begin'); },
      stop,
      spawn: () => { stages.push('spawn'); return current = start(); },
      ready: async (next: ChildProcess) => {
        await waitFor(async () => (await getHealth(port, world.appHome))?.pid === next.pid || undefined);
        if (failNext) throw new Error('fixture readiness failed');
        stages.push('ready');
      },
      failed: () => stages.push('failed'),
      end: () => { restarting = false; stages.push('end'); },
    });
    return child;
  };
  t.after(async () => {
    await Promise.all([...live].map(stop));
    await fs.promises.rm(world.root, { recursive: true, force: true, maxRetries: 10 });
  });
  current = start();
  await waitFor(async () => (await getHealth(port, world.appHome))?.pid === current.pid || undefined);
  const original = current;
  const first = await post(port);
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { restarting: true, mode: 'electron-managed' });
  await waitFor(() => stages.length === 4 || undefined);
  assert.deepEqual(stages, ['begin', 'spawn', 'ready', 'end']);
  assert.equal(live.has(original), false);
  assert.equal((await getHealth(port, world.appHome))?.pid, current.pid);
  failNext = true;
  const second = await post(port);
  assert.equal(second.status, 202);
  await second.arrayBuffer();
  await waitFor(() => stages.length === 8 || undefined);
  assert.deepEqual(stages.slice(4), ['begin', 'spawn', 'failed', 'end']);
  assert.equal(live.size, 0);
  assert.equal(await getHealth(port, world.appHome), undefined);
});
