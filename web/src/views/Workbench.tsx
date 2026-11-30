import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'wouter';
import type { SessionRow, WishLoopPolicy, WorkbenchBinding } from '../lib/api.ts';
import { ApiError, errorDiagnostic, resetWishCircuit, runWorkbenchCommand, unlockRetryRelay, useSessionsWhere, useWorkbench } from '../lib/api.ts';
import { ago, baseName } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { prefs, useNow, usePrefs } from '../lib/store.ts';
import { attentionDiagnostic, attentionLabels, copy, executionLabels, interventionStatus, workbenchDiagnosticIssues } from '../lib/statusModel.ts';
import type { DiagnosticAttention } from '../lib/statusModel.ts';
import { workspaceKey } from '../lib/workspaceKey.ts';
import { Shell } from '../components/Shell.tsx';
import { IconAlert, IconChevron, IconFolder, IconPanel, IconSearch, IconX } from '../components/icons.tsx';
import { HarnessTag, Sens } from '../components/ui.tsx';
import { collectRows, isTemporary, isWorkflow, preparedWorkflow, projectGroups, workKey } from '../components/workbenchModel.ts';
import type { FocusRow, WorkflowProject } from '../components/workbenchModel.ts';
import { ConversationLog } from '../components/WorkbenchConversation.tsx';
import { WorkbenchFocus } from '../components/WorkbenchFocus.tsx';
import { Diagnostic } from '../components/Diagnostic.tsx';
import type { DiagnosticInfo } from '../lib/diagnostics.ts';
import './WorkbenchSidebar.css';

export function AttentionQueue({ items, bindings, policy, locate }: {
  items: DiagnosticAttention[];
  bindings: ReadonlyMap<string, WorkbenchBinding>;
  policy?: WishLoopPolicy;
  locate: (a: DiagnosticAttention) => void;
}) {
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState(new Set<string>());
  const [feedback, setFeedback] = useState<{ text: string; error?: DiagnosticInfo }>();
  const key = (a: DiagnosticAttention) => JSON.stringify([a.type, workKey(a), a.threadId, a.eventId]);
  async function act(a: DiagnosticAttention) {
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
    } catch (error) {
      setFeedback({ text: a.type === 'relay_failed' ? '解锁重试失败' : '重置熔断失败', error: errorDiagnostic(error) });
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
      {a.type === 'relay_failed' && a.eventId && <button className="wb-link" disabled={busy.has(key(a))} onClick={() => void act(a)}>
          {busy.has(key(a)) ? '正在解锁重试…' : '解锁并重试'}
        </button>}
      {a.type === 'circuit_open' && <button className="wb-link" disabled={busy.has(key(a))} onClick={() => void act(a)}>
        {busy.has(key(a)) ? '正在重置…' : '重置熔断'}
      </button>}
      <Diagnostic origin="workbench" {...attentionDiagnostic(a, bindings.get(workKey(a)), policy)} />
    </div>)}
    {feedback && (feedback.error ? <Diagnostic info={feedback.error} summary={feedback.text} origin="workbench" alert /> :
      <div className="wb-notice" role="status">{feedback.text}</div>)}
  </section>;
}

function CreateWorkflow({ workspace, workflowKeys, onCreated }: {
  workspace: string; workflowKeys: Set<string>; onCreated: (workspace: string, session: string) => void;
}) {
  const formId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ summary: string; info?: DiagnosticInfo }>();
  function dismiss() {
    if (pending.current) return;
    setEditing(false); setName(''); setError(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const session = name.trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(session)) {
      setError({ summary: '请用字母或数字开头，可使用点、连字符和下划线。' });
      return;
    }
    if (workflowKeys.has(workKey({ workspace, session }))) {
      setError({ summary: '此项目已有同名工作流。' });
      return;
    }
    pending.current = true; setBusy(true); setError(undefined);
    try {
      const result = await runWorkbenchCommand({ workspace, session, command: 'new', mode: 'wish', createOnly: true });
      onCreated(workspace, result.session);
      setEditing(false); setName('');
    } catch (err) {
      setError({ summary: err instanceof ApiError && err.status === 409 ? '此项目已有同名工作流。' : '创建工作流失败，请重试。',
        info: errorDiagnostic(err) });
    } finally {
      pending.current = false; setBusy(false);
    }
  }
  if (!editing) return <button ref={trigger} type="button" className="wb-create-trigger" onClick={() => setEditing(true)}>+ 新建工作流</button>;
  return <form className="wb-create-form" onSubmit={event => void submit(event)} onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); dismiss(); }
  }}>
    <label htmlFor={formId}>工作流名称</label>
    <input id={formId} autoFocus autoComplete="off" placeholder="stage-b" maxLength={200} value={name}
      aria-invalid={!!error} aria-describedby={error ? formId + '-error' : undefined} disabled={busy}
      onChange={event => { setName(event.target.value); setError(undefined); }} />
    {error && <div id={formId + '-error'}>{error.info ? <Diagnostic info={error.info} summary={error.summary} origin="workbench" alert /> :
      <span className="wb-error" role="alert">{error.summary}</span>}</div>}
    <div>
      <button className="btn ghost sm" type="button" disabled={busy} onClick={dismiss}>取消</button>
      <button className="btn primary sm" type="submit" disabled={busy || !name.trim()}>{busy ? '创建中…' : '创建'}</button>
    </div>
  </form>;
}

