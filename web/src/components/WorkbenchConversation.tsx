import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import type { BackendPluginInfo, RelayEntry, RelayKind, TimelineEvent, WorkbenchBinding, WorkbenchCommandInput,
  WorkbenchMention, WorkbenchSessionInput, WorkbenchStagedHandoff } from '../lib/api.ts';
import { errorDiagnostic, fetchWorkbenchMentions, runWorkbenchCommand, sendWorkbenchTurn, uploadWorkbenchFile,
  useColdSummary, usePlugins, useWorkbenchTimeline } from '../lib/api.ts';
import { baseName, clock, dateTime } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { usePrefs } from '../lib/store.ts';
import { HarnessTag, Sens } from './ui.tsx';
import { IconBrain, IconSend, IconTerminal, IconX } from './icons.tsx';
import { CopyText, Markdown } from './Markdown.tsx';
import { Diagnostic } from './Diagnostic.tsx';
import { diagnosticText, safeFilePointer, safeRunId } from '../lib/diagnostics.ts';
import type { DiagnosticInfo } from '../lib/diagnostics.ts';
import { correlateRelayDeliveries, foldWorkbenchTools, parseRelayEvent, parseWishDispatch, parseWorkbenchEvent } from './workbenchEvents.ts';
import type { FocusRow } from './workbenchModel.ts';
import '../workbench-conversation.css';

const delivery = { accepted: '已送达', completed: '已完成', blocked: '阻塞', unknown: '未知', failed: '失败', sending: '发送中…' };
function relayMatchesDriver(kind: string, driver: string) {
  return kind === driver || kind.startsWith(driver + '-');
}
function RelayHost({kind, plugins}: {kind?: RelayKind; plugins?: BackendPluginInfo[]}) {
  const plugin = kind && plugins?.find(item => item.id === kind) || kind && plugins?.find(item => relayMatchesDriver(kind, item.driver));
  return <>{plugin?.label ?? (kind === 'antigravity' ? 'Antigravity' : kind) ?? '中继'}</>;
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
  if (!target) return null;
  if (summary.isError) return <Diagnostic info={errorDiagnostic(summary.error)} summary="会话总结读取失败" origin="workbench" alert />;
  if (!summary.data?.available) {
    const reason = summary.data?.reason;
    if (!reason || reason === 'keyless') return null;
    return <Diagnostic info={{ code: reason }} summary={reason === 'timeout' ? '会话总结请求超时' :
      reason === 'binding_not_found' ? '会话总结未找到当前绑定' : '后端生成会话总结失败'} origin="workbench" alert />;
  }
  return <section className="wb-summary" aria-label="会话总结"><IconBrain /><div>
    <p>当前在做：<Sens>{summary.data.doing}</Sens></p><p>阻塞 / 下一步：<Sens>{summary.data.next_or_blocker}</Sens></p>
  </div></section>;
}

type RelayRow = ReturnType<typeof correlateRelayDeliveries>[number];
type EventSummary = NonNullable<ReturnType<typeof parseWorkbenchEvent>>;
type Chat = { key: string; ts: string; text: string; requestId?: string; mine?: boolean; dispatch?: ReturnType<typeof parseWishDispatch> };
type StreamItem = { key: string; ts: string; content: ReactNode };

function Time({ ts, compact = false }: { ts: string; compact?: boolean }) {
  return <time dateTime={ts}>{compact && Number.isFinite(Date.parse(ts)) ? clock(ts, false) : dateTime(ts)}</time>;
}

function Message({ ts, label, mine, text, status, attachments, children }: {
  ts: string; label: ReactNode; mine?: boolean; text: string; status?: 'accepted' | 'completed'; attachments?: string[]; children?: ReactNode;
}) {
  const { privacy } = usePrefs();
  return <article className={'wb-message' + (mine ? ' wb-relay-message mine' : '')}>
    <header>{label}{status && <span className={`wb-result ${status}`}>{delivery[status]}</span>}<Time ts={ts} /></header>
    <div className="wb-bubble">
      {text && (mine || privacy ? <Sens>{text}</Sens> : <Markdown text={text} className="wb-markdown sensitive" copyCode />)}
      {!!attachments?.length && <div>附件：<Sens>{attachments.join('、')}</Sens></div>}
      {children}
    </div>
  </article>;
}

