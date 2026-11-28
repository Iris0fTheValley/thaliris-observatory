const { app, BrowserWindow, clipboard, dialog, Notification } = require('electron');
const { spawn } = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

const { DEFAULT_LOOPBACK_HOST, DEFAULT_OBSERVATORY_PORT, DEFAULT_VITE_PORT, resolveObservatoryHome } = require('../shared/defaults.mjs');

const home = resolveObservatoryHome(process.env.OBSERVATORY_HOME || undefined);
const children = new Set();
let notificationRequest;
let notificationRetry;
let shuttingDown;
let restartingBackend = false;
let backend;
const shownPendingNotices = new Set();
let configuredPort;
try { configuredPort = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).port; } catch { /* first run */ }
const port = Number(process.env.OBSERVATORY_PORT || configuredPort || DEFAULT_OBSERVATORY_PORT);
const url = `http://${DEFAULT_LOOPBACK_HOST}:${port}/`;

function devOrigin() {
  const explicit = process.env.OBSERVATORY_DEV_ORIGIN;
  const dev = new URL(explicit || `http://${DEFAULT_LOOPBACK_HOST}:${process.env.OBSERVATORY_VITE_PORT || DEFAULT_VITE_PORT}`);
  if (dev.protocol !== 'http:' || ![DEFAULT_LOOPBACK_HOST, 'localhost'].includes(dev.hostname) ||
      dev.username || dev.password || dev.pathname !== '/' || dev.search || dev.hash || dev.port === '0' ||
      Number(dev.port || 80) === port) throw new Error('Vite 地址必须为使用独立端口的本地 HTTP 地址。');
  return dev;
}

async function healthy(expectedPid) {
  try {
    const response = await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(2000), redirect: 'error' });
    const body = await response.json();
    return response.ok && body.name === 'thaliris-observatory' && path.resolve(body.home) === home &&
      (expectedPid === undefined || body.pid === expectedPid);
  } catch { return false; }
}

function startChild(label, args, cwd, env) {
  const bridge = path.join(__dirname, 'child-lifecycle.cjs');
  const child = spawn(process.execPath, ['--require', bridge, ...args], {
    cwd, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
  });
  children.add(child);
  const finish = error => {
    children.delete(child);
    child.failure = error;
    if (child.ready && !app.isQuitting && !(child === backend && restartingBackend)) fail(error);
  };
  child.once('error', finish);
  // Electron's embedded Node can report exit without a subsequent close event
  // after disconnecting IPC. Exit confirms that the OS has released the PID.
  child.once('exit', (code, signal) => finish(new Error(`${label} 已退出（${signal || code}）。`)));
  return child;
}

async function waitUntil(probe, child, label) {
  const deadline = Date.now() + 45000;
  while (!app.isQuitting) {
    if (child?.failure) throw child.failure;
    if (await probe()) {
      if (child?.failure || child && !children.has(child)) throw child.failure || new Error(`${label} 已退出。`);
      if (app.isQuitting) throw new Error('启动已取消。');
      if (child) child.ready = true;
      return;
    }
    if (Date.now() >= deadline) throw new Error(`${label} 启动超时。`);
    await delay(180);
  }
  throw new Error('启动已取消。');
}

async function stopChild(child) {
  if (!children.has(child)) return;
  const closed = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  if (child.connected) child.disconnect(); // The child translates IPC close into its graceful SIGTERM handler.
  const timeout = new AbortController();
  try {
    await Promise.race([closed, delay(4000, undefined, { signal: timeout.signal })]);
  } finally { timeout.abort(); }
  if (!children.has(child)) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    await new Promise(resolve => { killer.once('error', resolve); killer.once('close', resolve); });
  }
  if (children.has(child)) child.kill('SIGKILL');
  await closed;
}

function watchWishNotifications() {
  if (app.isQuitting || restartingBackend) return;
  const retry = () => {
    if (!app.isQuitting && !restartingBackend && !notificationRetry) notificationRetry = setTimeout(() => {
      notificationRetry = undefined;
      watchWishNotifications();
    }, 2000);
  };
  let token;
  try {
    const connection = JSON.parse(fs.readFileSync(path.join(home, 'wish-connection.json'), 'utf8'));
    if (new URL(connection.url).origin !== new URL(url).origin || typeof connection.token !== 'string') return retry();
    token = connection.token;
  } catch { return retry(); }
  const headers = { 'X-Observatory-Token': token };
  const acknowledge = (event) => {
    if (event.desktop_ack_required !== true) return;
    void fetch(new URL('/api/wish/notifications/ack', url), {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ event_id: event.event_id }), signal: AbortSignal.timeout(3000),
    }).then((response) => {
      void response.body?.cancel().catch(() => {});
      if (response.ok || response.status === 404) shownPendingNotices.delete(event.event_id);
    }).catch(() => {});
  };
  notificationRequest = http.get(new URL('/api/wish/notifications', url), { headers }, (response) => {
    if (response.statusCode !== 200) { response.resume(); retry(); return; }
    response.setEncoding('utf8');
    let buffer = '';
    response.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (!frame.startsWith('data: ')) continue;
        let event;
        try { event = JSON.parse(frame.slice(6)); } catch { continue; }
        if (!/^[a-f0-9-]{36}$/.test(event.event_id) || !Notification.isSupported()) continue;
        if (shownPendingNotices.has(event.event_id)) { acknowledge(event); continue; }
        const titles = { WAKE_WISH: 'Wish 需要确认', audit_pass: 'Wish 审查通过', circuit_open: 'Wish 自动动作已停止',
          waiting_input: 'Codex 等待输入', waiting_approval: 'Codex 等待批准', desktop_trust: 'Codex Desktop 等待确认工作区',
          authentication: 'Codex 需要登录', loop_error: 'Wish 需检查续接包', stale_audit: 'Wish 审查依据已变化' };
        if (!Object.hasOwn(titles, event.type)) continue;
        const notice = new Notification({ title: titles[event.type], body: '点击将续接包复制到剪贴板。' });
        notice.once('click', async () => {
          try {
            const result = await fetch(new URL(`/api/wish/wakes/${event.event_id}`, url), { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
            if (result.ok) clipboard.writeText(JSON.stringify((await result.json()).packet, null, 2));
          } catch { /* Event remains available from the local HTTP endpoint. */ }
        });
        try { notice.show(); } catch { continue; }
        if (event.desktop_ack_required === true) shownPendingNotices.add(event.event_id);
        acknowledge(event);
      }
      if (buffer.length > 8192) notificationRequest?.destroy();
    });
    response.once('close', retry);
  });
  notificationRequest.once('error', retry);
}

