#!/usr/bin/env node
// npm run dev: API server + the web dev server (if web/ defines a "dev" script).
// The Vite dev origin is allowed explicitly and a fixed per-run token is shared with the dev server via env
// (OBSERVATORY_TOKEN / VITE_OBSERVATORY_TOKEN), because the dev server serves its own index.html.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const token = process.env.OBSERVATORY_TOKEN ?? crypto.randomBytes(24).toString('hex');
const devOrigin = process.env.OBSERVATORY_DEV_ORIGIN ?? 'http://localhost:5173';
const env = {
  ...process.env,
  OBSERVATORY_TOKEN: token,
  VITE_OBSERVATORY_TOKEN: token,
  OBSERVATORY_ALLOWED_ORIGINS: [process.env.OBSERVATORY_ALLOWED_ORIGINS, devOrigin, devOrigin.replace('localhost', '127.0.0.1')].filter(Boolean).join(','),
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
