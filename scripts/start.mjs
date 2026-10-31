#!/usr/bin/env node
// npm start: build the web UI if web/dist is missing (and a build script exists), then start the server.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'web', 'dist', 'index.html');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

if (!fs.existsSync(dist)) {
  let hasBuild = false;
  try {
    hasBuild = !!JSON.parse(fs.readFileSync(path.join(root, 'web', 'package.json'), 'utf8')).scripts?.build;
  } catch {
    /* no web package */
  }
  if (hasBuild) {
    console.log('web/dist missing → building the web UI (npm run build -w web)…');
    const r = spawnSync(npm, ['run', 'build', '-w', 'web'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) console.warn('web build failed; the server will serve a placeholder page and the API.');
  } else {
    console.log('web UI not built yet; serving the API and a placeholder page.');
  }
}

const child = spawn(process.execPath, [path.join(root, 'server', 'src', 'main.ts')], { cwd: root, stdio: 'inherit' });
const forward = (sig) => () => child.kill(sig);
process.on('SIGINT', forward('SIGINT'));
process.on('SIGTERM', forward('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 0));
