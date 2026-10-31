import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function snippet(s: unknown, max = 160): string | undefined {
  if (typeof s !== 'string') return undefined;
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function capText(s: string, max: number): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false };
  return { text: s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`, truncated: true };
}

export function toIso(v: unknown): string | undefined {
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    // epoch seconds vs ms
    return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  }
  return undefined;
}

export function ms(iso: string | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

export function rangeToMs(range: string | null | undefined, fallback = '7d'): number {
  const r = range || fallback;
  const m = /^(\d+)([hdm])$/.exec(r);
  if (!m) return rangeToMs(fallback, '7d');
  const n = Number(m[1]);
  const unit = m[2] === 'h' ? 3600e3 : m[2] === 'd' ? 86400e3 : 60e3;
  return n * unit;
}

export const sleep = (msec: number) => new Promise<void>((r) => setTimeout(r, msec));

/** Extract a short "what is it doing" target from a tool input. */
export function toolTarget(name: string, input: any): string | undefined {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? snippet(input, 120) : undefined;
  const cand =
    input.command ?? input.cmd ?? input.file_path ?? input.filePath ?? input.path ?? input.pattern ?? input.url ??
    input.query ?? input.description ?? input.task_name ?? input.target ?? input.message ?? input.prompt;
  if (Array.isArray(cand)) return snippet(cand.join(' '), 120);
  return snippet(typeof cand === 'string' ? cand : undefined, 120);
}