export function DispatchEvidence({ dispatch }: { dispatch: NonNullable<Chat['dispatch']> }) {
  const { continuity, rework } = dispatch;
  const items = (values: string[]) => <ul>{values.map((value, i) => <li key={i}><Sens>{value}</Sens></li>)}</ul>;
  return <details className="wb-event-raw wb-dispatch-evidence">
    <summary>{continuity.length ? '查看任务与交接证据' : '查看任务与证据'}</summary>
    <dl>
      {dispatch.goal && dispatch.goal !== dispatch.text && <><dt>任务目标</dt><dd><Sens>{dispatch.goal}</Sens></dd></>}
      {dispatch.autonomy && <><dt>授权边界</dt><dd><Sens>{dispatch.autonomy}</Sens></dd></>}
      {!!dispatch.acceptance.length && <><dt>验收条目</dt><dd>{items(dispatch.acceptance)}</dd></>}
      {!!dispatch.pointers.length && <><dt>上下文指针</dt><dd>{items(dispatch.pointers)}</dd></>}
      {!!rework?.findings.length && <><dt>审查发现</dt><dd><ul>{rework.findings.map(({ file, line, issue }, i) =>
        <li key={i}><Sens>{`${file}:${line} · ${issue}`}</Sens></li>)}</ul></dd></>}
    </dl>
    {continuity.map(packet => {
      const pointers = packet.pointers.filter(pointer => !dispatch.pointers.includes(pointer));
      const acceptance = packet.acceptance.filter(criterion => !dispatch.acceptance.includes(criterion));
      return <dl key={packet.archiveId}>
        <dt>交接来源</dt><dd>原线程 <Sens>{packet.priorSessionId}</Sens> · 归档 <Sens>{packet.archiveId}</Sens></dd>
        {packet.goal !== dispatch.goal && <><dt>继承目标</dt><dd><Sens>{packet.goal}</Sens></dd></>}
        {packet.autonomy !== dispatch.autonomy && <><dt>继承授权边界</dt><dd><Sens>{packet.autonomy}</Sens></dd></>}
        {!!acceptance.length && <><dt>继承验收条目</dt><dd>{items(acceptance)}</dd></>}
        {!!packet.remaining.length && <><dt>未决工作</dt><dd>{items(packet.remaining)}</dd></>}
        {!!pointers.length && <><dt>交接上下文指针</dt><dd>{items(pointers)}</dd></>}
      </dl>;
    })}
  </details>;
}

export function EventCard({ event, ts, children, route }: { event: EventSummary; ts: string; children?: ReactNode; route?: ReactNode }) {
  const { privacy } = usePrefs();
  const reason = privacy ? undefined : diagnosticText(event.reason);
  const raw = privacy ? undefined : diagnosticText(event.raw);
  const evidence = privacy ? [] : event.evidence.filter(chip => chip.kind === 'run' ?
    safeRunId(chip.href.slice('/runs/'.length)) : safeFilePointer(chip.text));
  return <article className="wb-stream-event" data-kind={event.kind}>
    <header><span className="wb-event-badge">{event.badge}</span>{route && <span className="wb-event-route">{route}</span>}<Time ts={ts} /></header>
    <strong>{event.conclusion}</strong>
    {reason && <p className="wb-event-reason"><Sens>{reason}</Sens></p>}
    {event.impact && <p>{event.impact}</p>}
    {children}
    {!!evidence.length && <ul className="wb-event-evidence" aria-label="证据">
      {evidence.map(chip => <li key={chip.kind === 'run' ? chip.href : chip.text}>
        {chip.kind === 'run' ? <Link className="wb-event-chip" href={withReturnContext(chip.href, 'workbench')} title={chip.href}>{chip.text}</Link> :
          <CopyText className="wb-event-chip" text={chip.text} label={chip.text} />}
      </li>)}
    </ul>}
    {raw && <details className="wb-event-raw">
      <summary>查看原始诊断原文（可复制）</summary>
      <CopyText text={raw} label="复制诊断原文" className="wb-link" />
      <pre><code>{raw}</code></pre>
    </details>}
  </article>;
}

