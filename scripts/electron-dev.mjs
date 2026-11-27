#!/usr/bin/env node
import electron from 'electron';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const app = spawn(electron, ['.', ...process.argv.slice(2)], {
  cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit', windowsHide: true,
});
app.once('error', error => { console.error(error.message); process.exitCode = 1; });
app.once('exit', code => { process.exitCode = code ?? 1; });
