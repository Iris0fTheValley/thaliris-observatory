import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { RelayEntry, RelayKind, TimelineEvent, WorkbenchBinding, WishTarget } from '../lib/api.ts';
import { sendRelay, useColdSummary, useWorkbenchTimeline } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { usePrefs } from '../lib/store.ts';
import { ErrorBox, HarnessTag, Sens } from './ui.tsx';
import { IconBrain, IconSend, IconTerminal } from './icons.tsx';
import type { FocusRow } from './workbenchModel.ts';

const delivery = { accepted: '已送达', completed: '已完成', blocked: '阻塞', unknown: '未知', failed: '失败', sending: '发送中…' };
function RelayHost({kind}: {kind?: RelayKind}) {
  if (!kind) return <>中继</>;
  if (kind === 'dsh') return <>DSH</>;
  return <HarnessTag h={kind === 'claude-code' ? 'claude' : kind === 'codex-desktop' ? 'codex' : 'antigravity'} />;
}

export function ColdLayer({ binding, statusKey }: {binding?: WorkbenchBinding; statusKey: string}) {
  const [settled, setSettled] = useState('');
  const key = binding ? JSON.stringify([binding.workspace,binding.session,binding.threadId,statusKey]) : '';
  useEffect(() => {
    setSettled('');
    if (!key) return;
    const timer = window.setTimeout(() => setSettled(key), 800);
    return () => window.clearTimeout(timer);
  }, [key]);
  const target = binding && key === settled ? {workspace: binding.workspace,session: binding.session} : null;
  const summary = useColdSummary(target, statusKey);
  if (!target || !summary.data?.available) return null;
  return <section className="wb-summary" aria-label="会话总结"><IconBrain /><div>
    <p>当前在做：<Sens>{summary.data.doing}</Sens></p><p>阻塞 / 下一步：<Sens>{summary.data.next_or_blocker}</Sens></p>
  </div></section>;
}

interface Chat { key: string; ts: string; text: string; requestId?: string }
function hotMessages(row: FocusRow, timeline: TimelineEvent[], history?: RelayEntry[]): Chat[] {
  const fromTimeline = timeline.filter(e => e.kind === 'assistant' && e.text?.trim()).map(e => ({
    key: e.id, ts: e.ts, text: e.text!, requestId: e.requestId,
  }));
  const wish = row.controller ? row.binding?.recentMessages ?? [] : (history ?? []).flatMap(e =>
    e.sender === 'peer' && e.delivery_state !== 'accepted' && e.session_id === row.id && e.kind === ({ antigravity: 'antigravity', codex: 'codex-desktop', claude: 'claude-code' }[row.host]) ? [{ ts: e.ts, text: e.text }] : []);
  const matches = new Set<number>();
  const additional: Chat[] = [];
  for (const [i, m] of wish.entries()) {
    if (!m.text.trim()) continue;
    // Match copies one-to-one, preserving repeated identical messages within a source.
    const index = fromTimeline.findIndex((e, j) => !matches.has(j) && e.text.trim() === m.text.trim());
    if (index < 0) additional.push({ key: 'wish:' + i, text: m.text, ts: m.ts }); else matches.add(index);
  }
  return [...fromTimeline, ...additional].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)).slice(-3);
}

function ToolOutput({ event }: {event: TimelineEvent}) {
  const tool = event.tool;
  const output = tool?.output ?? event.text;
  if (!output) return null;
  const name = tool?.name || '工具';
  const long = output.length > 160 || /[\r\n]/.test(output);
  const body = <pre><Sens>{output}</Sens></pre>;
  return long ? <details className="wb-tool"><summary>工具输出 · <Sens>{name}</Sens>（点击展开）</summary>{body}</details> :
    <div className="wb-tool"><span>工具输出 · <Sens>{name}</Sens></span>{body}</div>;
}

export function HotLayer({row,history}: {row: FocusRow; history?: RelayEntry[]}) {
  const timeline = useWorkbenchTimeline(row.host === 'antigravity' ? 'codex' : row.host, row.id, !!row.native && row.host !== 'antigravity');
  const messages = hotMessages(row, timeline.data?.messages ?? [], history);
  const events = timeline.data?.tools ?? [];
  const results = new Set(events.filter(e => e.kind === 'tool_result').map(e => e.tool?.id));
  const tools = events.filter(e => e.kind === 'tool_result' ? e.tool?.output || e.text :
    e.kind === 'tool_call' && e.tool?.output && !results.has(e.tool.id));
  const attached = new Map<string, TimelineEvent[]>();
  for (const e of tools) {
    // A tool result with a request id belongs to that request. Without one, use the nearest preceding model turn.
    const match = (e.requestId && messages.findLast(m => m.requestId === e.requestId))
      || messages.findLast(m => (!e.requestId || !m.requestId) && Date.parse(m.ts) <= Date.parse(e.ts));
    if (match) attached.set(match.key, [...(attached.get(match.key) ?? []), e]);
  }
  return <section className="wb-log-section" aria-label="最近 3 条模型消息">
    <h3><IconTerminal />最近 3 条模型消息</h3>
    {messages.map(m => <article className="wb-message" key={m.key}><header><HarnessTag h={row.host} /><time>{dateTime(m.ts)}</time></header>
      <div className="wb-bubble"><Sens>{m.text}</Sens>{attached.get(m.key)?.map(e => <ToolOutput key={e.id} event={e} />)}</div></article>)}
    {!messages.length && <p className="wb-empty-note">{timeline.isFetching ? '正在读取会话…' : '暂无模型消息'}</p>}
    {timeline.error && <ErrorBox error={timeline.error} />}
  </section>;
}

