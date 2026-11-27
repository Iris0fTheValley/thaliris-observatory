import fs from 'node:fs';
import path from 'node:path';
import type { QuotaHistoryPoint, QuotaWindow } from '../../../shared/api.ts';
import type { RateSnap, ReqRec, SessionState } from '../index/types.ts';
import { requestCostUsd } from '../model/pricing.ts';
import { safeJson } from '../util/jsonl.ts';

export function windowLabel(wm: number): string {
  if (wm === 300) return '5h';
  if (wm === 10080) return '7d';
  if (wm === 1440) return '1d';
  return `${wm}m`;
}

/** Latest rate-limit snapshot per limit_id across all rollouts; windows keyed by window_minutes. */
export function codexQuota(states: Iterable<SessionState>, now = Date.now()): QuotaWindow[] {
  const latest = new Map<string, RateSnap>();
  for (const st of states) {
    for (const s of st.rateSnap ?? []) {
      const cur = latest.get(s.limitId);
      if (!cur || s.t > cur.t) latest.set(s.limitId, s);
    }
  }
  const out: QuotaWindow[] = [];
  for (const s of latest.values()) {
    for (const w of s.windows) {
      const stale = w.resetsAt !== undefined && w.resetsAt < now;
      out.push({
        harness: 'codex',
        label: windowLabel(w.wm),
        windowMinutes: w.wm,
        usedPercent: {
          value: w.pct,
          provenance: 'native',
          note: stale ? 'window has reset since this observation; current usage unknown until Codex reports again' : undefined,
        },
        resetsAt: w.resetsAt ? new Date(w.resetsAt).toISOString() : undefined,
        planType: s.planType,
        observedAt: new Date(s.t).toISOString(),
        source: 'codex token_count',
        limitId: s.limitId,
        stale: stale || undefined,
      });
    }
  }
  return out.sort((a, b) => (a.limitId ?? '').localeCompare(b.limitId ?? '') || a.windowMinutes - b.windowMinutes);
}

export function codexQuotaHistory(states: Iterable<SessionState>, sinceMs: number): QuotaHistoryPoint[] {
  const pts: QuotaHistoryPoint[] = [];
  for (const st of states)
    for (const p of st.ratePoints ?? [])
      if (p.t >= sinceMs) pts.push({ ts: new Date(p.t).toISOString(), harness: 'codex', label: windowLabel(p.wm), usedPercent: p.pct, provenance: 'native', limitId: p.limitId });
  pts.sort((a, b) => a.ts.localeCompare(b.ts));
  return pts;
}

// ---------------------------------------------------------------- Claude statusline capture (opt-in)

export function statuslineCapturePath(home: string): string {
  return path.join(home, 'quota', 'claude-statusline.jsonl');
}

interface CaptureLine {
  ts?: string;
  rate_limits?: Record<string, { used_percentage?: number; resets_at?: number } | null>;
}

const CLAUDE_WINDOWS: Record<string, number> = { five_hour: 300, seven_day: 10080 };

/** Reads the capture file written by scripts/claude-statusline-capture.mjs (only exists if the user opted in). */
export function claudeStatuslineQuota(home: string, sinceMs: number, now = Date.now()): { windows: QuotaWindow[]; history: QuotaHistoryPoint[]; present: boolean } {
  const file = statuslineCapturePath(home);
  let txt: string;
  try {
    txt = fs.readFileSync(file, 'utf8');
  } catch {
    return { windows: [], history: [], present: false };
  }
  const history: QuotaHistoryPoint[] = [];
  const latest = new Map<string, { t: number; pct: number; resetsAt?: number }>();
  for (const line of txt.split('\n')) {
    const j: CaptureLine | undefined = safeJson(line);
    if (!j?.rate_limits) continue;
    const t = Date.parse(j.ts ?? '');
    if (!Number.isFinite(t)) continue;
    for (const [key, wm] of Object.entries(CLAUDE_WINDOWS)) {
      const w = j.rate_limits[key];
      if (!w || typeof w.used_percentage !== 'number') continue;
      const resetsAt = typeof w.resets_at === 'number' ? w.resets_at * 1000 : undefined;
      const cur = latest.get(key);
      if (!cur || t >= cur.t) latest.set(key, { t, pct: w.used_percentage, resetsAt });
      if (t >= sinceMs) history.push({ ts: new Date(t).toISOString(), harness: 'claude', label: windowLabel(wm), usedPercent: w.used_percentage, provenance: 'native' });
    }
  }
  // The capture file is rotated at 5 MB, but keep the response bounded even if
  // an older file was supplied by a previous version.
  if (history.length > 20_000) history.splice(0, history.length - 20_000);
  const windows: QuotaWindow[] = [];
  for (const [key, v] of latest) {
    const wm = CLAUDE_WINDOWS[key];
    const stale = v.resetsAt !== undefined && v.resetsAt < now;
    windows.push({
      harness: 'claude',
      label: windowLabel(wm),
      windowMinutes: wm,
      usedPercent: { value: v.pct, provenance: 'native', note: stale ? 'window has reset since this capture; current usage unknown' : undefined },
      resetsAt: v.resetsAt ? new Date(v.resetsAt).toISOString() : undefined,
      observedAt: new Date(v.t).toISOString(),
      source: 'claude statusline capture',
      stale: stale || undefined,
    });
  }
  return { windows, history, present: true };
}

