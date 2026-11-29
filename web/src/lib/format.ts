import type { Harness, SessionSummary, Usage } from './api.ts';

const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** 1,284 / 12.9K / 4.21M / 1.06B — compact token counts. */
export function compact(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a < 1000) return nf0.format(n);
  if (a < 1e6) return `${trim((n / 1e3).toFixed(a < 1e4 ? digits + 1 : digits))}K`;
  if (a < 1e9) return `${trim((n / 1e6).toFixed(a < 1e7 ? digits + 1 : digits))}M`;
  return `${trim((n / 1e9).toFixed(digits + 1))}B`;
}
const trim = (s: string) => s.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');

export const int = (n: number | null | undefined) => (n === null || n === undefined ? '—' : nf0.format(n));

export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n === 0) return '$0';
  if (Math.abs(n) < 0.01) return '<$0.01';
  if (Math.abs(n) < 100) return `$${n.toFixed(2)}`;
  if (Math.abs(n) < 10000) return `$${nf0.format(n)}`;
  return `$${compact(n)}`;
}

export function pct(n: number | null | undefined, digits = 0): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return `${n.toFixed(digits)}%`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function ms(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}s`;
  return duration(n);
}

/** 3h 12m / 5m 02s / 2d 4h */
export function duration(msv: number): string {
  if (!Number.isFinite(msv)) return '—';
  const s = Math.max(0, Math.round(msv / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d) return `${d}天 ${h}小时`;
  if (h) return `${h}小时 ${m}分`;
  if (m) return `${m}分 ${String(sec).padStart(2, '0')}秒`;
  return `${sec}秒`;
}

export function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const d = now - t;
  if (d < 0) return '刚刚';
  if (d < 45_000) return '刚刚';
  if (d < 3600_000) return `${Math.round(d / 60_000)} 分钟前`;
  if (d < 86400_000) return `${Math.round(d / 3600_000)} 小时前`;
  if (d < 30 * 86400_000) return `${Math.round(d / 86400_000)} 天前`;
  return dateShort(iso);
}

const p2 = (n: number) => String(n).padStart(2, '0');
export function clock(iso: string, seconds = true): string {
  const d = new Date(iso);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}${seconds ? `:${p2(d.getSeconds())}` : ''}`;
}
export function dateShort(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
export function dateTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? clock(iso, false) : `${d.getMonth() + 1}/${d.getDate()} ${clock(iso, false)}`;
}
export function fullTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${clock(iso)}`;
}

export const HARNESS_LABEL: Record<Harness, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

/** Last path segment, for compact project display ("I:\AI PROJECT\Thaliris" → "Thaliris"). */
export function baseName(p: string | undefined): string {
  if (!p) return '—';
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function readableTitle(raw?: string, fallback = ''): string {
  const source = raw?.trim();
  if (!source) return fallback;
  if (!source.startsWith('{')) return source.split(/\r?\n/, 1)[0].trim() || fallback;
  try {
    const packet = JSON.parse(source);
    const goal = [packet?.goal, packet?.contract?.goal, packet?.continuity?.goal, packet?.message]
      .find(value => typeof value === 'string' && value.trim());
    return typeof goal === 'string' ? goal.trim().split(/\r?\n/, 1)[0].trim() : fallback;
  } catch {
    // A lean index title can end inside the goal string or its last escape.
    const goal = /"(?:goal|message)"\s*:\s*"((?:[^"\\\x00-\x1f]|\\["\\/bfnrt]|\\u[\da-fA-F]{4})*)("|\\(?:u[\da-fA-F]{0,3})?$|$)/.exec(source);
    if (!goal) return fallback;
    const decoded: string = JSON.parse('"' + goal[1] + '"');
    if (goal[2] === '"') return readableTitle(decoded, fallback);
    return decoded.split(/\r?\n/, 1)[0].trim() || fallback;
  }
}

export function sessionName(s: Pick<SessionSummary, 'title' | 'agentNickname' | 'agentRole' | 'id'>): string {
  return readableTitle(s.title, s.agentNickname || (s.agentRole ? normRole(s.agentRole) : '') || s.id.slice(0, 8));
}

/** thaliris-focused-implementer / thaliris:focused-implementer / …-astra-medium → focused-implementer */
export function normRole(r: string | undefined): string {
  if (!r) return '';
  let x = r.replace(/^thaliris[:\-]/, '');
  const known = ['focused-implementer', 'implementer', 'investigator', 'reviewer', 'reasoning-specialist', 'verifier', 'curator', 'controller'];
  for (const k of known) if (x === k || x.startsWith(`${k}-`)) return k;
  return x;
}

export const ROLE_LABEL: Record<string, string> = {
  investigator: 'Investigator',
  implementer: 'Implementer',
  'focused-implementer': 'Focused Impl.',
  reviewer: 'Reviewer',
  'reasoning-specialist': 'Reasoning',
  verifier: 'Verifier',
  curator: 'Curator',
  controller: 'Controller',
};

export const promptTokens = (u: Usage) => u.input + u.cacheRead + u.cacheWrite;

export function plural(n: number, unit: string) {
  return `${int(n)} ${unit}`;
}

export function trunc(s: string | undefined, n: number): string {
  if (!s) return '';
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
