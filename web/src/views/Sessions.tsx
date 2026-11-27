import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useLocation, useSearch } from 'wouter';
import type { SessionStatus } from '../lib/api.ts';
import { useSessionFacets, useSessionTree, useTasks } from '../lib/api.ts';
import { ago, baseName, compact, normRole, ROLE_LABEL, sessionName, usd } from '../lib/format.ts';
import { roleColor } from '../lib/colors.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Empty, ErrorBox, HarnessTag, Loading, Prov, Sens, Seg, StatusDot } from '../components/ui.tsx';
import { Occupancy, sessionHref } from '../components/domain.tsx';
import { IconChevron, IconSearch } from '../components/icons.tsx';

type F = { h: string; st: string; proj: string; task: string; q: string; since: string; sort: string };
const DEF: F = { h: 'all', st: 'all', proj: '', task: '', q: '', since: 'all', sort: 'recent' };
const PAGE = 50;

/** Filtering, tree building, subtree sums and paging run on the server (GET /api/sessions/tree): the page holds at
 *  most PAGE·n root rows plus the children of expanded rows, never the whole session list. */
export function SessionsView() {
  const search = useSearch();
  const [, nav] = useLocation();
  const f: F = useMemo(() => {
    const p = new URLSearchParams(search);
    return { ...DEF, ...Object.fromEntries([...p.entries()].filter(([k]) => k in DEF)) } as F;
  }, [search]);
  const set = (patch: Partial<F>) => {
    const n = { ...f, ...patch };
    const p = new URLSearchParams();
    for (const k of Object.keys(DEF) as (keyof F)[]) if (n[k] !== DEF[k]) p.set(k, n[k]);
    nav(`/sessions${p.toString() ? `?${p}` : ''}`, { replace: true });
  };
  const [qText, setQText] = useState(f.q);
  useEffect(() => setQText(f.q), [f.q]);
  useEffect(() => {
    if (qText === f.q) return;
    const t = window.setTimeout(() => set({ q: qText }), 250);
    return () => clearTimeout(t);
  }, [qText]); // eslint-disable-line react-hooks/exhaustive-deps

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [expandAll, setExpandAll] = useState(false);
  const [manual, setManual] = useState(false);
  const [pages, setPages] = useState(1);
  const filterKey = `${f.h}|${f.st}|${f.proj}|${f.task}|${f.q}|${f.since}|${f.sort}`;
  useEffect(() => {
    setExpanded(new Set());
    setExpandAll(false);
    setManual(false);
    setPages(1);
  }, [filterKey]);

  const filtering = f.h !== 'all' || f.st !== 'all' || !!f.proj || !!f.task || !!f.q || f.since !== 'all';
  const ss = useSessionTree({
    harness: f.h,
    status: f.st,
    project: f.proj || undefined,
    task: f.task || undefined,
    q: f.q || undefined,
    since: f.since,
    sort: f.sort,
    limit: PAGE * pages,
    expand: expandAll ? '*' : [...expanded].sort().join(',') || undefined,
    auto: filtering && !manual,
  });
  const facets = useSessionFacets();
  const tasks = useTasks();
  const now = useNow(15_000);
  const d = ss.data;
  const rows = d?.rows ?? [];
  const shownRoots = rows.filter((r) => r.treeDepth === 0).length;

  const toggle = (k: string) => {
    const n = new Set(rows.filter((r) => r.open).map((r) => r.key));
    if (n.has(k)) n.delete(k);
    else n.add(k);
    setManual(true);
    setExpandAll(false);
    setExpanded(n);
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => 36, overscan: 12 });
  const taskOpts = (tasks.data ?? []).map((t) => ({ id: t.id, label: `${t.status === 'ACTIVE' ? '● ' : ''}${(t.goal ?? t.id).slice(0, 60)}` }));
  const projects = useMemo(() => [...(facets.data?.projects ?? [])].sort(), [facets.data]);
  const mc = d?.matched.cost;

  return (
    <Shell title="会话" actions={<span className="small muted hide-sm">{d ? `${d.total} 个会话（含子代理）` : ''}</span>} flush>
      <div style={{ padding: '12px 16px 0' }}>
        <div className="toolbar">
          <div className="search">
            <IconSearch />
            <input className="input" placeholder="搜索标题 / 项目 / 模型 / 角色 / id" value={qText} onChange={(e) => setQText(e.target.value)} aria-label="搜索会话" />
          </div>
          <Seg value={f.h} onChange={(h) => set({ h })} label="harness" options={[{ v: 'all', l: '全部' }, { v: 'claude', l: 'Claude' }, { v: 'codex', l: 'Codex' }, { v: 'antigravity', l: 'Antigravity' }]} />
          <Seg value={f.st} onChange={(st) => set({ st })} label="状态" options={[{ v: 'all', l: '任意状态' }, { v: 'active', l: '活跃' }, { v: 'live', l: '运行中' }, { v: 'ended', l: '已结束' }]} />
          <Seg value={f.since} onChange={(since) => set({ since })} label="时间" options={[{ v: 'all', l: '全部时间' }, { v: '24h', l: '24h' }, { v: '7d', l: '7 天' }, { v: '30d', l: '30 天' }]} />
          <select className="input sensitive" value={f.proj} onChange={(e) => set({ proj: e.target.value })} aria-label="项目" style={{ maxWidth: 220 }}>
            <option value="">所有项目</option>
            {f.proj && !projects.includes(f.proj) && <option value={f.proj}>{baseName(f.proj)}</option>}
            {projects.map((p) => (
              <option key={p} value={p}>
                {baseName(p)} — {p}
              </option>
            ))}
          </select>
          <select className="input sensitive" value={f.task} onChange={(e) => set({ task: e.target.value })} aria-label="Thaliris 任务" style={{ maxWidth: 240 }}>
            <option value="">所有 Thaliris 任务</option>
            {taskOpts.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
          <span className="grow" />
          <Seg value={f.sort} onChange={(sort) => set({ sort })} label="排序" options={[{ v: 'recent', l: '最近活动' }, { v: 'tokens', l: 'token' }, { v: 'cost', l: '费用' }]} />
          {filtering && (
            <button className="btn ghost sm" onClick={() => { setQText(''); nav('/sessions', { replace: true }); }}>
              清除筛选
            </button>
          )}
        </div>
        <div className="row small muted wrap" style={{ marginBottom: 8, gap: 14 }}>
          <span>
            匹配 <b className="num" style={{ color: 'var(--ink)' }}>{d ? d.matched.sessions : '…'}</b> 个
          </span>
          <span>
            token <span className="num">{d ? compact(d.matched.tokens) : '…'}</span> <Prov p="native" />
          </span>
          <span>
            费用{' '}
            {mc && mc.usd === null ? (
              <span className="val-unknown">未知</span>
            ) : (
              <span className="num">{mc ? usd(mc.usd!) : '…'}</span>
            )}{' '}
            <Prov p={mc?.usd === null ? 'unknown' : 'estimate'} note={`按价格表估算；未定价模型不计入${mc?.note ? `（${mc.note}）` : ''}`} />
          </span>
          {ss.isFetching && d && <span className="faint">更新中…</span>}
          <span className="grow" />
          <button className="linkbtn" onClick={() => { setManual(true); setExpandAll(true); setExpanded(new Set()); }}>
            展开全部
          </button>
          <button className="linkbtn" onClick={() => { setManual(true); setExpandAll(false); setExpanded(new Set()); }}>
            折叠全部
          </button>
        </div>
      </div>
      <div className="card" style={{ margin: '0 16px 16px', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {ss.error && <ErrorBox error={ss.error} />}
        {!d && !ss.error && <Loading rows={10} />}
        {d && (
          <div ref={scrollRef} style={{ overflow: 'auto', flex: 1, minHeight: 0 }}>
            <div className="vt-head sess-grid">
              <span>会话</span>
              <span className="c-h">Harness</span>
              <span className="c-proj">项目</span>
              <span className="c-model">模型</span>
              <span className="right c-n">请求</span>
              <span className="right c-n">工具</span>
              <span className="right c-n">错误</span>
              <span className="right">token</span>
              <span className="right c-cost">
                费用 <Prov p="estimate" />
              </span>
              <span className="c-ctx">上下文</span>
              <span className="right">最后活动</span>
            </div>
            {rows.length === 0 && <Empty title="没有匹配的会话">调整筛选条件试试。</Empty>}
            <div style={{ height: v.getTotalSize(), position: 'relative' }}>
              {v.getVirtualItems().map((vi) => {
                const r = rows[vi.index];
                const st = r.subtree;
                const dim = d.filtering && !r.matched;
                return (
                  <div
                    key={r.key}
                    className={`vt-row sess-grid ${dim ? 'dim' : ''}`}
                    style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${vi.start}px)` }}
                    onClick={() => nav(sessionHref(r))}
                  >
                    <span className="row" style={{ minWidth: 0, paddingLeft: r.treeDepth * 18, gap: 6 }}>
                      {r.visibleChildren > 0 ? (
                        <button
                          className={`tree-toggle ${r.open ? 'open' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggle(r.key);
                          }}
                          aria-label={r.open ? '折叠' : '展开'}
                          aria-expanded={r.open}
                        >
                          <IconChevron />
                        </button>
                      ) : (
                        <span style={{ width: 16, flex: 'none' }} />
                      )}
                      <StatusDot s={r.status as SessionStatus} pulse />
                      {r.parentId && <i title={r.agentRole ?? '子代理'} style={{ width: 8, height: 8, borderRadius: 2, background: roleColor(r.agentRole), flex: 'none' }} />}
                      <span className="ellipsis" title={r.title ?? r.id}>
                        <Sens>{sessionName(r)}</Sens>
                      </span>
                      {r.agentRole && <span className="chip hide-sm" style={{ height: 18 }}>{ROLE_LABEL[normRole(r.agentRole)] ?? normRole(r.agentRole)}</span>}
                      {r.thalirisTaskId && !r.parentId && <span className="chip accent hide-sm" style={{ height: 18 }}>Thaliris</span>}
                      {r.children > 0 && (
                        <span className="tiny muted nowrap" title={d.filtering && r.visibleChildren !== r.children ? `${r.visibleChildren} 个符合筛选` : undefined}>
                          {r.children} 子
                        </span>
                      )}
                    </span>
                    <span className="c-h">
                      <HarnessTag h={r.harness} short />
                    </span>
                    <span className="ellipsis muted c-proj" title={r.project}>
                      <Sens>{baseName(r.project)}</Sens>
                    </span>
                    <span className="ellipsis mono muted c-model" title={(r.models ?? []).join(', ')}>
                      {r.model ?? '—'}
                    </span>
                    <span className="num right c-n">{compact(r.requests)}</span>
                    <span className="num right c-n">{compact(r.toolCalls)}</span>
                    <span className="num right c-n" style={{ color: r.errors ? 'var(--crit-ink)' : 'var(--ink-4)' }}>
                      {r.errors || '·'}
                    </span>
                    <span className="num right" title={st.sessions > 1 ? `含 ${st.sessions - 1} 个子代理合计：${compact(st.tokens)}` : undefined}>
                      {compact(r.tokens)}
                      {st.sessions > 1 && <span className="tiny muted hide-sm"> / Σ{compact(st.tokens)}</span>}
                    </span>
                    <span className="num right c-cost">{r.cost.usd === null ? <span className="val-unknown">未知</span> : usd(r.cost.usd)}</span>
                    <span className="c-ctx">
                      <Occupancy s={r} width={50} />
                    </span>
                    <span className="num right muted small nowrap">{ago(r.lastActivityAt, now)}</span>
                  </div>
                );
              })}
            </div>
            {d.roots > shownRoots && (
              <div className="row small muted" style={{ justifyContent: 'center', gap: 10, padding: '10px 0 14px' }}>
                <span>
                  已显示 {shownRoots} / {d.roots} 个顶层会话
                </span>
                <button className="btn sm" onClick={() => setPages((n) => n + 1)} disabled={ss.isFetching}>
                  再加载 {Math.min(PAGE, d.roots - shownRoots)} 个
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </Shell>
  );
}