function ToolCard({ tool }: { tool: ReturnType<typeof foldWorkbenchTools>[number] }) {
  return <details className="wb-tool" data-state={tool.state}>
    <summary><span className="wb-tool-name">工具 · <Sens>{tool.name}</Sens></span><span className="wb-tool-state">{tool.state}</span><Time ts={tool.ts} /></summary>
    {tool.input !== undefined && <div><span>输入</span><pre><Sens>{typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input, null, 2)}</Sens></pre></div>}
    {tool.output !== undefined && <div><span>输出{tool.truncated ? '（已截断）' : ''}</span><pre><Sens>{tool.output}</Sens></pre></div>}
    {tool.input === undefined && tool.output === undefined && <p>{tool.state === '运行中' ? '等待工具输出。' : '暂无可查看的输入或输出。'}</p>}
  </details>;
}

function DeliveryLine({ entry, plugins }: { entry: RelayRow['deliveries'][number]; plugins?: BackendPluginInfo[] }) {
  return <div className="wb-delivery-line"><RelayHost kind={entry.kind} plugins={plugins} /> · 已送达 <Time ts={entry.ts} compact /></div>;
}

function RelayContent({ row, plugins }: { row: RelayRow; plugins?: BackendPluginInfo[] }) {
  const { entry } = row;
  const receipts = row.deliveries.map((item, index) => <DeliveryLine key={`${item.event_id}:${index}`} entry={item} plugins={plugins} />);
  if (entry.sender === 'peer') return row.receiptOnly ? <DeliveryLine entry={entry} plugins={plugins} /> :
    <Message ts={entry.ts} label={<RelayHost kind={entry.kind} plugins={plugins} />} text={entry.text} status="completed" />;
  if (entry.sender === 'user') return <Message ts={entry.ts} label="我" text={entry.text} mine>{receipts}</Message>;
  if (entry.sender === 'system') {
    const event = parseWorkbenchEvent(entry.text, true);
    return event && <EventCard event={event} ts={entry.ts}>{receipts}</EventCard>;
  }
  if (entry.sender !== 'fallback' && entry.sender !== 'relay') return null;
  const route = entry.sender === 'fallback' ? <><RelayHost kind={entry.from} plugins={plugins} /> → <RelayHost kind={entry.to} plugins={plugins} /></> :
    <RelayHost kind={entry.kind} plugins={plugins} />;
  return <EventCard event={parseRelayEvent(entry)} ts={entry.ts} route={route}>{receipts}</EventCard>;
}

function nativeMessages(events: TimelineEvent[], binding?: WorkbenchBinding): Chat[] {
  const messages: Chat[] = events.flatMap(e => {
    if (!e.text?.trim()) return [];
    const mine = e.kind === 'user';
    const dispatch = mine ? parseWishDispatch(e.text) : undefined;
    return [{ key: `native:${e.id}`, ts: e.ts, text: dispatch?.text ?? e.text, mine, requestId: e.requestId, dispatch }];
  });
  const matched = new Set<string>();
  for (const [index, recent] of (binding?.recentMessages ?? []).entries()) {
    const copy = messages.find(item => !item.mine && !matched.has(item.key) && item.text.trim() === recent.text.trim());
    if (copy) matched.add(copy.key);
    else if (recent.text.trim()) messages.push({ key: `indexed:${recent.runId}:${index}`, ...recent, mine: false, requestId: undefined });
  }
  return messages;
}

function NativeMessage({ message, assistantLabel, userLabel = '我' }: {
  message: Chat; assistantLabel: ReactNode; userLabel?: string;
}) {
  const { dispatch, mine } = message;
  return <Message ts={message.ts} mine={mine && !dispatch?.automatic}
    label={dispatch?.rework ? '审查返工' : dispatch?.automatic ? '交接接续' : mine ? userLabel : assistantLabel} text={message.text}>
    {dispatch && <DispatchEvidence dispatch={dispatch} />}
  </Message>;
}