function stopWishNotifications() {
  clearTimeout(notificationRetry);
  notificationRetry = undefined;
  notificationRequest?.destroy();
  notificationRequest = undefined;
}

function fail(error) {
  if (app.isQuitting) return;
  console.error(error.message);
  dialog.showErrorBox('Thaliris Observatory', error.message);
  app.quit();
}

async function createWindow() {
  const { observeBackendRestart } = require('./backend-restart.cjs');
  const root = path.resolve(__dirname, '..');
  const staticMode = process.env.OBSERVATORY_STATIC === '1' || process.argv.includes('--static');
  const dev = staticMode ? null : devOrigin();
  const env = {
    OBSERVATORY_PORT: String(port), OBSERVATORY_HOME: home, OBSERVATORY_NO_OPEN: '1',
    OBSERVATORY_UI_MODE: dev ? 'vite-hmr' : 'static-dist', OBSERVATORY_DEV_ORIGIN: dev?.origin || '',
    OBSERVATORY_ALLOWED_ORIGINS: [process.env.OBSERVATORY_ALLOWED_ORIGINS, dev?.origin].filter(Boolean).join(','),
  };
  const backendEnv = { ...env, OBSERVATORY_ELECTRON_BACKEND: '1',
    OBSERVATORY_TOKEN: process.env.OBSERVATORY_TOKEN || randomBytes(24).toString('hex') };
  const spawnBackend = () => {
    const child = startChild('Observatory 后端', [path.join(root, 'server', 'src', 'main.ts')], root, backendEnv);
    observeBackendRestart(child, {
      canRestart: old => old === backend && old.ready && !restartingBackend && !app.isQuitting,
      quitting: () => app.isQuitting,
      begin: () => {
        restartingBackend = true;
        stopWishNotifications();
      },
      stop: stopChild,
      spawn: () => backend = spawnBackend(),
      ready: next => waitUntil(() => healthy(next.pid), next, 'Observatory 后端'),
      failed: error => {
        console.error(error.message);
        dialog.showErrorBox('Thaliris Observatory', error.message);
      },
      end: () => {
        restartingBackend = false;
        watchWishNotifications();
      },
    });
    return child;
  };
  const reuse = await healthy();
  if (app.isQuitting) return;
  if (!reuse) {
    backend = process.env.OBSERVATORY_SKIP_SERVER === '1' ? null : spawnBackend();
    await waitUntil(() => healthy(backend?.pid), backend, 'Observatory 后端');
  }
  if (app.isQuitting) return;
  if (dev) {
    const instance = randomUUID();
    const vite = startChild('Vite', [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--host', dev.hostname, '--port', dev.port || '80', '--strictPort'], path.join(root, 'web'),
      { ...env, OBSERVATORY_VITE_INSTANCE: instance, OBSERVATORY_PROXY_REUSED_BACKEND: reuse ? '1' : '0' });
    await waitUntil(async () => {
      try {
        const res = await fetch(dev, { redirect: 'error', signal: AbortSignal.timeout(1500) });
        await res.body?.cancel();
        return res.ok && res.headers.get('x-observatory-vite') === instance;
      } catch { return false; }
    }, vite, 'Vite');
  }
  if (app.isQuitting) return;
  watchWishNotifications();
  const win = new BrowserWindow({ width: 1440, height: 920, minWidth: 1100, minHeight: 700, backgroundColor: '#0f1115',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await win.loadURL(dev?.href || url);
}

app.whenReady().then(() => createWindow().catch(fail));
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  app.isQuitting = true;
  stopWishNotifications();
  if (!children.size || shuttingDown === 'done') return;
  event.preventDefault();
  if (shuttingDown) return;
  shuttingDown = 'pending';
  Promise.all([...children].map(stopChild)).finally(() => {
    shuttingDown = 'done';
    app.quit();
  });
});
