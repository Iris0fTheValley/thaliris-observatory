import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionRow, WorkbenchAttention } from '../lib/api.ts';
import { resetWishCircuit, unlockRetryRelay, useSessionsWhere, useWorkbench } from '../lib/api.ts';
import { ago, baseName } from '../lib/format.ts';
import { prefs, useNow, usePrefs } from '../lib/store.ts';
import { attentionLabels, copy, executionLabels, interventionStatus, workbenchIssues } from '../lib/statusModel.ts';
import { workspaceKey } from '../lib/workspaceKey.ts';
import { Shell } from '../components/Shell.tsx';
import { IconAlert, IconChevron, IconFolder, IconPanel, IconSearch, IconX } from '../components/icons.tsx';
import { HarnessTag, Sens } from '../components/ui.tsx';
import { collectRows, isTemporary, projectGroups, workKey } from '../components/workbenchModel.ts';
import type { FocusRow, RailMode } from '../components/workbenchModel.ts';
import { WorkbenchFocus } from '../components/WorkbenchFocus.tsx';

function AttentionQueue({ items, locate }: {items: WorkbenchAttention[]; locate: (a: WorkbenchAttention) => void}) {
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState(new Set<string>());
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const key = (a: WorkbenchAttention) => JSON.stringify([a.type, workKey(a), a.threadId, a.eventId]);
  async function act(a: WorkbenchAttention) {
    const id = key(a);
    if (pending.current.has(id)) return;
    pending.current.add(id);
    setBusy(new Set(pending.current));
    setFeedback(undefined);
    try {
      const target = { workspace: a.workspace, session: a.session };
      if (a.type === 'relay_failed' && a.eventId) {
        const result = await unlockRetryRelay({ ...target, eventId: a.eventId });
        if (result.status === 'unlocked') setFeedback({ text: result.cleared ? '已解锁，原唤醒投递状态仍未知' : '没有匹配的锁，原唤醒投递状态仍未知' });
      } else if (a.type === 'circuit_open') await resetWishCircuit(target);
    } catch {
      setFeedback({ text: a.type === 'relay_failed' ? '解锁重试失败' : '重置熔断失败', error: true });
    } finally {
      pending.current.delete(id);
      setBusy(new Set(pending.current));
    }
  }
  if (!items.length && !feedback) return null;
  return <section className="wb-attention" aria-label="待处理事项" aria-live="polite">
    {items.map(a => <div className="wb-alert-row" data-type={a.type} key={key(a)}>
      <IconAlert /><strong>{attentionLabels[a.type]}</strong><Sens className="ellipsis" title={a.workspace}>{baseName(a.workspace)} / {a.session}</Sens>
      <button className="wb-link" onClick={() => locate(a)}>定位处理</button>
      {a.type === 'relay_failed' && <>
        {a.reason && <Sens className="ellipsis" title={a.reason}>{a.reason}</Sens>}
        {a.eventId && <button className="wb-link" disabled={busy.has(key(a))} onClick={() => void act(a)}>
          {busy.has(key(a)) ? '正在解锁重试…' : '解锁并重试'}
        </button>}
      </>}
      {a.type === 'circuit_open' && <button className="wb-link" disabled={busy.has(key(a))} onClick={() => void act(a)}>
        {busy.has(key(a)) ? '正在重置…' : '重置熔断'}
      </button>}
    </div>)}
    {feedback && <div className={feedback.error ? 'wb-error' : 'wb-notice'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</div>}
  </section>;
}

const modes: [RailMode, string][] = [['prioritized', '活跃优先'], ['all', '全部'], ['bound', '仅已绑定']];
type Project = ReturnType<typeof projectGroups>['primary'][number];

function SessionTree({ rows, current, filter, setFilter, onSelect, more, loadMore, loading, error, mode, setMode, projects, toggleProject, history, setHistory }: {
  rows: FocusRow[]; current?: string; filter: string; setFilter: (q: string) => void;
  onSelect: (r: FocusRow) => void; more: boolean; loadMore: () => void; loading: boolean; error: boolean;
  mode: RailMode; setMode: (mode: RailMode) => void;
  projects: Map<string, boolean>; toggleProject: (key: string, expanded: boolean) => void;
  history: boolean; setHistory: (history: boolean) => void;
}) {
  const now = useNow(30_000);
  const [expanded, setExpanded] = useState(new Set<string>());
  const { primary, history: archived } = useMemo(() => projectGroups(rows, filter, mode, now), [rows, filter, mode, now]);
  const searching = !!filter.trim();
  function project({ key, items }: Project, primary: boolean) {
    const open = searching || (projects.get(key) ?? primary);
    const core = items.filter(row => row.controller || row.activePeer);
    const other = items.filter(row => !row.controller && !row.activePeer);
    const showAll = searching || mode === 'all' || expanded.has(key);
    const limit = 4;
    const visible = showAll ? items : [...core, ...other.slice(0, limit)];
    const hidden = items.length - visible.length;
    const path = items[0].workspace;
    return <div className="wb-tree-group" key={key}>
      <button className="wb-project" aria-expanded={open} aria-disabled={searching || undefined}
        title={searching ? '清除筛选后可收起项目' : path} onClick={() => { if (!searching) toggleProject(key, !open); }}>
        <IconChevron className={open ? 'wb-rot' : ''} /><IconFolder /><Sens className="ellipsis" title={path}>{path ? baseName(path) : '未上报工作区'}</Sens><small>{items.length}</small>
      </button>
      {open && <>
        {visible.map(r => <button key={r.key} aria-current={r.key === current ? 'true' : undefined}
          className={'wb-session' + (r.key === current ? ' selected' : '')} onClick={() => onSelect(r)}>
          <span className="wb-session-title">
            {r.alerts.length > 0 && <IconAlert className="wb-row-alert" aria-label="待处理" />}
            <i className={`sdot ${r.status}`} title={executionLabels[r.status]} aria-label={executionLabels[r.status]} />
            <Sens className="ellipsis" title={r.native?.title || r.title}>{r.title}</Sens>
          </span>
          <span className="wb-session-meta"><HarnessTag h={r.host} />
            {r.binding && <span className="wb-bound">{r.historical ? '历史线程' : r.activePeer ? '当前对端' : '已绑定'}</span>}
            <time dateTime={r.updated}>{ago(r.updated, now)}</time>
          </span>
        </button>)}
        {hidden > 0 && <button className="wb-more" onClick={() => setExpanded(prev => new Set([...prev, key]))}>展开其余 {hidden} 条会话</button>}
      </>}
    </div>;
  }
  const historyOpen = searching || history;
  return <div className="wb-tree">
    <label className="wb-filter"><IconSearch /><input aria-label="筛选当前项目或会话" placeholder="筛选当前项目或会话…" value={filter} onChange={e => setFilter(e.target.value)} /></label>
    <div className="wb-rail-tabs" role="group" aria-label="会话范围">
      {modes.map(([id, label]) => <button type="button" key={id} aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>)}
    </div>
    <div className="wb-tree-scroll">
      {primary.map(group => project(group, true))}
      {archived.length > 0 && <div className="wb-history">
        <button className="wb-project wb-history-toggle" aria-expanded={historyOpen} aria-disabled={searching || undefined}
          title={searching ? '清除筛选后可收起历史项目' : undefined} onClick={() => { if (!searching) setHistory(!historyOpen); }}>
          <IconChevron className={historyOpen ? 'wb-rot' : ''} />历史与临时项目 <small>{archived.length}</small>
        </button>
        {historyOpen && archived.map(group => project(group, false))}
      </div>}
      {loading && <p className="wb-tree-empty" role="status">{copy.loading}</p>}
      {error && <p className="wb-tree-empty" role="alert">{copy.sessionsError}</p>}
      {!primary.length && !archived.length && !error && !loading &&
        <p className="wb-tree-empty" role="status">{searching ? copy.noMatch : copy.noSessions}</p>}
      {more && <button className="wb-more" onClick={loadMore}>加载更多会话</button>}
    </div>
  </div>;
}

const PAGE = 80;
const MAX = 5000;
let lastSelection: FocusRow | undefined;

export function WorkbenchView() {
  const wb = useWorkbench();
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [searchLimit, setSearchLimit] = useState(PAGE);
  const [mode, setMode] = useState<RailMode>('prioritized');
  const [history, setHistory] = useState(false);
  const [projects, setProjects] = useState(new Map<string, boolean>());
  const [drawer, setDrawer] = useState(false);
  const { sidebarCollapsed } = usePrefs();
  const focusRef = useRef<HTMLElement>(null);
  const drawerToggle = useRef<HTMLButtonElement>(null);
  const desktopToggle = useRef<HTMLButtonElement>(null);
  const desktopClose = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLElement>(null);
  const [selection, setSelection] = useState(lastSelection);

  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(filter.trim()); setSearchLimit(PAGE); }, 180);
    return () => window.clearTimeout(timer);
  }, [filter]);
  useEffect(() => {
    if (!drawer) return;
    filterRef.current?.querySelector('input')?.focus();
    const viewport = window.matchMedia('(max-width: 960px)');
    const change = (event: MediaQueryListEvent) => { if (!event.matches) setDrawer(false); };
    viewport.addEventListener('change', change);
    return () => viewport.removeEventListener('change', change);
  }, [drawer]);
  const sessions = useSessionsWhere<SessionRow>({ fields: 'lean', limit: String(limit) });
  const results = useSessionsWhere<SessionRow>({ fields: 'lean', limit: String(searchLimit), q: query }, !!query);
  const native = useMemo(() => [...new Map([...(sessions.data ?? []), ...(query ? results.data ?? [] : [])]
    .map(s => [`${s.harness}:${s.id}`, s])).values()], [sessions.data, results.data, query]);
  const rows = useMemo(() => collectRows(native, wb.data), [native, wb.data]);
  const pinned = useMemo(() => selection?.native ? collectRows([selection.native], wb.data).find(r => r.key === selection.key) : undefined, [selection, wb.data]);
  const current = rows.find(r => r.key === selection?.key) ?? pinned ?? (!selection && !wb.isPending
    ? rows.find(r => r.controller && !isTemporary(workspaceKey(r.workspace))) ??
      rows.find(r => r.status === 'live' && !isTemporary(workspaceKey(r.workspace))) ?? rows[0] : undefined);
  useEffect(() => {
    if (current && !selection) {
      lastSelection = current;
      setSelection(current);
    }
  }, [current, selection]);

  function select(row: FocusRow) {
    lastSelection = row;
    setSelection(row);
    if (drawer) {
      setDrawer(false);
      requestAnimationFrame(() => focusRef.current?.focus());
    }
  }
  function toggleProject(key: string, open: boolean) { setProjects(prev => new Map(prev).set(key, open)); }
  function locate(item: WorkbenchAttention) {
    const row = rows.find(row => row.key === workKey(item)) ?? rows.find(row => row.alerts.includes(item));
    if (!row) return;
    setFilter(''); select(row);
    setHistory(true);
    toggleProject(workspaceKey(row.workspace), true);
    focusRef.current?.focus();
  }
  function closeDrawer() {
    setDrawer(false);
    requestAnimationFrame(() => drawerToggle.current?.focus());
  }
  function collapseRail(collapsed: boolean) {
    prefs.set({ sidebarCollapsed: collapsed });
    requestAnimationFrame(() => (collapsed ? desktopToggle : desktopClose).current?.focus());
  }

  const { failures, intervention } = workbenchIssues(wb.isError ? undefined : wb.data);
  const scope = query ? results : sessions;
  const pageSize = query ? searchLimit : limit;
  return <Shell title="工作台" workspace>
    <div className={`wb-workspace${sidebarCollapsed ? ' wb-collapsed' : ''}${drawer ? ' wb-drawer-open' : ''}`}
      onKeyDown={event => { if (event.key === 'Escape' && drawer) closeDrawer(); }}>
      {drawer && <button type="button" className="wb-drawer-scrim" aria-label="关闭工作区与会话列表" onClick={closeDrawer} />}
      <aside ref={filterRef} className="wb-local-rail" aria-label="工作区与会话" id="wb-local-rail">
        <div className="wb-rail-head">
          <h2>工作区与会话</h2>
          <button ref={desktopClose} className="btn ghost icon wb-desktop-rail-toggle" aria-controls="wb-local-rail" aria-expanded="true"
            aria-label="收起工作区与会话" title="收起工作区与会话" onClick={() => collapseRail(true)}><IconPanel /></button>
          <button className="btn ghost icon wb-mobile-rail-close" aria-label="关闭工作区与会话" title="关闭工作区与会话" onClick={closeDrawer}><IconX /></button>
        </div>
        <SessionTree rows={rows} current={current?.key} filter={filter} setFilter={setFilter} onSelect={select}
          more={(scope.data?.length ?? 0) >= pageSize && pageSize < MAX}
          loadMore={() => (query ? setSearchLimit : setLimit)(value => Math.min(value + PAGE, MAX))}
          loading={scope.isPending || wb.isPending || filter.trim() !== query} error={scope.isError}
          mode={mode} setMode={value => { setMode(value); setHistory(value === 'all'); }} projects={projects} toggleProject={toggleProject} history={history} setHistory={setHistory} />
      </aside>
      <section ref={focusRef} tabIndex={-1} className="wb-focus" aria-label="工作台" inert={drawer}>
        <div className="wb-focus-tools">
          <button ref={drawerToggle} className="btn ghost sm wb-mobile-rail-toggle" aria-expanded={drawer}
            aria-controls="wb-local-rail" onClick={() => setDrawer(true)}><IconPanel />工作区与会话</button>
          {sidebarCollapsed && <button ref={desktopToggle} className="btn ghost sm wb-desktop-rail-open" aria-expanded="false" aria-controls="wb-local-rail"
            onClick={() => collapseRail(false)}><IconPanel />展开工作区与会话</button>}
          <span className={wb.isError ? 'wb-error' : 'wb-intervention'} role={wb.isError ? 'alert' : 'status'}>
            {wb.isError ? copy.workbenchError : wb.isPending ? copy.workbenchLoading :
              !intervention.length && !failures.length ? interventionStatus(intervention).label : null}
          </span>
        </div>
        <AttentionQueue items={[...failures, ...intervention]} locate={locate} />
        {current ? <WorkbenchFocus key={current.key} row={current} bindingUnavailable={wb.isError}
          returnToCurrent={() => {
            const bound = rows.find(row => row.key === current.contextKey);
            if (bound) select(bound);
          }} /> :
          <div className="wb-no-session" role="status"><IconFolder /><h2>{wb.isPending || sessions.isPending ? copy.loading :
            sessions.isError ? copy.sessionsError : selection ? '所选会话暂不可用' : copy.noSessions}</h2></div>}
      </section>
    </div>
  </Shell>;
}