export function HistoricalMessageRows({ timeline }: { timeline: TimelineEvent[] }) {
  const messages = nativeMessages(timeline.filter(event => event.kind === 'user' || event.kind === 'assistant'));
  return messages.length ? <div className="wb-history-transcript">
    {messages.map(message => <NativeMessage key={message.key} message={message} userLabel="用户" assistantLabel="模型" />)}
  </div> : <p>旧线程没有可显示的对话原文。</p>;
}

export function ConversationLog({ row, history, loading, error, nativeOnly = false }: {
  row: FocusRow; history?: RelayEntry[]; loading: boolean; error: unknown; nativeOnly?: boolean;
}) {
  const tracked = !!row.native && !nativeOnly && !row.historical;
  const timeline = useWorkbenchTimeline(row.host, row.id, !!row.native, tracked && row.status === 'live');
  const nativeKey = tracked ? `${row.host}:${row.id}` : undefined;
  const revision = tracked ? JSON.stringify([row.runId, row.status, row.native?.lastActivityAt]) : undefined;
  const lastNative = useRef({ key: nativeKey, revision });
  const refetchTimeline = timeline.refetch;
  useEffect(() => {
    const previous = lastNative.current;
    lastNative.current = { key: nativeKey, revision };
    if (nativeKey && previous.key === nativeKey && previous.revision !== revision) void refetchTimeline();
  }, [nativeKey, revision, refetchTimeline]);
  const plugins = usePlugins();
  const receipts = useSyncExternalStore(subscribeDraft, () => readDraft(row.contextKey).receipts);
  const relayRows = useMemo(() => !nativeOnly && history ? correlateRelayDeliveries(history) : [], [history, nativeOnly]);
  const messages = nativeMessages(timeline.data?.chat ?? timeline.data?.messages ?? [], !nativeOnly && row.controller ? row.binding : undefined);
  const rows: StreamItem[] = [];
  const copies = new Set<string>();

  for (const relayRow of relayRows) {
    const entry = relayRow.entry;
    if (entry.sender === 'peer' && !relayRow.receiptOnly && entry.session_id === row.id && relayMatchesDriver(entry.kind, row.host)) {
      const copy = messages.find(message => !message.mine && !copies.has(message.key) && message.text.trim() === entry.text.trim());
      if (copy) { copies.add(copy.key); continue; }
    }
    rows.push({ key: `relay:${relayRow.key}`, ts: entry.ts, content: <RelayContent row={relayRow} plugins={plugins.data} /> });
  }

  for (const message of messages) {
    const event = message.mine && !message.dispatch ? parseWorkbenchEvent(message.text) : undefined;
    rows.push({ key: message.key, ts: message.ts, content: event ? <EventCard event={event} ts={message.ts} /> :
      <NativeMessage message={message} assistantLabel={<HarnessTag h={row.host} />} /> });
  }
  rows.push(...foldWorkbenchTools(timeline.data?.tools ?? []).map(tool => ({
    key: `tool:${tool.key}`, ts: tool.ts, content: <ToolCard tool={tool} />,
  })));
  if (!row.historical && !nativeOnly) rows.push(...localReceiptItems(row, receipts, messages, history));
  rows.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));

  const timelineLoading = !!row.native && timeline.isPending;
  const timelineError = timeline.error;
  const relayError = !nativeOnly && error;
  const pending = timelineLoading || !nativeOnly && loading;
  const title = nativeOnly ? '底层原生线程 · 最近对话' : row.historical ? '历史线程 · 最近对话，完整轨迹见「完整时间线」' :
    '当前活跃线程 · 最近对话，完整轨迹见「完整时间线」';
  return <section className="wb-log-section wb-conversation" aria-label="最近对话">
    <h3><IconTerminal />{title}</h3>
    {timelineError && <Diagnostic info={errorDiagnostic(timelineError)} summary="无法读取原生线程对话" origin="workbench" alert />}
    {!!relayError && <Diagnostic info={errorDiagnostic(relayError)} summary="无法读取中继记录" origin="workbench" alert />}
    {!rows.length && pending && <p className="wb-empty-note" role="status">正在读取最近对话…</p>}
    {!rows.length && !pending && !timelineError && !relayError && <p className="wb-empty-note" role="status">{nativeOnly ? '此线程暂无对话。' : '当前线程暂无对话。'}</p>}
    {rows.map(item => <div className="wb-stream-row" key={item.key}>{item.content}</div>)}
  </section>;
}

