import { DEFAULT_LOOPBACK_HOST } from '../../../shared/defaults.mjs';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface SecurityOptions {
  token: string;
  port: () => number;
  /** Extra allowed origins (e.g. the Vite dev server), from OBSERVATORY_ALLOWED_ORIGINS. */
  extraOrigins: string[];
}

export function allowedHosts(port: number): Set<string> {
  return new Set([`${DEFAULT_LOOPBACK_HOST}:${port}`, `localhost:${port}`]);
}

/** DNS-rebinding guard: the Host header must name our loopback origin. Applied to every request. */
export function hostOk(req: IncomingMessage, o: SecurityOptions): boolean {
  const host = String(req.headers.host ?? '').toLowerCase();
  return allowedHosts(o.port()).has(host);
}

/** If an Origin header is present it must be our own origin (or an explicitly configured dev origin). No CORS. */
export function originOk(req: IncomingMessage, o: SecurityOptions): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const p = o.port();
  const ok = new Set([`http://${DEFAULT_LOOPBACK_HOST}:${p}`, `http://localhost:${p}`, ...o.extraOrigins]);
  return ok.has(String(origin).toLowerCase());
}

export function tokenOk(req: IncomingMessage, o: SecurityOptions): boolean {
  const got = req.headers['x-observatory-token'];
  if (typeof got !== 'string' || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(o.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isMutation(method: string | undefined): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

export type Verdict = { ok: true } | { ok: false; status: number; error: string };

export function checkRequest(req: IncomingMessage, o: SecurityOptions): Verdict {
  if (!hostOk(req, o)) return { ok: false, status: 421, error: 'host not allowed' };
  if (!originOk(req, o)) return { ok: false, status: 403, error: 'origin not allowed' };
  if (isMutation(req.method)) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return { ok: false, status: 403, error: 'cross-site request refused' };
    if (!tokenOk(req, o)) return { ok: false, status: 401, error: 'missing or invalid X-Observatory-Token' };
  }
  return { ok: true };
}

export function newToken(): string {
  return crypto.randomBytes(24).toString('hex');
}
