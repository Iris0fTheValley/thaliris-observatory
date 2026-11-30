import { DEFAULT_LOOPBACK_HOST } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Harness, Health, RunStreamEvent, ServerEvent } from '../../../shared/api.ts';
import { ConfigCenter } from '../config-center.ts';
import { InvalidConfig } from '../config-storage.ts';
import { wishWorkbench } from '../wish/workbench.ts';
import { readArchivedHandoff } from '../wish/handoff.ts';
import { WishSummary } from '../wish/summary.ts';
import type { Runtime } from '../config.ts';
import { Indexer } from '../index/indexer.ts';
import type { IndexerOptions } from '../index/indexer.ts';
import * as Q from '../index/queries.ts';
import { RunManager, RunValidationError } from '../runs/launcher.ts';
import { priceTableInfo } from '../model/pricing.ts';
import { checkRequest, newToken, tokenOk } from './security.ts';
import type { SecurityOptions } from './security.ts';
import { WishBridge } from '../wish/bridge.ts';
import { readMemoryFile } from '../wish/memory-maintainer.ts';
import type { AuditTransport, NativeClient } from '../wish/native.ts';
import { requiresDesktopAck } from '../wish/wake.ts';
import type { WakePacket } from '../wish/wake.ts';
import type { RelayBinding, RelayDriver, RelayEntry, RelayKind } from '../wish/relay.ts';
import { sidecarProbe, systemStatus } from './system.ts';
import { IdentityError, IdentityService } from '../identity/service.ts';
import type { IdentityDependencies } from '../identity/service.ts';
import { BackendRegistry } from '../plugins/registry.ts';
import { saveUpload, workbenchMentions, WorkbenchError } from '../plugins/files.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const VERSION: string = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

export interface AppOptions extends IndexerOptions {
  token?: string;
  webDist?: string;
  extraOrigins?: string[];
  relayDriver?: (kind: RelayKind) => RelayDriver | undefined;
  wishClients?: { controller: NativeClient; auditor: AuditTransport };
  identity?: IdentityDependencies;
  workbenchNative?: () => NativeClient;
  workbenchFetch?: typeof fetch;
  restartMode?: RestartMode;
  onRestart?: () => void | Promise<void>;
}

export type RestartMode = 'electron-managed' | 'self-respawn';

export interface App {
  server: http.Server;
  indexer: Indexer;
  runs: RunManager;
  wish: WishBridge;
  plugins: BackendRegistry;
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
  const wish = new WishBridge(rt, runs, opts.wishClients, { relayDriver: opts.relayDriver,
    dispatcherSession: (workspace, kind, excluded) => Q.latestDispatcherSession(indexer, workspace, kind, excluded) });
  const webDist = opts.webDist ?? path.join(ROOT, 'web', 'dist');
  const startedAt = new Date().toISOString();
  const managedByElectron = opts.restartMode === 'electron-managed';
  const restartAvailable = () => !!opts.onRestart && (!managedByElectron || process.connected === true);
  const probeSidecar = sidecarProbe(rt.config);
  let restartQueued = false;
  let closePromise: Promise<void> | undefined;
  let boundPort = rt.config.port;
  const configCenter = new ConfigCenter(rt, () => ({ port: boundPort, indexing: indexer.progress, collectors: indexer.collectorStatus() }),
    toggle => { wish.loop.refreshConfig(); if (toggle !== undefined) wish.setLoopEnabled(toggle); });
  const summaries = new WishSummary(wish);
  const sec: SecurityOptions = {
    token,
    port: () => boundPort,
    extraOrigins: (opts.extraOrigins ?? (process.env.OBSERVATORY_ALLOWED_ORIGINS ?? '').split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean),
  };

