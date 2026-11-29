import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'wouter';
import type { BackendPluginInfo, RelayEntry, RelayKind, TimelineEvent, WorkbenchBinding, WorkbenchCommandInput,
  WorkbenchMention, WorkbenchSessionInput } from '../lib/api.ts';
import { fetchWorkbenchMentions, runWorkbenchCommand, sendWorkbenchTurn, uploadWorkbenchFile,
  useColdSummary, usePlugins, useWorkbenchTimeline } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { usePrefs } from '../lib/store.ts';
import { ErrorBox, HarnessTag, Sens } from './ui.tsx';
import { IconBrain, IconSend, IconTerminal, IconX } from './icons.tsx';
import { workspaceKey } from './workbenchModel.ts';
import type { FocusRow } from './workbenchModel.ts';

const delivery = { accepted: '已送达', completed: '已完成', blocked: '阻塞', unknown: '未知', failed: '失败', sending: '发送中…' };
function relayMatchesDriver(kind: string, driver: string) {
  return kind === driver || kind.startsWith(driver + '-');
}
function RelayHost({kind, plugins}: {kind?: RelayKind; plugins?: BackendPluginInfo[]}) {
  const plugin = kind && plugins?.find(item => relayMatchesDriver(kind, item.driver));
  return <>{plugin?.label ?? kind ?? '中继'}</>;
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
    e.sender === 'peer' && e.delivery_state !== 'accepted' && e.session_id === row.id && relayMatchesDriver(e.kind, row.host) ? [{ ts: e.ts, text: e.text }] : []);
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

export function ConversationLog({ row, history, loading, error }: {
  row: FocusRow; history?: RelayEntry[]; loading: boolean; error: unknown;
}) {
  const timeline = useWorkbenchTimeline(row.host, row.id, !!row.native);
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
  return <>
    <section className="wb-log-section" aria-label="最近 3 条模型消息">
      <h3><IconTerminal />最近 3 条模型消息</h3>
      {messages.map(m => <article className="wb-message" key={m.key}><header><HarnessTag h={row.host} /><time>{dateTime(m.ts)}</time></header>
        <div className="wb-bubble"><Sens>{m.text}</Sens>{attached.get(m.key)?.map(e => <ToolOutput key={e.id} event={e} />)}</div></article>)}
      {!messages.length && <p className="wb-empty-note">{timeline.isFetching ? '正在读取会话…' : '暂无模型消息'}</p>}
      {timeline.error && <ErrorBox error={timeline.error} />}
    </section>
    <RelayLog entries={history} loading={loading} error={error} bound={!!row.binding} />
    <TurnReceipts row={row} messages={messages} history={history} />
  </>;
}

function RelayBubble({entry, plugins}: {entry: RelayEntry; plugins?: BackendPluginInfo[]}) {
  const right = entry.sender === 'user';
  let label, content, state;
  switch (entry.sender) {
    case 'user': label = '我'; content = entry.text; break;
    case 'system': label = '系统'; content = entry.text; break;
    case 'peer': label = <RelayHost kind={entry.kind} plugins={plugins} />; content = entry.text; state = entry.delivery_state ?? 'completed' as const; break;
    case 'fallback': label = <RelayHost kind={entry.to} plugins={plugins} />; content = <>备用接力 · <RelayHost kind={entry.from} plugins={plugins} /> → <RelayHost kind={entry.to} plugins={plugins} /> <Sens>{entry.reason}</Sens></>; break;
    case 'relay': label = <RelayHost kind={entry.kind} plugins={plugins} />; content = entry.terminal_code ?? entry.reason; state = entry.status; break;
  }
  return <article className={`wb-message wb-relay-message ${right ? 'mine' : ''}`}>
    <header>{label}{state && <span className={`wb-result ${state}`}>{delivery[state]}</span>}<time>{dateTime(entry.ts)}</time></header>
    {content && <div className="wb-bubble">{typeof content === 'string' ? <Sens>{content}</Sens> : content}</div>}
  </article>;
}

