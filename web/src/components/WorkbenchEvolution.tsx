import { useId, useState } from 'react';
import { Link } from 'wouter';
import type { WorkbenchAudit, WorkbenchBinding } from '../lib/api.ts';
import { fullTime } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { IconChevron } from './icons.tsx';
import { Sens } from './ui.tsx';

const reasons: Record<string, string> = {
  new: '手动 /new',
  handoff: '手动 /new',
  audit_pass: '审计通过换代',
  context: '上下文达阈值',
  idle: '空闲超时',
  backend_changed: '切换后端',
  compact: '压缩接续',
};

export const handoffReasonLabel = (reason: string | null | undefined) => reason && reasons[reason] || '原因未记录';
export const shortThread = (id: string) => id.length > 16 ? id.slice(0, 8) + '…' + id.slice(-6) : id;

export type HandoffSelection =
  | { kind: 'pending'; archiveId: string | null; stageKey?: string }
  | { kind: 'archive'; archiveId: string; nextThreadId: string | null }
  | { kind: 'history'; threadId: string };

function AuditResult({ audit }: { audit: WorkbenchAudit | null | undefined }) {
  if (!audit?.verdict) return <span>尚无验收记录</span>;
  const label = (audit.verdict === 'PASS' ? '验收通过' : '验收未通过') +
    (audit.status === 'stale' ? '（已过期）' : audit.status === 'unknown' ? '（时效未知）' : '');
  return audit.runId
    ? <Link href={withReturnContext('/runs/' + encodeURIComponent(audit.runId), 'workbench')}>{label}</Link>
    : <span>{label}</span>;
}

export function WorkbenchEvolution({ binding, activeSince, open }: {
  binding: WorkbenchBinding;
  activeSince?: string;
  open: (selection: HandoffSelection) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const retired = [...(binding.retiredThreads ?? [])].sort((a, b) => a.retiredAt.localeCompare(b.retiredAt));
  const previous = retired.findLast(t => t.retirementKind === 'new-session');
  const count = retired.length + Number(!!binding.threadId);
  const currentArchive = binding.handoff?.priorArchiveId;
  const summary = count === 1 && binding.threadId
    ? <>原生线程演进：第 1 代原生线程（首次建立，尚无历史换代记录）</>
    : <>原生线程演进：共 {count} 代 · {binding.threadId ? <>当前 <Sens title={binding.threadId}>{shortThread(binding.threadId)}</Sens></> : '当前无活跃线程'}
      {previous && <>（上一代 <Sens title={previous.threadId}>{shortThread(previous.threadId)}</Sens> · {handoffReasonLabel(previous.replacementReason)}）</>}</>;

  if (!count) return null;
  return <section className="wb-evolution" aria-label="原生线程演进">
    <button type="button" className="wb-evolution-toggle" aria-expanded={expanded} aria-controls={listId}
      onClick={() => setExpanded(!expanded)}>
      <IconChevron className={expanded ? 'wb-rot' : undefined} />
      <strong>{summary}</strong>
      <span>{expanded ? '收起演进链' : '展开演进链与交接证据'}</span>
    </button>
    <ol className="wb-generation-list" id={listId} hidden={!expanded}>
      {retired.map((thread, i) => {
        const nextThread = retired.slice(i + 1).find(t => t.retirementKind === 'new-session')?.threadId || binding.threadId || null;
        const label = thread.retirementKind === 'failed-new-session' ? '创建失败已抛弃' :
          thread.retirementKind === 'failed-empty' ? '空会话已回收' : handoffReasonLabel(thread.replacementReason);
        return <li key={thread.threadId} className="wb-generation">
          <div className="wb-generation-meta">
            <strong>第 {i + 1} 代 <Sens title={thread.threadId}>{shortThread(thread.threadId)}</Sens></strong>
            <span>归档于 <time dateTime={thread.retiredAt}>{fullTime(thread.retiredAt)}</time></span>
            <span data-retirement={thread.retirementKind}>{label}</span>
            <AuditResult audit={thread.latestAudit} />
          </div>
          {thread.goal && <p className="wb-generation-goal"><Sens title={thread.goal}>{thread.goal}</Sens></p>}
          <div className="wb-generation-actions">
            {thread.handoffArchiveId
              ? <button type="button" className="wb-link" onClick={() => {
                if (thread.handoffArchiveId) open({ kind: 'archive', archiveId: thread.handoffArchiveId,
                  nextThreadId: thread.retirementKind === 'new-session' ? nextThread : null });
              }}>查看交接证据</button>
              : <span>该代际无交接归档文件</span>}
            <button type="button" className="wb-link" onClick={() => open({ kind: 'history', threadId: thread.threadId })}>回溯旧线程原文</button>
          </div>
        </li>;
      })}
      {binding.threadId && <li className="wb-generation current">
        <div className="wb-generation-meta">
          <strong>第 {count} 代 <Sens title={binding.threadId}>{shortThread(binding.threadId)}</Sens></strong>
          <span>当前活跃线程</span>
          {activeSince && <span>建立于 <time dateTime={activeSince}>{fullTime(activeSince)}</time></span>}
          {previous && <span>{handoffReasonLabel(previous.replacementReason)}</span>}
          <AuditResult audit={binding.latestAudit} />
        </div>
        {binding.contract?.goal && <p className="wb-generation-goal"><Sens title={binding.contract.goal}>{binding.contract.goal}</Sens></p>}
        <div className="wb-generation-actions">
          {currentArchive
            ? <button type="button" className="wb-link" onClick={() =>
              open({ kind: 'archive', archiveId: currentArchive, nextThreadId: binding.threadId })}>查看交接证据</button>
            : <span>该代际无交接归档文件</span>}
        </div>
      </li>}
    </ol>
  </section>;
}
