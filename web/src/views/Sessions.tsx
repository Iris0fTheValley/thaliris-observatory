import { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useLocation, useSearch } from 'wouter';
import type { SessionStatus, SessionSummary } from '../lib/api.ts';
import { useSessions, useTasks } from '../lib/api.ts';
import { ago, baseName, compact, normRole, ROLE_LABEL, sessionName, usd } from '../lib/format.ts';
import { roleColor } from '../lib/colors.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Empty, ErrorBox, HarnessTag, Loading, Prov, Sens, Seg, StatusDot } from '../components/ui.tsx';
import { Occupancy, sessionHref } from '../components/domain.tsx';
import { IconChevron, IconSearch } from '../components/icons.tsx';

type F = { h: string; st: string; proj: string; task: string; q: string; since: string; sort: string };
const DEF: F = { h: 'all', st: 'all', proj: '', task: '', q: '', since: 'all', sort: 'recent' };
const key = (s: SessionSummary) => `${s.harness}:${s.id}`;
const SINCE_MS: Record<string, number> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5 };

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
  const ss = useSessions();
  const tasks = useTasks();
  const now = useNow(15_000);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [manual, setManual] = useState(false);

  const model = useMemo(() => {
    const all = ss.data ?? [];
    const byKey = new Map(all.map((s) => [key(s), s]));
    const kids = new Map<string, SessionSummary[]>();
    for (const s of all) if (s.parentId && byKey.has(`${s.harness}:${s.parentId}`)) kids.set(`${s.harness}:${s.parentId}`, [...(kids.get(`${s.harness}:${s.parentId}`) ?? []), s]);
    const roots = all.filter((s) => !s.parentId || !byKey.has(`${s.harness}:${s.parentId}`));
    const projects = [...new Set(all.filter((s) => !s.parentId).map((s) => s.project))].sort();
    const subtree = new Map<string, { tokens: number; cost: number | null; n: number }>();
    const sum = (s: SessionSummary): { tokens: number; cost: number | null; n: number } => {
      const k = key(s);
      const c = subtree.get(k);
      if (c) return c;
      let tokens = s.usage.total;
      let cost = s.cost.usd;
      let n = 1;
      for (const ch of kids.get(k) ?? []) {
        const r = sum(ch);
        tokens += r.tokens;
        cost = cost === null || r.cost === null ? (cost ?? r.cost) : cost + r.cost;
        n += r.n;
      }
      const out = { tokens, cost, n };
      subtree.set(k, out);
      return out;
    };
    for (const s of all) sum(s);
    return { all, byKey, kids, roots, projects, subtree };
  }, [ss.data]);

  const filtering = f.h !== 'all' || f.st !== 'all' || !!f.proj || !!f.task || !!f.q || f.since !== 'all';
  const { rows, matchCount, matchTokens, matchCost, autoExpanded } = useMemo(() => {
    const q = f.q.toLowerCase();
    const sinceT = SINCE_MS[f.since] ? Date.now() - SINCE_MS[f.since] : 0;
    const match = (s: SessionSummary) =>
      (f.h === 'all' || s.harness === f.h) &&
      (f.st === 'all' || s.status === f.st || (f.st === 'active' && (s.status === 'live' || s.status === 'idle'))) &&
      (!f.proj || s.project === f.proj) &&
      (!f.task || s.thalirisTaskId === f.task) &&
      (!sinceT || Date.parse(s.lastActivityAt) >= sinceT) &&
      (!q || [s.id, s.title, s.project, s.model, s.agentRole, s.agentNickname, s.thalirisTaskId].some((v) => v?.toLowerCase().includes(q)));
    const matched = new Set<string>();
    const shown = new Set<string>();
    const auto = new Set<string>();
    let tokens = 0;
    let cost = 0;
    for (const s of model.all) {
      if (!match(s)) continue;
      matched.add(key(s));
      tokens += s.usage.total;
      cost += s.cost.usd ?? 0;
      let cur: SessionSummary | undefined = s;
      while (cur) {
        shown.add(key(cur));
        const p: SessionSummary | undefined = cur.parentId ? model.byKey.get(`${cur.harness}:${cur.parentId}`) : undefined;
        if (p && filtering && cur !== s) auto.add(key(cur));
        if (p && filtering) auto.add(key(p));
        cur = p;
      }
    }
    // when filtering, only expand parents whose matching descendants are not themselves the parent
    const sortFn = (a: SessionSummary, b: SessionSummary) =>
      f.sort === 'tokens'
        ? model.subtree.get(key(b))!.tokens - model.subtree.get(key(a))!.tokens
        : f.sort === 'cost'
          ? (model.subtree.get(key(b))!.cost ?? -1) - (model.subtree.get(key(a))!.cost ?? -1)
          : b.lastActivityAt.localeCompare(a.lastActivityAt);
    const exp = manual || !filtering ? expanded : new Set([...auto, ...expanded]);
    const out: { s: SessionSummary; depth: number; dim: boolean; hasKids: boolean; open: boolean }[] = [];
    const walk = (list: SessionSummary[], depth: number) => {
      for (const s of [...list].sort(sortFn)) {
        const k = key(s);
        if (!shown.has(k)) continue;
        const ch = model.kids.get(k) ?? [];
        const visibleKids = ch.filter((c) => shown.has(key(c)));
        const open = exp.has(k);
        out.push({ s, depth, dim: filtering && !matched.has(k), hasKids: visibleKids.length > 0, open });
        if (open) walk(visibleKids, depth + 1);
      }
    };
    walk(model.roots, 0);
    return { rows: out, matchCount: matched.size, matchTokens: tokens, matchCost: cost, autoExpanded: exp };
  }, [model, f, expanded, manual, filtering]);

  const toggle = (k: string) => {
    const n = new Set(autoExpanded);
    if (n.has(k)) n.delete(k);
    else n.add(k);
    setManual(true);
    setExpanded(n);
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => 36, overscan: 12 });
  const taskOpts = (tasks.data ?? []).map((t) => ({ id: t.id, label: `${t.status === 'ACTIVE' ? '● ' : ''}${(t.goal ?? t.id).slice(0, 60)}` }));

  return (
    <Shell title="会话" actions={<span className="small muted hide-sm">{ss.data ? `${ss.data.length} 个会话（含子代理）` : ''}</span>} flush>
      <div style={{ padding: '12px 16px 0' }}>
        <div className="toolbar">
          <div className="search">
            <IconSearch />
            <input className="input" placeholder="搜索标题 / 项目 / 模型 / 角色 / id" value={f.q} onChange={(e) => set({ q: e.target.value })} aria-label="搜索会话" />
          </div>
          <Seg value={f.h} onChange={(h) => set({ h })} label="harness" options={[{ v: 'all', l: '全部' }, { v: 'claude', l: 'Claude' }, { v: 'codex', l: 'Codex' }]} />
          <Seg value={f.st} onChange={(st) => set({ st })} label="状态" options={[{ v: 'all', l: '任意状态' }, { v: 'active', l: '活跃' }, { v: 'live', l: '运行中' }, { v: 'ended', l: '已结束' }]} />
          <Seg value={f.since} onChange={(since) => set({ since })} label="时间" options={[{ v: 'all', l: '全部时间' }, { v: '24h', l: '24h' }, { v: '7d', l: '7 天' }, { v: '30d', l: '30 天' }]} />
          <select className="input sensitive" value={f.proj} onChange={(e) => set({ proj: e.target.value })} aria-label="项目" style={{ maxWidth: 220 }}>
            <option value="">所有项目</option>
            {model.projects.map((p) => (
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
            <button className="btn ghost sm" onClick={() => { nav('/sessions', { replace: true }); setManual(false); setExpanded(new Set()); }}>
              清除筛选
            </button>
          )}
        </div>
        <div className="row small muted" style={{ marginBottom: 8, gap: 14 }}>
          <span>
            匹配 <b className="num" style={{ color: 'var(--ink)' }}>{matchCount}</b> 个
          </span>
          <span>
            token <span className="num">{compact(matchTokens)}</span> <Prov p="native" />
          </span>
          <span>
            费用 <span className="num">{usd(matchCost)}</span> <Prov p="estimate" note="按价格表估算；未定价模型不计入" />
          </span>
          <span className="grow" />
          <button className="linkbtn" onClick={() => { setManual(true); setExpanded(new Set(model.all.filter((s) => model.kids.has(key(s))).map(key))); }}>
            展开全部
          </button>
          <button className="linkbtn" onClick={() => { setManual(true); setExpanded(new Set()); }}>
            折叠全部
          </button>
        </div>
      </div>
      <div className="card" style={{ margin: '0 16px 16px', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {ss.error && <ErrorBox error={ss.error} />}
        {!ss.data && !ss.error && <Loading rows={10} />}
        {ss.data && (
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
                const s = r.s;
                const st = model.subtree.get(key(s))!;
                return (
                  <div
                    key={key(s)}
                    className={`vt-row sess-grid ${r.dim ? 'dim' : ''}`}
                    style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${vi.start}px)` }}
                    onClick={() => nav(sessionHref(s))}
                  >
                    <span className="row" style={{ minWidth: 0, paddingLeft: r.depth * 18, gap: 6 }}>
                      {r.hasKids ? (
                        <button
                          className={`tree-toggle ${r.open ? 'open' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggle(key(s));
                          }}
                          aria-label={r.open ? '折叠' : '展开'}
                          aria-expanded={r.open}
                        >
                          <IconChevron />
                        </button>
                      ) : (
                        <span style={{ width: 16, flex: 'none' }} />
                      )}
                      <StatusDot s={s.status as SessionStatus} pulse />
                      {s.parentId && <i title={s.agentRole ?? '子代理'} style={{ width: 8, height: 8, borderRadius: 2, background: roleColor(s.agentRole), flex: 'none' }} />}
                      <span className="ellipsis" title={s.title ?? s.id}>
                        <Sens>{sessionName(s)}</Sens>
                      </span>
                      {s.agentRole && <span className="chip hide-sm" style={{ height: 18 }}>{ROLE_LABEL[normRole(s.agentRole)] ?? normRole(s.agentRole)}</span>}
                      {s.thalirisTaskId && !s.parentId && <span className="chip accent hide-sm" style={{ height: 18 }}>Thaliris</span>}
                      {r.hasKids && <span className="tiny muted nowrap">{(model.kids.get(key(s)) ?? []).length} 子</span>}
                    </span>
                    <span className="c-h">
                      <HarnessTag h={s.harness} short />
                    </span>
                    <span className="ellipsis muted c-proj" title={s.project}>
                      <Sens>{baseName(s.project)}</Sens>
                    </span>
                    <span className="ellipsis mono muted c-model" title={(s.models ?? []).join(', ')}>
                      {s.model ?? '—'}
                    </span>
                    <span className="num right c-n">{compact(s.requests)}</span>
                    <span className="num right c-n">{compact(s.toolCalls)}</span>
                    <span className="num right c-n" style={{ color: s.errors ? 'var(--crit-ink)' : 'var(--ink-4)' }}>
                      {s.errors || '·'}
                    </span>
                    <span className="num right" title={st.n > 1 ? `含 ${st.n - 1} 个子代理合计：${compact(st.tokens)}` : undefined}>
                      {compact(s.usage.total)}
                      {st.n > 1 && <span className="tiny muted hide-sm"> / Σ{compact(st.tokens)}</span>}
                    </span>
                    <span className="num right c-cost">{s.cost.usd === null ? <span className="val-unknown">未知</span> : usd(s.cost.usd)}</span>
                    <span className="c-ctx">
                      <Occupancy s={s} width={50} />
                    </span>
                    <span className="num right muted small nowrap">{ago(s.lastActivityAt, now)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Shell>
  );
}