  // ---------- global SSE fan-out
  const clients = new Set<ServerResponse>();
  const wishNoticeClients = new Set<ServerResponse>();
  const wishRelayClients = new Map<ServerResponse, RelayBinding>();
  const runStreams = new Set<ServerResponse>();
  const broadcast = (ev: ServerEvent) => {
    for (const c of clients) sseSend(c, ev);
  };
  const identities = new IdentityService(rt, () => Q.sessionFacets(indexer),
    () => Object.values(wish.bindings).map(binding => binding.workspace),
    workspace => broadcast({ type: 'identity_updated', workspace }), opts.identity);
  const plugins = new BackendRegistry(rt, wish, runs, () => identities.models(), () => Q.sessionFacets(indexer),
    { relayDriver: opts.relayDriver, native: opts.workbenchNative, fetch: opts.workbenchFetch });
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
  runs.on('memoryUpdated', broadcast);
  const onWishNotice = (notice: Pick<WakePacket, 'event_id' | 'type'>) => {
    if (rt.config.desktop_notifications_enabled === false) return;
    const record = notice.type === 'WAKE_WISH' ? wish.wakeRecord(notice.event_id) : undefined;
    const event = record && requiresDesktopAck(record) ? { ...notice, desktop_ack_required: true } : notice;
    for (const client of wishNoticeClients) sseSend(client, event);
  };
  runs.on('wishNotice', onWishNotice);
  const onWishRelay = (binding: RelayBinding, entry: RelayEntry) => {
    for (const [client, subscribed] of wishRelayClients) {
      if (subscribed === binding) sseSend(client, { type: 'wish_relay', entry });
    }
  };
  runs.on('wishRelay', onWishRelay);
  // Claude statusline capture file changes → quota event
  let capMtime = 0;
  const capTimer = setInterval(() => {
    try {
      const m = fs.statSync(path.join(rt.home, 'quota', 'claude-statusline.jsonl')).mtimeMs;
      if (m !== capMtime) {
        capMtime = m;
        queue({ type: 'quota' });
      }
    } catch {
      /* not installed */
    }
  }, 10_000);
  capTimer.unref();
  // fs.watch gives near-immediate quota refreshes; the bounded timer above remains
  // as a cross-platform fallback for editors/filesystems that drop notifications.
  let capWatch: fs.FSWatcher | undefined;
  try {
    const dir = path.join(rt.home, 'quota');
    fs.mkdirSync(dir, { recursive: true });
    capWatch = fs.watch(dir, (_event, name) => {
      if (!name || String(name).startsWith('claude-statusline')) queue({ type: 'quota' });
    });
    capWatch.on('error', () => undefined);
  } catch {
    /* timer fallback */
  }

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

    if (m === 'GET' && p === '/api/plugins') return json(res, 200, { plugins: plugins.list() });
    if (p.startsWith('/api/workbench/')) {
      try {
        if (m === 'GET' && p === '/api/workbench/mentions') return json(res, 200, { mentions: await workbenchMentions(q.get('workspace'), q.get('q')) });
        if (m === 'POST' && p === '/api/workbench/uploads') return json(res, 201, await saveUpload(rt, req, q.get('name')));
        if (m === 'POST' && p === '/api/workbench/turn') return json(res, 200, await plugins.turn(await readBody(req)));
        if (m === 'POST' && p === '/api/workbench/command') return json(res, 200, await plugins.command(await readBody(req)));
        return json(res, 404, { error: 'Workbench route not found' });
      } catch (error) {
        if (error instanceof WorkbenchError) return json(res, error.status, { error: error.message });
        if (error instanceof RunValidationError) return json(res, 400, { error: error.message });
        return json(res, 409, { error: error instanceof Error ? error.message : 'Workbench operation failed' });
      }
    }

    if (p === '/api/identities' || p.startsWith('/api/identities/')) {
      if (m === 'POST' && !tokenOk(req, sec)) return json(res, 401, { error: 'missing or invalid X-Observatory-Token' });
      try {
        if (m === 'GET' && p === '/api/identities') return json(res, 200, await identities.list());
        if (m === 'GET' && p === '/api/identities/detail') return json(res, 200, await identities.detail(q.get('workspace')));
        if (m === 'GET' && p === '/api/identities/models') return json(res, 200, identities.models());
        if (m === 'POST' && p === '/api/identities/draft') {
          return json(res, 200, await identities.draft(await readBody(req, identities.draftMaxBytes * 6 + 4096)));
        }
        if (m === 'POST' && p === '/api/identities/amend') return json(res, 200, await identities.amend(await readBody(req)));
        return json(res, 404, { error: 'identity route not found' });
      } catch (error) {
        if (error instanceof IdentityError) return json(res, error.status, { error: error.message });
        if (error instanceof RunValidationError) return json(res, 400, { error: error.message });
        throw error;
      }
    }