function WorkflowTree({ rows, current, filter, setFilter, onSelect, more, loadMore, loading, error,
  attentionOnly, setAttentionOnly, projects, toggleProject, history, setHistory, onCreated }: {
  rows: FocusRow[]; current?: string; filter: string; setFilter: (q: string) => void;
  onSelect: (r: FocusRow) => void; more: boolean; loadMore: () => void; loading: boolean; error: Error | null;
  attentionOnly: boolean; setAttentionOnly: (only: boolean) => void;
  projects: Map<string, boolean>; toggleProject: (key: string, expanded: boolean) => void;
  history: boolean; setHistory: (history: boolean) => void;
  onCreated: (workspace: string, session: string) => void;
}) {
  const now = useNow(30_000);
  const [observationsOpen, setObservationsOpen] = useState(new Set<string>());
  const workflowKeys = useMemo(() => new Set(rows.filter(isWorkflow).map(row => row.key)), [rows]);
  const { primary, history: archived } = useMemo(() =>
    projectGroups(rows, filter, attentionOnly, now), [rows, filter, attentionOnly, now]);
  const query = filter.trim().replaceAll('\\', '/').toLowerCase();
  const filtering = !!query || attentionOnly;
  function item(r: FocusRow) {
    const selected = r.key === current;
    const logical = isWorkflow(r);
    const name = r.workflow ?? r.title;
    return <button key={r.key} type="button" aria-current={selected ? 'true' : undefined}
      className={`wb-session${logical ? ' wb-workflow-row' : ''}${selected ? ' selected' : ''}`} onClick={() => onSelect(r)}>
      <span className="wb-session-title">
        {r.alerts.length > 0 && <IconAlert className="wb-row-alert" aria-label="待处理" />}
        <i className={`sdot ${r.status}`} title={executionLabels[r.status]} aria-label={executionLabels[r.status]} />
        <Sens className="ellipsis" title={name}>{name}</Sens>
      </span>
      {!logical && <span className="wb-session-meta"><HarnessTag h={r.host} />
        {r.historical ? <span>历史线程</span> : r.activePeer ? <span>当前对端</span> : null}
        {r.updated && <time dateTime={r.updated}>{ago(r.updated, now)}</time>}
      </span>}
    </button>;
  }
  function project({ key, workspace, workflows, observations }: WorkflowProject, primary: boolean) {
    const open = filtering || (projects.get(key) ?? primary);
    const revealMatches = attentionOnly || !!query && !key.toLowerCase().includes(query);
    const observing = observationsOpen.has(key) || revealMatches;
    const name = workspace ? baseName(workspace) : '未上报工作区';
    return <div className="wb-tree-group" key={key}>
      <button type="button" className="wb-project" aria-expanded={open} aria-disabled={filtering || undefined}
        title={filtering ? '筛选时自动展开' : undefined} onClick={() => { if (!filtering) toggleProject(key, !open); }}>
        <IconChevron className={open ? 'wb-rot' : ''} /><IconFolder /><Sens className="ellipsis" title={workspace}>{name}</Sens>
        {workflows.length > 0 && <small aria-label={workflows.length + ' 个工作流'}>{workflows.length}</small>}
      </button>
      {open && <>
        {workflows.map(item)}
        {workspace && <CreateWorkflow workspace={workspace} workflowKeys={workflowKeys} onCreated={onCreated} />}
        {observations.length > 0 && <div className="wb-observations">
          <button type="button" className="wb-project wb-observations-toggle" aria-expanded={observing} aria-disabled={revealMatches || undefined}
            title={revealMatches ? '筛选时自动展开' : undefined}
            onClick={() => {
              if (revealMatches) return;
              setObservationsOpen(prev => {
                const next = new Set(prev);
                if (next.has(key)) next.delete(key); else next.add(key);
                return next;
              });
            }}>
            <IconChevron className={observing ? 'wb-rot' : ''} />底层原生线程观测 ({observations.length})
          </button>
          {observing && <div className="wb-observations-list">{observations.map(item)}</div>}
        </div>}
      </>}
    </div>;
  }
  const historyOpen = filtering || history;
  return <div className="wb-tree">
    <label className="wb-filter"><IconSearch /><input type="search" aria-label="筛选项目或工作流" placeholder="筛选项目或工作流…" value={filter} onChange={e => setFilter(e.target.value)} /></label>
    <div className="wb-rail-filters">
      <label><input type="checkbox" checked={attentionOnly} onChange={event => setAttentionOnly(event.target.checked)} />仅看待处理</label>
    </div>
    <div className="wb-tree-scroll">
      {primary.map(group => project(group, true))}
      {archived.length > 0 && <div className="wb-history">
        <button type="button" className="wb-project wb-history-toggle" aria-expanded={historyOpen} aria-disabled={filtering || undefined}
          title={filtering ? '筛选时自动展开' : undefined} onClick={() => { if (!filtering) setHistory(!historyOpen); }}>
          <IconChevron className={historyOpen ? 'wb-rot' : ''} />历史与临时项目 ({archived.length})
        </button>
        {historyOpen && archived.map(group => project(group, false))}
      </div>}
      {loading && <p className="wb-tree-empty" role="status">{copy.loading}</p>}
      {error && <div className="wb-tree-empty"><Diagnostic info={errorDiagnostic(error)} summary={copy.sessionsError} origin="workbench" alert /></div>}
      {!primary.length && !archived.length && !error && !loading &&
        <p className="wb-tree-empty" role="status">{filtering ? '没有符合筛选条件的项目或工作流' : '暂无项目或工作流'}</p>}
      {more && !attentionOnly && <button type="button" className="wb-more" onClick={loadMore}>加载更多原生线程</button>}
    </div>
    <Link className="wb-all-sessions" href="/sessions">全部会话 →</Link>
  </div>;
}

