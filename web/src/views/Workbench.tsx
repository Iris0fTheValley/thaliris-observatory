import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'wouter';
import type { SessionRow, WorkbenchAttention } from '../lib/api.ts';
import { resetWishCircuit, unlockRetryRelay, useSessionsWhere, useWorkbench } from '../lib/api.ts';
import { ago, baseName } from '../lib/format.ts';
import { useNow } from '../lib/store.ts';
import { Connection, Shell } from '../components/Shell.tsx';
import { IconAlert, IconChevron, IconFolder, IconGear, IconRadar, IconSearch } from '../components/icons.tsx';
import { ErrorBox, HarnessTag, Loading, Sens } from '../components/ui.tsx';
import { attentionLabels, collectRows, statusLabels, workspaceKey } from '../components/workbenchModel.ts';
import type { FocusRow } from '../components/workbenchModel.ts';
import { WorkbenchFocus } from '../components/WorkbenchFocus.tsx';

function AttentionQueue({ items, error, locate }: {items?: WorkbenchAttention[]; error: boolean; locate: (a: WorkbenchAttention) => void}) {
  const [resetting, setResetting] = useState(false);
  const [failure, setFailure] = useState('');
  const pending = useRef(new Set<string>());
  const [retrying, setRetrying] = useState(new Set<string>());
  const [retryMessage, setRetryMessage] = useState('');
  async function retry(a: WorkbenchAttention) {
    if (!a.eventId || pending.current.has(a.eventId)) return;
    const eventId = a.eventId;
    pending.current.add(eventId);
    setRetrying(new Set(pending.current));
    setRetryMessage('');
    try {
      const result = await unlockRetryRelay({ workspace: a.workspace, session: a.session, eventId });
      if (result.status === 'unlocked') setRetryMessage(result.cleared ? '已解锁，原唤醒投递状态仍未知' : '没有匹配的锁，原唤醒投递状态仍未知');
    } catch {
      setRetryMessage('解锁重试失败');
    } finally {
      pending.current.delete(eventId);
      setRetrying(new Set(pending.current));
    }
  }
  async function reset(a: WorkbenchAttention) {
    if (resetting) return;
    setResetting(true); setFailure('');
    try { await resetWishCircuit({ workspace: a.workspace, session: a.session }); }
    catch (e) { setFailure(e instanceof Error ? e.message : '重置熔断失败'); }
    finally { setResetting(false); }
  }
  return <div className={`wb-attention ${items?.length ? 'has-alerts' : ''}`}>
    <div className="wb-attention-items" aria-live="polite">
      {items?.length ? items.map((a, i) => <div className="wb-alert-row" data-type={a.type} key={JSON.stringify([a.type,a.workspace,a.session,a.threadId,i])}>
        <IconAlert /><strong>{attentionLabels[a.type]}</strong><Sens className="ellipsis">{baseName(a.workspace)} / {a.session}</Sens>
        <button className="wb-link" onClick={() => locate(a)}>定位处理</button>
        {a.type === 'relay_failed' && <>
          <Sens>{a.reason}</Sens>
          <button className="wb-link" disabled={!a.eventId || retrying.has(a.eventId)} onClick={() => void retry(a)}>
            {a.eventId && retrying.has(a.eventId) ? '正在解锁重试…' : '解锁并重试'}
          </button>
        </>}
        {a.type === 'circuit_open' && <button className="wb-link" disabled={resetting} onClick={() => void reset(a)}>重置熔断</button>}
      </div>) : <div className="wb-quiet"><i className={`sdot ${error ? 'err' : items ? 'live' : 'unknown'}`} />{error ? '异常状态暂不可用' : items ? '一切正常 · 无待介入异常' : '正在读取工作台…'}</div>}
      {retryMessage && <div className={retryMessage === '解锁重试失败' ? 'wb-error' : 'wb-notice'} role="status">{retryMessage}</div>}
      {failure && <div className="wb-error" role="alert">重置熔断失败 · <Sens>{failure}</Sens></div>}
    </div>
    <div className="wb-attention-side"><Connection /><Link href="/config"><IconGear />配置中心</Link></div>
  </div>;
}

