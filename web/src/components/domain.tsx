// Domain widgets shared by several views.
import { useMemo } from 'react';
import { Link } from 'wouter';
import type { QuotaWindow, SessionSummary } from '../lib/api.ts';
import { useSessions } from '../lib/api.ts';
import { compact, duration, fullTime, sessionName, usd } from '../lib/format.ts';
import { HarnessTag, Prov, Sens } from './ui.tsx';
import { IconAlert } from './icons.tsx';

export const sessionHref = (s: { harness: string; id: string }) => `/sessions/${s.harness}/${encodeURIComponent(s.id)}`;

export interface TaskActivity {
  live: number;
  idle: number;
  sessions: number;
  /** Latest lastActivityAt among the task's linked sessions (Controller + handoff children). */
  lastActivityAt?: string;
}

/** Ledger status ACTIVE only says the task is open; what is running *now* comes from its linked sessions. */
export function useTaskActivity(): Map<string, TaskActivity> | undefined {
  const ss = useSessions();
  return useMemo(() => (ss.data ? taskActivityFrom(ss.data) : undefined), [ss.data]);
}

/** Same, from a subset (e.g. the overview's live + recent sessions) to avoid fetching all sessions. */
export function taskActivityFrom(sessions: SessionSummary[]): Map<string, TaskActivity> {
  const m = new Map<string, TaskActivity>();
  const seenKeys = new Set<string>();
  for (const s of sessions) {
    const k = `${s.harness}:${s.id}`;
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    if (!s.thalirisTaskId) continue;
    const a = m.get(s.thalirisTaskId) ?? { live: 0, idle: 0, sessions: 0 };
    a.sessions++;
    if (s.status === 'live') a.live++;
    if (s.status === 'idle') a.idle++;
    if (!a.lastActivityAt || s.lastActivityAt > a.lastActivityAt) a.lastActivityAt = s.lastActivityAt;
    m.set(s.thalirisTaskId, a);
  }
  return m;
}

/** Most recent sign of life for a task: its state.json mtime or any linked session activity. */
export function taskLastSeen(t: { updatedAt?: string }, a?: TaskActivity): string | undefined {
  const xs = [t.updatedAt, a?.lastActivityAt].filter(Boolean) as string[];
  return xs.length ? xs.sort().at(-1) : undefined;
}

export const STALE_MS = 24 * 3600_000;

export function SessionLink({ s, className }: { s: SessionSummary; className?: string }) {
  return (
    <Link href={sessionHref(s)} className={`ellipsis ${className ?? ''}`} title={s.title ?? s.id}>
      <Sens>{sessionName(s)}</Sens>
    </Link>
  );
}

export function windowTitle(w: QuotaWindow): string {
  const lim = w.limitId && w.limitId !== 'codex' ? ` · ${w.limitId}` : '';
  return `${w.label} 窗口${lim}`;
}

export function QuotaMeter({ w, now, compactMode }: { w: QuotaWindow; now: number; compactMode?: boolean }) {
  const v = w.usedPercent.value;
  const known = v !== null && w.usedPercent.provenance !== 'unknown';
  const resetMs = w.resetsAt ? Date.parse(w.resetsAt) - now : undefined;
  const elapsed = resetMs !== undefined ? 1 - resetMs / (w.windowMinutes * 60_000) : undefined;
  const level = known ? (v! >= 90 ? 'crit' : v! >= 75 ? 'warn' : '') : 'unknown';
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row between">
        <div className="row" style={{ gap: 8, minWidth: 0 }}>
          <HarnessTag h={w.harness} short />
          <span style={{ fontWeight: 600 }}>{windowTitle(w)}</span>
          {w.planType && <span className="chip">{w.planType}</span>}
          {w.stale && (
            <span className="chip warn" title="resetsAt 已过且没有更新的观测">
              <IconAlert width={11} height={11} /> 过期
            </span>
          )}
        </div>
        <div className="row" style={{ gap: 6 }}>
          {known ? (
            <span className="num" style={{ fontSize: compactMode ? 15 : 20, fontWeight: 600 }}>
              {v!.toFixed(v! < 10 ? 1 : 0)}%
            </span>
          ) : (
            <span className="val-unknown" style={{ fontSize: compactMode ? 13 : 15 }}>
              百分比未知
            </span>
          )}
          <Prov p={known ? w.usedPercent.provenance : 'unknown'} note={w.usedPercent.note} />
        </div>
      </div>
      <div className={`meter ${level}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? v! : undefined} aria-label={windowTitle(w)}>
        {known && <div className="fill" style={{ width: `${Math.min(100, v!)}%` }} />}
        {elapsed !== undefined && elapsed > 0 && elapsed < 1 && (
          <div className="pace" style={{ left: `calc(${elapsed * 100}% - 1px)` }} title={`窗口已过 ${(elapsed * 100).toFixed(0)}%：用量在此线左侧表示按当前节奏不会提前耗尽`} />
        )}
      </div>
      <div className="row between small muted">
        <span title={w.resetsAt ? fullTime(w.resetsAt) : undefined}>
          {resetMs === undefined ? '重置时间未知' : resetMs > 0 ? `${duration(resetMs)} 后重置` : '已到重置时间'}
        </span>
        {!known && w.tokens !== undefined && (
          <span>
            本块 {compact(w.tokens)} token · {w.costUsd === null || w.costUsd === undefined ? '费用未知' : usd(w.costUsd)} <Prov p="estimate" note="5h 块估算：按请求时间切分的 5 小时块内 token 与按价格表估算的费用" />
          </span>
        )}
        {known && !compactMode && <span>来源：{w.source}</span>}
      </div>
      {!compactMode && !known && <div className="tiny faint">来源：{w.source}</div>}
    </div>
  );
}

/** Context occupancy mini-bar (last request's input vs. window). */
export function Occupancy({ s, width = 80 }: { s: SessionSummary; width?: number }) {
  if (!s.lastContextTokens || !s.contextWindow) return <span className="faint small">—</span>;
  const f = s.lastContextTokens / s.contextWindow;
  const color = f > 0.9 ? 'var(--crit)' : f > 0.75 ? 'var(--warn)' : 'var(--accent)';
  return (
    <span className="row" style={{ gap: 6 }} title={`上下文占用 ${compact(s.lastContextTokens)} / ${compact(s.contextWindow)}（窗口大小：${s.contextWindowProvenance === 'native' ? '原生' : '估算'}）`}>
      <span className="cellbar" style={{ width, minWidth: width }}>
        <i style={{ width: `${Math.min(1, f) * 100}%`, background: color }} />
      </span>
      <span className="small num muted">{(f * 100).toFixed(0)}%</span>
    </span>
  );
}
