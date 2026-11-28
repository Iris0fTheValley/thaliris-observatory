import { DEFAULT_LOOPBACK_HOST } from '../../shared/defaults.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRuntime } from './config.ts';
import { createApp } from './http/server.ts';

const rt = loadRuntime();
const managed = process.env.OBSERVATORY_ELECTRON_BACKEND === '1' && process.connected === true;
const replacementChild = process.env.OBSERVATORY_RESPAWN_CHILD === '1' && process.connected === true;
delete process.env.OBSERVATORY_RESPAWN_CHILD;
// A different IPC supervisor (for example node --watch) owns its child's lifecycle.
const restartMode = managed ? 'electron-managed' : !process.send || replacementChild ? 'self-respawn' : undefined;
const makeApp = (token?: string) => createApp(rt, { token, restartMode, onRestart: restartMode ? () => shutdown(true) : undefined });
let app = makeApp();

let closing: Promise<void> | undefined;
let shutdownRequested = false;

function send(message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.connected || !process.send) return reject(new Error('Backend IPC unavailable'));
    process.send(message, error => error ? reject(error) : resolve());
  });
}

async function respawn(port: number, token: string) {
  // Wrapper scripts can build assets or watch their own parents. The replacement
  // launches the backend entry and acknowledges its bound port on a private channel.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: process.cwd(), detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, OBSERVATORY_PORT: String(port), OBSERVATORY_HOME: rt.home, OBSERVATORY_TOKEN: token,
      OBSERVATORY_RESPAWN_CHILD: '1' },
  });
  await new Promise<void>((resolve, reject) => {
    let failure: Error | undefined;
    const timer = setTimeout(() => {
      failure = new Error('Backend readiness timeout');
      child.kill();
    }, 10_000);
    const failed = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    child.once('error', failed);
    const exited = () => failed(failure ?? new Error('Replacement backend exited before readiness'));
    child.once('exit', exited);
    child.on('message', message => {
      const ready = message as { type?: string; pid?: number; port?: number } | null;
      if (failure || ready?.type !== 'observatory:backend-ready' || ready.pid !== child.pid || ready.port !== port) return;
      if (shutdownRequested) {
        failure = new Error('Backend shutdown requested');
        child.kill();
        return;
      }
      clearTimeout(timer);
      child.off('exit', exited);
      child.disconnect();
      child.unref();
      resolve();
    });
  });
}

function indexStarted(target: typeof app) {
  const t0 = Date.now();
  target.indexer.start().then(() => {
    const p = target.indexer.progress;
    if (!target.indexer.stopped) console.log(`index ready: ${p.filesTotal} files, ${(p.bytesTotal / 1048576).toFixed(0)} MB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }).catch(e => console.error('indexer failed:', e));
}

function shutdown(restart = false): Promise<void> {
  return closing ??= (async () => {
    const port = app.port();
    const token = app.token;
    try {
      await app.close();
      if (restart && !shutdownRequested) {
        if (managed) await send({ type: 'observatory:restart-backend' });
        else try {
          await respawn(port, token);
        } catch {
          if (!shutdownRequested) {
            console.error('Observatory replacement failed readiness; restoring the original listener');
            app = makeApp(token);
            await app.listen(port);
            if (shutdownRequested) await app.close();
            else {
              closing = undefined;
              indexStarted(app);
              return;
            }
          }
        }
      }
      process.exit(0);
    } catch {
      console.error(restart ? 'Observatory backend restart failed' : 'Observatory backend shutdown failed');
      process.exit(1);
    }
  })();
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.on(signal, () => { shutdownRequested = true; void shutdown(); });
}

try {
  const port = await app.listen();
  if (replacementChild) await send({ type: 'observatory:backend-ready', pid: process.pid, port });
  // The UI is served immediately; indexing proceeds progressively in the background.
  console.log(`Thaliris Observatory listening on http://${DEFAULT_LOOPBACK_HOST}:${port}`);
  console.log(`data dir: ${rt.home}`);
} catch (e: any) {
  console.error(`failed to listen on ${DEFAULT_LOOPBACK_HOST}:${rt.config.port}: ${e?.message ?? e}`);
  process.exit(1);
}

indexStarted(app);
