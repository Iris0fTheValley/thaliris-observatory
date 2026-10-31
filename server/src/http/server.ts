import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Harness, Health, RunStreamEvent, ServerEvent } from '../../../shared/api.ts';
import type { Runtime } from '../config.ts';
import { Indexer } from '../index/indexer.ts';
import type { IndexerOptions } from '../index/indexer.ts';
import * as Q from '../index/queries.ts';
import { RunManager, RunValidationError } from '../runs/launcher.ts';
import { priceTableInfo } from '../model/pricing.ts';
import { checkRequest, newToken } from './security.ts';
import type { SecurityOptions } from './security.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const VERSION = '0.1.0';

export interface AppOptions extends IndexerOptions {
  token?: string;
  webDist?: string;
  extraOrigins?: string[];
}

export interface App {
  server: http.Server;
  indexer: Indexer;
  runs: RunManager;
  token: string;
  port: () => number;
  listen: (port?: number) => Promise<number>;
  close: () => Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

function baseHeaders(res: ServerResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function json(res: ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}

function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > limit) {
        reject(new RunValidationError('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!n) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new RunValidationError('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sseOpen(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  const hb = setInterval(() => res.write(': ping\n\n'), 20_000);
  hb.unref();
  res.on('close', () => clearInterval(hb));
}

function sseSend(res: ServerResponse, data: unknown, id?: number) {
  res.write(`${id !== undefined ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
}

const PLACEHOLDER = `<!doctype html><html><head><meta charset="utf-8"><title>Thaliris Observatory</title></head>
<body style="font-family:system-ui;margin:2rem;background:#fff;color:#111"><h1>Thaliris Observatory</h1>
<p>The web UI has not been built yet (<code>web/dist</code> missing). The API is available under <code>/api</code>, e.g. <a href="/api/health">/api/health</a>.</p></body></html>`;

export function createApp(rt: Runtime, opts: AppOptions = {}): App {
  const token = opts.token ?? process.env.OBSERVATORY_TOKEN ?? newToken();
  const indexer = new Indexer(rt, opts);
  const runs = new RunManager(rt);
  const webDist = opts.webDist ?? path.resolve(here, '..', '..', '..', 'web', 'dist');
  const startedAt = new Date().toISOString();
  let boundPort = rt.config.port;
  const sec: SecurityOptions = {
    token,
    port: () => boundPort,
    extraOrigins: (opts.extraOrigins ?? (process.env.OBSERVATORY_ALLOWED_ORIGINS ?? '').split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean),
  };

  // ---------- global SSE fan-out
  const clients = new Set<ServerResponse>();
  const broadcast = (ev: ServerEvent) => {
    for (const c of clients) sseSend(c, ev);
  };
  const pendingSessions = new Map<string, ServerEvent>();
  let flushTimer: NodeJS.Timeout | undefined;
  const queue = (ev: ServerEvent) => {
    const key = ev.type === 'session_updated' ? `s:${ev.harness}:${ev.id}` : ev.type === 'thaliris_task' ? `t:${ev.id}` : ev.type;
    pendingSessions.set(key, ev);
    if (!flushTimer)
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        const evs = [...pendingSessions.values()];
        pendingSessions.clear();
        for (const e of evs) {
          if (e.type === 'session_updated') {
            const s = indexer.findEntry(e.harness, e.id);
            if (s) {
              // (added) parent + task let the UI refetch only the list queries this session can affect
              const sum = indexer.summarize(s, indexer.thaliris);
              e.status = sum.status;
              if (sum.parentId) e.parentId = sum.parentId;
              if (sum.thalirisTaskId) e.thalirisTaskId = sum.thalirisTaskId;
            }
          }
          broadcast(e);
        }
      }, 500);
  };
  indexer.on('session_updated', (e: { harness: Harness; id: string }) => queue({ type: 'session_updated', harness: e.harness, id: e.id }));
  indexer.on('quota', () => queue({ type: 'quota' }));
  indexer.on('thaliris_task', (e: { id: string }) => queue({ type: 'thaliris_task', id: e.id }));
  indexer.on('progress', (p) => broadcast({ type: 'index_progress', progress: p }));
  runs.on('run', (r) => broadcast({ type: 'run', run: r }));
  // Claude statusline capture file changes → quota event
  let capMtime = 0;
  const capTimer = setInterval(() => {
    try {
      const m = fs.statSync(path.join(rt.home, 'quota', 'claude-statusline.jsonl')).mtimeMs;
      if (m !== capMtime) {
        if (capMtime) queue({ type: 'quota' });
        capMtime = m;
      }
    } catch {
      /* not installed */
    }
  }, 5000);
  capTimer.unref();

  // ---------- static
  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
    const indexFile = path.join(webDist, 'index.html');
    const sendIndex = () => {
      let html: string;
      try {
        html = fs.readFileSync(indexFile, 'utf8');
      } catch {
        html = PLACEHOLDER;
      }
      const meta = `<meta name="observatory-token" content="${token}">`;
      html = html.includes('</head>') ? html.replace('</head>', `${meta}</head>`) : meta + html;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(req.method === 'HEAD' ? undefined : html);
    };
    if (pathname === '/' || pathname === '/index.html') return sendIndex();
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return json(res, 400, { error: 'bad path' });
    }
    const file = path.resolve(webDist, '.' + rel);
    if (!file.startsWith(path.resolve(webDist) + path.sep)) return json(res, 403, { error: 'forbidden' });
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        if (path.extname(rel)) return json(res, 404, { error: 'not found' });
        return sendIndex(); // SPA fallback
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'Content-Length': st.size,
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  // ---------- API
  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const p = url.pathname;
    const q = url.searchParams;
    const m = req.method;
    let mm: RegExpExecArray | null;

    if (m === 'GET' && p === '/api/health') {
      const body: Health = {
        name: 'thaliris-observatory',
        version: VERSION,
        node: process.version,
        startedAt,
        indexing: indexer.progress,
        collectors: [
          ...indexer.collectorStatus(),
          {
            source: 'quota',
            ok: true,
            filesIndexed: fs.existsSync(path.join(rt.home, 'quota', 'claude-statusline.jsonl')) ? 1 : 0,
            errors: 0,
            notes: [`price table: ${priceTableInfo().models} models, fetched ${priceTableInfo().fetchedAt} from ${priceTableInfo().source}`],
          },
        ],
        home: rt.home,
      };
      return json(res, 200, body);
    }
    if (m === 'GET' && p === '/api/overview') return json(res, 200, Q.overview(indexer, q.get('range') ?? '24h', runs.list().slice(0, 20)));
    if (m === 'GET' && p === '/api/sessions') return json(res, 200, Q.listSessions(indexer, q));
    if (m === 'GET' && p === '/api/counts') return json(res, 200, Q.navCounts(indexer, runs.list()));
    if (m === 'GET' && p === '/api/sessions/tree') return json(res, 200, Q.sessionTree(indexer, q));
    if (m === 'GET' && p === '/api/sessions/facets') return json(res, 200, Q.sessionFacets(indexer));
    if (m === 'GET' && (mm = /^\/api\/sessions\/(claude|codex)\/([^/]+)\/context$/.exec(p))) {
      const r = await Q.sessionContext(indexer, mm[1] as Harness, decodeURIComponent(mm[2]));
      return r ? json(res, 200, r) : json(res, 404, { error: 'session not found' });
    }
    if (m === 'GET' && (mm = /^\/api\/sessions\/(claude|codex)\/([^/]+)$/.exec(p))) {
      const r = await Q.sessionDetail(indexer, mm[1] as Harness, decodeURIComponent(mm[2]), q);
      return r ? json(res, 200, r) : json(res, 404, { error: 'session not found' });
    }
    if (m === 'GET' && p === '/api/usage') return json(res, 200, Q.usage(indexer, q.get('range') ?? '7d', q.get('groupBy') ?? 'day', q.get('harness')));
    if (m === 'GET' && p === '/api/quota') return json(res, 200, Q.quota(indexer, q.get('range') ?? '7d'));
    if (m === 'GET' && p === '/api/flow') return json(res, 200, Q.flow(indexer, q.get('range') ?? '24h', q.get('session')));
    if (m === 'GET' && p === '/api/tools') return json(res, 200, Q.tools(indexer, q.get('range') ?? '7d', q.get('harness')));
    if (m === 'GET' && p === '/api/thaliris/tasks') return json(res, 200, Q.thalirisSummaries(indexer));
    if (m === 'GET' && (mm = /^\/api\/thaliris\/tasks\/([^/]+)$/.exec(p))) {
      const r = Q.thalirisTask(indexer, decodeURIComponent(mm[1]));
      return r ? json(res, 200, r) : json(res, 404, { error: 'task not found' });
    }
    if (m === 'GET' && p === '/api/runs') return json(res, 200, runs.list());
    if (m === 'GET' && p === '/api/runs/options') return json(res, 200, runs.options());
    if (m === 'POST' && p === '/api/runs') {
      const ct = String(req.headers['content-type'] ?? '');
      if (!ct.startsWith('application/json')) return json(res, 415, { error: 'Content-Type must be application/json' });
      try {
        const info = runs.start(await readBody(req));
        return json(res, info.status === 'failed' ? 500 : 201, info);
      } catch (e: any) {
        if (e instanceof RunValidationError) return json(res, 400, { error: e.message });
        throw e;
      }
    }
    if (m === 'POST' && (mm = /^\/api\/runs\/([^/]+)\/stop$/.exec(p))) {
      const r = await runs.stop(decodeURIComponent(mm[1]));
      return r ? json(res, 200, r) : json(res, 404, { error: 'run not found' });
    }
    if (m === 'GET' && (mm = /^\/api\/runs\/([^/]+)\/events$/.exec(p))) {
      const id = decodeURIComponent(mm[1]);
      const info = runs.get(id);
      if (!info) return json(res, 404, { error: 'run not found' });
      sseOpen(res);
      const after = Number(req.headers['last-event-id'] ?? q.get('after') ?? 0) || 0;
      sseSend(res, { seq: 0, ts: new Date().toISOString(), kind: 'status', run: info } satisfies RunStreamEvent);
      for (const ev of runs.backlog(id)) if (ev.seq > after) sseSend(res, ev, ev.seq);
      const on = (ev: RunStreamEvent) => sseSend(res, ev, ev.kind === 'status' ? undefined : ev.seq);
      runs.on(`event:${id}`, on);
      res.on('close', () => runs.off(`event:${id}`, on));
      return;
    }
    if (m === 'GET' && (mm = /^\/api\/runs\/([^/]+)$/.exec(p))) {
      const info = runs.get(decodeURIComponent(mm[1]));
      return info ? json(res, 200, info) : json(res, 404, { error: 'run not found' });
    }
    if (m === 'GET' && p === '/api/events') {
      sseOpen(res);
      sseSend(res, { type: 'index_progress', progress: indexer.progress } satisfies ServerEvent);
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    return json(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    baseHeaders(res);
    const verdict = checkRequest(req, sec);
    if (!verdict.ok) return json(res, verdict.status, { error: verdict.error });
    if (req.method === 'OPTIONS') return json(res, 405, { error: 'CORS is not supported' });
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    } catch {
      return json(res, 400, { error: 'bad url' });
    }
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).catch((e) => {
        if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) });
        else res.end();
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
    serveStatic(req, res, url.pathname);
  });

  return {
    server,
    indexer,
    runs,
    token,
    port: () => boundPort,
    listen: (port = rt.config.port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          const a = server.address();
          boundPort = typeof a === 'object' && a ? a.port : port;
          resolve(boundPort);
        });
      }),
    close: async () => {
      clearInterval(capTimer);
      indexer.stop();
      for (const c of clients) c.end();
      await indexer.saveCache();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
    },
  };
}