function RelayBubble({entry}: {entry: RelayEntry}) {
  const right = entry.sender === 'user';
  let label, content, state;
  switch (entry.sender) {
    case 'user': label = '我'; content = entry.text; break;
    case 'system': label = '系统'; content = entry.text; break;
    case 'peer': label = <RelayHost kind={entry.kind} />; content = entry.text; state = entry.delivery_state ?? 'completed' as const; break;
    case 'fallback': label = <RelayHost kind={entry.to} />; content = <>备用接力 · <RelayHost kind={entry.from} /> → <RelayHost kind={entry.to} /> <Sens>{entry.reason}</Sens></>; break;
    case 'relay': label = <RelayHost kind={entry.kind} />; content = entry.terminal_code ?? entry.reason; state = entry.status; break;
  }
  return <article className={`wb-message wb-relay-message ${right ? 'mine' : ''}`}>
    <header>{label}{state && <span className={`wb-result ${state}`}>{delivery[state]}</span>}<time>{dateTime(entry.ts)}</time></header>
    {content && <div className="wb-bubble">{typeof content === 'string' ? <Sens>{content}</Sens> : content}</div>}
  </article>;
}

export function RelayLog({ entries, loading, error, bound }: {entries?: RelayEntry[]; loading: boolean; error: unknown; bound: boolean}) {
  const visible = useMemo(() => {
    const data = entries ?? [];
    // The intermediate sending marker is superseded by its terminal receipt.
    const settled = new Set(data.filter(e => e.sender === 'peer' || (e.sender === 'relay' && e.final)).map(e => e.event_id));
    return data.filter(e => !(e.sender === 'relay' && e.status === 'sending' && settled.has(e.event_id)));
  }, [entries]);
  return <section className="wb-log-section wb-relay-log" aria-label="跨端中继记录"><h3>跨端中继记录</h3>
    {error ? <ErrorBox error={error} /> : !visible.length && <p className="wb-empty-note">{loading ? '正在读取中继记录…' : bound ? '暂无跨端中继记录，可在下方直接发消息介入。' : '当前会话未绑定跨端中继。'}</p>}
    {visible.map((entry, i) => <RelayBubble key={entry.event_id + ':' + i} entry={entry} />)}
  </section>;
}

// Drafts live only in memory. Switching conversations while a send is pending must preserve the originating draft.
interface Draft { text: string; route: '' | RelayKind; sending: boolean; error: string; eventId?: string }
const emptyDraft: Draft = { text: '', route: '', sending: false, error: '' };
const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();
function subscribeDraft(fn: () => void) {
  draftListeners.add(fn);
  return () => { draftListeners.delete(fn); };
}
function updateDraft(key: string, patch: Partial<Draft>) {
  const next = { ...(drafts.get(key) ?? emptyDraft), ...patch };
  if (!next.text && !next.route && !next.error && !next.sending) drafts.delete(key); else drafts.set(key, next);
  draftListeners.forEach(fn => fn());
}

export function Composer({contextKey, target, disabledReason, onSent}: {contextKey: string; target: WishTarget | null; disabledReason?: string; onSent: () => void}) {
  const { text: draft, route, sending, error } = useSyncExternalStore(subscribeDraft, () => drafts.get(contextKey) ?? emptyDraft);
  const { privacy } = usePrefs();
  async function send() {
    const message = draft.trim();
    const current = drafts.get(contextKey);
    if (current?.sending || !target || disabledReason || !message) return;
    updateDraft(contextKey, { sending: true, error: '' });
    try {
      const eventId = current?.eventId ?? crypto.randomUUID();
      updateDraft(contextKey, { eventId });
      await sendRelay({ ...target, text: message, ...(route && {switch_to: route}), event_id: eventId });
      updateDraft(contextKey, { text: '', eventId: undefined }); onSent();
    } catch (e) {
      // A definite rejection can be retried. Keep the event id after ambiguous transport failures.
      const rejected = e instanceof Error && 'status' in e && (e.status === 409 || e.status === 502);
      updateDraft(contextKey, { error: e instanceof Error ? e.message : '中继不可用', ...(rejected && {eventId: undefined}) });
    } finally { updateDraft(contextKey, { sending: false }); }
  }
  return <form className="wb-composer" onSubmit={e => {e.preventDefault(); void send();}}>
    <textarea aria-label="介入消息" className={privacy && draft ? 'wb-private-draft' : ''} disabled={sending || !!disabledReason} value={draft} placeholder="输入指令或纠偏消息，Ctrl+Enter 发送…" onChange={e => updateDraft(contextKey, { text: e.target.value, eventId: undefined, error: '' })}
      onKeyDown={e => { if (e.ctrlKey && e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
    <div className="wb-composer-bar">
      <select aria-label="介入目标" value={route} disabled={sending || !!disabledReason} onChange={e => updateDraft(contextKey, { route: e.target.value as typeof route, eventId: undefined, error: '' })}>
        <option value="">当前对端</option><option value="codex-desktop">切换至 Codex</option><option value="claude-code">切换至 Claude</option><option value="antigravity">切换至 Antigravity</option>
      </select>
      <span className="wb-compose-reason">{disabledReason}</span>
      <button type="submit" className="btn primary" disabled={!!disabledReason || sending || !draft.trim()} title={disabledReason}><IconSend />{sending ? '发送中…' : '发送介入'}</button>
    </div>
    {error && <div className="wb-error" role="alert">发送失败 · <Sens>{error}</Sens></div>}
  </form>;
}
