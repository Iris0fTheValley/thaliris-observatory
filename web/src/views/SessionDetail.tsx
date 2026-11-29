import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Link } from 'wouter';
import type { ContextComposition, Harness, RequestRecord, SessionDetail, SessionSummary, TimelineEvent } from '../lib/api.ts';
import { TIMELINE_PAGE, fetchTimelinePage, isNotFound, useSessionContext, useSessionDetail, useSessionsWhere } from '../lib/api.ts';
import type { TimelineFilter } from '../lib/api.ts';
import { HARNESS_LABEL, ago, bytes, clock, compact, dateTime, duration, fullTime, int, ms, normRole, ROLE_LABEL, sessionName, usd } from '../lib/format.ts';
import { SEGMENTS, SEGMENT_BY_KIND, TOKEN_TYPES, roleColor } from '../lib/colors.ts';
import { useLive, useLocal, useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, CellBar, CopyText, CostVal, Empty, ErrorBox, HarnessTag, Legend, Loading, Prov, Sens, Seg, Stat, StatusChip, StatusDot, TipRows, Tok, Val } from '../components/ui.tsx';
import { Columns, StackArea, StackBar } from '../components/charts.tsx';
import type { ColumnDatum } from '../components/charts.tsx';
import { Occupancy, sessionHref } from '../components/domain.tsx';
import { IconAlert, IconArrowDown, IconBot, IconBrain, IconBranch, IconCompress, IconInfo, IconReturn, IconTerminal, IconUser } from '../components/icons.tsx';

type Tab = 'timeline' | 'usage' | 'context' | 'tools' | 'children';

export function SessionDetailView({ harness, id }: { harness: Harness; id: string }) {
  const head = useSessionDetail(harness, id);
  const [tab, setTab] = useLocal<Tab>('session.tab', 'timeline');
  const d = head.data;
  const s = d?.summary;
  const par = useSessionsWhere({ harness, id: s?.parentId }, !!s?.parentId, 5);
  const parent = s?.parentId ? par.data?.find((x) => x.harness === harness && x.id === s.parentId) : undefined;

  return (
    <Shell
      flush
      crumbs={
        <>
          <Link href="/sessions">会话</Link>
          <span>/</span>
          {parent && (
            <>
              <Link href={sessionHref(parent)} className="ellipsis" style={{ maxWidth: 200 }}>
                <Sens>{sessionName(parent)}</Sens>
              </Link>
              <span>/</span>
            </>
          )}
        </>
      }
      title={s ? <Sens title={s.title}>{sessionName(s)}</Sens> : id.slice(0, 12)}
      actions={s && <StatusChip s={s.status} source={s.statusSource} />}
    >
      {head.error && isNotFound(head.error) && !d && <SessionPending harness={harness} id={id} />}
      {head.error && !isNotFound(head.error) && (
        <div style={{ padding: 16 }}>
          <ErrorBox error={head.error} />
        </div>
      )}
      {!d && !head.error && <Loading rows={10} />}
      {d && s && (
        <>
          <SessionHeader d={d} />
          <div className="tabs" role="tablist">
            {(
              [
                ['timeline', '时间线', d.timelineTotal ?? d.timeline.length],
                ['usage', '用量', d.requests.length],
                ['context', '上下文组成', undefined],
                ['tools', '工具', d.toolStats.length],
                ['children', '子代理', d.children.length],
              ] as [Tab, string, number | undefined][]
            ).map(([k, l, n]) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
                {l}
                {n !== undefined && <span className="count">{int(n)}</span>}
              </button>
            ))}
          </div>
          <div className="tabpanel" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: tab === 'timeline' ? 'hidden' : 'auto' }}>
            {tab === 'timeline' && <Timeline d={d} harness={harness} id={id} />}
            {tab === 'usage' && <UsageTab d={d} />}
            {tab === 'context' && <ContextTab harness={harness} id={id} s={s} />}
            {tab === 'tools' && <ToolsTab d={d} />}
            {tab === 'children' && <ChildrenTab d={d} />}
          </div>
        </>
      )}
    </Shell>
  );
}

/** 404 is usually "not indexed yet" (a run that just started, or the index is still building): say so and keep polling. */
function SessionPending({ harness, id }: { harness: Harness; id: string }) {
  const live = useLive();
  const indexing = live.progress && live.progress.phase !== 'ready';
  return (
    <div style={{ padding: 16 }}>
      <div className="callout">
        <h4>
          <span className="sdot idle" /> 还没有索引到这个会话
        </h4>
        <div className="small muted">
          {HARNESS_LABEL[harness]} 会话 <span className="mono">{id}</span> 暂时不在索引中。
          {indexing ? ' 索引仍在建立，完成后会自动出现。' : ' 刚启动的会话要等 harness 写出第一条转录记录后才会被发现；页面每 4 秒自动重试。'}
        </div>
        <div className="small" style={{ marginTop: 8 }}>
          <Link href="/sessions">← 返回会话列表</Link>
        </div>
      </div>
    </div>
  );
}

