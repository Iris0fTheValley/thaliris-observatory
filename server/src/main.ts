import { loadRuntime } from './config.ts';
import { createApp } from './http/server.ts';

const rt = loadRuntime();
const app = createApp(rt);

try {
  const port = await app.listen();
  // The UI is served immediately; indexing proceeds progressively in the background.
  console.log(`Thaliris Observatory listening on http://127.0.0.1:${port}`);
  console.log(`data dir: ${rt.home}`);
} catch (e: any) {
  console.error(`failed to listen on 127.0.0.1:${rt.config.port}: ${e?.message ?? e}`);
  process.exit(1);
}

const t0 = Date.now();
app.indexer
  .start()
  .then(() => {
    const p = app.indexer.progress;
    console.log(`index ready: ${p.filesTotal} files, ${(p.bytesTotal / 1048576).toFixed(0)} MB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  })
  .catch((e) => console.error('indexer failed:', e));

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  app.runs.stopAll();
  await app.close().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown); // Windows Ctrl+Break / console close
