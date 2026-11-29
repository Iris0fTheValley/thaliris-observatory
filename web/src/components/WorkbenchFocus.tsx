import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { openRelayDesktop, queryClient, releaseWish, setWishLoop, stopRun, useIdentityDetail, useRelayHistory, useRuns, useSessionsWhere } from '../lib/api.ts';
import type { SessionRow, WishTarget } from '../lib/api.ts';
import { baseName, readableTitle } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { activeRun, attentionLabels, auditStatus, copy, executionLabels, handoffStatus, interventionStatus } from '../lib/statusModel.ts';
import { HarnessTag, Sens } from './ui.tsx';
import { IconAlert, IconCheck, IconExternal, IconReturn, IconStop } from './icons.tsx';
import { ColdLayer, Composer, ConversationLog } from './WorkbenchConversation.tsx';
import type { FocusRow } from './workbenchModel.ts';

function Action({label, children, reason, onClick}: {label: string; children: ReactNode; reason?: string; onClick: () => void}) {
  return <span className="wb-action-wrap"><button type="button" className="btn sm" aria-disabled={!!reason}
    aria-description={reason} title={reason || label} onClick={() => { if (!reason) onClick(); }}>{children}{label}</button></span>;
}

export function WorkbenchFocus({row, bindingUnavailable, returnToCurrent}: {row: FocusRow; bindingUnavailable: boolean; returnToCurrent: () => void}) {
  const identity = useIdentityDetail(row.workspace);
  const version = identity.data?.version == null ? '' : `v${identity.data.version}`;
  const identityLabel = identity.data?.state === 'ABSENT' ? '未建立（点击建立）' :
    identity.data?.state === 'CURRENT' ? version :
    identity.data ? `${version}（需核对）` : identity.isError ? copy.unknown : copy.loading;
  const b = row.binding;
  const target: WishTarget | null = b ? { workspace: b.workspace, session: b.session } : null;
  const composeTarget = target ?? (row.workspace && row.id ? { workspace: row.workspace, session: row.id } : null);
  const relay = useRelayHistory(b?.relayAvailable ? target : null);
  const runs = useRuns();
  const indexed = useSessionsWhere<SessionRow>({ id: row.id, harness: row.host, fields: 'lean' }, !!row.id && !row.native, 1);
  const native = row.native ?? indexed.data?.[0];
  const used = native?.lastContextTokens;
  const limit = native?.contextWindow;
  const usage = typeof used === 'number' && Number.isFinite(used) && used >= 0 &&
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? used / limit : null;
  const usageLabel = usage === null ? '上下文：待采集' : '上下文：' + used + ' / ' + limit + ' (' + Math.floor(usage * 100) + '%)';
  const indexedRun = runs.data?.find(r => r.sessionId === row.id && r.harness === row.host && activeRun(r.status));
  const run = row.runId ? runs.data?.find(r => r.id === row.runId) : indexedRun;
  const rawTitle = native?.title || run?.prompt;
  const title = readableTitle(rawTitle, row.title);
  const runId = row.runId ?? indexedRun?.id;
  const runStatus = run?.status ?? (row.controller ? b?.status : undefined);
  const audit = b?.latestAudit;
  const peer = relay.data?.active_wish_peer ?? b?.active_wish_peer;
  const unreadable = bindingUnavailable ? copy.workbenchError : !b ? '当前会话尚未绑定' :
    !b.binding_ready || b.pendingSession ? '会话绑定尚未就绪' : !b.threadId ? '首条消息发送后才有原生线程' : undefined;
  const historical = row.historical || !!b && !row.controller && (!peer || peer.session_id !== row.id || !row.activePeer);
  const guard = row.alerts.find(a => ['waiting_input','waiting_approval','desktop_trust','authentication'].includes(a.type));
  const relayReason = unreadable ?? (historical ? '请选择当前对端会话' : !b?.relayAvailable ? '跨端中继记录暂不可用' :
    guard ? attentionLabels[guard.type] : b.status === 'unknown' ? '当前运行状态未知' :
    b.status === 'waiting_input' || b.status === 'waiting_approval' ? attentionLabels[b.status] : undefined);
  const releaseReason = unreadable ?? (!row.controller ? '仅绑定的控制会话可交回桌面' : b?.release ? '已交回桌面' :
    activeRun(b?.status) || b?.status === 'unknown' ? '等待当前运行进入终态后交回桌面' : undefined);
  const desktopReason = relayReason ?? (!peer || peer.session_id !== row.id ? '当前会话没有对应的原生窗口' :
    peer.desktop_visibility === 'unavailable' ? '当前对端不支持打开原生桌面' :
    activeRun(runStatus) ? '等待当前运行结束后打开桌面' : undefined);
  const auditState = bindingUnavailable && b ? { label: copy.unknown, dot: 'unknown', note: copy.workbenchError } : auditStatus(audit);
  const handoff = handoffStatus(bindingUnavailable ? undefined : b);
  const intervention = interventionStatus(bindingUnavailable ? undefined : row.alerts);
  const AuditIcon = audit?.verdict === 'FAIL' ? IconAlert : auditState.dot === 'live' ? IconCheck : undefined;
  const summaryState = JSON.stringify([row.status, b?.status, b?.runId, b?.loop.circuit_open, b?.latestAudit?.status, b?.latestAudit?.verdict, row.alerts.map(a => a.type)]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{text: string; error?: boolean} | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  function scrollToEnd() { const el = log.current; if (el) el.scrollTop = el.scrollHeight; }
  useEffect(() => {
    const el = log.current;
    const inner = el?.firstElementChild;
    if (!inner) return;
    const observer = new ResizeObserver(() => { if (following.current) scrollToEnd(); });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [row.id]);
  async function act(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true); setNotice(null);
    try { setNotice({text: await fn()}); } catch (e) {setNotice({text: e instanceof Error ? e.message : '操作失败', error: true});}
    finally { setBusy(false); }
  }
  const busyReason = busy ? '正在处理操作' : undefined;
  const timelineHref = native ? '/sessions/' + native.harness + '/' + encodeURIComponent(native.id) : runId ? '/runs/' + encodeURIComponent(runId) : null;
  const details = (href: string) => withReturnContext(href, 'workbench');
  const browsing = b ? historical ? '历史线程' : row.activePeer ? '当前对端' : b.threadId ? '绑定会话' : '已准备的会话' : '未绑定原生会话';
  const disabledReason = historical ? '历史线程仅供浏览，请选择当前绑定会话。' :
    bindingUnavailable ? copy.workbenchError : b?.pendingSession ? '正在确认新线程，暂不可发送' :
    b && !b.binding_ready ? '会话绑定尚未就绪' : undefined;
  return <>
    <section className="wb-session-head">
      <div className="wb-browse-label"><span>当前浏览对象</span><span>{browsing}</span>
        {historical && <button className="wb-link" onClick={returnToCurrent}>查看当前绑定会话</button>}
      </div>
      <div className="wb-focus-title"><h1><Sens title={rawTitle || title}>{title}</Sens></h1>
        {timelineHref && <Link className="wb-timeline" href={details(timelineHref)}>完整时间线 →</Link>}
      </div>
      <div className="wb-identity"><HarnessTag h={row.host} /><span className="wb-divider" /><Sens title={row.workspace}>{baseName(row.workspace)}</Sens>
        <span className="wb-state"><i className={`sdot ${row.status}`} />{executionLabels[row.status]}</span>
        {row.workspace && <Link className={`chip identity-pill ${identity.data?.state === 'CURRENT' ? 'good' : identity.data?.state === 'ABSENT' ? 'accent' : ''}`}
          href={details('/identities?workspace=' + encodeURIComponent(row.workspace))}>项目身份：{identityLabel}</Link>}
        {native?.thalirisTaskId && <Link href={details('/thaliris/' + encodeURIComponent(native.thalirisTaskId))}>关联任务</Link>}
        {intervention.dot !== 'unknown' && <span className="wb-issue-text">{intervention.label}</span>}
      </div>
      {b && <div className="wb-lifecycle" aria-label="绑定会话状态">
        <span className="wb-lifecycle-claim"><span>里程碑验收</span>
          {audit?.runId ? <Link className="wb-audit" data-tone={auditState.dot} href={details('/runs/' + encodeURIComponent(audit.runId))}>
            {AuditIcon && <AuditIcon />}{auditState.label}</Link> :
            <strong className="wb-audit" data-tone={auditState.dot}>{AuditIcon && <AuditIcon />}{auditState.label}</strong>}
          {auditState.note && <small>{auditState.note}</small>}
        </span>
        <span className="wb-lifecycle-claim"><span>线程换代</span><strong data-tone={handoff.dot}>{handoff.label}</strong></span>
      </div>}
      <div className="wb-actions">
        <Action label="交回桌面" reason={busyReason ?? releaseReason} onClick={() => target && void act(async () => {
          const result = await releaseWish(target); return result.release.state === 'released' ? '已交回桌面' : '已解除订阅，可从桌面接手';
        })}><IconReturn /></Action>
        <Action label="停止" reason={busyReason ?? (!runId || !activeRun(runStatus) ? '只有活动运行可以停止' : undefined)} onClick={() => runId && void act(async () => {
          const result = await stopRun(runId);
          await Promise.all([queryClient.invalidateQueries({queryKey:['runs']}), queryClient.invalidateQueries({queryKey:['workbench']})]);
          return result.status === 'stopped' ? '运行已停止' : '已提交停止请求';
        })}><IconStop /></Action>
        <button className="wb-switch" role="switch" aria-label="自动闭环" aria-checked={!!b?.loop.enabled} disabled={!!busyReason || !!unreadable}
          title={busyReason ?? unreadable ?? '切换全局自动闭环'} onClick={() => b && void act(async () => {const result = await setWishLoop(!b.loop.enabled); return result.loop_enabled ? '已启用自动闭环' : '已关闭自动闭环';})}>
          <i />自动闭环
        </button>
      </div>
      {notice && <div className={notice.error ? 'wb-error' : 'wb-notice'} role="status">{notice.error ? '操作失败 · ' : ''}<Sens>{notice.text}</Sens></div>}
    </section>
    <ColdLayer binding={b?.binding_ready && b.threadId && !historical && !bindingUnavailable ? b : undefined} statusKey={summaryState} />
    <div ref={log} className="wb-log" onScroll={e => {const el = e.currentTarget; following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;}}>
      <div className="wb-log-inner">
        <ConversationLog row={native && !row.native ? {...row,native} : row} history={relay.data?.history}
          loading={!!b?.relayAvailable && relay.isPending}
          error={relay.error ?? (b && !b.relayAvailable ? '跨端中继记录暂不可用' : undefined)} />
      </div>
    </div>
    <div className="wb-compose-status">
      <span className="wb-context-label">{usageLabel}</span>
      {usage !== null && <span className="wb-context-track" aria-hidden="true">
        <i style={{ width: Math.min(usage * 100, 100) + '%' }} />
      </span>}
      <Action label="在原生窗口打开此会话" reason={busyReason ?? desktopReason} onClick={() => target && void act(async () => {
        const result = await openRelayDesktop(target);
        if (result.status === 'unavailable') throw new Error('当前对端不支持打开原生桌面');
        const handoff = result.conversation_id ?? result.wish_peer_thread_id ?? result.peer.session_id;
        return result.status === 'opened' ? '已打开原生桌面' : '请在原生桌面接手会话 · ' + handoff;
      })}><IconExternal /></Action>
    </div>
    <Composer contextKey={row.contextKey} target={composeTarget} driver={row.host} initialMode={b ? 'wish' : 'direct'}
      bound={!!b} handoffLabel={handoff.dot === 'idle' ? handoff.label : undefined}
      disabledReason={disabledReason} onSent={() => { following.current = true; scrollToEnd(); }} />
  </>;
}