function SessionTree({ rows, current, filter, setFilter, toggled, toggle, onSelect, more, loadMore, loading, error }: {
  rows: FocusRow[]; current?: string; filter: string; setFilter: (q: string) => void; toggled: Set<string>;
  toggle: (key: string) => void; onSelect: (r: FocusRow) => void; more: boolean; loadMore: () => void; loading: boolean; error: unknown;
}) {
  const now = useNow(30_000);
  const groups = useMemo(() => {
    const grouped = new Map<string, FocusRow[]>();
    const q = filter.trim().toLowerCase();
    for (const r of rows) {
      if (q && ![r.title, r.workspace, r.id, r.host, r.binding?.session].some(s => s?.toLowerCase().includes(q))) continue;
      const project = workspaceKey(r.workspace);
      const group = grouped.get(project);
      if (group) group.push(r); else grouped.set(project, [r]);
    }
    return grouped;
  }, [filter, rows]);
  return <div className="wb-tree">
    <label className="wb-filter"><IconSearch /><input aria-label="筛选项目或会话" placeholder="筛选项目或会话…" value={filter} onChange={e => setFilter(e.target.value)} /></label>
    <h2>项目 / 会话树</h2>
    <div className="wb-tree-scroll">
      {[...groups].map(([key, items]) => <div className="wb-tree-group" key={key}>
        <button className="wb-project" aria-expanded={!toggled.has(key)} onClick={() => toggle(key)}><IconChevron className={toggled.has(key) ? '' : 'wb-rot'} /><IconFolder /><Sens className="ellipsis" title={items[0].workspace}>{baseName(items[0].workspace)}</Sens><small>{items.length}</small></button>
        {!toggled.has(key) && items.map(r => <button key={r.key} aria-current={r.key === current ? 'true' : undefined} className={`wb-session ${r.key === current ? 'selected' : ''}`} onClick={() => onSelect(r)}>
          <span className="wb-session-title"><i className={`sdot ${r.status}`} title={statusLabels[r.status]} aria-label={statusLabels[r.status]} /><Sens className="ellipsis">{r.title}</Sens></span>
          <span className="wb-session-meta"><HarnessTag h={r.host} />{r.binding && <span className="wb-bound">已绑定</span>}<time>{ago(r.updated, now)}</time></span>
        </button>)}
      </div>)}
      {!!error && <ErrorBox error={error} />}
      {!groups.size && !error && <div className="wb-tree-empty">{loading ? '加载中…' : filter ? '没有匹配的项目或会话' : '暂无会话'}</div>}
      {more && <button className="wb-more" onClick={loadMore}>加载更多会话</button>}
    </div>
  </div>;
}

const PAGE = 80;
export function WorkbenchView() {
  const wb = useWorkbench();
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(filter.trim()); setLimit(PAGE); }, 180);
    return () => window.clearTimeout(timer);
  }, [filter]);
  const sessions = useSessionsWhere<SessionRow>({ fields: 'lean', limit: String(limit), ...(query && { q: query }) });
  const [selection, setSelection] = useState<{key: string; native?: SessionRow} | null>(null);
  const [toggled, setToggled] = useState(new Set<string>());
  const focusRef = useRef<HTMLElement>(null);
  const rows = useMemo(() => collectRows(sessions.data ?? [], wb.data), [sessions.data, wb.data]);
  // A filter changes the sidebar, never the conversation that receives the user's next message.
  const pinned = useMemo(() => selection?.native ? collectRows([selection.native], wb.data).find(r => r.key === selection.key) : undefined, [selection, wb.data]);
  const current = rows.find(r => r.key === selection?.key) ?? pinned ?? (!selection ? rows[0] : undefined);
  useEffect(() => {
    if (current && !selection && !wb.isPending) setSelection({ key: current.key, native: current.native });
  }, [current, selection, wb.isPending]);
  const select = (r: FocusRow) => setSelection({key: r.key, native: r.native});
  function locate(a: WorkbenchAttention) {
    const row = rows.find(r => r.alerts.includes(a));
    if (!row) return;
    setFilter(''); select(row);
    setToggled(prev => { const next = new Set(prev); next.delete(workspaceKey(row.workspace)); return next; });
    focusRef.current?.focus();
  }
  const toggle = (key: string) => setToggled(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  return <Shell title="工作台"
    attention={<AttentionQueue items={wb.data?.attention} error={wb.isError} locate={locate} />}
    sidebar={close => <SessionTree rows={rows} current={current?.key} filter={filter} setFilter={setFilter} toggled={toggled} toggle={toggle}
      onSelect={r => { select(r); close(); }} more={(sessions.data?.length ?? 0) >= limit && limit < 5000} loadMore={() => setLimit(l => Math.min(l + PAGE, 5000))}
      loading={sessions.isPending || wb.isPending} error={sessions.error} />}>
    <section ref={focusRef} tabIndex={-1} className="wb-focus" aria-label="工作台">
      <div className="wb-focus-heading"><IconRadar /><h1>工作台</h1></div>
      {current ? <WorkbenchFocus key={current.key} row={current} /> : sessions.isPending || wb.isPending ? <Loading /> :
        <div className="wb-no-session"><IconFolder /><h2>{selection ? '会话已更新' : '暂无会话'}</h2><p>{selection ? '请从项目 / 会话树选择会话。' : 'Codex、Claude 与 Antigravity 的会话会显示在项目 / 会话树中。'}</p></div>}
    </section>
  </Shell>;
}
