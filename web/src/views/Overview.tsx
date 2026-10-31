import { useMemo } from 'react';
import { Link } from 'wouter';
import type { Harness, RunInfo, SessionSummary, ThalirisTaskSummary } from '../lib/api.ts';
import { useOverview, useUsage } from '../lib/api.ts';
import { ago, baseName, compact, normRole, ROLE_LABEL, sessionName, trunc } from '../lib/format.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, CostVal, Empty, ErrorBox, HarnessTag, Loading, Prov, Sens, Stat, StatusDot, Tok } from '../components/ui.tsx';
import { Occupancy, QuotaMeter, STALE_MS, SessionLink, sessionHref, taskActivityFrom, taskLastSeen } from '../components/domain.tsx';
import { LiveCount } from './Thaliris.tsx';
import { roleColor } from '../lib/colors.ts';

export function OverviewView() {
  const ov = useOverview('24h');
  const week = useUsage('7d', 'harness');
  const now = useNow(1000);
  const d = ov.data;

  return (
    <Shell title="总览" actions={d && <span className="small muted hide-sm">统计范围：过去 24 小时 · 实时刷新</span>}>
      {ov.error && <ErrorBox error={ov.error} />}
      {!d && !ov.error && <Loading rows={8} />}
      {d && (
        <div className="stack">
          <Card flush className="ov-kpi">
            <div className="stat-strip">
              <Stat
                label="运行中"
                value={
                  <>
                    {d.live.filter((s) => s.status === 'live').length}
                    <span className="small muted" style={{ fontWeight: 400 }}>
                      + {d.live.filter((s) => s.status === 'idle').length} 空闲
                    </span>
                  </>
                }
                foot={(['claude', 'codex'] as Harness[]).map((h) => `${h === 'claude' ? 'Claude' : 'Codex'} ${d.live.filter((s) => s.harness === h && s.status === 'live').length}`).join(' · ')}
              />
              {(['claude', 'codex'] as Harness[]).map((h) => (
                <Stat
                  key={h}
                  label={<HarnessTag h={h} />}
                  value={<Tok n={d.totals[h].usage.total} />}
                  foot={
                    <>
                      {compact(d.totals[h].requests)} 请求 · {compact(d.totals[h].toolCalls)} 工具 · <CostVal c={d.totals[h].cost} />
                    </>
                  }
                />
              ))}
              <Stat
                label="24h 费用"
                value={<CostVal c={sumCost(d.totals.claude.cost, d.totals.codex.cost)} />}
                foot={
                  <>
                    7 天：
                    {week.data ? <CostVal c={sumCost(...week.data.map((p) => p.cost))} /> : '…'}
                  </>
                }
              />
              <Stat
                label="7 天 token"
                value={week.data ? <Tok n={week.data.reduce((a, p) => a + p.usage.total, 0)} /> : '…'}
                foot={week.data ? `${compact(week.data.reduce((a, p) => a + p.requests, 0))} 请求` : ''}
              />
            </div>
          </Card>

          <div className="grid cols-3 ov-now">
            <Card className="span-2" title="正在发生" sub={`${d.live.filter((s) => s.status === 'live').length} 个运行中 · ${d.live.filter((s) => s.status !== 'live').length} 个空闲`} actions={<Link href="/sessions" className="small">全部会话 →</Link>} flush>
              <LiveBoard live={d.live} now={now} />
            </Card>
            <div className="stack">
              <Card title="套餐额度" actions={<Link href="/quota" className="small">详情 →</Link>}>
                <div className="stack" style={{ gap: 16 }}>
                  {d.quota.length === 0 && <Empty title="没有额度数据" />}
                  {d.quota.map((w) => (
                    <QuotaMeter key={`${w.harness}:${w.label}:${w.limitId ?? ''}:${w.source}`} w={w} now={now} compactMode />
                  ))}
                </div>
              </Card>
              <Card title="Thaliris 任务" sub="按正在运行 → 最近活动" actions={<Link href="/thaliris" className="small">调度 →</Link>} flush>
                <ActiveTasks tasks={d.thaliris.filter((t) => t.status === 'ACTIVE')} sessions={d.live.concat(d.recent)} now={now} />
              </Card>
            </div>
          </div>

          <div className="grid cols-2">
            <Card title="Runs" sub="由 Observatory 启动的 headless 运行" actions={<Link href="/runs" className="small">控制 →</Link>} flush>
              <RunsMini runs={d.runs} />
            </Card>
            <Card title="最近会话" sub="24 小时内的顶层会话" flush>
              <div className="tbl-wrap" style={{ maxHeight: 320 }}>
                <table className="tbl">
                  <tbody>
                    {d.recent.slice(0, 12).map((s) => (
                      <tr key={`${s.harness}:${s.id}`}>
                        <td style={{ width: 16 }}>
                          <StatusDot s={s.status} />
                        </td>
                        <td style={{ maxWidth: 260 }}>
                          <SessionLink s={s} />
                          <div className="tiny muted ellipsis">
                            <Sens>{baseName(s.project)}</Sens>
                          </div>
                        </td>
                        <td>
                          <HarnessTag h={s.harness} short />
                        </td>
                        <td className="num">{compact(s.usage.total)}</td>
                        <td className="num muted small nowrap">{ago(s.lastActivityAt, now)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {d.recent.length === 0 && <Empty title="24 小时内没有会话" />}
              </div>
            </Card>
          </div>
        </div>
      )}
    </Shell>
  );
}

function sumCost(...cs: { usd: number | null; provenance: 'native' | 'estimate' | 'unknown'; note?: string }[]) {
  const known = cs.filter((c) => c.usd !== null);
  if (!known.length) return { usd: null, provenance: 'unknown' as const };
  const unknown = cs.length - known.length;
  return {
    usd: known.reduce((a, c) => a + (c.usd ?? 0), 0),
    provenance: (cs.every((c) => c.provenance === 'native') ? 'native' : 'estimate') as 'native' | 'estimate',
    note: [unknown ? `${unknown} 组费用未知未计入` : '', ...cs.map((c) => c.note ?? '')].filter(Boolean).join('；') || undefined,
  };
}

function LiveBoard({ live, now }: { live: SessionSummary[]; now: number }) {
  if (!live.length) return <Empty title="当前没有运行中的会话">Claude Code 与 Codex 的会话开始活动后会出现在这里。</Empty>;
  const ids = new Set(live.map((s) => `${s.harness}:${s.id}`));
  const kids = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const s of live) {
    const pk = s.parentId ? `${s.harness}:${s.parentId}` : '';
    if (pk && ids.has(pk)) kids.set(pk, [...(kids.get(pk) ?? []), s]);
    else roots.push(s);
  }
  const rank = (s: SessionSummary) => (s.status === 'live' ? 0 : 1);
  roots.sort((a, b) => rank(a) - rank(b) || b.lastActivityAt.localeCompare(a.lastActivityAt));
  return (
    <div style={{ maxHeight: 520, overflow: 'auto' }}>
      {roots.map((s) => {
        const ch = [...(kids.get(`${s.harness}:${s.id}`) ?? [])].sort((a, b) => rank(a) - rank(b) || b.lastActivityAt.localeCompare(a.lastActivityAt));
        return (
          <div className={`live-card ${s.status === 'live' ? '' : 'idle'}`} key={`${s.harness}:${s.id}`}>
            <div style={{ paddingTop: 4 }}>
              <StatusDot s={s.status} pulse />
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="row" style={{ minWidth: 0 }}>
                <SessionLink s={s} className="grow" />
              </div>
              <div className="row small muted wrap" style={{ gap: 10, marginTop: 2 }}>
                <HarnessTag h={s.harness} short />
                {s.parentId && (
                  <span className="chip" style={{ height: 18 }}>
                    子代理{s.agentRole ? ` · ${ROLE_LABEL[normRole(s.agentRole)] ?? normRole(s.agentRole)}` : ''}
                  </span>
                )}
                <Sens>{baseName(s.project)}</Sens>
                {s.model && <span className="mono">{s.model}</span>}
                <span>{compact(s.requests)} 请求</span>
                {s.errors > 0 && <span style={{ color: 'var(--crit-ink)' }} title="整个会话累计的工具/请求错误数">累计 {s.errors} 错误</span>}
              </div>
            </div>
            <div className="right small muted nowrap" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
              <span>{ago(s.lastActivityAt, now)}</span>
              <Occupancy s={s} width={64} />
            </div>
            <div />
            <div style={{ gridColumn: '2 / 4', minWidth: 0 }}>
              {s.liveDetail ? (
                <div className="doing sensitive" title={s.liveDetail}>
                  ▸ {s.liveDetail}
                </div>
              ) : (
                <div className="tiny faint">（没有当前工具信息{s.statusSource ? ` · 状态来源：${s.statusSource}` : ''}）</div>
              )}
              {ch.length > 0 && (
                <div className="live-child" style={{ marginTop: 6 }}>
                  {ch.map((c) => (
                    <div key={c.id} className="row small" style={{ minWidth: 0 }}>
                      <StatusDot s={c.status} pulse />
                      <span className="chip sq" style={{ height: 18, flex: 'none' }} title={c.agentRole ?? '子代理'}>
                        <i className="dot" style={{ background: roleColor(c.agentRole) }} />
                        {c.agentRole ? (ROLE_LABEL[normRole(c.agentRole)] ?? normRole(c.agentRole)) : '子代理'}
                      </span>
                      <Link href={sessionHref(c)} className="ellipsis" style={{ maxWidth: 200 }}>
                        <Sens>{sessionName(c)}</Sens>
                      </Link>
                      <span className="mono muted ellipsis grow">
                        <Sens>{trunc(c.liveDetail, 120)}</Sens>
                      </span>
                      <span className="muted nowrap">{ago(c.lastActivityAt, now)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Uses the overview's live + 24h sessions only (not all sessions): enough for "running now" and the 24h staleness cut. */
function ActiveTasks({ tasks, sessions, now }: { tasks: ThalirisTaskSummary[]; sessions: SessionSummary[]; now: number }) {
  const act = useMemo(() => taskActivityFrom(sessions), [sessions]);
  if (!tasks.length) return <Empty title="没有进行中的 Thaliris 任务" />;
  const seen = (t: ThalirisTaskSummary) => taskLastSeen(t, act?.get(t.id));
  const sorted = [...tasks].sort((a, b) => ((act?.get(b.id)?.live ?? 0) > 0 ? 1 : 0) - ((act?.get(a.id)?.live ?? 0) > 0 ? 1 : 0) || (seen(b) ?? '').localeCompare(seen(a) ?? ''));
  const fresh = sorted.filter((t) => (act?.get(t.id)?.live ?? 0) > 0 || now - Date.parse(seen(t) ?? '1970') <= STALE_MS);
  const stale = sorted.length - fresh.length;
  return (
    <div style={{ maxHeight: 340, overflow: 'auto' }}>
      {fresh.length === 0 && <Empty title="24 小时内没有活动的任务">账本中有 {tasks.length} 个 ACTIVE 任务，但都没有近期活动。</Empty>}
      {fresh.slice(0, 8).map((t) => {
        const a = act?.get(t.id);
        return (
          <Link key={t.id} href={`/thaliris/${t.id}`} className="task-line">
            <div className="row" style={{ minWidth: 0 }}>
              <span className="ellipsis grow" style={{ fontWeight: 550 }}>
                <Sens>{t.goal ?? t.id}</Sens>
              </span>
              <LiveCount a={a} />
            </div>
            <div className="row small muted wrap" style={{ gap: 10, marginTop: 2 }}>
              {t.harness && <HarnessTag h={t.harness} short />}
              <span>{t.counts.handoffs} 交接</span>
              <span>{t.counts.requirements} 需求</span>
              {t.counts.openObservations > 0 && <span style={{ color: 'var(--warn-ink)' }}>{t.counts.openObservations} 待处理观察</span>}
              {t.counts.unresolvedJudgments > 0 && <span style={{ color: 'var(--warn-ink)' }}>{t.counts.unresolvedJudgments} 未决判断</span>}
              <span className="grow" />
              <span className="nowrap">{ago(seen(t), now)}</span>
            </div>
          </Link>
        );
      })}
      {stale > 0 && (
        <Link href="/thaliris" className="task-line small muted" style={{ display: 'block' }}>
          另有 {stale} 个 ACTIVE 任务超过 24 小时没有活动 →
        </Link>
      )}
    </div>
  );
}

function RunsMini({ runs }: { runs: RunInfo[] }) {
  if (!runs.length)
    return (
      <Empty title="还没有 Run">
        在 <Link href="/runs">控制</Link> 页可以启动一次 headless 运行。
      </Empty>
    );
  return (
    <table className="tbl">
      <tbody>
        {runs.slice(0, 8).map((r) => (
          <tr key={r.id}>
            <td style={{ width: 16 }}>
              <StatusDot s={r.status === 'running' || r.status === 'starting' ? 'live' : r.status === 'failed' ? 'unknown' : 'ended'} pulse />
            </td>
            <td>
              <Link href={`/runs/${r.id}`} className="mono small">
                {r.id}
              </Link>
              <div className="tiny muted ellipsis" style={{ maxWidth: 280 }}>
                <Sens>{trunc(r.prompt, 90)}</Sens>
              </div>
            </td>
            <td>
              <HarnessTag h={r.harness} short />
            </td>
            <td className="small">{r.status}</td>
            <td className="num small">{r.usage ? compact(r.usage.total) : <Prov p="unknown" />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

