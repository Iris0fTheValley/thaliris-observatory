#!/usr/bin/env node
// One-click launcher (used by Observatory.cmd and the desktop shortcut):
//   1. Node >= 24 check            2. npm install when node_modules is missing/stale
//   3. an Observatory is already serving the configured port -> just open the browser
//      the port is held by something else                   -> say so, exit 1
//      otherwise                                            -> start the server (scripts/start.mjs; rebuilds a
//                                                              stale web/dist) and open the browser once /api/health answers
// Env: OBSERVATORY_NO_OPEN=1 prints the open command instead of running it; OBSERVATORY_NO_INSTALL=1 skips install;
//      OBSERVATORY_HOME / OBSERVATORY_PORT as for the server.
import { DEFAULT_LOOPBACK_HOST, DEFAULT_OBSERVATORY_DIRNAME, DEFAULT_OBSERVATORY_PORT, resolveObservatoryHome } from '../shared/defaults.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';
const log = (m) => console.log(`[Observatory] ${m}`);
const fail = (m) => {
  console.error(`\n[Observatory] 错误：${m}\n`);
  process.exit(1);
};

// 1. Node version
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) fail(`需要 Node.js 24 或更高版本，当前为 ${process.version}。请从 https://nodejs.org 安装 Node.js 24+ 后重试。`);

// Port (same resolution as server/src/config.ts)
function resolvePort() {
  if (process.env.OBSERVATORY_PORT) return Number(process.env.OBSERVATORY_PORT);
  const home = resolveObservatoryHome(process.env.OBSERVATORY_HOME || undefined);
  try {
    const p = Number(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).port);
    if (p > 0) return p;
  } catch {
    /* default */
  }
  return DEFAULT_OBSERVATORY_PORT;
}
const port = resolvePort();
const url = `http://${DEFAULT_LOOPBACK_HOST}:${port}/`;

// 2. Dependencies
function needsInstall() {
  const nm = path.join(root, 'node_modules');
  if (!fs.existsSync(nm)) return 'node_modules 不存在';
  const lock = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lock)) return null;
  const stamp = path.join(nm, '.observatory-install-stamp');
  const marker = fs.existsSync(stamp) ? stamp : path.join(nm, '.package-lock.json');
  if (!fs.existsSync(marker)) return 'node_modules 缺少安装标记';
  return fs.statSync(lock).mtimeMs > fs.statSync(marker).mtimeMs ? 'package-lock.json 比 node_modules 新' : null;
}

function probeHealth(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.get({ host: DEFAULT_LOOPBACK_HOST, port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (body.length < 1 << 20) body += c;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body)?.name === 'thaliris-observatory');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(false));
  });
}

function portListening() {
  return new Promise((resolve) => {
    const s = net.connect({ host: DEFAULT_LOOPBACK_HOST, port, timeout: 1500 });
    s.on('connect', () => (s.destroy(), resolve(true)));
    s.on('timeout', () => (s.destroy(), resolve(false)));
    s.on('error', () => resolve(false));
  });
}

function openBrowser() {
  let cmd, args;
  if (win) [cmd, args] = ['rundll32', ['url.dll,FileProtocolHandler', url]];
  else if (process.platform === 'darwin') [cmd, args] = ['open', [url]];
  else [cmd, args] = ['xdg-open', [url]];
  if (process.env.OBSERVATORY_NO_OPEN) {
    log(`(OBSERVATORY_NO_OPEN) 将执行：${cmd} ${args.join(' ')}`);
    return;
  }
  log(`打开浏览器：${url}`);
  try {
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    c.on('error', () => log(`无法自动打开浏览器，请手动访问 ${url}`));
    c.unref();
  } catch {
    log(`无法自动打开浏览器，请手动访问 ${url}`);
  }
}

const reason = process.env.OBSERVATORY_NO_INSTALL ? null : needsInstall();
if (reason) {
  log(`${reason} → 运行 npm install（首次启动可能需要几分钟）…`);
  const r = spawnSync('npm install', { cwd: root, stdio: 'inherit', shell: true });
  if (r.status !== 0) fail('npm install 失败，请检查上方输出与网络连接。');
  try {
    fs.writeFileSync(path.join(root, 'node_modules', '.observatory-install-stamp'), new Date().toISOString() + '\n');
  } catch {
    /* marker is best-effort */
  }
}

// 3. Already running / port conflict / start
if (await probeHealth()) {
  log(`Observatory 已在 ${DEFAULT_LOOPBACK_HOST}:${port} 运行，不再启动第二个实例。`);
  openBrowser();
  process.exit(0);
}
if (await portListening()) {
  // Might be a busy Observatory (indexing); retry the health check before declaring a conflict.
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) ok = await probeHealth(5000);
  if (ok) {
    log(`Observatory 已在 ${DEFAULT_LOOPBACK_HOST}:${port} 运行，不再启动第二个实例。`);
    openBrowser();
    process.exit(0);
  }
  fail(`端口 ${port} 已被其他程序占用（不是 Thaliris Observatory）。请关闭占用该端口的程序，或在 ~/${DEFAULT_OBSERVATORY_DIRNAME}/config.json 中修改 port 后重试。`);
}

process.title = 'Thaliris Observatory';
log(`启动服务（端口 ${port}）。关闭本窗口将停止服务。`);
(async () => {
  const deadline = Date.now() + 5 * 60_000; // first run may build the UI and index
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (await probeHealth(2000)) return openBrowser();
  }
  log('服务在 5 分钟内没有响应 /api/health，请查看上方日志。');
})();
await import(pathToFileURL(path.join(root, 'scripts', 'start.mjs')).href);