    if (m === 'GET' && p === '/api/memory/file') {
      const workspace = q.get('workspace');
      const relativePath = q.get('path');
      if (!workspace || !relativePath) return json(res, 400, { error: 'workspace and path are required' });
      try {
        const content = readMemoryFile(workspace, relativePath);
        if (content !== undefined) return json(res, 200, { content });
      } catch { /* Missing and unsafe paths share the same response. */ }
      return json(res, 404, { error: 'memory file not found' });
    }
    if (m === 'POST' && p === '/api/system/restart') {
      try {
        const body = await readBody(req, 4096) as { confirm?: unknown } | undefined;
        if (body?.confirm !== true) return json(res, 400, { error: 'Restart requires confirm: true' });
      } catch (error) {
        if (error instanceof RunValidationError) return json(res, 400, { error: error.message });
        throw error;
      }
      if (restartQueued || closePromise) return json(res, 409, { error: 'Backend is already shutting down' });
      if (!restartAvailable()) return json(res, 503, { error: 'Backend restart is unavailable' });
      restartQueued = true;
      res.once('finish', () => setImmediate(() => {
        if (closePromise) return;
        void Promise.resolve().then(opts.onRestart).catch(() => {
          restartQueued = false;
          console.error('Observatory backend restart dispatch failed');
        });
      }));
      return json(res, 202, { restarting: true, mode: opts.restartMode ?? 'self-respawn' });
    }

    if (p === '/api/wish/handoffs' || p.startsWith('/api/wish/handoffs/')) {
      if (!tokenOk(req, sec)) return json(res, 401, { error: 'missing or invalid X-Observatory-Token' });
      const archive = m === 'GET' && readArchivedHandoff(rt, p.slice('/api/wish/handoffs/'.length));
      return archive ? json(res, 200, archive) : json(res, 404, { error: 'Handoff archive not found' });
    }