const PAGE = 80;
const MAX = 5000;
let lastWorkflow: string | undefined;

function NativeObservation({ row, onReturn, hasWorkflow }: {row: FocusRow; onReturn: () => void; hasWorkflow: boolean}) {
  const indexed = useSessionsWhere<SessionRow>({ id: row.id, harness: row.host, fields: 'lean' }, !row.native, 1);
  const native = row.native ?? indexed.data?.[0];
  const href = native ? withReturnContext('/sessions/' + row.host + '/' + encodeURIComponent(row.id), 'workbench') : null;
  return <>
    <section className="wb-session-head">
      <div className="wb-observation-status">
        <span>当前正在观测只读底层线程</span>
        <button type="button" className="wb-link" onClick={onReturn}>{hasWorkflow ? '返回上级工作流' : '返回工作流列表'}</button>
      </div>
      <div className="wb-focus-title"><h1><Sens title={row.title}>{row.title}</Sens></h1>
        {href && <Link className="wb-timeline" href={href}>完整时间线 →</Link>}
      </div>
      <div className="wb-identity"><HarnessTag h={row.host} />
        {row.workspace && <><span className="wb-divider" /><Sens title={row.workspace}>{baseName(row.workspace)}</Sens></>}
        <span className="wb-state"><i className={`sdot ${row.status}`} />{executionLabels[row.status]}</span>
      </div>
    </section>
    <div className="wb-log"><div className="wb-log-inner">
      {indexed.isError ? <Diagnostic info={errorDiagnostic(indexed.error)} summary="原生线程读取失败" origin="workbench" alert /> :
        !row.native && indexed.isPending ? <p className="wb-empty-note" role="status">{copy.loading}</p> :
        <ConversationLog row={{ ...row, native, contextKey: row.key }} loading={false} error={null} nativeOnly />}
    </div></div>
  </>;
}