function SessionHeader({ d }: { d: SessionDetail }) {
  const s = d.summary;
  const now = useNow(30_000);
  const dur = Date.parse(s.lastActivityAt) - Date.parse(s.startedAt);
  return (
    <div className="sess-head" style={{ padding: '12px 16px 0', flex: 'none' }}>
      <div className="row wrap small muted" style={{ gap: 10, marginBottom: 10 }}>
        <HarnessTag h={s.harness} />
        {s.parentId && (
          <span className="chip">
            <i className="dot" style={{ background: roleColor(s.agentRole) }} />
            子代理 · 深度 {s.depth}
            {s.agentRole ? ` · ${ROLE_LABEL[normRole(s.agentRole)] ?? s.agentRole}` : ''}
          </span>
        )}
        {(s.models ?? (s.model ? [s.model] : [])).map((m) => (
          <span key={m} className="chip mono">
            {m}
          </span>
        ))}
        <span className="mono ellipsis sensitive" style={{ maxWidth: 380 }} title={s.project}>
          {s.project}
        </span>
        {s.thalirisTaskId && (
          <Link href={`/thaliris/${s.thalirisTaskId}`} className="chip accent">
            Thaliris 任务 {s.thalirisRole ? `· ${s.thalirisRole}` : ''} {s.thalirisHandoffId ? `· ${s.thalirisHandoffId}` : ''}
          </Link>
        )}
        <span title={`${fullTime(s.startedAt)} → ${fullTime(s.lastActivityAt)}`}>
          {dateTime(s.startedAt)} 开始 · 持续 {duration(dur)} · 最后活动 {ago(s.lastActivityAt, now)}
        </span>
        <span className="mono faint hide-sm">
          {s.id} <CopyText text={s.id} />
        </span>
      </div>
      {s.liveDetail && (s.status === 'live' || s.status === 'idle') && (
        <div className="live-card" style={{ padding: '0 0 10px', border: 0, display: 'block' }}>
          <div className="doing sensitive">▸ {s.liveDetail}</div>
        </div>
      )}
      <div className="card" style={{ marginBottom: 12 }}>
        <div className="stat-strip">
          <Stat sm label="请求" value={<Val v={s.requests} p="native" />} foot={s.userPrompts !== undefined ? `${s.userPrompts} 次用户输入` : undefined} />
          <Stat sm label="token 合计" value={<Tok n={s.usage.total} />} foot={`输入 ${compact(s.usage.input)} · 缓存读 ${compact(s.usage.cacheRead)} · 输出 ${compact(s.usage.output)}`} />
          <Stat
            sm
            label="费用"
            value={<CostVal c={s.cost} />}
            foot={s.nativeCost ? <>Claude 自报 {usd(s.nativeCost.usd)} <Prov p="native" note={s.nativeCost.note ?? 'cost-state totalCostUSD（周期写入，可能滞后）'} /></> : '价格表估算'}
          />
          <Stat sm label="工具调用" value={<Val v={s.toolCalls} p="native" />} foot={s.errors ? <span style={{ color: 'var(--crit-ink)' }}>{s.errors} 个错误</span> : '无错误'} />
          <Stat
            sm
            label="上下文占用"
            value={s.lastContextTokens ? <Occupancy s={s} width={90} /> : <Val v={null} p="unknown" />}
            foot={s.contextWindow ? <>窗口 {compact(s.contextWindow)} <Prov p={s.contextWindowProvenance ?? 'estimate'} /></> : '窗口大小未知'}
          />
          <Stat sm label="子代理" value={s.childCount ?? d.children.length} foot={d.children.length ? `${d.children.filter((c) => c.status === 'live').length} 个运行中` : '—'} />
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ timeline

type Filter = TimelineFilter;
const FILTERS: { v: Filter; l: string }[] = [
  { v: 'all', l: '全部' },
  { v: 'chat', l: '对话' },
  { v: 'tools', l: '工具' },
  { v: 'reasoning', l: '推理' },
  { v: 'subagents', l: '子代理' },
  { v: 'errors', l: '错误' },
];

const isErr = (e: TimelineEvent) => e.kind === 'error' || !!e.tool?.isError;

function Timeline({ d, harness, id }: { d: SessionDetail; harness: Harness; id: string }) {
  const [newestFirst, setNewestFirst] = useLocal('timeline.newest', false);
  const [filter, setFilterRaw] = useState<Filter>('all');
  const [hideReasoning, setHideReasoning] = useLocal('timeline.hideReasoning', false);
  const seed = (f: Filter, newest: boolean) => new Map<number, TimelineEvent[]>(f === 'all' && !newest ? [[0, d.timeline]] : []);
  const [pages, setPages] = useState<Map<number, TimelineEvent[]>>(() => seed('all', newestFirst));
  // Filtered views page over the server's matching events; their total is only known after the first page.
  const [matched, setMatched] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [wantAll, setWantAll] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const gen = useRef(0); // bumps on filter/order change so late responses are dropped

  const unfilteredTotal = d.timelineTotal ?? d.timeline.length;
  const total = filter === 'all' ? unfilteredTotal : matched;
  const pageCount = total === undefined ? 1 : Math.max(1, Math.ceil(total / TIMELINE_PAGE));

  const reset = (f: Filter, newest: boolean) => {
    gen.current++;
    setPages(seed(f, newest));
    setMatched(undefined);
    setLoading(false);
    setErr(null);
    setWantAll(false);
  };
  const setFilter = (f: Filter) => {
    setFilterRaw(f);
    reset(f, newestFirst);
  };

  // page 0 of the unfiltered timeline always comes from the (live-refreshed) head query
  useEffect(() => {
    if (filter === 'all') setPages((p) => (p.has(0) || !newestFirst ? new Map(p).set(0, d.timeline) : p));
  }, [d.timeline]); // eslint-disable-line react-hooks/exhaustive-deps
  // a live session grows: the tail pages are stale once the total changes — drop them so they refetch
  const prevTotal = useRef(unfilteredTotal);
  useEffect(() => {
    if (prevTotal.current === unfilteredTotal) return;
    prevTotal.current = unfilteredTotal;
    const known = filter === 'all' ? unfilteredTotal - 1 : (matched ?? 1) - 1;
    const firstStale = Math.floor(Math.max(0, known) / TIMELINE_PAGE);
    setPages((m) => {
      const n = new Map(m);
      for (const k of [...n.keys()]) if ((filter !== 'all' || k > 0) && k >= firstStale) n.delete(k);
      return n;
    });
  }, [unfilteredTotal]); // eslint-disable-line react-hooks/exhaustive-deps

  // page order: oldest-first walks 0..n-1, newest-first walks n-1..0 (a filtered view first needs page 0 for its total)
  const order = useMemo(() => {
    if (total === undefined) return [0];
    return Array.from({ length: pageCount }, (_, i) => (newestFirst ? pageCount - 1 - i : i));
  }, [pageCount, newestFirst, total]);
  const loadedPrefix = useMemo(() => {
    if (total === undefined) return 0;
    let n = 0;
    while (n < order.length && pages.has(order[n])) n++;
    return n;
  }, [order, pages, total]);
  const complete = total !== undefined && loadedPrefix >= order.length;

  const loadNext = useCallback(async () => {
    if (loading || complete) return;
    const p = total === undefined ? 0 : order[loadedPrefix];
    const g = gen.current;
    setLoading(true);
    try {
      const r = await fetchTimelinePage(harness, id, p, filter);
      if (g !== gen.current) return;
      if (filter !== 'all') setMatched(r.timelineMatched ?? 0);
      setPages((m) => new Map(m).set(p, r.timeline));
    } catch (e) {
      if (g === gen.current) setErr(e);
    } finally {
      if (g === gen.current) setLoading(false);
    }
  }, [loading, complete, order, loadedPrefix, harness, id, filter, total]);

  useEffect(() => {
    if ((wantAll || total === undefined) && !complete && !loading && !err) void loadNext();
  }, [wantAll, total, complete, loading, err, loadNext]);

  const { rows, results, errorIdx } = useMemo(() => {
    const evs: TimelineEvent[] = [];
    for (let i = 0; i < loadedPrefix; i++) {
      const pg = pages.get(order[i]) ?? [];
      evs.push(...(newestFirst ? [...pg].reverse() : pg));
    }
    const calls = new Set<string>();
    const results = new Map<string, TimelineEvent>();
    for (const e of evs) {
      if (e.kind === 'tool_call' && e.tool?.id) calls.add(e.tool.id);
      if (e.kind === 'tool_result' && e.tool?.id) results.set(e.tool.id, e);
    }
    const rows = evs.filter((e) => {
      if (hideReasoning && e.kind === 'reasoning' && filter !== 'reasoning') return false;
      // fold results into their call when the call is loaded
      return !(e.kind === 'tool_result' && e.tool?.id && calls.has(e.tool.id));
    });
    const errorIdx = rows.map((e, i) => (isErr(e) || (e.kind === 'tool_call' && e.tool?.id && results.get(e.tool.id)?.tool?.isError) ? i : -1)).filter((i) => i >= 0);
    return { rows, results, errorIdx };
  }, [pages, loadedPrefix, order, newestFirst, filter, hideReasoning]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 52,
    overscan: 8,
    getItemKey: (i) => rows[i].id,
  });
  const items = v.getVirtualItems();
  const lastIdx = items.length ? items[items.length - 1].index : 0;
  useEffect(() => {
    if (!complete && !loading && !err && rows.length - lastIdx < 40) void loadNext();
  }, [lastIdx, rows.length, complete, loading, err, loadNext]);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [filter, newestFirst]);

  const [errCursor, setErrCursor] = useState(-1);
  const jumpErr = () => {
    if (!errorIdx.length) return;
    const first = items[0]?.index ?? 0;
    const next = errorIdx.find((i) => i > Math.max(first, errCursor)) ?? errorIdx[0];
    setErrCursor(next);
    v.scrollToIndex(next, { align: 'start' });
    setFlash(rows[next].id);
  };

  const toggle = (k: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  const loadedCount = [...pages.values()].reduce((a, p) => a + p.length, 0);
  return (
    <>
      <div className="toolbar" style={{ padding: '10px 16px 0', marginBottom: 8 }}>
        <Seg value={filter} onChange={setFilter} options={FILTERS} label="事件类型" />
        <label className="check">
          <input type="checkbox" checked={hideReasoning} onChange={(e) => setHideReasoning(e.target.checked)} /> 隐藏推理
        </label>
        <Seg
          value={newestFirst ? 'new' : 'old'}
          onChange={(x) => {
            setNewestFirst(x === 'new');
            reset(filter, x === 'new');
          }}
          options={[{ v: 'old', l: '最早在前' }, { v: 'new', l: '最新在前' }]}
          label="顺序"
        />
        <span className="grow" />
        <span className="small muted num" title={filter === 'all' ? undefined : '筛选在服务器端完成：只下载匹配的事件'}>
          {total === undefined ? (
            '筛选中…'
          ) : (
            <>
              已加载 {int(Math.min(total, loadedCount))} / {int(total)}
              {filter !== 'all' && <span className="faint"> · 共 {int(unfilteredTotal)} 事件</span>}
              {filter === 'all' && ' 事件'}
            </>
          )}
          {loading && total !== undefined && ' · 加载中…'}
        </span>
        {!complete && total !== undefined && (
          <button className="btn sm" onClick={() => setWantAll(true)} disabled={wantAll} title={`逐页加载剩余 ${int(total - Math.min(total, loadedCount))} 个事件`}>
            <IconArrowDown /> 加载全部
          </button>
        )}
        <button className="btn sm" onClick={jumpErr} disabled={!errorIdx.length} title={filter === 'errors' ? '跳到下一个错误' : '跳到下一个错误（仅已加载部分；选「错误」筛选可查看全部）'}>
          <IconAlert /> 下一个错误 {errorIdx.length ? `(${errorIdx.length})` : ''}
        </button>
      </div>
      {err != null && (
        <div style={{ padding: '0 16px 8px' }}>
          <ErrorBox error={err} />
        </div>
      )}
      <div ref={scrollRef} className="card" style={{ margin: '0 16px 16px', overflow: 'auto', flex: 1, minHeight: 0 }}>
        {rows.length === 0 && (loading || total === undefined) && <Loading rows={6} />}
        {rows.length === 0 && !loading && total !== undefined && (
          <Empty title={complete ? (filter === 'errors' ? '没有错误' : '没有符合条件的事件') : '加载中…'}>{complete && filter !== 'all' ? `在 ${int(unfilteredTotal)} 个事件中没有匹配「${FILTERS.find((f) => f.v === filter)?.l}」的事件。` : undefined}</Empty>
        )}
        <div style={{ height: v.getTotalSize(), position: 'relative' }}>
          {items.map((vi) => {
            const e = rows[vi.index];
            return (
              <div key={vi.key} data-index={vi.index} ref={v.measureElement} style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${vi.start}px)` }}>
                <TimelineRow e={e} result={e.tool?.id ? results.get(e.tool.id) : undefined} open={open.has(e.id)} onToggle={() => toggle(e.id)} harness={harness} flash={flash === e.id} />
              </div>
            );
          })}
        </div>
        {!complete && rows.length > 0 && (
          <div className="empty small">
            <button className="btn sm" onClick={() => void loadNext()} disabled={loading}>
              {loading ? '加载中…' : '加载更多'}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

function toolTarget(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'string') {
    try {
      return toolTarget(JSON.parse(input)) ?? input.slice(0, 200);
    } catch {
      return input.slice(0, 200);
    }
  }
  if (typeof input !== 'object') return String(input);
  const o = input as Record<string, unknown>;
  const c = o.command ?? o.cmd ?? o.file_path ?? o.filePath ?? o.path ?? o.pattern ?? o.url ?? o.query ?? o.description ?? o.task_name ?? o.target ?? o.message ?? o.prompt;
  if (Array.isArray(c)) return c.join(' ').slice(0, 200);
  return typeof c === 'string' ? c.slice(0, 200) : undefined;
}

function pretty(input: unknown): string {
  if (typeof input === 'string') {
    try {
      return JSON.stringify(JSON.parse(input), null, 2);
    } catch {
      return input;
    }
  }
  return JSON.stringify(input, null, 2);
}

const KIND_META: Record<TimelineEvent['kind'], { label: string; cls: string; icon: React.ReactNode }> = {
  user: { label: '用户', cls: 'k-user', icon: <IconUser /> },
  assistant: { label: '助手', cls: 'k-assistant', icon: <IconBot /> },
  reasoning: { label: '推理', cls: 'k-reasoning', icon: <IconBrain /> },
  tool_call: { label: '工具', cls: 'k-tool', icon: <IconTerminal /> },
  tool_result: { label: '结果', cls: 'k-tool', icon: <IconReturn /> },
  subagent_spawn: { label: '派生子代理', cls: 'k-sub', icon: <IconBranch /> },
  subagent_done: { label: '子代理完成', cls: 'k-sub', icon: <IconBranch /> },
  system: { label: '系统', cls: 'k-sys', icon: <IconInfo /> },
  compaction: { label: '上下文压缩', cls: 'k-compact', icon: <IconCompress /> },
  error: { label: '错误', cls: 'k-err', icon: <IconAlert /> },
};

function TimelineRow({ e, result, open, onToggle, harness, flash }: { e: TimelineEvent; result?: TimelineEvent; open: boolean; onToggle: () => void; harness: Harness; flash: boolean }) {
  const meta = KIND_META[e.kind] ?? KIND_META.system;
  const err = isErr(e) || !!result?.tool?.isError;
  const t = e.tool;
  const out = t?.output ?? result?.tool?.output ?? (e.kind === 'tool_result' ? e.text : undefined);
  const dur = t?.durationMs ?? result?.tool?.durationMs;
  const child = t?.childSessionId ?? result?.tool?.childSessionId;
  const long = (e.text?.length ?? 0) > 280 || (e.text?.split('\n').length ?? 0) > 3;
  const target = t ? toolTarget(t.input) : undefined;
  const expandable = !!t || long;
  return (
    <div className={`tl-row ${err ? 'err' : ''} ${flash ? 'flash' : ''}`}>
      <div className="tl-time" title={fullTime(e.ts)}>
        {clock(e.ts)}
      </div>
      <div className={`tl-icon ${err ? 'k-err' : meta.cls}`}>{err && e.kind !== 'error' ? <IconAlert /> : meta.icon}</div>
      <div className="tl-main">
        <div className="tl-head" onClick={expandable ? onToggle : undefined} style={{ cursor: expandable ? 'pointer' : 'default' }}>
          <span className="what">{t && e.kind === 'tool_call' ? t.name : meta.label}</span>
          {t && e.kind === 'tool_result' && <span className="muted small">{t.name}</span>}
          {target && (
            <span className="mono muted ellipsis grow sensitive" title={target}>
              {target}
            </span>
          )}
          {!target && <span className="grow" />}
          {err && <span className="chip crit" style={{ height: 18 }}>错误</span>}
          {e.model && e.kind === 'assistant' && <span className="tiny faint mono hide-sm">{e.model}</span>}
          {e.usage && (
            <span className="tiny muted num nowrap" title={`输入 ${int(e.usage.input)} · 缓存读 ${int(e.usage.cacheRead)} · 缓存写 ${int(e.usage.cacheWrite)} · 输出 ${int(e.usage.output)}`}>
              ↑{compact(e.usage.input + e.usage.cacheRead + e.usage.cacheWrite)} ↓{compact(e.usage.output)}
            </span>
          )}
          {dur !== undefined && <span className="tiny muted num">{ms(dur)}</span>}
          {out !== undefined && t && <span className="tiny faint num hide-sm">{bytes(new Blob([out]).size)}</span>}
          {child && (
            <Link href={`/sessions/${harness}/${encodeURIComponent(child)}`} className="chip accent" style={{ height: 18 }} onClick={(ev) => ev.stopPropagation()}>
              子代理会话 →
            </Link>
          )}
          {expandable && <span className="tiny faint">{open ? '收起' : '展开'}</span>}
        </div>
        {e.text && e.kind !== 'tool_result' && (
          <div className={`tl-text sensitive ${e.kind === 'reasoning' ? 'reasoning' : ''} ${!open && long ? 'clamp' : ''}`}>{e.text}</div>
        )}
        {!e.text && e.kind === 'reasoning' && <div className="tiny faint">（推理内容未记录或已加密）</div>}
        {open && t && (
          <>
            {t.input !== undefined && (
              <>
                <div className="tiny muted" style={{ marginTop: 6 }}>
                  输入
                </div>
                <pre className="codeblock sensitive">{pretty(t.input)}</pre>
              </>
            )}
            {out !== undefined && (
              <>
                <div className="tiny muted" style={{ marginTop: 4 }}>
                  输出{(t.outputTruncated || result?.tool?.outputTruncated) && <span className="chip warn" style={{ height: 16, marginLeft: 6 }}>已截断至 64 KiB</span>}
                </div>
                <pre className={`codeblock sensitive ${err ? 'err' : ''}`}>{out || '（空）'}</pre>
              </>
            )}
            {out === undefined && e.kind === 'tool_call' && <div className="tiny faint" style={{ marginTop: 4 }}>（结果不在已加载范围内或未记录）</div>}
          </>
        )}
        {!open && e.kind === 'tool_result' && out && <div className="tl-text clamp mono small sensitive" style={{ WebkitLineClamp: 2 }}>{out.slice(0, 400)}</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ usage

function binRequests(reqs: RequestRecord[], maxBins: number) {
  const n = reqs.length;
  const size = Math.max(1, Math.ceil(n / maxBins));
  const bins: { from: number; to: number; rs: RequestRecord[] }[] = [];
  for (let i = 0; i < n; i += size) bins.push({ from: i, to: Math.min(n, i + size) - 1, rs: reqs.slice(i, i + size) });
  return { bins, size };
}

function UsageTab({ d }: { d: SessionDetail }) {
  const [withCache, setWithCache] = useLocal('session.usage.cache', true);
  const reqs = d.requests;
  const { bins, size } = useMemo(() => binRequests(reqs, 220), [reqs]);
  const series = TOKEN_TYPES.filter((t) => withCache || t.key !== 'cacheRead').map((t) => ({ key: t.key, label: t.label, color: t.color }));
  const data: ColumnDatum[] = bins.map((b) => ({
    key: String(b.from),
    label: size === 1 ? `#${b.from + 1}` : `#${b.from + 1}`,
    title: size === 1 ? `请求 #${b.from + 1} · ${fullTime(b.rs[0].ts)}` : `请求 #${b.from + 1}–${b.to + 1}（${b.rs.length} 个合并）· ${dateTime(b.rs[0].ts)}`,
    values: Object.fromEntries(TOKEN_TYPES.map((t) => [t.key, b.rs.reduce((a, r) => a + r.usage[t.key], 0)])),
  }));
  const costData: ColumnDatum[] = bins.map((b) => {
    const known = b.rs.filter((r) => r.cost.usd !== null);
    return { key: String(b.from), label: `#${b.from + 1}`, title: `请求 #${b.from + 1}${size > 1 ? `–${b.to + 1}` : ''}`, values: { cost: known.length ? known.reduce((a, r) => a + (r.cost.usd ?? 0), 0) : null } };
  });
  const byModel = useMemo(() => {
    const m = new Map<string, { n: number; total: number; out: number; cost: number | null }>();
    for (const r of reqs) {
      const k = r.model ?? '(未知模型)';
      const x = m.get(k) ?? { n: 0, total: 0, out: 0, cost: 0 };
      x.n++;
      x.total += r.usage.total;
      x.out += r.usage.output;
      x.cost = r.cost.usd === null || x.cost === null ? null : x.cost + r.cost.usd;
      m.set(k, x);
    }
    return [...m].sort((a, b) => b[1].total - a[1].total);
  }, [reqs]);
  const maxTotal = Math.max(1, ...byModel.map(([, x]) => x.total));
  if (!reqs.length) return <Empty title="这个会话没有记录到模型请求" />;
  return (
    <div className="stack" style={{ padding: 16 }}>
      <Card
        title="每次请求的 token"
        sub={size > 1 ? `${int(reqs.length)} 个请求，每列合并 ${size} 个` : `${reqs.length} 个请求`}
        actions={
          <label className="check">
            <input type="checkbox" checked={withCache} onChange={(e) => setWithCache(e.target.checked)} /> 包含缓存读取
          </label>
        }
      >
        <Legend items={series} />
        <div style={{ marginTop: 8 }}>
          <Columns data={data} series={series} height={240} valueTag="token 为 harness 原生上报值" />
        </div>
      </Card>
      <Card title="每次请求的费用" sub={<>按价格表估算 <Prov p="estimate" /></>}>
        <Columns data={costData} series={[{ key: 'cost', label: '估算费用', color: 'var(--s1)' }]} height={160} yFmt={usd} valueTag="费用为估算；未定价模型显示为未知" />
      </Card>
      <Card title="按模型" flush>
        <table className="tbl">
          <thead>
            <tr>
              <th>模型</th>
              <th className="num">请求</th>
              <th>token 占比</th>
              <th className="num">token <Prov p="native" /></th>
              <th className="num">输出</th>
              <th className="num">费用 <Prov p="estimate" /></th>
            </tr>
          </thead>
          <tbody>
            {byModel.map(([m, x]) => (
              <tr key={m}>
                <td className="mono">{m}</td>
                <td className="num">{int(x.n)}</td>
                <td style={{ width: '30%' }}>
                  <CellBar frac={x.total / maxTotal} />
                </td>
                <td className="num">{compact(x.total)}</td>
                <td className="num">{compact(x.out)}</td>
                <td className="num">{x.cost === null ? <span className="val-unknown">未知</span> : usd(x.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ context composition

function ContextTab({ harness, id, s }: { harness: Harness; id: string; s: SessionSummary }) {
  const q = useSessionContext(harness, id);
  const [sel, setSel] = useState<number | undefined>(undefined);
  const [off, setOff] = useState<Set<string>>(new Set());
  const ctx = q.data ?? [];
  const n = ctx.length;
  const idx = sel ?? n - 1;
  const series = SEGMENTS.filter((x) => !off.has(x.kind)).map((x) => ({ key: x.kind, label: x.label, color: x.color }));
  const rows = useMemo(
    () =>
      ctx.map((c) => {
        const r: Record<string, number> = {};
        for (const sg of c.segments) r[sg.kind] = (r[sg.kind] ?? 0) + sg.tokens;
        return r;
      }),
    [ctx],
  );
  const limit = useCallback((i: number) => ctx[i]?.contextWindow, [ctx]);
  if (q.error) return <div style={{ padding: 16 }}><ErrorBox error={q.error} /></div>;
  if (!q.data) return <Loading rows={8} />;
  if (!n) return <Empty title="没有可分析的请求">这个会话没有带 usage 的模型请求。</Empty>;
  const c = ctx[idx];
  const peak = ctx.reduce((m, x, i) => (x.totalInputTokens > ctx[m].totalInputTokens ? i : m), 0);
  const compactions = ctx.filter((x, i) => i > 0 && x.totalInputTokens < ctx[i - 1].totalInputTokens * 0.6).length;
  return (
    <div className="stack" style={{ padding: 16 }}>
      <details className="context-fold">
        <summary className="callout small" style={{ cursor: 'pointer' }}>
          <b>上下文结构</b> · {int(n)} 次请求 · 缓存读取 {compact(s.usage.cacheRead)} token（默认折叠）
        </summary>
        <div className="callout small" style={{ marginTop: 8 }}>
          每次请求发给模型的输入 = 未缓存输入 + 缓存读取 + 缓存写入，总量为 harness <b>原生</b>上报；其中各类内容的拆分是
          <b> 估算</b>（{c.method ?? '按转录字节数估算'}）。黑线为上下文窗口上限{s.contextWindowProvenance === 'estimate' ? '（Claude 的窗口大小来自价格表，属估算）' : ''}。点击图表选择某次请求。
        </div>
        <Card
        title="上下文占用随请求变化"
        sub={`${int(n)} 次请求 · 峰值 ${compact(ctx[peak].totalInputTokens)}（#${peak + 1}）${compactions ? ` · 检测到 ${compactions} 次明显回落（压缩/清理）` : ''}`}
      >
        <Legend items={SEGMENTS.map((x) => ({ key: x.kind, label: x.label, color: x.color }))} off={off} onToggle={(k) => setOff((o) => { const nn = new Set(o); if (nn.has(k)) nn.delete(k); else nn.add(k); return nn; })} />
        <div style={{ marginTop: 8 }}>
          <StackArea
            rows={rows}
            series={series}
            height={280}
            limit={limit}
            limitLabel={c.contextWindow ? `窗口 ${compact(c.contextWindow)}` : undefined}
            selected={idx}
            onSelect={setSel}
            xLabel={(i) => `#${i + 1} ${dateTime(ctx[i].ts)}`}
            tipFor={(i) => (
              <TipRows
                title={`请求 #${i + 1} · ${dateTime(ctx[i].ts)}`}
                rows={[
                  ...SEGMENTS.filter((x) => rows[i][x.kind]).reverse().map((x) => ({ k: x.label, v: compact(rows[i][x.kind]), color: x.color })),
                  { k: <b>输入合计（原生）</b>, v: <b>{compact(ctx[i].totalInputTokens)}</b> },
                  ...(ctx[i].contextWindow ? [{ k: '占用', v: `${((ctx[i].totalInputTokens / ctx[i].contextWindow!) * 100).toFixed(1)}%` }] : []),
                ]}
              />
            )}
          />
        </div>
        </Card>
        <ContextBreakdown c={c} i={idx} n={n} onStep={(dlt) => setSel(Math.max(0, Math.min(n - 1, idx + dlt)))} />
      </details>
    </div>
  );
}

function ContextBreakdown({ c, i, n, onStep }: { c: ContextComposition; i: number; n: number; onStep: (d: number) => void }) {
  const segs = [...c.segments].sort((a, b) => SEGMENTS.findIndex((x) => x.kind === a.kind) - SEGMENTS.findIndex((x) => x.kind === b.kind));
  const sum = segs.reduce((a, s) => a + s.tokens, 0);
  return (
    <Card
      title={`请求 #${i + 1} 的组成`}
      sub={`${fullTime(c.ts)}${c.model ? ` · ${c.model}` : ''}`}
      actions={
        <div className="row">
          <button className="btn sm" onClick={() => onStep(-1)} disabled={i === 0}>
            ← 上一个
          </button>
          <button className="btn sm" onClick={() => onStep(1)} disabled={i >= n - 1}>
            下一个 →
          </button>
        </div>
      }
    >
      <div className="row wrap" style={{ gap: 20, marginBottom: 12 }}>
        <div>
          <div className="small muted">输入合计</div>
          <div style={{ fontSize: 20, fontWeight: 600 }}>
            <Tok n={c.totalInputTokens} />
          </div>
        </div>
        <div>
          <div className="small muted">上下文窗口</div>
          <div style={{ fontSize: 20, fontWeight: 600 }}>{c.contextWindow ? compact(c.contextWindow) : <Val v={null} p="unknown" />}</div>
        </div>
        <div>
          <div className="small muted">占用</div>
          <div style={{ fontSize: 20, fontWeight: 600 }}>{c.contextWindow ? `${((c.totalInputTokens / c.contextWindow) * 100).toFixed(1)}%` : '—'}</div>
        </div>
      </div>
      <StackBar parts={segs.map((s) => ({ key: s.kind, label: SEGMENT_BY_KIND[s.kind]?.label ?? s.kind, v: s.tokens, color: SEGMENT_BY_KIND[s.kind]?.color ?? 'var(--s-other)' }))} total={c.contextWindow && c.contextWindow > sum ? c.contextWindow : sum} height={18} />
      <table className="tbl" style={{ marginTop: 12 }}>
        <thead>
          <tr>
            <th>类别</th>
            <th className="num">条目</th>
            <th>占比</th>
            <th className="num">token</th>
            <th>来源</th>
          </tr>
        </thead>
        <tbody>
          {segs.map((s) => (
            <tr key={s.kind}>
              <td>
                <span className="row">
                  <i style={{ width: 10, height: 10, borderRadius: 2, background: SEGMENT_BY_KIND[s.kind]?.color }} />
                  {SEGMENT_BY_KIND[s.kind]?.label ?? s.kind}
                </span>
              </td>
              <td className="num">{s.items ?? '—'}</td>
              <td style={{ width: '30%' }}>
                <CellBar frac={s.tokens / (sum || 1)} color={SEGMENT_BY_KIND[s.kind]?.color} />
              </td>
              <td className="num">{compact(s.tokens)}</td>
              <td>
                <Prov p={s.provenance} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {c.method && <div className="tiny faint" style={{ marginTop: 8 }}>估算方法：{c.method}</div>}
    </Card>
  );
}

// ------------------------------------------------------------------ tools & children

function ToolsTab({ d }: { d: SessionDetail }) {
  const max = Math.max(1, ...d.toolStats.map((t) => t.calls));
  if (!d.toolStats.length) return <Empty title="没有工具调用" />;
  return (
    <div style={{ padding: 16 }}>
      <Card flush title="工具统计" sub="次数与错误为转录原生记录；耗时为调用与结果的时间差">
        <table className="tbl">
          <thead>
            <tr>
              <th>工具</th>
              <th className="num">次数</th>
              <th style={{ width: '30%' }} />
              <th className="num">错误</th>
              <th className="num">错误率</th>
              <th className="num">平均耗时</th>
            </tr>
          </thead>
          <tbody>
            {d.toolStats.map((t) => (
              <tr key={t.name}>
                <td className="mono">{t.name}</td>
                <td className="num">{int(t.calls)}</td>
                <td>
                  <CellBar frac={t.calls / max} />
                </td>
                <td className="num" style={{ color: t.errors ? 'var(--crit-ink)' : undefined }}>
                  {t.errors}
                </td>
                <td className="num">{t.calls ? `${((t.errors / t.calls) * 100).toFixed(1)}%` : '—'}</td>
                <td className="num">{t.avgMs === undefined ? <span className="val-unknown">未知</span> : ms(t.avgMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function ChildrenTab({ d }: { d: SessionDetail }) {
  const now = useNow(30_000);
  if (!d.children.length) return <Empty title="没有子代理" />;
  const kids = [...d.children].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return (
    <div style={{ padding: 16 }}>
      <Card flush title="子代理" sub={`${kids.length} 个，按开始时间排序`}>
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th />
                <th>名称</th>
                <th>角色</th>
                <th>模型</th>
                <th className="num">请求</th>
                <th className="num">工具</th>
                <th className="num">token</th>
                <th className="num">费用 <Prov p="estimate" /></th>
                <th className="num">开始</th>
                <th className="num">最后活动</th>
              </tr>
            </thead>
            <tbody>
              {kids.map((c) => (
                <tr key={c.id}>
                  <td style={{ width: 16 }}>
                    <StatusDot s={c.status} pulse />
                  </td>
                  <td style={{ maxWidth: 320 }}>
                    <Link href={sessionHref(c)} className="ellipsis" style={{ display: 'block' }}>
                      <Sens>{sessionName(c)}</Sens>
                    </Link>
                    {(c.childCount ?? 0) > 0 && <span className="tiny muted">{c.childCount} 个下级子代理</span>}
                  </td>
                  <td>
                    {c.agentRole ? (
                      <span className="chip">
                        <i className="dot" style={{ background: roleColor(c.agentRole) }} />
                        {ROLE_LABEL[normRole(c.agentRole)] ?? normRole(c.agentRole)}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="mono small">{c.model ?? '—'}</td>
                  <td className="num">{int(c.requests)}</td>
                  <td className="num">{int(c.toolCalls)}</td>
                  <td className="num">{compact(c.usage.total)}</td>
                  <td className="num">{c.cost.usd === null ? <span className="val-unknown">未知</span> : usd(c.cost.usd)}</td>
                  <td className="num small muted">{dateTime(c.startedAt)}</td>
                  <td className="num small muted">{ago(c.lastActivityAt, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