type Mode = WorkbenchSessionInput['mode'];
type Selection = Pick<WorkbenchSessionInput, 'mode' | 'pluginId' | 'model' | 'reasoningEffort'>;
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
  error?: string | DiagnosticInfo;
  notice?: string;
  mode?: Mode;
  pluginId?: string;
  model?: string;
  effort?: string;
  lastSend?: Selection;
}
// Async replies always update the draft that began the operation.
const emptyDraft: Draft = { text: '', pointers: [], attachments: [], receipts: [], sending: false };
const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();
let nextAttachment = 0;
let nextReceipt = 0;
function subscribeDraft(fn: () => void) {
  draftListeners.add(fn);
  return () => { draftListeners.delete(fn); };
}
function readDraft(key: string) {
  return drafts.get(key) ?? emptyDraft;
}
export function useWorkbenchSending(key: string) {
  return useSyncExternalStore(subscribeDraft, () => readDraft(key).sending);
}
function updateDraft(key: string, patch: Partial<Draft>) {
  drafts.set(key, { ...readDraft(key), ...patch });
  draftListeners.forEach(fn => fn());
}
export function selectWorkbenchRoute(contextKey: string, route: Pick<Selection, 'mode' | 'pluginId'>) {
  const { lastSend } = readDraft(contextKey);
  const previous = lastSend?.mode === route.mode && lastSend.pluginId === route.pluginId ? lastSend : undefined;
  updateDraft(contextKey, { ...route, model: previous?.model, effort: previous?.reasoningEffort });
}
function localReceiptItems(row: FocusRow, receipts: TurnReceipt[], messages: Chat[], history?: RelayEntry[]): StreamItem[] {
  const copies = new Set<string>();
  const retired = row.binding?.retiredThreads?.map(thread => thread.retiredAt).sort().at(-1);
  const items: StreamItem[] = [];
  for (const receipt of receipts) {
    if (receipt.sessionId !== row.id && retired && receipt.receivedAt < retired) continue;
    const sentText = receipt.text || '附件：' + receipt.attachmentNames.join('、');
    const withinReceipt = (message: Chat) => (receipt.turnId && message.requestId === receipt.turnId) ||
      (Date.parse(message.ts) >= Date.parse(receipt.sentAt) && Date.parse(message.ts) <= Date.parse(receipt.receivedAt));
    const relaySent = receipt.turnId && history?.some(entry => entry.sender === 'user' && entry.event_id === receipt.turnId && entry.text.trim() === sentText);
    const nativeSent = receipt.sessionId === row.id && messages.find(message => message.mine && !copies.has(message.key) &&
      message.text.trim() === sentText && withinReceipt(message));
    if (nativeSent) copies.add(nativeSent.key);
    const result = receipt.result?.trim();
    const indexedResult = result && receipt.sessionId === row.id && relayMatchesDriver(receipt.driver, row.host) &&
      messages.find(message => !message.mine && !copies.has(message.key) && message.text.trim() === result && withinReceipt(message));
    if (indexedResult) copies.add(indexedResult.key);
    const relayResult = result && receipt.turnId && history?.some(entry => entry.sender === 'peer' &&
      entry.event_id === receipt.turnId && entry.session_id === receipt.sessionId &&
      relayMatchesDriver(entry.kind, receipt.driver) && entry.text.trim() === result);
    const sent = relaySent || nativeSent ? '' : receipt.text;
    if (sent || receipt.attachmentNames.length) items.push({ key: `sent:${receipt.key}`, ts: receipt.sentAt,
      content: <Message ts={receipt.sentAt} label="我" mine text={sent} status={receipt.status} attachments={receipt.attachmentNames} /> });
    if (receipt.status === 'completed' && result && !/^已送达[。！!\s]*$/.test(result) && !indexedResult && !relayResult) {
      items.push({ key: `received:${receipt.key}`, ts: receipt.receivedAt,
        content: <Message ts={receipt.receivedAt} label={receipt.backend} text={result} /> });
    }
  }
  return items;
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

export function Composer({ contextKey, target, driver, initialMode, workflowName, controllerPrepared, stagedHandoffs,
  formId, firstTurnFailure, disabledReason, onSent, onHandoffError }: {
  contextKey: string; target: Target | null; driver: string; initialMode: Mode; formId: string;
  workflowName?: string; controllerPrepared: boolean; stagedHandoffs: WorkbenchStagedHandoff[];
  firstTurnFailure?: { pluginId?: string; reason: string };
  disabledReason?: string; onSent: () => void; onHandoffError?: (failure?: DiagnosticInfo) => void;
}) {
  const state = useSyncExternalStore(subscribeDraft, () => readDraft(contextKey));
  const { text: draft, attachments, sending, error, notice } = state;
  const plugins = usePlugins();
  const [, navigate] = useLocation();
  const { privacy } = usePrefs();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const settings = useRef<HTMLDetailsElement>(null);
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
  const selectedStage = stagedHandoffs.find(stage => stage.mode === mode && stage.pluginId === plugin?.id);
  const prepared = controllerPrepared && mode === 'wish' && plugin?.driver === 'codex' || !!selectedStage;
  const failureReason = firstTurnFailure?.reason;
  const errorReason = typeof error === 'string' ? error : error?.reason;
  useEffect(() => {
    if (errorReason && errorReason === diagnosticText(failureReason)) updateDraft(contextKey, { error: undefined });
  }, [contextKey, errorReason, failureReason]);
  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (settings.current?.open && event.target instanceof Node && !settings.current.contains(event.target)) settings.current.open = false;
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, []);
  const baseReason = disabledReason ?? (!target ? '当前会话没有可用的工作区' : undefined);
  const pluginReason = plugin ? undefined : plugins.isError ? '无法读取后端插件' :
    plugins.isPending ? '正在读取后端插件…' : '当前模式没有可用的后端插件';
  const uploading = attachments.some(item => item.state === 'uploading');
  const failedUpload = attachments.some(item => item.state === 'failed');
  const stagedUnknown = selectedStage?.firstTurnState === 'unknown';
  const turnReason = baseReason ?? pluginReason ?? (stagedUnknown ? '等待后端确认新线程投递结果' :
    uploading ? '附件正在上传…' : failedUpload ? '请移除上传失败的附件' : undefined);
  const commandReason = baseReason ?? pluginReason ?? (prepared ? '已准备新线程，请发送消息接续' : undefined);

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
           error: errorDiagnostic(error).reason ?? '无法读取引用' });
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
          error: errorDiagnostic(error).reason ?? '上传失败' });
      }
    });
  }

  function removeAttachment(item: Attachment) {
    if (readDraft(contextKey).sending) return;
    if (item.state === 'uploading') item.controller.abort();
    updateAttachment(item.key);
  }

  async function submit(command?: Command, consumeCommand = false, retry?: { directPluginId: string }) {
    const current = readDraft(contextKey);
    const message = current.text.trim();
    if (current.sending || !target || baseReason) return;
    if (command === 'identity') {
      updateDraft(contextKey, { text: '', pointers: [], error: undefined, notice: undefined });
      navigate(withReturnContext('/identities?workspace=' + encodeURIComponent(target.workspace), 'workbench'));
      return;
    }
    if (command && commandReason) return;
    if (!retry && !command && stagedUnknown) return;
    const retryMode = retry?.directPluginId ? 'direct' : 'wish';
    const retryPluginId = retry?.directPluginId
      ? stagedHandoffs.find(stage => stage.mode === retryMode && stage.pluginId === retry.directPluginId && stage.firstTurnState === 'rejected')?.pluginId
      : firstTurnFailure?.pluginId;
    const retryPlugin = retry && plugins.data?.find(item => item.id === retryPluginId && item.modes.includes(retryMode));
    if (retry && !retryPlugin) return;
    const previous = current.lastSend;
    const route: Selection | undefined = retryPlugin
      ? previous?.mode === retryMode && previous.pluginId === retryPlugin.id ? previous : { mode: retryMode, pluginId: retryPlugin.id }
      : selection;
    const backend = retryPlugin ?? plugin;
    if (!route || !backend) return;
    if (retry) updateDraft(contextKey, { mode: route.mode, pluginId: route.pluginId, model: route.model, effort: route.reasoningEffort });
    if (!command && ((!message && !current.attachments.length) || current.attachments.some(item => item.state !== 'ready'))) {
      if (retry) textarea.current?.focus();
      return;
    }
    const sentAt = new Date().toISOString();
    updateDraft(contextKey, { sending: true, error: undefined, notice: undefined, ...(!command && { lastSend: route }) });
    try {
      if (command) {
        const receipt = await runWorkbenchCommand({ ...target, ...route, command });
        updateDraft(contextKey, { ...(consumeCommand && { text: '', pointers: [] }),
          notice: receipt.outcome === 'compacting' ? '已发送上下文压缩请求' : undefined });
        onHandoffError?.();
        return;
      }
      const attachmentNames = current.attachments.map(item => item.name);
      const receipt = await sendWorkbenchTurn({ ...target, ...route, text: message || '附件：' + attachmentNames.join('、'),
        attachments: current.attachments.flatMap(item => item.state === 'ready' ? [{ id: item.id }] : []),
        contextPointers: [...new Set(current.pointers.map(pointer => pointer.path))] });
      if (receipt.firstTurnState === 'rejected' || receipt.firstTurnState === 'unknown') {
        updateDraft(contextKey, { error: {
          reason: diagnosticText(receipt.result), code: receipt.firstTurnState,
          summary: receipt.firstTurnState === 'rejected' ? '后端拒绝了新线程的首条消息' : '后端尚未确认新线程的首条消息',
        } });
        return;
      }
      if (receipt.firstTurnState !== 'acknowledged' && ['failed', 'blocked', 'unknown', 'stopped'].includes(receipt.status)) {
        throw new Error(receipt.result || receipt.status);
      }
      updateDraft(contextKey, { text: '', pointers: [], attachments: [],
        receipts: [...current.receipts, {
          key: ++nextReceipt, sentAt, receivedAt: new Date().toISOString(), text: message, attachmentNames,
          backend: backend.label, driver: backend.driver, sessionId: receipt.sessionId, turnId: receipt.turnId,
          status: receipt.status === 'completed' ? 'completed' : 'accepted', result: receipt.result,
        }] });
      onHandoffError?.();
      onSent();
    } catch (e) {
      const info = errorDiagnostic(e);
      if ((command === 'new' || command === 'handoff') && onHandoffError) onHandoffError(info);
      else updateDraft(contextKey, { error: info });
    } finally { updateDraft(contextKey, { sending: false }); }
  }

  const matchingMentions = mentionResult?.workspace === workspace && mentionResult?.query === mentionQuery ? mentionResult : undefined;
  const suggestions = !showSuggestions ? [] : slashQuery !== undefined
    ? slashActions.filter(item => item.aliases.some(alias => alias.startsWith(slashQuery))).map(item => ({
      key: item.name, label: item.label, detail: item.description, choose: () => void submit(item.name === 'new' && slashQuery.startsWith('h') ? 'handoff' : item.name, true),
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
  const submitReason = exactCommand === 'identity' ? baseReason : exactCommand ? commandReason : turnReason;
  const inputDisabled = sending || !!baseReason;
  const settingsLabel = plugin && [plugin.label, model?.id ?? (plugin.models.length ? '默认模型' : ''), effort].filter(Boolean).join(' · ');
  const hasSettings = compatible.length > 1 || !!plugin?.models.length || !!efforts.length;
  const modeLabel = mode === 'wish' ? '许愿层' : '直发原生线程';

  return <form id={formId} className={'wb-composer' + (dragging ? ' wb-drop-active' : '')}
    onSubmit={e => {
      e.preventDefault();
      const submitter = (e.nativeEvent as SubmitEvent).submitter;
      if (submitter?.getAttribute('name') === 'retry-new-thread') void submit(undefined, false, { directPluginId: submitter.getAttribute('value') ?? '' });
      else void submit(exactCommand, true);
    }}
    onDragEnter={e => { if (!inputDisabled && e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(true); } }}
    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = inputDisabled ? 'none' : 'copy'; } }}
    onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
    onDrop={e => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault(); dragDepth.current = 0; setDragging(false); addAttachments(Array.from(e.dataTransfer.files));
    }}>
    {target && <div className="wb-send-target">
      <strong>发往：<Sens title={target.workspace}>{baseName(target.workspace)} / {workflowName ?? target.session}</Sens>
        {' · '}{modeLabel}{plugin && ` · ${plugin.label}`}</strong>
    </div>}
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
          if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); void submit(exactCommand, true); return; }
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
            title={modeAvailable(next) === false ? '该模式没有可用的后端插件' : undefined}
            onClick={() => {
              if (mode === next) return;
              updateDraft(contextKey, { mode: next, error: undefined,
                ...(!plugin?.modes.includes(next) && { pluginId: undefined, model: undefined, effort: undefined }) });
            }}>{label}</button>
        ))}
      </div>
      {plugin && hasSettings && !baseReason && <details ref={settings} className="wb-composer-settings" onKeyDown={event => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }}>
        <summary className="btn sm" title={settingsLabel} aria-label={`发送设置：${settingsLabel}`}><span className="ellipsis">{settingsLabel}</span></summary>
        <div className="wb-composer-options">
          <label><span>后端插件</span><select value={plugin.id} disabled={sending || compatible.length === 1}
            onChange={e => updateDraft(contextKey, { pluginId: e.target.value, model: undefined, effort: undefined, error: undefined })}>
            {compatible.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>
          {!!plugin.models.length && <label><span>模型</span><select value={model?.id ?? ''} disabled={sending}
            onChange={e => updateDraft(contextKey, { pluginId: plugin.id, model: e.target.value, effort: undefined, error: undefined })}>
            {!plugin.models.some(item => item.id === plugin.defaultModel) && <option value="">默认模型</option>}
            {plugin.models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select></label>}
          {!!efforts.length && <label><span>思考强度</span><select value={effort} disabled={sending}
            onChange={e => updateDraft(contextKey, { pluginId: plugin.id, model: model?.id, effort: e.target.value, error: undefined })}>
            {(!model?.defaultEffort || !efforts.includes(model.defaultEffort)) && <option value="">默认</option>}
            {efforts.map(value => <option key={value} value={value}>{value}</option>)}
          </select></label>}
        </div>
      </details>}
      <div className="wb-compose-actions">
        <button type="button" className="btn sm" disabled={sending || !!commandReason} title={commandReason ?? '准备新原生线程并保留交接包'}
          onClick={() => void submit('new')}>/new 换代</button>
        <button type="button" className="btn sm" disabled={sending || !!commandReason} title={commandReason ?? (plugin?.capabilities.nativeCompact ?
          '请求原生线程压缩上下文' : '通过交接包接续上下文')}
          onClick={() => void submit('compact')}>/compact 压缩</button>
      </div>
      <input ref={picker} type="file" multiple hidden onChange={e => { addAttachments(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }} />
      <button type="button" className="btn sm" disabled={inputDisabled} onClick={() => picker.current?.click()}>添加附件</button>
      <button type="submit" className="btn primary" disabled={!!submitReason || sending || (!draft.trim() && !attachments.length)} title={submitReason}>
        <IconSend />{sending ? '发送中…' : prepared && !exactCommand ? '发送并开启新线程' : '发送'}
      </button>
    </div>
    {(baseReason || submitReason) && <p className="wb-compose-reason" role="status">{baseReason ?? submitReason}</p>}
    {notice && <div className="wb-notice" role="status">{notice}</div>}
    {error && (!failureReason || errorReason !== diagnosticText(failureReason)) && (typeof error === 'string' ?
      <div className="wb-error" role="alert">{error}</div> :
      <Diagnostic info={error} summary={error.summary ?? '发令失败'} origin="workbench" alert />)}
  </form>;
}