export function WorkbenchView() {
  const wb = useWorkbench();
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [searchLimit, setSearchLimit] = useState(PAGE);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [history, setHistory] = useState(false);
  const [projects, setProjects] = useState(new Map<string, boolean>());
  const [drawer, setDrawer] = useState(false);
  const { sidebarCollapsed } = usePrefs();
  const focusRef = useRef<HTMLElement>(null);
  const drawerToggle = useRef<HTMLButtonElement>(null);
  const desktopToggle = useRef<HTMLButtonElement>(null);
  const desktopClose = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLElement>(null);
  const [workflowKey, setWorkflowKey] = useState(lastWorkflow);
  const [observation, setObservation] = useState<FocusRow>();
  const [created, setCreated] = useState(new Map<string, FocusRow>());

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
  const indexedRows = useMemo(() => collectRows(native, wb.data), [native, wb.data]);
  const rows = useMemo(() => {
    if (!created.size) return indexedRows;
    const remaining = new Map(created);
    for (const row of indexedRows) if (row.binding) remaining.delete(row.key);
    return [...indexedRows.filter(row => !remaining.has(row.key)), ...remaining.values()];
  }, [created, indexedRows]);
  const workflow = rows.find(row => row.key === workflowKey) ??
    (!wb.isPending ? rows.find(row => isWorkflow(row) && !isTemporary(workspaceKey(row.workspace))) : undefined);
  const currentObservation = observation && (rows.find(row => row.key === observation.key) ?? observation);
  const observedProject = currentObservation && workspaceKey(currentObservation.workspace);
  const parent = currentObservation ? rows.find(row => row.key === currentObservation.contextKey && isWorkflow(row)) ??
    (workflow && workspaceKey(workflow.workspace) === observedProject ? workflow :
      rows.find(row => isWorkflow(row) && workspaceKey(row.workspace) === observedProject) ?? workflow) : undefined;
  useEffect(() => {
    if (!workflow || workflow.key === workflowKey) return;
    lastWorkflow = workflow.key;
    setWorkflowKey(workflow.key);
  }, [workflow, workflowKey]);
  useEffect(() => {
    if (!created.size || !indexedRows.some(row => row.binding && created.has(row.key))) return;
    setCreated(prev => {
      const next = new Map(prev);
      for (const row of indexedRows) if (row.binding) next.delete(row.key);
      return next;
    });
  }, [indexedRows, created]);

  function select(row: FocusRow) {
    if (isWorkflow(row)) {
      lastWorkflow = row.key;
      setWorkflowKey(row.key);
      setObservation(undefined);
    } else setObservation(row);
    if (drawer) {
      setDrawer(false);
      requestAnimationFrame(() => focusRef.current?.focus());
    }
  }
  function returnToWorkflow() {
    if (parent) select(parent);
    else setObservation(undefined);
    requestAnimationFrame(() => (parent ? focusRef.current : filterRef.current?.querySelector('input'))?.focus());
  }
  function toggleProject(key: string, open: boolean) { setProjects(prev => new Map(prev).set(key, open)); }
  function revealWorkflow(row: FocusRow) {
    const key = workspaceKey(row.workspace);
    setFilter('');
    if (isTemporary(key) || projectGroups(rows, '', false, Date.now()).history.some(group => group.key === key)) setHistory(true);
    toggleProject(key, true);
    select(row);
    requestAnimationFrame(() => focusRef.current?.focus());
  }
  function onCreated(workspace: string, session: string) {
    const row = preparedWorkflow(workspace, session);
    setCreated(prev => new Map(prev).set(row.key, row));
    setAttentionOnly(false);
    revealWorkflow(row);
  }
  function locate(item: DiagnosticAttention) {
    const row = rows.find(row => row.key === workKey(item));
    if (row) revealWorkflow(row);
  }
  function closeDrawer() {
    setDrawer(false);
    requestAnimationFrame(() => drawerToggle.current?.focus());
  }
  function collapseRail(collapsed: boolean) {
    prefs.set({ sidebarCollapsed: collapsed });
    requestAnimationFrame(() => (collapsed ? desktopToggle : desktopClose).current?.focus());
  }

  const { failures, intervention } = workbenchDiagnosticIssues(wb.isError ? undefined : wb.data);
  const bindings = new Map((wb.data?.bindings ?? []).map(binding => [workKey(binding), binding]));
  const scope = query ? results : sessions;
  const pageSize = query ? searchLimit : limit;
  return <Shell title="工作台" workspace>
    <div className={`wb-workspace${sidebarCollapsed ? ' wb-collapsed' : ''}${drawer ? ' wb-drawer-open' : ''}`}
      onKeyDown={event => { if (event.key === 'Escape' && drawer) closeDrawer(); }}>
      {drawer && <button type="button" className="wb-drawer-scrim" aria-label="关闭项目与工作流列表" onClick={closeDrawer} />}
      <aside ref={filterRef} className="wb-local-rail" aria-label="项目与工作流" id="wb-local-rail">
        <div className="wb-rail-head">
          <h2>项目与工作流</h2>
          <button ref={desktopClose} className="btn ghost icon wb-desktop-rail-toggle" aria-controls="wb-local-rail" aria-expanded="true"
            aria-label="收起项目与工作流" title="收起项目与工作流" onClick={() => collapseRail(true)}><IconPanel /></button>
          <button className="btn ghost icon wb-mobile-rail-close" aria-label="关闭项目与工作流" title="关闭项目与工作流" onClick={closeDrawer}><IconX /></button>
        </div>
        <WorkflowTree rows={rows} current={currentObservation?.key ?? workflow?.key} filter={filter} setFilter={setFilter} onSelect={select}
          more={(scope.data?.length ?? 0) >= pageSize && pageSize < MAX}
          loadMore={() => (query ? setSearchLimit : setLimit)(value => Math.min(value + PAGE, MAX))}
          loading={scope.isPending || wb.isPending || filter.trim() !== query} error={scope.error}
          attentionOnly={attentionOnly} setAttentionOnly={setAttentionOnly} projects={projects} toggleProject={toggleProject}
          history={history} setHistory={setHistory} onCreated={onCreated} />
      </aside>
      <section ref={focusRef} tabIndex={-1} className="wb-focus" aria-label="工作台" inert={drawer}>
        <div className="wb-focus-tools">
          <button ref={drawerToggle} className="btn ghost sm wb-mobile-rail-toggle" aria-expanded={drawer}
            aria-controls="wb-local-rail" onClick={() => setDrawer(true)}><IconPanel />项目与工作流</button>
          {sidebarCollapsed && <button ref={desktopToggle} className="btn ghost sm wb-desktop-rail-open" aria-expanded="false" aria-controls="wb-local-rail"
            onClick={() => collapseRail(false)}><IconPanel />展开项目与工作流</button>}
          {wb.isError ? <Diagnostic info={errorDiagnostic(wb.error)} summary={copy.workbenchError} origin="workbench" alert /> :
            <span className="wb-intervention" role="status">{wb.isPending ? copy.workbenchLoading :
              !intervention.length && !failures.length ? interventionStatus(intervention).label : null}</span>}
        </div>
        {!currentObservation && <AttentionQueue items={[...failures, ...intervention]} bindings={bindings} policy={wb.data?.loopPolicy} locate={locate} />}
        {currentObservation ? <NativeObservation key={currentObservation.key} row={currentObservation}
          hasWorkflow={!!parent} onReturn={returnToWorkflow} /> :
          workflow && created.has(workflow.key) && !workflow.binding ? <div className="wb-no-session" role="status">
            <IconFolder /><h2><Sens>{workflow.workflow}</Sens></h2>
            <p>{wb.isError ? '工作流已创建，暂时无法读取。' : '已创建，正在读取工作流…'}</p>
            {wb.isError && <button type="button" className="wb-link" onClick={() => void wb.refetch()}>重试读取</button>}
          </div> :
          workflow ? <WorkbenchFocus key={workflow.key} row={workflow} bindingUnavailable={wb.isError} returnToCurrent={returnToWorkflow} /> :
          <div className="wb-no-session" role="status"><IconFolder /><h2>{wb.isPending || sessions.isPending ? copy.loading :
            sessions.isError ? copy.sessionsError : '暂无工作流'}</h2><p>可在项目列表新建工作流。</p></div>}
      </section>
    </div>
  </Shell>;
}
