import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'wouter';
import { fetchTimelinePage, get, isNotFound, useHandoffArchive } from '../lib/api.ts';
import type { WorkbenchBinding, WorkbenchHandoffArchive, WorkbenchStagedHandoff } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { usePrefs } from '../lib/store.ts';
import { Sens } from './ui.tsx';
import { handoffReasonLabel, shortThread } from './WorkbenchEvolution.tsx';
import type { HandoffSelection } from './WorkbenchEvolution.tsx';
import { DispatchEvidence } from './WorkbenchConversation.tsx';
import { parseWishDispatch } from './workbenchEvents.ts';

const inWorkbench = (href: string) => withReturnContext(href, 'workbench');

function CopyValue({ value, label = '复制' }: { value: string; label?: string }) {
  const { privacy } = usePrefs();
  const [feedback, setFeedback] = useState('');
  if (privacy) return null;
  return <span className="wb-evidence-copy">
    <button type="button" className="wb-link" onClick={async () => {
      try { await navigator.clipboard.writeText(value); setFeedback('已复制'); }
      catch { setFeedback('复制失败，可选中文本手动复制'); }
    }}>{label}</button>
    {feedback && <small role="status">{feedback}</small>}
  </span>;
}

type PointerKind = '项目身份' | '项目记忆' | '运行证据' | '代码与其他证据';
const runPointer = /^\/(?:api\/)?runs\/([^/?#]+)(?:\/events)?(?:[?#].*)?$/;

function relativeMemory(pointer: string) {
  const path = pointer.replace(/\\/g, '/');
  return /^\.agent-memory\/.+\.md$/i.test(path) ? path : null;
}

function pointerKind(pointer: string): PointerKind {
  if (relativeMemory(pointer)) return '项目记忆';
  if (/^\.project-identity[/\\]/i.test(pointer)) return '项目身份';
  return runPointer.test(pointer) ? '运行证据' : '代码与其他证据';
}

function MemoryPreview({ workspace, path }: { workspace: string; path: string }) {
  const file = useQuery({
    queryKey: ['handoffMemoryFile', workspace, path],
    queryFn: ({ signal }) => get<{ content: string }>('/api/memory/file?' + new URLSearchParams({ workspace, path }), signal),
    retry: false,
  });
  if (file.isPending) return <p role="status">正在读取记忆文件…</p>;
  if (typeof file.data?.content !== 'string') return <p role="status">无法读取该记忆文件</p>;
  return <pre className="wb-evidence-pre" tabIndex={0}><Sens>{file.data.content}</Sens></pre>;
}

function EvidencePointer({ workspace, pointer }: { workspace: string; pointer: string }) {
  const { privacy } = usePrefs();
  const [preview, setPreview] = useState(false);
  const memory = relativeMemory(pointer);
  const runId = runPointer.exec(pointer)?.[1];
  const href = runId ? inWorkbench('/runs/' + encodeURIComponent(runId)) :
    pointerKind(pointer) === '项目身份' ? inWorkbench('/identities?workspace=' + encodeURIComponent(workspace)) : null;
  return <>
    <span className="wb-evidence-value">
      {href && !privacy ? <Link href={href}>{pointer}</Link> : <Sens>{pointer}</Sens>}
      {memory && !privacy && <button type="button" className="wb-link" aria-expanded={preview}
        onClick={() => setPreview(!preview)}>{preview ? '收起记忆预览' : '预览记忆'}</button>}
      <CopyValue value={pointer} />
    </span>
    {memory && preview && !privacy && <MemoryPreview workspace={workspace} path={memory} />}
  </>;
}

function EvidenceList({ items, empty = '无记录' }: { items: string[]; empty?: string }) {
  return items.length ? <ul>{items.map((text, i) => <li key={i}><Sens>{text}</Sens></li>)}</ul> : <p>{empty}</p>;
}

function PacketDetails({ packet, targetId, pending }: {
  packet: WorkbenchHandoffArchive;
  targetId: string | null | undefined;
  pending: boolean;
}) {
  const workspace = packet.prior.workspace;
  const { transcriptAvailable, ...archive } = packet;
  const json = JSON.stringify(archive, null, 2);
  const goal = packet.goal.trim();
  const singleLineGoal = goal.replace(/\s+/g, ' ');
  const goalSummary = singleLineGoal.slice(0, 180);
  const memory = packet.memento.new_memory_entries;
  const pointerGroups: PointerKind[] = ['项目身份', '项目记忆', '代码与其他证据', '运行证据'];
  return <>
    <div className="wb-evidence-heading">
      <strong>{handoffReasonLabel(packet.reason)}</strong>
      <span>旧线程 <Sens title={packet.prior.session_id}>{packet.prior.session_id || '待建立'}</Sens> → 新线程 {targetId ? <Sens title={targetId}>{targetId}</Sens> : '待确认'}</span>
      <span>归档 ID <Sens title={packet.archive_id}>{packet.archive_id}</Sens></span>
      {packet.prior.archive_id
        ? <PriorArchive id={packet.prior.archive_id} />
        : <span>前序交接归档无记录</span>}
      {packet.prior.run_id && <Link href={inWorkbench('/runs/' + encodeURIComponent(packet.prior.run_id))}>旧线程运行记录</Link>}
    </div>
    <section className="wb-evidence-section">
      <h4>继承目标</h4>
      <p className="wb-evidence-goal">{goalSummary ? <Sens>{goalSummary}{goalSummary.length < singleLineGoal.length ? '…' : ''}</Sens> : '未记录目标'}</p>
      {goal && goal !== goalSummary && <details><summary>展开完整目标</summary><p className="wb-evidence-goal"><Sens>{goal}</Sens></p></details>}
    </section>
    <section className="wb-evidence-section">
      <h4>验收条目</h4>
      {packet.acceptance.length ? <ul className="wb-criteria">
        {packet.acceptance.map(({ criterion, state, evidence }, i) => <li key={i}>
          <span className="wb-criterion-state" data-state={state}>{state === 'verified' ? '已验证' : state === 'unknown' ? '未知' : '未决'}</span>
          <div><Sens>{criterion}</Sens>{evidence && <div><EvidencePointer workspace={workspace} pointer={evidence} /></div>}</div>
        </li>)}
      </ul> : <p>未记录验收条目</p>}
      <h4>未决工作</h4>
      <EvidenceList items={packet.remaining_or_unknown} empty="无未决记录" />
    </section>
    <section className="wb-evidence-section">
      <h4>Git 快照</h4>
      <p>HEAD {packet.git_head ? <><Sens>{packet.git_head}</Sens> <CopyValue value={packet.git_head} /></> : '未取得'}</p>
      {packet.changed_files ? <EvidenceList items={packet.changed_files} empty="未记录变更文件" /> : <p>无法取得变更文件列表</p>}
      {packet.changed_files && packet.changed_files_incomplete && <p className="wb-evidence-warning">变更列表已截断，未完整列出</p>}
    </section>
    <section className="wb-evidence-section">
      <h4>上下文指针</h4>
      {packet.context_pointers.length ? <div className="wb-pointer-groups">{pointerGroups.map(kind => {
        const pointers = packet.context_pointers.filter(pointer => pointerKind(pointer) === kind);
        return pointers.length > 0 && <section key={kind}>
          <h5>{kind}</h5>
          <ul>{pointers.map((pointer, i) => <li key={i}><EvidencePointer workspace={workspace} pointer={pointer} /></li>)}</ul>
        </section>;
      })}</div> : <p>无上下文指针</p>}
    </section>
    <section className="wb-evidence-section">
      <h4>进展、已尝试策略与注意事项</h4>
      <div className="wb-pointer-groups">
        <section><h5>进展</h5><EvidenceList items={packet.memento.progress} /></section>
        <section><h5>已尝试策略</h5><EvidenceList items={packet.memento.tried_strategies} /></section>
        <section><h5>注意事项</h5><EvidenceList items={packet.memento.pitfalls} /></section>
      </div>
      {memory?.length ? <>
        <h4>本代际新增记忆</h4>
        <ul>{memory.map(path => <li key={path}><EvidencePointer workspace={workspace} pointer={path} /></li>)}</ul>
      </> : <p>{memory ? '本代际无新增记忆条目' : '缺少启动记忆基线，未记录增量对比'}</p>}
      <p>{transcriptAvailable ? '归档包含旧线程原文记录' : '交接包未附旧线程原文归档'}</p>
    </section>
    <p className="wb-evidence-attribution">{pending
      ? '以上为准备阶段的交接预览。是否已发送请以新线程首回合及其工具轨迹为准。'
      : targetId ? '以上为交接归档记录（已随新线程首回合传递）；是否被模型实际完整阅读需结合新线程工具轨迹核对。'
      : '以上为交接归档记录。尚未确认接收的新线程。'}</p>
    <details className="wb-evidence-raw"><summary>查看原始交接 JSON（可复制）</summary>
      <CopyValue value={json} label="复制交接 JSON" />
      <pre className="wb-evidence-pre" tabIndex={0}><Sens>{json}</Sens></pre>
    </details>
  </>;
}

function PriorArchive({ id }: { id: string }) {
  const [expanded, setExpanded] = useState(false);
  const prior = useHandoffArchive(expanded ? id : null);
  return <div className="wb-prior-archive">
    <span>前序归档 <Sens title={id}>{id}</Sens></span>
    <button type="button" className="wb-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起前序归档' : '查看前序归档'}
    </button>
    {expanded && (prior.isPending ? <span role="status">正在读取前序归档…</span> :
      prior.data ? <div>{handoffReasonLabel(prior.data.reason)} · <Sens>{prior.data.prior.session_id}</Sens>
        {prior.data.prior.archive_id && <PriorArchive key={prior.data.prior.archive_id} id={prior.data.prior.archive_id} />}
      </div> : <span role="status">前序交接归档无法读取</span>)}
  </div>;
}

export function WorkbenchHandoffPanel({ binding, stage, selection, close }: {
  binding?: WorkbenchBinding;
  stage?: WorkbenchStagedHandoff;
  selection: Exclude<HandoffSelection, { kind: 'history' }>;
  close: () => void;
}) {
  const pending = selection.kind === 'pending';
  const summary = pending ? stage ?? binding?.pendingNewSession : null;
  const result = useHandoffArchive(selection.archiveId);
  const target = pending ? binding?.pendingSession?.threadId : selection.nextThreadId;
  return <section className="wb-inspection" aria-label={pending ? '交接包预览' : '交接证据'}>
    <header className="wb-inspection-head">
      <h3>{pending ? '交接包预览' : '交接证据'}</h3>
      <button type="button" className="wb-link" onClick={close}>返回当前会话</button>
    </header>
    {!selection.archiveId ? summary || binding?.pendingSession ? <div className="wb-preview-summary">
      <strong>{handoffReasonLabel(summary?.reason ?? binding?.pendingNewSession?.replacementReason ?? 'new')}</strong>
      {summary?.goal && <p>继承目标 <Sens>{summary.goal}</Sens></p>}
      {summary && <p>未决验收 {summary.remainingCount} 项 · 上下文指针 {summary.contextPointerCount} 条</p>}
      <p>{stage?.sessionId || binding?.threadId ? '当前准备阶段尚无交接归档文件。' : '首次建立原生线程，暂无可继承的交接归档。'}</p>
    </div> : <p>该代际无交接归档文件</p> :
      result.isPending ? <p role="status">正在读取交接归档…</p> :
      result.data ? <PacketDetails packet={result.data} targetId={target} pending={pending} /> :
      <p role="status">{isNotFound(result.error) ? '该代际无交接归档文件' : '无法读取交接归档'}</p>}
  </section>;
}

export function WorkbenchHistoricalThread({ threadId, close }: { threadId: string; close: () => void }) {
  const thread = useQuery({
    queryKey: ['workbenchHistoricalThread', threadId],
    queryFn: ({ signal }) => fetchTimelinePage('codex', threadId, 0, 'chat', signal),
    retry: false,
  });
  const messages = thread.data?.timeline.filter(event => (event.kind === 'user' || event.kind === 'assistant') && event.text);
  return <section className="wb-inspection" aria-label="历史代际只读视图">
    <header className="wb-inspection-head">
      <h3>历史代际 <Sens title={threadId}>{shortThread(threadId)}</Sens></h3>
      <button type="button" className="wb-link" onClick={close}>返回当前会话</button>
    </header>
    <p className="wb-evidence-attribution">正在查看历史代际只读视图 · 下方发令台仍发往当前活跃线程</p>
    <Link href={inWorkbench('/sessions/codex/' + encodeURIComponent(threadId))}>查看旧线程完整时间线</Link>
    {thread.isPending ? <p role="status">正在读取旧线程原文…</p> :
      thread.isError ? <p role="status">旧线程原文暂不可读取。</p> :
      messages?.length ? <div className="wb-history-transcript">
        {messages.map(event => {
          const dispatch = event.kind === 'user' && event.text ? parseWishDispatch(event.text) : undefined;
          return <article key={event.id} className="wb-message">
            <header>{dispatch?.automatic ? '交接接续' : event.kind === 'user' ? '用户' : '模型'} <time dateTime={event.ts}>{dateTime(event.ts)}</time></header>
            <div className="wb-bubble"><Sens>{dispatch?.text ?? event.text}</Sens>{dispatch && <DispatchEvidence dispatch={dispatch} />}</div>
          </article>;
        })}
      </div> : <p>旧线程没有可显示的对话原文。</p>}
    {thread.data && (thread.data.timelineMatched ?? 0) > thread.data.timeline.length &&
      <p>此处展示首段对话，续读请打开完整时间线。</p>}
  </section>;
}
