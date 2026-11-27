import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const shortcut = path.join(root, 'scripts/shortcut.mjs');

test('Electron IPC disconnect runs the child shutdown handler and releases its listening port', { timeout: 10000 }, async t => {
  const child = spawn(process.execPath, ['--require', path.join(root, 'electron/child-lifecycle.cjs'), '-e', `
    const server = require('node:net').createServer();
    process.once('SIGTERM', () => server.close(() => process.exit(0)));
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
  `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [[port], exited] = [await once(child, 'message'), once(child, 'exit')];
  child.disconnect();
  assert.deepEqual(await exited, [0, null]);
  const server = net.createServer();
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('shortcut CLI rejects conflicting destinations and unknown switches before accessing Windows folders', () => {
  for (const args of [['--desktop', '--start-menu'], ['--all', '--desktop'], ['--typo']]) {
    const result = spawnSync(process.execPath, [shortcut, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--start-menu.*--desktop.*--all.*--force/);
  }
});

test('isolated Start Menu shortcut protects foreign targets and migrates its own WScript fallback', {
  skip: process.platform !== 'win32',
}, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-shortcut-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const scripts = path.join(temp, 'repo', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.copyFileSync(shortcut, path.join(scripts, 'shortcut.mjs'));
  const appdata = path.join(temp, 'profile');
  const link = path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Thaliris Observatory.lnk');
  const env = { ...process.env, APPDATA: appdata, OBS_TEST_LINK: link };
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(scripts, 'shortcut.mjs'), ...args],
    { env, encoding: 'utf8', windowsHide: true });
  const result = run('--start-menu');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WScript/);
  assert.ok(fs.existsSync(link));
  assert.match(run().stdout, /已一致/);
  const exe = path.join(temp, 'repo', 'node_modules', 'electron', 'dist', 'electron.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  assert.match(run().stdout, /已更新/);
  const change = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:OBS_TEST_LINK); $s.TargetPath=$env:ComSpec; $s.Save()"],
    { windowsHide: true, env, encoding: 'utf8' });
  assert.equal(change.status, 0, change.stderr);
  const before = fs.readFileSync(link);
  assert.equal(run().status, 3);
  assert.deepEqual(fs.readFileSync(link), before);
  assert.match(run('--force').stdout, /已更新/);
  assert.match(run().stdout, /已一致/);
});