function RelayLog({ entries, loading, error, bound }: {entries?: RelayEntry[]; loading: boolean; error: unknown; bound: boolean}) {
  const plugins = usePlugins();
  const visible = useMemo(() => {
    const data = entries ?? [];
    // The intermediate sending marker is superseded by its terminal receipt.
    const settled = new Set(data.filter(e => e.sender === 'peer' || (e.sender === 'relay' && e.final)).map(e => e.event_id));
    return data.filter(e => !(e.sender === 'relay' && e.status === 'sending' && settled.has(e.event_id)));
  }, [entries]);
  return <section className="wb-log-section wb-relay-log" aria-label="跨端中继记录"><h3>跨端中继记录</h3>
    {error ? <ErrorBox error={error} /> : !visible.length && <p className="wb-empty-note">{loading ? '正在读取中继记录…' : bound ? '暂无跨端中继记录，可在下方直接发消息介入。' : '当前会话未绑定跨端中继。'}</p>}
    {visible.map((entry, i) => <RelayBubble key={entry.event_id + ':' + i} entry={entry} plugins={plugins.data} />)}
  </section>;
}

type Mode = WorkbenchSessionInput['mode'];
type Command = WorkbenchCommandInput['command'] | 'identity';
type Target = Pick<WorkbenchSessionInput, 'workspace' | 'session'>;
type Pointer = { start: number; text: string; path: string };
type Attachment = { key: number; name: string; isImage: boolean } & (
  { state: 'uploading'; controller: AbortController } | { state: 'ready'; id: string } | { state: 'failed'; error: string }
);
interface TurnReceipt {
  key: number;
  sentAt: string;
  receivedAt: string;
  text: string;
  attachmentNames: string[];
  backend: string;
  driver: string;
  sessionId: string | null;
  turnId?: string;
  status: 'accepted' | 'completed';
  result?: string;
}
interface Draft {
  text: string;
  pointers: Pointer[];
  attachments: Attachment[];
  receipts: TurnReceipt[];
  sending: boolean;
  error?: string;
  notice?: string;
  mode?: Mode;
  pluginId?: string;
  model?: string;
  effort?: string;
  prepared?: { selection: string; sessionId: string };
  previousTurn?: { selection: string; sessionId: string };
}
// Async replies always update the draft that began the operation.
const emptyDraft: Draft = { text: '', pointers: [], attachments: [], receipts: [], sending: false };
const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();
const completedRollovers = new Set<string>();
let nextAttachment = 0;
let nextReceipt = 0;
function subscribeDraft(fn: () => void) {
  draftListeners.add(fn);
  return () => { draftListeners.delete(fn); };
}
function readDraft(key: string) {
  return drafts.get(key) ?? emptyDraft;
}
function updateDraft(key: string, patch: Partial<Draft>) {
  drafts.set(key, { ...readDraft(key), ...patch });
  draftListeners.forEach(fn => fn());
}
const rolloverKey = (workspace: string, id: string) => JSON.stringify([workspaceKey(workspace), id]);
export function useWorkbenchRollover(workspace: string, id: string) {
  return useSyncExternalStore(subscribeDraft, () => completedRollovers.has(rolloverKey(workspace, id)));
}

