#!/usr/bin/env node
// npm run dev: API server + the web dev server (if web/ defines a "dev" script).
// The Vite dev origin is allowed explicitly and a fixed per-run token is shared with the dev server via env
// (OBSERVATORY_TOKEN / VITE_OBSERVATORY_TOKEN), because the dev server serves its own index.html.
import { DEFAULT_LOOPBACK_HOST, DEFAULT_VITE_ORIGIN } from '../shared/defaults.mjs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const token = process.env.OBSERVATORY_TOKEN ?? crypto.randomBytes(24).toString('hex');
const vitePort = process.env.OBSERVATORY_VITE_PORT;
const explicitOrigin = process.env.OBSERVATORY_DEV_ORIGIN;
const devOrigin = explicitOrigin ?? (vitePort ? `http://${DEFAULT_LOOPBACK_HOST}:${vitePort}` : DEFAULT_VITE_ORIGIN);
const viteUrl = new URL(devOrigin);
const alternateOrigin = new URL(viteUrl);
if (viteUrl.hostname === DEFAULT_LOOPBACK_HOST) alternateOrigin.hostname = 'localhost';
else if (viteUrl.hostname === 'localhost') alternateOrigin.hostname = DEFAULT_LOOPBACK_HOST;
const allowedOrigins = new Set([process.env.OBSERVATORY_ALLOWED_ORIGINS, viteUrl.origin, alternateOrigin.origin].filter(Boolean));
const env = {
  ...process.env,
  OBSERVATORY_TOKEN: token,
  OBSERVATORY_DEV_ORIGIN: devOrigin,
  VITE_OBSERVATORY_TOKEN: token,
  OBSERVATORY_ALLOWED_ORIGINS: [...allowedOrigins].join(','),
};
const procs = [spawn(process.execPath, ['--watch', path.join(root, 'server', 'src', 'main.ts')], { cwd: root, stdio: 'inherit', env })];
let hasDev = false;
try {
  hasDev = !!JSON.parse(fs.readFileSync(path.join(root, 'web', 'package.json'), 'utf8')).scripts?.dev;
} catch {
  /* none */
}
if (hasDev) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  procs.push(spawn(npm, ['run', 'dev', '-w', 'web'], { cwd: root, stdio: 'inherit', env, shell: process.platform === 'win32' }));
}
const stop = () => {
  for (const p of procs) p.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
