import { useMemo, useState } from 'react';
import { Link, useLocation } from 'wouter';
import type { ThalirisHandoff, ThalirisTaskDetail } from '../lib/api.ts';
import { useSessions, useTask, useTasks } from '../lib/api.ts';
import { ago, baseName, compact, dateTime, duration, fullTime, normRole, ROLE_LABEL } from '../lib/format.ts';
import { roleColor, SLOTS, OTHER } from '../lib/colors.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, CopyText, Empty, ErrorBox, HarnessTag, Legend, Loading, Prov, Sens, Seg, Stat, TipRows, tip } from '../components/ui.tsx';
import { sessionHref } from '../components/domain.tsx';
import { IconAlert, IconCheck, IconInfo, IconSearch, IconX } from '../components/icons.tsx';

// ------------------------------------------------------------------ list

export function TasksView() {
  const q = useTasks();
  const [, nav] = useLocation();
  const [st, setSt] = useState('all');
  const [text, setText] = useState('');
  const now = useNow(60_000);
  const list = (q.data ?? []).filter((t) => (st === 'all' || t.status === st) && (!text || [t.id, t.goal, t.milestone, t.workspace].some((v) => v?.toLowerCase().includes(text.toLowerCase()))));
  const statuses = [...new Set((q.data ?? []).map((t) => t.status))];
  const tot = q.data ?? [];
  return (
    <Shell title="Thaliris 调度">
      {q.error && <ErrorBox error={q.error} />}
      {!q.data && !q.error && <Loading rows={8} />}
      {q.data && (
        <div className="stack">
          <Card flush>
            <div className="stat-strip">
              <Stat label="任务" value={tot.length} foot={statuses.map((s) => `${s} ${tot.filter((t) => t.status === s).length}`).join(' · ')} />
              <Stat label="进行中" value={tot.filter((t) => t.status === 'ACTIVE').length} />
              <Stat label="交接 (handoff)" value={compact(tot.reduce((a, t) => a + t.counts.handoffs, 0))} foot="所有任务合计" />
              <Stat label="待处理观察" value={tot.reduce((a, t) => a + t.counts.openObservations, 0)} foot={`${tot.reduce((a, t) => a + t.counts.unresolvedJudgments, 0)} 个未解决判断`} />
            </div>
          </Card>
          <div className="toolbar" style={{ marginBottom: 0 }}>
            <div className="search">
              <IconSearch />
              <input className="input" placeholder="搜索目标 / 里程碑 / 工作区 / id" value={text} onChange={(e) => setText(e.target.value)} aria-label="搜索任务" />
            </div>
            <Seg value={st} onChange={setSt} options={[{ v: 'all', l: '全部' }, ...statuses.map((s) => ({ v: s, l: s }))]} label="状态" />
          </div>
          <Card flush>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>状态</th>
                    <th>目标</th>
                    <th className="hide-sm">里程碑</th>
                    <th className="hide-sm">工作区</th>
                    <th>Harness</th>
                    <th className="num">需求</th>
                    <th className="num">交接</th>
                    <th className="num">待处理观察</th>
                    <th className="num">未解决判断</th>
                    <th className="num" title="state.json 文件修改时间，不是账本时间戳">更新（文件时间）</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((t) => (
                    <tr key={t.id} className="clickable" onClick={() => nav(`/thaliris/${t.id}`)}>
                      <td>
                        <TaskStatus s={t.status} />
                      </td>
                      <td style={{ maxWidth: 420 }}>
                        <div className="ellipsis" style={{ fontWeight: 550 }}>
                          <Sens>{t.goal ?? '（无目标描述）'}</Sens>
                        </div>
                        <div className="tiny faint mono">{t.id.slice(0, 8)} · rev {t.revision}</div>
                      </td>
                      <td className="hide-sm ellipsis" style={{ maxWidth: 200 }}>
                        <Sens>{t.milestone ?? '—'}</Sens>
                      </td>
                      <td className="hide-sm muted ellipsis" style={{ maxWidth: 160 }} title={t.workspace}>
                        <Sens>{baseName(t.workspace)}</Sens>
                      </td>
                      <td>{t.harness ? <HarnessTag h={t.harness} short /> : <span className="faint">—</span>}</td>
                      <td className="num">{t.counts.requirements}</td>
                      <td className="num">{t.counts.handoffs}</td>
                      <td className="num" style={{ color: t.counts.openObservations ? 'var(--warn-ink)' : undefined }}>
                        {t.counts.openObservations}
                      </td>
                      <td className="num">{t.counts.unresolvedJudgments}</td>
                      <td className="num small muted" title={t.updatedAt ? fullTime(t.updatedAt) : undefined}>
                        {ago(t.updatedAt, now)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {list.length === 0 && <Empty title="没有匹配的任务" />}
            </div>
          </Card>
        </div>
      )}
    </Shell>
  );
}

function TaskStatus({ s }: { s: string }) {
  const cls = s === 'ACTIVE' ? 'accent' : s === 'DONE' ? '' : 'warn';
  return <span className={`chip ${cls}`}>{s}</span>;
}

// ------------------------------------------------------------------ detail

export function TaskDetailView({ id }: { id: string }) {
  const q = useTask(id);
  const t = q.data;
  return (
    <Shell
      crumbs={
        <>
          <Link href="/thaliris">Thaliris 调度</Link>
          <span>/</span>
        </>
      }
      title={t ? <Sens>{t.goal ?? t.id}</Sens> : id.slice(0, 8)}
      actions={t && <TaskStatus s={t.status} />}
    >
      {q.error && <ErrorBox error={q.error} />}
      {!t && !q.error && <Loading rows={10} />}
      {t && <TaskBody t={t} />}
    </Shell>
  );
}

function TaskBody({ t }: { t: ThalirisTaskDetail }) {
  return (
    <div className="stack">
      <div className="row wrap small muted" style={{ gap: 12 }}>
        <span className="mono">
          {t.id} <CopyText text={t.id} />
        </span>
        <span>rev {t.revision}</span>
        {t.milestone && (
          <span>
            里程碑：<Sens>{t.milestone}</Sens>
          </span>
        )}
        {t.executionMode && <span>模式：{t.executionMode}</span>}
        {t.harness && <HarnessTag h={t.harness} />}
        <span className="mono sensitive" title={t.workspace}>
          {t.workspace}
        </span>
        {t.controllerSessionId && t.harness && (
          <Link href={sessionHref({ harness: t.harness, id: t.controllerSessionId })} className="chip accent">
            Controller 会话 →
          </Link>
        )}
        <Link href={`/sessions?task=${encodeURIComponent(t.id)}`} className="chip">
          关联会话
        </Link>
      </div>
      <Facts t={t} />
      <Dispatch t={t} />
      <div className="grid cols-2">
        <Matrix t={t} />
        <Observations t={t} />
      </div>
      <div className="grid cols-3">
        <ListCard title="进行中的工作" items={t.activeWork} empty="没有记录进行中的工作" />
        <ListCard title="待处理" items={t.pending} empty="没有待处理项" />
        <Records t={t} />
      </div>
    </div>
  );
}

function Facts({ t }: { t: ThalirisTaskDetail }) {
  const f = t.facts;
  const items: { k: string; v?: string; src: string; icon: React.ReactNode }[] = [
    { k: 'Core status', v: f.coreStatus, src: 'Controller 账本中的任务状态', icon: <IconInfo width={12} height={12} /> },
    { k: '原生完成 (native completed)', v: f.nativeCompleted, src: 'harness 报告的派发结束情况（≠ 工作被接受）', icon: <IconCheck width={12} height={12} /> },
    { k: '测试 (tests)', v: f.tests, src: '账本中记录的测试结果', icon: <IconCheck width={12} height={12} /> },
    { k: '产品验收 (product acceptance)', v: f.productAcceptance, src: 'Controller 对需求的判断（只有 Controller 能做出）', icon: <IconCheck width={12} height={12} /> },
  ];
  return (
    <Card title="四项独立事实" sub="不合并为单一的「完成」：原生完成 ≠ 测试通过 ≠ 产品验收">
      <div className="facts" style={{ margin: '-12px -14px' }}>
        {items.map((it) => (
          <div className="fact" key={it.k}>
            <div className="k">
              {it.icon}
              {it.k}
            </div>
            <div className="v">{it.v ? <Sens>{it.v}</Sens> : <span className="val-unknown">未报告 <Prov p="unknown" note="账本里没有这一项的记录" /></span>}</div>
            <div className="src">{it.src}</div>
          </div>
        ))}
      </div>
    </Card>
  );
}

const ACTIVE_NS = new Set(['running', 'started', 'launched', 'pending_init']);
const BAD_NS = new Set(['errored', 'not_found', 'interrupted']);
function nsClass(ns?: string) {
  if (!ns) return '';
  if (ns === 'completed') return 'good';
  if (ACTIVE_NS.has(ns)) return 'accent';
  if (BAD_NS.has(ns)) return 'crit';
  return '';
}
function NativeStatus({ ns }: { ns?: string }) {
  if (!ns) return <span className="chip" style={{ borderStyle: 'dashed', color: 'var(--ink-3)' }}>未知</span>;
  return (
    <span className={`chip ${nsClass(ns)}`}>
      {ns === 'completed' ? <IconCheck width={11} height={11} /> : BAD_NS.has(ns) ? <IconX width={11} height={11} /> : ACTIVE_NS.has(ns) ? <span className="sdot live" style={{ width: 6, height: 6 }} /> : null}
      {ns}
    </span>
  );
}

function orderHandoffs(hs: ThalirisHandoff[]): { h: ThalirisHandoff; depth: number }[] {
  const ids = new Set(hs.map((h) => h.id));
  const kids = new Map<string, ThalirisHandoff[]>();
  const roots: ThalirisHandoff[] = [];
  for (const h of hs) {
    if (h.parentHandoffId && ids.has(h.parentHandoffId)) kids.set(h.parentHandoffId, [...(kids.get(h.parentHandoffId) ?? []), h]);
    else roots.push(h);
  }
  const by = (a: ThalirisHandoff, b: ThalirisHandoff) => (a.startedAt ?? '9').localeCompare(b.startedAt ?? '9');
  const out: { h: ThalirisHandoff; depth: number }[] = [];
  const walk = (l: ThalirisHandoff[], d: number) => {
    for (const h of [...l].sort(by)) {
      out.push({ h, depth: d });
      walk(kids.get(h.id) ?? [], d + 1);
    }
  };
  walk(roots, 0);
  return out;
}

function Dispatch({ t }: { t: ThalirisTaskDetail }) {
  const now = useNow(5000);
  const sessions = useSessions();
  const [roleF, setRoleF] = useState<string>('all');
  const ordered = useMemo(() => orderHandoffs(t.handoffs), [t.handoffs]);
  const roles = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of t.handoffs) m.set(normRole(h.role) || '(未知角色)', (m.get(normRole(h.role) || '(未知角色)') ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [t.handoffs]);
  const statuses = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of t.handoffs) m.set(h.nativeStatus ?? '未知', (m.get(h.nativeStatus ?? '未知') ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [t.handoffs]);
  const times = t.handoffs.flatMap((h) => [h.startedAt, h.endedAt].filter(Boolean).map((x) => Date.parse(x!)));
  const t0 = times.length ? Math.min(...times) : 0;
  const anyOpen = t.handoffs.some((h) => h.startedAt && !h.endedAt && ACTIVE_NS.has(h.nativeStatus ?? ''));
  const t1 = times.length ? Math.max(...times, anyOpen ? now : 0) : 1;
  const span = Math.max(1, t1 - t0);
  const sesByKey = useMemo(() => new Map((sessions.data ?? []).map((s) => [`${s.harness}:${s.id}`, s])), [sessions.data]);
  const rows = ordered.filter(({ h }) => roleF === 'all' || (normRole(h.role) || '(未知角色)') === roleF);
  const ROLE_ORDER = ['investigator', 'implementer', 'focused-implementer', 'reviewer', 'reasoning-specialist', 'verifier', 'curator'];
  const roleCol = (r: string) => (ROLE_ORDER.includes(r) ? SLOTS[ROLE_ORDER.indexOf(r)] : OTHER);
  const grid = '118px minmax(150px, 1.2fr) minmax(130px, 1fr) 96px minmax(160px, 3fr) 70px 64px';

  return (
    <Card
      title="调度"
      sub={`Controller → ${t.handoffs.length} 个交接 (handoff)`}
      flush
      actions={<Seg value={roleF} onChange={setRoleF} options={[{ v: 'all', l: '全部角色' }, ...roles.slice(0, 6).map(([r]) => ({ v: r, l: ROLE_LABEL[r] ?? r }))]} label="角色筛选" />}
    >
      {t.handoffs.length === 0 ? (
        <Empty title="还没有交接">Controller 尚未派发任何角色子代理。</Empty>
      ) : (
        <>
          <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--line)' }} className="grid cols-2">
            <div>
              <div className="small muted" style={{ marginBottom: 6 }}>
                角色分布
              </div>
              <div style={{ display: 'flex', gap: 2, height: 12, borderRadius: 3, overflow: 'hidden' }}>
                {roles.map(([r, n]) => (
                  <div
                    key={r}
                    style={{ flex: n, background: roleCol(r), minWidth: 3 }}
                    onMouseMove={(e) => tip.show(e, <TipRows title={ROLE_LABEL[r] ?? r} rows={[{ k: '交接数', v: n }]} />)}
                    onMouseLeave={() => tip.hide()}
                  />
                ))}
              </div>
              <div style={{ marginTop: 6 }}>
                <Legend items={roles.map(([r, n]) => ({ key: r, label: `${ROLE_LABEL[r] ?? r} ${n}`, color: roleCol(r) }))} />
              </div>
            </div>
            <div>
              <div className="small muted" style={{ marginBottom: 6 }}>
                原生状态 (native status)
              </div>
              <div className="row wrap" style={{ gap: 6 }}>
                {statuses.map(([s, n]) => (
                  <span key={s} className="row" style={{ gap: 4 }}>
                    <NativeStatus ns={s === '未知' ? undefined : s} />
                    <span className="small num">{n}</span>
                  </span>
                ))}
              </div>
              <div className="tiny faint" style={{ marginTop: 6 }}>
                原生状态只说明进程/派发是否结束，不代表工作被 Controller 接受。
              </div>
            </div>
          </div>
          <div className="tbl-wrap" style={{ maxHeight: 560 }}>
            <div style={{ minWidth: 860 }}>
              <div className="vt-head" style={{ gridTemplateColumns: grid }}>
                <span>交接</span>
                <span>角色 · 候选</span>
                <span>模型 · effort</span>
                <span>原生状态</span>
                <span className="row between">
                  <span>{t0 ? dateTime(new Date(t0).toISOString()) : '时间轴'}</span>
                  <span>{t0 ? dateTime(new Date(t1).toISOString()) : ''}</span>
                </span>
                <span className="right">耗时</span>
                <span className="right">会话</span>
              </div>
              {/* Controller root */}
              <div className="gantt-row" style={{ gridTemplateColumns: grid }}>
                <span className="mono small" style={{ fontWeight: 600 }}>Controller</span>
                <span className="small muted">{t.harness ? <HarnessTag h={t.harness} short /> : '—'}</span>
                <span className="small muted">派发 {t.handoffs.length}</span>
                <span />
                <span className="gantt-track">
                  {t0 > 0 && <span className="gantt-bar" style={{ left: 0, width: '100%', background: 'var(--grid)', top: 13, height: 4 }} />}
                </span>
                <span className="right small muted num">{t0 ? duration(span) : '—'}</span>
                <span className="right">
                  {t.controllerSessionId && t.harness ? (
                    <Link href={sessionHref({ harness: t.harness, id: t.controllerSessionId })} className="small">
                      打开
                    </Link>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              {rows.map(({ h, depth }) => {
                const r = normRole(h.role);
                const s0 = h.startedAt ? Date.parse(h.startedAt) : undefined;
                const open = s0 !== undefined && !h.endedAt && ACTIVE_NS.has(h.nativeStatus ?? '');
                const s1 = h.endedAt ? Date.parse(h.endedAt) : open ? now : undefined;
                const left = s0 !== undefined ? ((s0 - t0) / span) * 100 : 0;
                const width = s0 !== undefined && s1 !== undefined ? Math.max(0.4, ((s1 - s0) / span) * 100) : 0;
                const ses = h.sessionId && h.harness ? sesByKey.get(`${h.harness}:${h.sessionId}`) : undefined;
                return (
                  <div key={h.id} className="gantt-row" style={{ gridTemplateColumns: grid }}>
                    <span className="mono small row" style={{ paddingLeft: depth * 12 + 10, gap: 4, minWidth: 0 }} title={h.id}>
                      <span className="faint">└</span>
                      <span className="ellipsis">{h.id.replace(/^handoff-/, '')}</span>
                    </span>
                    <span className="row small" style={{ minWidth: 0 }}>
                      <i style={{ width: 8, height: 8, borderRadius: 2, background: roleColor(h.role), flex: 'none' }} />
                      <span className="ellipsis">{ROLE_LABEL[r] ?? (r || '未知角色')}</span>
                      {h.candidate && (
                        <span className="chip" style={{ height: 17, maxWidth: 96, flexShrink: 1, overflow: 'hidden' }} title={`candidate: ${h.candidate}`}>
                          <span className="ellipsis">{h.candidate}</span>
                        </span>
                      )}
                    </span>
                    <span className="small mono muted ellipsis" title={`requested: ${h.requestedModel ?? '—'} → actual: ${h.model ?? '—'}${h.requirementRefs.length ? `\n需求：${h.requirementRefs.join(', ')}` : ''}`}>
                      {h.model ?? h.requestedModel ?? '—'}
                      {h.requestedModel && h.model && !h.model.includes(h.requestedModel) && <span className="faint"> (请求 {h.requestedModel})</span>}
                      {h.effort && <span> · {h.effort}</span>}
                    </span>
                    <span>
                      <NativeStatus ns={h.nativeStatus} />
                    </span>
                    <span className="gantt-track">
                      {width > 0 ? (
                        <span
                          className={`gantt-bar ${open ? 'open' : ''}`}
                          style={{ left: `${left}%`, width: `${width}%`, background: roleColor(h.role), outline: BAD_NS.has(h.nativeStatus ?? '') ? '1.5px solid var(--crit)' : undefined }}
                          onMouseMove={(e) =>
                            tip.show(
                              e,
                              <TipRows
                                title={`${h.id} · ${ROLE_LABEL[r] ?? r}`}
                                rows={[
                                  { k: '开始', v: fullTime(h.startedAt) },
                                  { k: '结束', v: h.endedAt ? fullTime(h.endedAt) : open ? '无结束记录（按原生状态视为未结束）' : '未知' },
                                  { k: '需求', v: h.requirementRefs.join(', ') || '—' },
                                  ...(ses ? [{ k: 'token', v: compact(ses.usage.total) }] : []),
                                ]}
                              />,
                            )
                          }
                          onMouseLeave={() => tip.hide()}
                        />
                      ) : (
                        <span className="tiny faint" style={{ lineHeight: '30px' }}>
                          无时间记录
                        </span>
                      )}
                    </span>
                    <span className="right small muted num">{s0 !== undefined && s1 !== undefined ? duration(s1 - s0) : '—'}</span>
                    <span className="right small">
                      {h.sessionId && h.harness ? (
                        <Link href={sessionHref({ harness: h.harness, id: h.sessionId })} title={ses ? `${compact(ses.usage.total)} token` : '会话'}>
                          {ses ? compact(ses.usage.total) : '打开'}
                        </Link>
                      ) : (
                        <span className="faint" title="没有找到对应的 Claude/Codex 子会话">—</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </Card>
  );
}

function outcomeClass(o: string | undefined) {
  if (!o) return 'out-unknown';
  if (o === 'satisfied') return 'out-satisfied';
  if (o === 'repair') return 'out-repair';
  if (o === 'unknown') return 'out-unknown';
  if (o === 'no-current-impact') return 'out-nci';
  return 'out-other';
}
const OUT_ICON: Record<string, React.ReactNode> = {
  satisfied: <IconCheck width={11} height={11} />,
  repair: <IconX width={11} height={11} />,
  unknown: <span>?</span>,
};

function Matrix({ t }: { t: ThalirisTaskDetail }) {
  const cands = useMemo(() => [...new Set(t.judgments.map((j) => j.candidate))], [t.judgments]);
  const refCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of t.handoffs) for (const r of h.requirementRefs) m.set(r, (m.get(r) ?? 0) + 1);
    return m;
  }, [t.handoffs]);
  if (!t.requirements.length) return <Card title="需求 × 判断"><Empty title="没有需求记录" /></Card>;
  return (
    <Card title="需求 × 判断" sub={`${t.requirements.length} 个需求 · ${t.judgments.length} 个判断 · ${cands.length} 个候选`} flush>
      <div className="tbl-wrap" style={{ maxHeight: 420 }}>
        <table className="matrix" style={{ width: '100%' }}>
          <thead>
            <tr>
              <th className="rowh">需求</th>
              <th title="引用该需求的交接数">交接</th>
              <th>最新结论</th>
              {cands.map((c) => (
                <th key={c} className="mono" title={c}>
                  {c.length > 12 ? `${c.slice(0, 11)}…` : c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.requirements.map((r) => (
              <tr key={r.id}>
                <td className="rowh" style={{ maxWidth: 260 }}>
                  <span className="mono small" style={{ fontWeight: 600 }}>{r.id}</span>{' '}
                  <span className="small muted ellipsis" style={{ display: 'inline-block', maxWidth: 200, verticalAlign: 'bottom' }} title={r.label}>
                    <Sens>{r.label}</Sens>
                  </span>
                </td>
                <td className="num small muted">{refCount.get(r.id) ?? 0}</td>
                <td>
                  <span className={`mcell ${outcomeClass(r.latestOutcome)}`}>
                    {r.latestOutcome ? OUT_ICON[r.latestOutcome] : null}
                    {r.latestOutcome ?? '未判断'}
                  </span>
                </td>
                {cands.map((c) => {
                  const js = t.judgments.filter((j) => j.requirement === r.id && j.candidate === c);
                  const last = js[js.length - 1];
                  return (
                    <td key={c}>
                      {last ? (
                        <span
                          className={`mcell ${outcomeClass(last.outcome)}`}
                          onMouseMove={(e) => tip.show(e, <div><div className="tip-title">{last.id} · {last.outcome}</div><div className="small sensitive" style={{ whiteSpace: 'pre-wrap' }}>{last.reasoning ?? '（无理由记录）'}</div>{js.length > 1 && <div className="tiny muted">共 {js.length} 个判断，显示最新</div>}</div>)}
                          onMouseLeave={() => tip.hide()}
                        >
                          {OUT_ICON[last.outcome] ?? null}
                          {last.outcome === 'no-current-impact' ? '无当前影响' : last.outcome}
                          {js.length > 1 && <sup>{js.length}</sup>}
                        </span>
                      ) : (
                        <span className="faint">·</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Observations({ t }: { t: ThalirisTaskDetail }) {
  const [showAll, setShowAll] = useState(false);
  const open = t.observations.filter((o) => !o.incorporated);
  const list = showAll ? t.observations : open;
  return (
    <Card
      title="观察 (observations)"
      sub={`${open.length} 个待处理 / 共 ${t.observations.length}`}
      actions={
        <label className="check">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> 显示已吸收
        </label>
      }
      flush
    >
      <div style={{ maxHeight: 420, overflow: 'auto' }}>
        {list.length === 0 && <Empty title={showAll ? '没有观察' : '没有待处理的观察'} />}
        {list.map((o) => (
          <div key={o.id} style={{ padding: '9px 14px', borderBottom: '1px solid var(--line)' }}>
            <div className="row small" style={{ gap: 8 }}>
              <span className="mono" style={{ fontWeight: 600 }}>{o.id}</span>
              {o.incorporated ? <span className="chip good"><IconCheck width={11} height={11} /> 已吸收</span> : <span className="chip warn"><IconAlert width={11} height={11} /> 待处理</span>}
              {o.handoffId && <span className="chip mono">{o.handoffId}</span>}
            </div>
            <ClampText text={o.text} />
            {o.sources.length > 0 && (
              <div className="tiny mono muted sensitive" style={{ marginTop: 3 }}>
                {o.sources.join(' · ')}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function ListCard({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return (
    <Card title={title} sub={String(items.length)} flush>
      <div style={{ maxHeight: 320, overflow: 'auto' }}>
        {items.length === 0 && <Empty title={empty} />}
        {items.map((x, i) => (
          <div key={i} className="small sensitive" style={{ padding: '8px 14px', borderBottom: '1px solid var(--line)', whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>
            {x}
          </div>
        ))}
      </div>
    </Card>
  );
}

function Records({ t }: { t: ThalirisTaskDetail }) {
  const kinds = [...new Set(t.records.map((r) => r.kind))];
  const [k, setK] = useState('all');
  const list = t.records.filter((r) => k === 'all' || r.kind === k);
  return (
    <Card title="记录 (records)" sub={String(t.records.length)} flush actions={kinds.length > 1 && <select className="input" value={k} onChange={(e) => setK(e.target.value)} aria-label="记录类型"><option value="all">全部类型</option>{kinds.map((x) => <option key={x} value={x}>{x}</option>)}</select>}>
      <div style={{ maxHeight: 320, overflow: 'auto' }}>
        {list.length === 0 && <Empty title="没有记录" />}
        {list.map((r) => (
          <div key={r.id} style={{ padding: '8px 14px', borderBottom: '1px solid var(--line)' }}>
            <div className="row small" style={{ gap: 6 }}>
              <span className="mono" style={{ fontWeight: 600 }}>{r.id}</span>
              <span className="chip">{r.kind}</span>
            </div>
            <div className="small sensitive" style={{ marginTop: 3, whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>
              {r.text}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

function ClampText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`small sensitive ${open ? '' : 'clamp6'}`} style={{ marginTop: 4, whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }} onClick={() => setOpen(!open)} title={open ? '点击收起' : '点击展开'}>
      {text}
    </div>
  );
}