    if (p === '/api/config' || p.startsWith('/api/config/') || p === '/api/wish/workbench' || p === '/api/wish/summary') {
      if (!tokenOk(req, sec)) return json(res, 401, { error: 'missing or invalid X-Observatory-Token' });
      try {
        if (m === 'GET' && p === '/api/config') return json(res, 200, await configCenter.get());
        if (m === 'PUT' && (mm = /^\/api\/config\/section\/([^/]+)$/.exec(p))) return json(res, 200, configCenter.save(mm[1], await readBody(req)));
        if (m === 'POST' && p === '/api/config/probe-provider') return json(res, 200, await configCenter.probeProvider(await readBody(req)));
        if (m === 'GET' && p === '/api/config/probe-sidecar') return json(res, 200, await configCenter.probeSidecar());
        if (m === 'POST' && p === '/api/config/prompts/reset') return json(res, 200, configCenter.reset(await readBody(req)));
        if (m === 'POST' && p === '/api/config/prompts/sync-rules') return json(res, 200, await configCenter.syncRules());
        if (m === 'GET' && p === '/api/wish/workbench') return json(res, 200, { ...wishWorkbench(wish), stagedHandoffs: plugins.stagedHandoffs() });
        if (m === 'POST' && p === '/api/wish/summary') return json(res, 200, await summaries.summarize(await readBody(req)));
        return json(res, 404, { error: 'not found' });
      } catch (error) {
        if (error instanceof InvalidConfig || error instanceof RunValidationError) return json(res, 400, { error: error.message });
        return json(res, 409, { error: 'Configuration or workspace could not be verified' });
      }
    }
    if (m === 'GET' && p === '/api/health') {
      const body: Health = {
        name: 'thaliris-observatory',
        version: VERSION,
        node: process.version,
        startedAt,
        pid: process.pid,
        indexing: indexer.progress,
        collectors: [
          ...indexer.collectorStatus(),
          (() => {
            const sidecar = probeSidecar();
            const checked = sidecar.ok || !!sidecar.error;
            return { source: 'sidecar' as const, ok: sidecar.ok, filesIndexed: 0, errors: sidecar.error ? 1 : 0,
              lastScan: checked ? sidecar.checkedAt : undefined, lastError: sidecar.error,
              notes: [!sidecar.configured ? 'Sidecar is unconfigured' : !checked ? 'Sidecar probe pending' : 'Local sidecar health probe'] };
          })(),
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
    if (m === 'GET' && p === '/api/overview') {
      const overview = Q.overview(indexer, q.get('range') ?? '24h', runs.list().slice(0, 20));
      const address = server.address();
      return json(res, 200, { ...overview, system: systemStatus(indexer, wish, overview, probeSidecar(), {
        ok: !closePromise, startedAt, uptimeSec: Math.floor(process.uptime()), pid: process.pid,
        ...(address && typeof address === 'object' && { port: address.port }),
        managedByElectron, canRestart: !restartQueued && !closePromise && restartAvailable(),
      }) });
    }
    if (m === 'GET' && p === '/api/sessions') return json(res, 200, Q.listSessions(indexer, q));
    if (m === 'GET' && p === '/api/counts') return json(res, 200, Q.navCounts(indexer, runs.list()));
    if (m === 'GET' && p === '/api/sessions/tree') return json(res, 200, Q.sessionTree(indexer, q));
    if (m === 'GET' && p === '/api/sessions/facets') return json(res, 200, Q.sessionFacets(indexer));
    if (m === 'GET' && (mm = /^\/api\/sessions\/(claude|codex|antigravity)\/([^/]+)\/context$/.exec(p))) {
      const r = await Q.sessionContext(indexer, mm[1] as Harness, decodeURIComponent(mm[2]));
      return r ? json(res, 200, r) : json(res, 404, { error: 'session not found' });
    }
    if (m === 'GET' && (mm = /^\/api\/sessions\/(claude|codex|antigravity)\/([^/]+)$/.exec(p))) {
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
    if (m === 'POST' && p === '/api/wish/call') {
      try {
        const body = await readBody(req) as any;
        return json(res, 200, await wish.call(body?.name, body?.arguments, body?.call_metadata));
      } catch (e) { return json(res, 409, { error: e instanceof Error ? e.message : 'Wish request failed', recovery: 'Inspect original binding/status; do not blindly redispatch.' }); }
    }
    if (p.startsWith('/api/wish/relay/')) {
      if (!tokenOk(req, sec)) return json(res, 401, { error: 'missing or invalid X-Observatory-Token' });
      try {
        if (m === 'GET' && p === '/api/wish/relay/history') {
          const binding = wish.relayBinding({ workspace: q.get('workspace'), session: q.get('session') ?? undefined });
          return json(res, 200, { workspace: binding.workspace, session: binding.session, active_wish_peer: wish.relay.activePeer(binding) ?? null,
            history: wish.relay.history(binding) });
        }
        if (m === 'POST' && p === '/api/wish/relay/send') {
          const result = await wish.relaySend(await readBody(req));
          return json(res, result.status === 'accepted' ? 202 : result.status === 'completed' ? 200 : result.status === 'blocked' ? 409 : result.status === 'unknown' ? 503 : 502, result);
        }
        if (m === 'POST' && p === '/api/wish/relay/unlock-retry') {
          const result = await wish.unlockRetry(await readBody(req));
          return json(res, result.status === 'failed' ? 502 : result.status === 'unknown' ? 503 : result.status === 'blocked' ? 409 :
            result.status === 'accepted' ? 202 : 200, result);
        }
        if (m === 'POST' && p === '/api/wish/relay/open-desktop') {
          const result = await wish.relay.open(wish.relayBinding(await readBody(req)));
          return json(res, result.status === 'blocked' ? 409 : result.status === 'unknown' ? 503 : 200, result);
        }
      } catch (error) { return json(res, 409, { error: error instanceof Error ? error.message : 'Wish relay request failed' }); }
      return json(res, 404, { error: 'not found' });
    }
    if (p === '/api/wish/loop' || p === '/api/wish/loop/reset' || p === '/api/wish/release' ||
        p === '/api/wish/notifications' || p === '/api/wish/notifications/ack' || p.startsWith('/api/wish/wakes/')) {
      if (!tokenOk(req, sec)) return json(res, 401, { error: 'missing or invalid X-Observatory-Token' });
      if (m === 'GET' && p === '/api/wish/loop') return json(res, 200, wish.loopStatus());
      if (m === 'GET' && p === '/api/wish/notifications') {
        if (q.get('relay') === 'true') {
          try {
            const binding = wish.relayBinding({ workspace: q.get('workspace'), session: q.get('session') ?? undefined });
            wishRelayClients.set(res, binding);
            res.on('close', () => wishRelayClients.delete(res));
          } catch (error) { return json(res, 409, { error: error instanceof Error ? error.message : 'Wish binding unavailable' }); }
        }
        sseOpen(res);
        wishNoticeClients.add(res);
        res.on('close', () => wishNoticeClients.delete(res));
        if (rt.config.desktop_notifications_enabled !== false) for (const notice of wish.pendingDesktopNotices()) sseSend(res, notice);
        return;
      }
      if (m === 'GET' && (mm = /^\/api\/wish\/wakes\/([a-f0-9-]+)$/.exec(p))) {
        const record = wish.wakeRecord(mm[1]);
        return record ? json(res, 200, record) : json(res, 404, { error: 'wake event not found' });
      }
      if (m === 'POST') {
        try {
          const body = await readBody(req) as any;
          if (p === '/api/wish/loop') {
            if (typeof body?.loop_enabled !== 'boolean') return json(res, 400, { error: 'loop_enabled must be a boolean' });
            return json(res, 200, wish.setLoopEnabled(body.loop_enabled));
          }
          if (p === '/api/wish/loop/reset') {
            if (body?.confirm !== true) return json(res, 400, { error: 'Require explicit human confirmation to reset the circuit' });
            return json(res, 200, wish.resetLoop(body));
          }
          if (p === '/api/wish/release') return json(res, 200, await wish.call('wish_release', body));
          if (p === '/api/wish/notifications/ack') {
            if (typeof body?.event_id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.event_id)) return json(res, 400, { error: 'expected wake event ID' });
            const desktop_ack_at = wish.acknowledgeDesktopNotice(body.event_id);
            return desktop_ack_at ? json(res, 200, { desktop_ack_at }) : json(res, 404, { error: 'desktop wake event not found' });
          }
        } catch (e) {
          return json(res, 409, { error: e instanceof Error ? e.message : 'Wish request failed' });
        }
      }
      return json(res, 405, { error: 'method not allowed' });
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
      runStreams.add(res);
      const after = Number(req.headers['last-event-id'] ?? q.get('after') ?? 0) || 0;
      sseSend(res, { seq: 0, ts: new Date().toISOString(), kind: 'status', run: info } satisfies RunStreamEvent);
      for (const ev of runs.backlog(id)) if (ev.seq > after) sseSend(res, ev, ev.seq);
      const on = (ev: RunStreamEvent) => sseSend(res, ev, ev.kind === 'status' ? undefined : ev.seq);
      runs.on(`event:${id}`, on);
      res.on('close', () => { runStreams.delete(res); runs.off(`event:${id}`, on); });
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
    wish,
    plugins,
    token,
    port: () => boundPort,
    listen: (port = rt.config.port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, DEFAULT_LOOPBACK_HOST, () => {
          server.off('error', reject);
          const a = server.address();
          boundPort = typeof a === 'object' && a ? a.port : port;
          try {
            fs.writeFileSync(path.join(rt.home, 'wish-connection.json'), JSON.stringify({ url: `http://${DEFAULT_LOOPBACK_HOST}:${boundPort}`, token }), { mode: 0o600 });
            resolve(boundPort);
          } catch (error) {
            server.close(() => reject(error));
          }
        });
      }),
    close: () => closePromise ??= (async () => {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      const force = setTimeout(() => server.closeAllConnections(), 3000);
      force.unref();
      runs.off('wishNotice', onWishNotice);
      runs.off('wishRelay', onWishRelay);
      runs.off('memoryUpdated', broadcast);
      for (const client of [...clients, ...wishNoticeClients, ...wishRelayClients.keys(), ...runStreams]) {
        const socket = client.socket;
        client.once('finish', () => socket?.end());
        client.end();
      }
      clearInterval(capTimer);
      clearTimeout(flushTimer);
      capWatch?.close();
      runs.stopAll();
      plugins.close();
      try { await Promise.all([wish.close(), indexer.flush(), closed]); }
      finally { clearTimeout(force); }
    })(),
  };
}
