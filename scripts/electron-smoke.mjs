#!/usr/bin/env node
// Real Electron smoke test. The renderer, API, Vite and debugging ports are isolated;
// the only workspace write is a temporary self-accepting HMR module under scripts/.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { DEFAULT_VITE_PORT, DEFAULT_OBSERVATORY_PORT } from '../shared/defaults.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-electron-smoke-'));
const ports = new Set([DEFAULT_VITE_PORT, DEFAULT_OBSERVATORY_PORT]);
async function port() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const value = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  if (ports.has(value)) return port();
  ports.add(value);
  return value;
}
async function until(check, context, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(150);
  }
  throw new Error(context);
}
async function cdp(url) {
  const ws = new WebSocket(url);
  await once(ws, 'open');
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const answer = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description || answer.exceptionDetails.text);
    return answer.result.value;
  };
  return { call, evaluate, close: () => ws.close() };
}
function descendants(pid) {
  // Capture only process IDs and image names; command lines may contain private local data.
  if (process.platform !== 'win32') return [];
  const command = `$all = Get-CimInstance Win32_Process
    function Children($parent) { foreach ($p in $all) { if ($p.ParentProcessId -eq $parent) {
      [PSCustomObject]@{pid=$p.ProcessId; name=$p.Name}; Children $p.ProcessId
    } } }; ConvertTo-Json -Compress -InputObject @(Children ${pid})`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout || '[]');
}