function TurnReceipts({ row, messages, history }: {row: FocusRow; messages: Chat[]; history?: RelayEntry[]}) {
  const receipts = useSyncExternalStore(subscribeDraft, () => readDraft(row.key).receipts);
  const copies = new Set<string>();
  return receipts.map(receipt => {
    const relaySent = receipt.turnId && history?.some(entry => entry.sender === 'user' &&
      entry.event_id === receipt.turnId && entry.text.trim() === receipt.text);
    const result = receipt.result?.trim();
    const indexedResult = result && receipt.sessionId === row.id && relayMatchesDriver(receipt.driver, row.host) &&
      messages.find(message => !copies.has(message.key) && message.text.trim() === result && (
        (receipt.turnId && message.requestId === receipt.turnId) ||
        (Date.parse(message.ts) >= Date.parse(receipt.sentAt) && Date.parse(message.ts) <= Date.parse(receipt.receivedAt))
      ));
    if (indexedResult) copies.add(indexedResult.key);
    const relayResult = result && receipt.turnId && history?.some(entry => entry.sender === 'peer' &&
      entry.event_id === receipt.turnId && entry.session_id === receipt.sessionId &&
      relayMatchesDriver(entry.kind, receipt.driver) && entry.text.trim() === result);
    const sent = relaySent ? '' : receipt.text;
    return <div key={receipt.key}>
      {(sent || receipt.attachmentNames.length > 0) && <article className="wb-message wb-relay-message mine">
        <header>我<span className={`wb-result ${receipt.status}`}>{delivery[receipt.status]}</span><time>{dateTime(receipt.sentAt)}</time></header>
        <div className="wb-bubble">{sent && <Sens>{sent}</Sens>}
          {receipt.attachmentNames.length > 0 && <div>附件：<Sens>{receipt.attachmentNames.join('、')}</Sens></div>}
        </div>
      </article>}
      {result && !indexedResult && !relayResult && <article className="wb-message">
        <header>{receipt.backend}<time>{dateTime(receipt.receivedAt)}</time></header>
        <div className="wb-bubble"><Sens>{receipt.result}</Sens></div>
      </article>}
    </div>;
  });
}

const slashActions = [
  { name: 'new', aliases: ['new', 'handoff'], label: '/new (/handoff)', description: '有状态安全换代（携带确定性交接包开启新会话）' },
  { name: 'compact', aliases: ['compact'], label: '/compact', description: '压缩上下文（原生支持则透传，否则等价交接换代）' },
  { name: 'identity', aliases: ['identity'], label: '/identity', description: '打开当前仓库项目身份窗口' },
] satisfies { name: Command; aliases: string[]; label: string; description: string }[];
const mentionLabels: Record<WorkbenchMention['kind'], string> = { file: '文件', memory: '记忆', identity: '身份' };

function mentionAt(text: string, caret: number, pointers: Pointer[]) {
  if (pointers.some(pointer => caret > pointer.start && caret <= pointer.start + pointer.text.length)) return null;
  const match = /(?:^|\s)@([^@\s]*)$/.exec(text.slice(0, caret));
  if (!match || match[1].length > 256) return null;
  const suffix = /^[^@\s]*/.exec(text.slice(caret))?.[0] ?? '';
  return { start: caret - match[1].length - 1, end: caret + suffix.length, query: match[1] };
}

function editedPointers(text: string, next: string, pointers: Pointer[]) {
  if (!pointers.length || text === next) return pointers;
  let start = 0, end = text.length, nextEnd = next.length;
  while (start < end && start < nextEnd && text[start] === next[start]) start++;
  while (end > start && nextEnd > start && text[end - 1] === next[nextEnd - 1]) { end--; nextEnd--; }
  const intact = pointers.flatMap(pointer => {
    if (pointer.start + pointer.text.length <= start) return [pointer];
    if (pointer.start >= end) return [{ ...pointer, start: pointer.start + nextEnd - end }];
    return [];
  });
  return intact.filter(pointer => {
    const after = pointer.start + pointer.text.length;
    return next.startsWith(pointer.text, pointer.start)
      && (pointer.start === 0 || /\s/.test(next[pointer.start - 1]))
      && (after === next.length || /\s/.test(next[after]));
  });
}

