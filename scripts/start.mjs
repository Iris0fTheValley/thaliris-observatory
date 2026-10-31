#!/usr/bin/env node
// npm start: build the web UI if web/dist is missing (and a build script exists), then start the server.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// Run the server in this process (no child to orphan): killing the launcher kills the server. main.ts handles
// SIGINT/SIGTERM/SIGBREAK with a graceful shutdown. As a backstop for the case where the parent (npm) is killed
// without signalling us (common on Windows, where there are no real signals), exit when the parent disappears.
const parent = process.ppid;
if (parent > 1) {
  const watch = setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (e) {
      if (e?.code === 'ESRCH') process.emit('SIGTERM'); // graceful shutdown handler in main.ts
    }
  }, 1000);
  watch.unref();
}
await import(pathToFileURL(path.join(root, 'server', 'src', 'main.ts')).href);