async function smoke(mode) {
  const hmr = mode !== 'static';
  const reuse = mode === 'reused-backend';
  const home = fs.mkdtempSync(path.join(evidence, mode + '-'));
  const fixture = path.join(home, 'empty');
  fs.mkdirSync(fixture);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ claudeHome: fixture, codexHome: fixture,
    thalirisHome: fixture, thalirisWorkspaces: [], thalirisAutoDiscover: false, loop_enabled: false }));
  const apiPort = await port(), vitePort = await port(), debug = await port();
  const url = `http://127.0.0.1:${hmr ? vitePort : apiPort}/`;
  const env = { ...process.env, OBSERVATORY_HOME: home, OBSERVATORY_PORT: String(apiPort), OBSERVATORY_VITE_PORT: String(vitePort) };
  for (const key of ['OBSERVATORY_STATIC','OBSERVATORY_TOKEN','VITE_OBSERVATORY_TOKEN','OBSERVATORY_ALLOWED_ORIGINS',
    'OBSERVATORY_SKIP_SERVER','OBSERVATORY_DEV_ORIGIN','ELECTRON_RUN_AS_NODE','DEEPSEEK_API_KEY']) delete env[key];
  if (reuse) env.OBSERVATORY_DEV_ORIGIN = `http://127.0.0.1:${vitePort}`;
  const log = fs.openSync(path.join(home, 'runtime.log'), 'w');
  let backend, electronApp, stopped, page, module;
  let backendStopped;
  const healthUrl = `http://127.0.0.1:${apiPort}/api/health`;
  const healthy = async () => {
    try { return (await (await fetch(healthUrl, { signal: AbortSignal.timeout(1000) })).json()).home === home; }
    catch { return false; }
  };
  try {
    if (reuse) {
      backend = spawn(process.execPath, ['--require', path.join(root, 'electron/child-lifecycle.cjs'), 'server/src/main.ts'],
        { cwd: root, env, stdio: ['ignore', log, log, 'ipc'], windowsHide: true });
      backendStopped = once(backend, 'exit');
      await until(healthy, 'isolated existing backend did not listen');
    }
    const args = ['.', `--remote-debugging-port=${debug}`, `--user-data-dir=${path.join(home, 'profile')}`];
    if (!hmr) args.push('--static');
    electronApp = spawn(electron, args, { cwd: root, env, stdio: ['ignore', log, log] });
    stopped = once(electronApp, 'exit');
    const target = await until(async () => {
      if (electronApp.exitCode !== null) throw new Error(`Electron exited early. See ${home}/runtime.log`);
      try {
        const pages = await (await fetch(`http://127.0.0.1:${debug}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        return pages.find(p => p.type === 'page' && p.url === url);
      } catch { return null; }
    }, `Electron did not navigate to ${url}. See ${home}/runtime.log`);
    page = await cdp(target.webSocketDebuggerUrl);
    await until(() => page.evaluate('Boolean(window.desktop?.isElectron && document.querySelector("#root")?.childElementCount)'),
      'Electron renderer did not mount');
    const renderer = await page.evaluate(`(async () => {
      const token = document.querySelector('meta[name="observatory-token"]').content;
      const headers = { 'X-Observatory-Token': token };
      const health = await (await fetch('/api/health')).json();
      const authorized = (await fetch('/api/wish/loop', { headers })).status;
      const unauthorized = (await fetch('/api/wish/loop')).status;
      const origin = (await fetch('/api/wish/loop', { method: 'POST', headers, body: '{}' })).status;
      const controller = new AbortController();
      const stream = await fetch('/api/wish/notifications', { headers, signal: controller.signal });
      const first = new TextDecoder().decode((await stream.body.getReader().read()).value);
      controller.abort();
      return { url: location.href, electron: window.desktop.isElectron, name: health.name, tokenPresent: Boolean(token),
        authorized, unauthorized, originValidationReached: origin === 400, sseType: stream.headers.get('content-type'), sseFrame: first.startsWith(': connected') };
    })()`);
    assert.equal(renderer.name, 'thaliris-observatory');
    assert.deepEqual([renderer.tokenPresent, renderer.authorized, renderer.unauthorized, renderer.originValidationReached, renderer.sseFrame],
      [true, 200, 401, true, true]);
    assert.match(renderer.sseType, /text\/event-stream/);
    const foreignOrigin = await fetch(url + 'api/health', { headers: { Origin: 'https://foreign.invalid' } });
    assert.equal(foreignOrigin.status, 403);
    let hotUpdate;
    if (hmr) {
      module = fs.mkdtempSync(path.join(root, 'scripts', '.hmr-smoke-'));
      const file = path.join(module, 'live.js');
      const source = value => `window.__hmrProbe = ${value}; if (import.meta.hot) import.meta.hot.accept();\n`;
      fs.writeFileSync(file, source(1));
      const moduleUrl = '/@fs/' + file.replaceAll('\\', '/');
      await page.evaluate(`import(${JSON.stringify(moduleUrl)}).then(() => { window.__hmrPage = 'same-renderer'; })`);
      assert.equal(await page.evaluate('window.__hmrProbe'), 1);
      fs.writeFileSync(file, source(2));
      await until(() => page.evaluate("window.__hmrProbe === 2 && window.__hmrPage === 'same-renderer'"), 'real module HMR did not arrive', 15000);
      hotUpdate = '1 -> 2, same renderer';
    } else {
      assert.equal(await page.evaluate('Array.from(document.scripts).some(s => s.src.includes("/@vite/client"))'), false);
    }
    fs.writeFileSync(path.join(home, 'electron.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    const tree = descendants(electronApp.pid);
    const listeners = process.platform === 'win32' ?
      spawnSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true }).stdout.split(/\r?\n/)
        .map(line => line.trim().split(/\s+/)).filter(row => row[3] === 'LISTENING')
        .filter(row => [apiPort, vitePort, debug].some(port => row[1] === '127.0.0.1:' + port))
        .map(row => ({ address: row[1], pid: Number(row[4]) })) : [];
    if (process.platform === 'win32') {
      const close = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        Add-Type -TypeDefinition @"
        using System;
        using System.Text;
        using System.Runtime.InteropServices;
        public class CloseObservatory {
          delegate bool Callback(IntPtr hwnd, IntPtr data);
          [DllImport("user32")] static extern bool EnumWindows(Callback cb, IntPtr data);
          [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint process);
          [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int count);
          [DllImport("user32")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
          public static bool Close(uint processId) {
            bool posted = false;
            EnumWindows(delegate(IntPtr hwnd, IntPtr ignored) {
              uint owner; GetWindowThreadProcessId(hwnd, out owner);
              if (owner != processId) return true;
              var title = new StringBuilder(512); GetWindowText(hwnd, title, title.Capacity);
              if (title.ToString() == "Thaliris Observatory") posted |= PostMessage(hwnd, 0x10, IntPtr.Zero, IntPtr.Zero);
              return true;
            }, IntPtr.Zero);
            return posted;
          }
        }
"@
        if (-not [CloseObservatory]::Close(${electronApp.pid})) { exit 1 }
      `], { windowsHide: true, encoding: 'utf8' });
      assert.equal(close.status, 0, close.stderr || 'Unable to close the Observatory window');
    } else {
      await page.call('Page.close');
    }
    page.close();
    const timer = new AbortController();
    try {
      const exit = await Promise.race([stopped, delay(15000, null, { signal: timer.signal })]);
      assert.ok(exit, 'Electron did not exit normally');
      assert.equal(exit[0], 0);
    } finally { timer.abort(); }
    for (const child of tree) assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    if (reuse) assert.equal(await healthy(), true);
    for (const n of [debug, vitePort, ...(reuse ? [] : [apiPort])]) {
      const bind = net.createServer();
      bind.listen(n, '127.0.0.1');
      await once(bind, 'listening');
      await new Promise(resolve => bind.close(resolve));
    }
    const result = { mode, apiPort, vitePort, debug, renderer, foreignOrigin: foreignOrigin.status,
      hotUpdate, tree, listeners, ownedProcessesGone: true, ownedPortsRebound: true, reusedBackendSurvived: reuse || undefined };
    fs.writeFileSync(path.join(home, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  } finally {
    page?.close();
    if (electronApp && electronApp.exitCode === null && electronApp.signalCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(electronApp.pid), '/T', '/F'], { windowsHide: true });
      else electronApp.kill();
      await stopped;
    }
    if (backend?.connected) { backend.disconnect(); await backendStopped; }
    if (module) fs.rmSync(module, { recursive: true, force: true });
    fs.closeSync(log);
  }
}
console.log('Evidence: ' + evidence);
for (const mode of ['hmr', 'static', 'reused-backend']) await smoke(mode);
