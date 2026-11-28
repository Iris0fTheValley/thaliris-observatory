#!/usr/bin/env node
// Hot-reload developer launcher: starts scripts/dev.mjs without building web/dist,
// waits for Vite HMR, then opens the development origin.
import { DEFAULT_LOOPBACK_HOST, DEFAULT_VITE_ORIGIN } from '../shared/defaults.mjs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vitePort = process.env.OBSERVATORY_VITE_PORT;
const origin = process.env.OBSERVATORY_DEV_ORIGIN ?? (vitePort ? `http://${DEFAULT_LOOPBACK_HOST}:${vitePort}` : DEFAULT_VITE_ORIGIN);
const healthUrl = new URL(origin);
const child = spawn(process.execPath, [path.join(root, 'scripts', 'dev.mjs')], {
  cwd: root,
  env: { ...process.env, OBSERVATORY_DEV_ORIGIN: origin },
  stdio: 'inherit',
  windowsHide: false,
});

function probe() {
  return new Promise((resolve) => {
    const req = http.get({ hostname: healthUrl.hostname, port: Number(healthUrl.port || 80), path: '/', timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => req.destroy());
  });
}

const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  if (await probe()) {
    const opener = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', origin]] : process.platform === 'darwin' ? ['open', [origin]] : ['xdg-open', [origin]];
    if (!process.env.OBSERVATORY_NO_OPEN) spawn(opener[0], opener[1], { detached: true, stdio: 'ignore' }).unref();
    else console.log(`[Observatory] (OBSERVATORY_NO_OPEN) ${origin}`);
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}

const stop = () => child.kill();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