export function Composer({ contextKey, target, nativeId, driver, initialMode, disabledReason, onSent }: {
  contextKey: string; target: Target | null; nativeId: string; driver: string; initialMode: Mode; disabledReason?: string; onSent: () => void;
}) {
  const state = useSyncExternalStore(subscribeDraft, () => readDraft(contextKey));
  const { text: draft, attachments, sending, error, notice } = state;
  const plugins = usePlugins();
  const [, navigate] = useLocation();
  const { privacy } = usePrefs();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const resetCaret = useRef<number | null>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState('');
  const [highlight, setHighlight] = useState({ key: '', index: 0 });
  const listId = useId();
  const workspace = target?.workspace;
  const modeAvailable = (value: Mode) => plugins.data?.some(plugin => plugin.modes.includes(value));
  const preferred = state.mode ?? initialMode;
  const otherMode = preferred === 'wish' ? 'direct' : 'wish';
  const mode = modeAvailable(preferred) === false && modeAvailable(otherMode) ? otherMode : preferred;
  const compatible = plugins.data?.filter(plugin => plugin.modes.includes(mode)) ?? [];
  const plugin = compatible.find(item => item.id === state.pluginId)
    ?? compatible.find(item => item.driver === driver) ?? compatible[0];
  const selectedPlugin = plugin && state.pluginId === plugin.id;
  const model = plugin?.models.find(item => item.id === (selectedPlugin ? state.model : undefined))
    ?? plugin?.models.find(item => item.id === plugin.defaultModel);
  const efforts = model?.efforts ?? [];
  const effort = (selectedPlugin && state.effort && efforts.includes(state.effort) ? state.effort : undefined)
    ?? (model?.defaultEffort && efforts.includes(model.defaultEffort) ? model.defaultEffort : '');
  const selection = plugin && { mode, pluginId: plugin.id, model: model?.id, reasoningEffort: effort || undefined };
  const selectionKey = selection && JSON.stringify([mode, selection.pluginId]);
  const baseReason = disabledReason ?? (!target ? '当前会话没有可用的工作区' : undefined);
  const pluginReason = plugin ? undefined : plugins.isError ? '无法读取后端插件' :
    plugins.isPending ? '正在读取后端插件…' : '当前模式没有可用的后端插件';
  const uploading = attachments.some(item => item.state === 'uploading');
  const failedUpload = attachments.some(item => item.state === 'failed');
  const turnReason = baseReason ?? pluginReason ?? (uploading ? '附件正在上传…' : failedUpload ? '请移除上传失败的附件' : undefined);

  const slashQuery = /^\s*\/([a-z-]*)\s*$/i.exec(draft)?.[1].toLowerCase();
  const exactAction = slashActions.find(item => slashQuery !== undefined && item.aliases.includes(slashQuery));
  const exactCommand = exactAction && (slashQuery === 'handoff' ? 'handoff' : exactAction.name);
  const mention = slashQuery === undefined && caret !== null ? mentionAt(draft, caret, state.pointers) : null;
  const suggestionKey = slashQuery !== undefined ? '/' + slashQuery
    : mention ? JSON.stringify([workspace, mention.start, mention.end, mention.query]) : '';
  const showSuggestions = focused && !sending && !baseReason && suggestionKey !== '' && suggestionKey !== dismissed;
  const mentionQuery = showSuggestions ? mention?.query : undefined;
  const [mentionResult, setMentionResult] = useState<{ workspace: string; query: string; items: WorkbenchMention[]; error?: string }>();
  useEffect(() => {
    if (!workspace || mentionQuery === undefined) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const items = await fetchWorkbenchMentions(workspace, mentionQuery, controller.signal);
        if (!controller.signal.aborted) setMentionResult({ workspace, query: mentionQuery, items });
      } catch (error) {
        if (!controller.signal.aborted) setMentionResult({ workspace, query: mentionQuery, items: [],
          error: error instanceof Error ? error.message : '无法读取引用' });
      }
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [workspace, mentionQuery]);
  useLayoutEffect(() => {
    if (resetCaret.current === null) return;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(resetCaret.current, resetCaret.current);
    resetCaret.current = null;
  }, [draft]);

  function changeText(text: string) {
    const current = readDraft(contextKey);
    if (current.sending) return;
    updateDraft(contextKey, { text, pointers: editedPointers(current.text, text, current.pointers), error: undefined, notice: undefined });
    setDismissed('');
  }

  function updateAttachment(key: number, update?: Attachment) {
    const current = readDraft(contextKey).attachments;
    if (current.some(item => item.key === key)) {
      updateDraft(contextKey, { attachments: current.flatMap(item => item.key === key ? update ? [update] : [] : [item]) });
    }
  }

  function addAttachments(files: File[]) {
    const current = readDraft(contextKey);
    if (current.sending || baseReason || !files.length) return;
    const available = 16 - current.attachments.length;
    const pending = files.slice(0, available).map(file => ({
      key: ++nextAttachment, name: file.name, isImage: file.type.startsWith('image/'), state: 'uploading' as const,
      controller: new AbortController(),
    }));
    updateDraft(contextKey, { attachments: [...current.attachments, ...pending], notice: undefined,
      error: files.length > available ? '每条消息最多添加 16 个附件' : undefined });
    pending.forEach(async ({ key, name, isImage, controller }, i) => {
      try {
        const upload = await uploadWorkbenchFile(files[i], controller.signal);
        if (!controller.signal.aborted) updateAttachment(key, { key, name: upload.name, isImage: upload.isImage, state: 'ready', id: upload.id });
      } catch (error) {
        if (!controller.signal.aborted) updateAttachment(key, { key, name, isImage, state: 'failed',
          error: error instanceof Error ? error.message : '上传失败' });
      }
    });
  }

  function removeAttachment(item: Attachment) {
    if (readDraft(contextKey).sending) return;
    if (item.state === 'uploading') item.controller.abort();
    updateAttachment(item.key);
  }

  async function submit(command?: Command) {
    const current = readDraft(contextKey);
    const message = current.text.trim();
    if (current.sending || !target || baseReason) return;
    if (command === 'identity') {
      updateDraft(contextKey, { text: '', pointers: [], error: undefined, notice: undefined });
      navigate('/identities?workspace=' + encodeURIComponent(target.workspace));
      return;
    }
    if (!selection || !selectionKey || (!command && ((!message && !current.attachments.length) ||
      current.attachments.some(item => item.state !== 'ready')))) return;
    const sentAt = new Date().toISOString();
    updateDraft(contextKey, { sending: true, error: undefined, notice: undefined });
    try {
      if (command) {
        const receipt = await runWorkbenchCommand({ ...target, ...selection, command });
        const sessionId = current.previousTurn?.selection === selectionKey ? current.previousTurn.sessionId : nativeId;
        updateDraft(contextKey, { text: '', pointers: [],
          ...(receipt.outcome === 'prepared' && receipt.archiveId && { prepared: { selection: selectionKey, sessionId } }),
          notice: command === 'compact' ? '已发送上下文压缩请求' : '已触发有状态安全换代' });
        return;
      }
      const attachmentNames = current.attachments.map(item => item.name);
      const receipt = await sendWorkbenchTurn({ ...target, ...selection, text: message || '附件：' + attachmentNames.join('、'),
        attachments: current.attachments.flatMap(item => item.state === 'ready' ? [{ id: item.id }] : []),
        contextPointers: [...new Set(current.pointers.map(pointer => pointer.path))] });
      if (['failed', 'blocked', 'unknown', 'stopped'].includes(receipt.status)) {
        throw new Error(receipt.result || receipt.status);
      }
      const prepared = current.prepared;
      const replacement = prepared?.selection === selectionKey && receipt.sessionId !== prepared.sessionId ? receipt.sessionId : null;
      if (replacement) completedRollovers.add(rolloverKey(target.workspace, replacement));
      updateDraft(contextKey, { text: '', pointers: [], attachments: [],
        receipts: [...current.receipts, {
          key: ++nextReceipt, sentAt, receivedAt: new Date().toISOString(), text: message, attachmentNames,
          backend: plugin.label, driver: plugin.driver, sessionId: receipt.sessionId, turnId: receipt.turnId,
          status: receipt.status === 'completed' ? 'completed' : 'accepted', result: receipt.result,
        }],
        ...(replacement && { prepared: undefined }),
        ...(receipt.sessionId && { previousTurn: { selection: selectionKey, sessionId: receipt.sessionId } }) });
      onSent();
    } catch (e) {
      updateDraft(contextKey, { error: e instanceof Error ? e.message : '操作失败' });
    } finally { updateDraft(contextKey, { sending: false }); }
  }

  const matchingMentions = mentionResult?.workspace === workspace && mentionResult?.query === mentionQuery ? mentionResult : undefined;
  const suggestions = !showSuggestions ? [] : slashQuery !== undefined
    ? slashActions.filter(item => item.aliases.some(alias => alias.startsWith(slashQuery))).map(item => ({
      key: item.name, label: item.label, detail: item.description, choose: () => void submit(item.name === 'new' && slashQuery.startsWith('h') ? 'handoff' : item.name),
    }))
    : mention ? (matchingMentions?.items ?? []).map(item => ({
      key: item.kind + ':' + item.path, label: item.label, detail: mentionLabels[item.kind], mention: item, choose: () => {
        const token = '@' + item.path;
        const suffix = draft.slice(mention.end);
        const separator = /^\s/.test(suffix) ? '' : ' ';
        const text = draft.slice(0, mention.start) + token + separator + suffix;
        const pointers = editedPointers(draft, text, state.pointers);
        resetCaret.current = mention.start + token.length + separator.length;
        setCaret(resetCaret.current);
        setDismissed(suggestionKey);
        updateDraft(contextKey, { text, pointers: [...pointers, { start: mention.start, text: token, path: item.path }], error: undefined, notice: undefined });
      },
    })) : [];
  const active = highlight.key === suggestionKey ? Math.min(highlight.index, suggestions.length - 1) : 0;
  const popup = showSuggestions && (suggestions.length > 0 || (mention && !!workspace));
  const submitReason = exactCommand === 'identity' ? baseReason : exactCommand ? (baseReason ?? pluginReason) : turnReason;
  const inputDisabled = sending || !!baseReason;

  return <form className={'wb-composer' + (dragging ? ' wb-drop-active' : '')}
    onSubmit={e => { e.preventDefault(); void submit(exactCommand); }}
    onDragEnter={e => { if (!inputDisabled && e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(true); } }}
    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = inputDisabled ? 'none' : 'copy'; } }}
    onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
    onDrop={e => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault(); dragDepth.current = 0; setDragging(false); addAttachments(Array.from(e.dataTransfer.files));
    }}>
    <div className="wb-composer-input">
      {popup && <div className="wb-composer-popup">
        {suggestions.length > 0 ? <div id={listId} role="listbox" aria-label={mention ? '引用候选' : '命令候选'}>
          {suggestions.map((item, i) => <button key={item.key} id={listId + '-' + i} type="button" role="option"
            tabIndex={-1} aria-selected={i === active} onPointerDown={e => e.preventDefault()}
            onClick={item.choose} ref={element => { if (i === active) element?.scrollIntoView({ block: 'nearest' }); }}>
            {'mention' in item ? <><span className="wb-popup-kind">{item.detail}</span><Sens title={item.mention.path}>{item.label}</Sens></> :
              <><strong>{item.label}</strong><small>{item.detail}</small></>}
          </button>)}
        </div> : <div className="wb-popup-state" role={matchingMentions?.error ? 'alert' : 'status'}>
          {matchingMentions?.error ? <Sens>{matchingMentions.error}</Sens> : matchingMentions ? '没有匹配的引用' : '正在查找引用…'}
        </div>}
      </div>}
      <textarea ref={textarea} aria-label="介入消息" aria-autocomplete="list"
        aria-controls={suggestions.length ? listId : undefined} aria-activedescendant={suggestions.length ? listId + '-' + active : undefined}
        className={privacy && draft ? 'wb-private-draft' : ''} disabled={inputDisabled} value={draft}
        placeholder="输入消息，@ 引用，/ 命令，Ctrl+Enter 发送…"
        onFocus={e => {
          setFocused(true);
          const { selectionStart, selectionEnd } = e.currentTarget;
          setCaret(selectionStart === selectionEnd ? selectionStart : null);
        }}
        onBlur={() => setFocused(false)}
        onChange={e => { setCaret(e.currentTarget.selectionStart); changeText(e.currentTarget.value); }}
        onSelect={e => {
          const { selectionStart, selectionEnd } = e.currentTarget;
          setCaret(selectionStart === selectionEnd ? selectionStart : null);
        }}
        onPaste={e => {
          const files = Array.from(e.clipboardData.files);
          if (files.length) {
            if (!e.clipboardData.getData('text/plain')) e.preventDefault();
            addAttachments(files);
          }
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); void submit(exactCommand); return; }
          if (popup && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDismissed(suggestionKey); return; }
          if (!suggestions.length) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setHighlight({ key: suggestionKey, index: (active + step + suggestions.length) % suggestions.length });
          } else if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
            e.preventDefault();
            suggestions[active].choose();
          }
        }} />
    </div>
    {attachments.length > 0 && <ul className="wb-attachments" aria-label="附件">
      {attachments.map(item => <li key={item.key} className={'wb-attachment ' + item.state}>
        <span className="wb-popup-kind">{item.isImage ? '图片' : '文件'}</span><Sens title={item.name} className="ellipsis">{item.name}</Sens>
        {item.state === 'uploading' && <span role="status">上传中…</span>}
        {item.state === 'failed' && <span role="alert">上传失败 · <Sens title={item.error}>{item.error}</Sens></span>}
        <button type="button" aria-label="移除附件" title="移除附件" className="wb-remove-attachment" disabled={sending} onClick={() => removeAttachment(item)}><IconX /></button>
      </li>)}
    </ul>}
    <div className="wb-composer-bar">
      <div className="wb-mode-toggle" role="group" aria-label="工作模式">
        {([['wish', '许愿层'], ['direct', '直接执行']] as const).map(([next, label]) => (
          <button key={next} type="button" aria-pressed={mode === next}
            disabled={inputDisabled || (modeAvailable(next) === false && mode !== next)}
            onClick={() => {
              if (mode === next) return;
              updateDraft(contextKey, { mode: next, error: undefined,
                ...(!plugin?.modes.includes(next) && { pluginId: undefined, model: undefined, effort: undefined }) });
            }}>{label}</button>
        ))}
      </div>
      <select aria-label="后端插件" value={plugin?.id ?? ''} disabled={inputDisabled || !compatible.length}
        onChange={e => updateDraft(contextKey, { pluginId: e.target.value, model: undefined, effort: undefined, error: undefined })}>
        {!compatible.length && <option value="">后端插件</option>}
        {compatible.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
      <select aria-label="模型" value={model?.id ?? ''} disabled={inputDisabled || !plugin?.models.length}
        onChange={e => updateDraft(contextKey, { pluginId: plugin?.id, model: e.target.value, effort: undefined, error: undefined })}>
        {!plugin?.models.some(item => item.id === plugin.defaultModel) && <option value="">默认模型</option>}
        {plugin?.models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
      </select>
      <select aria-label="思考强度" value={effort} disabled={inputDisabled || !efforts.length}
        onChange={e => updateDraft(contextKey, { pluginId: plugin?.id, model: model?.id, effort: e.target.value, error: undefined })}>
        {(!model?.defaultEffort || !efforts.includes(model.defaultEffort)) && <option value="">默认</option>}
        {efforts.map(value => <option key={value} value={value}>{value}</option>)}
      </select>
      <input ref={picker} type="file" multiple hidden onChange={e => { addAttachments(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }} />
      <button type="button" className="btn sm" disabled={inputDisabled} onClick={() => picker.current?.click()}>添加附件</button>
      <span className="wb-compose-reason" role="status">{submitReason}</span>
      <button type="submit" className="btn primary" disabled={!!submitReason || sending || (!draft.trim() && !attachments.length)} title={submitReason}><IconSend />{sending ? '发送中…' : '发送介入'}</button>
    </div>
    {notice && <div className="wb-notice" role="status">{notice}</div>}
    {error && <div className="wb-error" role="alert"><Sens>{error}</Sens></div>}
  </form>;
}