// ---------------------------------------------------------------- Claude 5h block estimate (ccusage-style)

const FIVE_H = 5 * 3600e3;

export function antigravityQuota(states: Iterable<SessionState>, now = Date.now()): QuotaWindow {
  const since = now - FIVE_H;
  let limitAt = 0;
  const requests: ReqRec[] = [];
  for (const st of states) {
    if (st.harness !== 'antigravity') continue;
    const t = st.antigravityRateLimitAt ?? 0;
    if (t > since && t <= now) limitAt = Math.max(limitAt, t);
    for (const req of st.requests) {
      if (req.t <= now) requests.push(req);
    }
  }
  const block = fiveHourBlocks(requests).at(-1);
  const active = block && block.end > now ? block : undefined;
  const observedAt = limitAt ? new Date(limitAt).toISOString() : undefined;
  const note = 'Usage in a locally estimated 5-hour block. Plan percentage and reset time are unavailable.'
    + (observedAt ? ` A native rate-limit error was recorded at ${observedAt}.` : '');
  return {
    harness: 'antigravity', label: '5h', windowMinutes: 300,
    usedPercent: { value: null, provenance: 'unknown', note },
    observedAt, source: limitAt ? 'Antigravity transcript rate limit and 5h block estimate' : 'Antigravity transcript 5h block estimate',
    tokens: active?.tokens ?? 0, costUsd: active?.costUsd ?? null,
  };
}

export interface Block {
  start: number;
  end: number;
  lastActivity: number;
  tokens: number;
  costUsd: number | null;
  requests: number;
}

/** Group requests into 5h blocks: a block starts at the first request's hour (floored, UTC) and lasts 5h;
 *  a request outside the current block's end starts a new block. */
export function fiveHourBlocks(reqs: ReqRec[]): Block[] {
  const sorted = [...reqs].filter((r) => r.t > 0).sort((a, b) => a.t - b.t);
  const blocks: Block[] = [];
  let cur: Block | undefined;
  let unpriced = false;
  for (const r of sorted) {
    if (!cur || r.t >= cur.end) {
      if (cur && unpriced) cur.costUsd = null;
      const start = Math.floor(r.t / 3600e3) * 3600e3;
      cur = { start, end: start + FIVE_H, lastActivity: r.t, tokens: 0, costUsd: 0, requests: 0 };
      unpriced = false;
      blocks.push(cur);
    }
    cur.tokens += r.u.total;
    cur.requests++;
    cur.lastActivity = r.t;
    const c = requestCostUsd(r.m, r.u);
    if (c === null) unpriced = true;
    else if (cur.costUsd !== null) cur.costUsd += c;
  }
  if (cur && unpriced) cur.costUsd = null;
  return blocks;
}

export function claudeBlockEstimate(reqs: ReqRec[], budget: { tokens?: number; usd?: number } | undefined, now = Date.now()): QuotaWindow {
  const blocks = fiveHourBlocks(reqs);
  const last = blocks[blocks.length - 1];
  const active = last && now < last.end ? last : undefined;
  let value: number | null = null;
  let provenance: 'estimate' | 'unknown' = 'unknown';
  let note: string;
  if (!active) {
    value = null;
    note = 'no Claude activity in the current 5h window';
    if (budget?.tokens || budget?.usd) {
      value = 0;
      provenance = 'estimate';
      note = 'no Claude requests in an active 5h block (estimate)';
    }
  } else if (budget?.usd && active.costUsd !== null) {
    value = (active.costUsd / budget.usd) * 100;
    provenance = 'estimate';
    note = `estimated cost in block vs configured budget $${budget.usd}`;
  } else if (budget?.tokens) {
    value = (active.tokens / budget.tokens) * 100;
    provenance = 'estimate';
    note = `tokens in block vs configured budget ${budget.tokens}`;
  } else {
    note = 'plan budget unknown: set claudeBlockBudget in config.json or install the opt-in statusline capture for native %';
  }
  return {
    harness: 'claude',
    label: '5h',
    windowMinutes: 300,
    usedPercent: { value, provenance, note },
    resetsAt: active ? new Date(active.end).toISOString() : undefined,
    observedAt: new Date(now).toISOString(),
    source: 'claude 5h block estimate',
    tokens: active ? active.tokens : undefined,
    costUsd: active ? active.costUsd : undefined,
  };
}
