#!/usr/bin/env node
// npm start: (re)build the web UI when web/dist is missing or older than its sources (and a build script
// exists), then start the server in-process. scripts/launch.mjs (the one-click entry) imports this file.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'web', 'dist', 'index.html');

/** Newest mtime (ms) under `p` (file or directory, recursive); 0 if it does not exist. */
function newestMtime(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    newest = Math.max(newest, newestMtime(path.join(p, e.name)));
  }
  return newest;
}

/** Why the web UI needs (re)building, or null if web/dist is up to date. */
function staleReason() {
  if (!fs.existsSync(dist)) return 'web/dist missing';
  const built = fs.statSync(dist).mtimeMs;
  const sources = ['web/src', 'web/public', 'web/index.html', 'web/package.json', 'web/vite.config.ts', 'web/tsconfig.json', 'shared/api.ts'];
  for (const s of sources) {
    if (newestMtime(path.join(root, s)) > built) return `${s} is newer than web/dist`;
  }
  return null;
}

const reason = staleReason();
if (reason) {
  let hasBuild = false;
  try {
    hasBuild = !!JSON.parse(fs.readFileSync(path.join(root, 'web', 'package.json'), 'utf8')).scripts?.build;
  } catch {
    /* no web package */
  }
  if (hasBuild) {
    console.log(`${reason} → building the web UI (npm run build -w web)…`);
    const r = spawnSync(`npm run build -w web`, { cwd: root, stdio: 'inherit', shell: true });
    if (r.status !== 0) console.warn('web build failed; the server will serve ' + (fs.existsSync(dist) ? 'the previous build' : 'a placeholder page') + ' and the API.');
  } else if (!fs.existsSync(dist)) {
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
