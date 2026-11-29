import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { openRelayDesktop, queryClient, releaseWish, setWishLoop, stopRun, useIdentityDetail, useRelayHistory, useRuns, useSessionsWhere } from '../lib/api.ts';
import type { SessionRow, WishTarget } from '../lib/api.ts';
import { baseName, sessionName } from '../lib/format.ts';
import { HarnessTag, Sens } from './ui.tsx';
import { IconCheck, IconExternal, IconReturn, IconStop } from './icons.tsx';
import { ColdLayer, Composer, ConversationLog, useWorkbenchRollover } from './WorkbenchConversation.tsx';
import { activeRun, attentionLabels, statusLabels } from './workbenchModel.ts';
import type { FocusRow } from './workbenchModel.ts';

function Action({label, children, reason, onClick}: {label: string; children: ReactNode; reason?: string; onClick: () => void}) {
  return <span className="wb-action-wrap" title={reason || label}><button type="button" className="btn sm" disabled={!!reason} aria-label={label}
    title={reason || label} onClick={onClick}>{children}{label}</button></span>;
}

export function WorkbenchFocus({row}: {row: FocusRow}) {
  const identity = useIdentityDetail(row.workspace);
  const version = identity.data?.version == null ? '' : `v${identity.data.version}`;
  const identityLabel = identity.data?.state === 'ABSENT' ? '未建立（点击建立）' :
    identity.data?.state === 'CURRENT' ? version :
    identity.data ? `${version}（需核对）` : identity.isError ? '状态暂不可用' : '读取中…';
  const b = row.binding;
  const target: WishTarget | null = b ? { workspace: b.workspace, session: b.session } : null;
  const composeTarget = target ?? (row.workspace && row.id ? { workspace: row.workspace, session: row.id } : null);
  const relay = useRelayHistory(b?.relayAvailable ? target : null);
  const runs = useRuns();
  const indexed = useSessionsWhere<SessionRow>({ id: row.id, harness: row.host, fields: 'lean' }, !!row.id && !row.native, 1);
  const native = row.native ?? indexed.data?.[0];
  const rolledOver = useWorkbenchRollover(row.workspace, row.id);
  const used = native?.lastContextTokens;
  const limit = native?.contextWindow;
  const usage = typeof used === 'number' && Number.isFinite(used) && used >= 0 &&
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? used / limit : null;
  const usageLabel = usage === null ? '上下文：待采集' : '上下文：' + used + ' / ' + limit + ' (' + Math.floor(usage * 100) + '%)';
  const title = native ? sessionName(native) : row.title;
  const indexedRun = runs.data?.find(r => r.sessionId === row.id && r.harness === row.host && activeRun(r.status));
  const run = row.runId ? runs.data?.find(r => r.id === row.runId) : indexedRun;
  const runId = row.runId ?? indexedRun?.id;
  const runStatus = run?.status ?? (row.controller ? b?.status : undefined);
  const audit = b?.latestAudit;
  const peer = relay.data?.active_wish_peer ?? b?.active_wish_peer;
  const unreadable = !b ? '当前会话尚未绑定' : !b.binding_ready || b.pendingSession ? '会话绑定尚未就绪' : undefined;
  const historical = !!b && !row.controller && (!peer || peer.session_id !== row.id || !row.activePeer);
  const guard = row.alerts.find(a => ['waiting_input','waiting_approval','desktop_trust','authentication'].includes(a.type));
  const relayReason = unreadable ?? (historical ? '请选择当前对端会话' : !b?.relayAvailable ? '跨端中继记录暂不可用' :
    guard ? attentionLabels[guard.type] : b.status === 'unknown' ? '当前运行状态未知' :
    b.status === 'waiting_input' || b.status === 'waiting_approval' ? attentionLabels[b.status] : undefined);
  const releaseReason = unreadable ?? (!row.controller ? '仅绑定的控制会话可交回桌面' : b?.release ? '已交回桌面' :
    activeRun(b?.status) || b?.status === 'unknown' ? '等待当前运行进入终态后交回桌面' : undefined);
  const desktopReason = relayReason ?? (!peer || peer.session_id !== row.id ? '当前会话没有对应的原生窗口' :
    peer.desktop_visibility === 'unavailable' ? '当前对端不支持打开原生桌面' :
    activeRun(runStatus) ? '等待当前运行结束后打开桌面' : undefined);
  const milestone = audit?.status === 'fresh' && audit.verdict === 'FAIL' ? { text: '待返工', style: 'blocked' } :
    audit?.status === 'fresh' && audit.verdict === 'PASS' ? { text: '审计通过', style: 'completed' } :
    rolledOver ? { text: '已安全换代', style: 'completed' } : { text: '进行中', style: '' };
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
  }, []);
  async function act(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true); setNotice(null);
    try { setNotice({text: await fn()}); } catch (e) {setNotice({text: e instanceof Error ? e.message : '操作失败', error: true});}
    finally { setBusy(false); }
  }
  const busyReason = busy ? '正在处理操作' : undefined;
  const timelineHref = native ? '/sessions/' + native.harness + '/' + encodeURIComponent(native.id) : runId ? '/runs/' + encodeURIComponent(runId) : null;
  const auditLabel = audit?.verdict === 'PASS' ? '审计通过' : audit?.verdict === 'FAIL' ? '审计未通过' : '审计';
  const auditNote = audit?.status === 'stale' ? '（已过期）' : audit?.status === 'unknown' ? '（时效未知）' : '';
  return <>
    <section className="wb-session-head">
      <div className="wb-focus-title"><h2><Sens title={title}>{title}</Sens></h2>
        {timelineHref ? <Link className="wb-timeline" href={timelineHref}>完整时间线 →</Link> : <span className="wb-timeline disabled" aria-disabled="true" title="当前会话没有可用的完整时间线">完整时间线 →</span>}
      </div>
      <div className="wb-identity"><HarnessTag h={row.host} /><span className="wb-divider" /><Sens title={row.workspace}>{baseName(row.workspace)}</Sens>
        <span className="wb-state"><i className={`sdot ${row.status}`} />{statusLabels[row.status]}</span>
        {row.workspace && <Link className={`chip identity-pill ${identity.data?.state === 'CURRENT' ? 'good' : identity.data?.state === 'ABSENT' ? 'accent' : ''}`}
          href={'/identities?workspace=' + encodeURIComponent(row.workspace)}>项目身份：{identityLabel}</Link>}
        {row.alerts.map(a => <span key={a.type} className={a.type === 'relay_failed' ? 'wb-result failed' : 'wb-result blocked'}>{attentionLabels[a.type]}</span>)}
      </div>
      <div className="wb-actions">
        <Action label="交回桌面" reason={busyReason ?? releaseReason} onClick={() => target && void act(async () => {
          const result = await releaseWish(target); return result.release.state === 'released' ? '已交回桌面' : '已解除订阅，可从桌面接手';
        })}><IconReturn /></Action>
        <Action label="停止" reason={busyReason ?? (!runId || !activeRun(runStatus) ? '只有活动运行可以停止' : undefined)} onClick={() => runId && void act(async () => {
          const result = await stopRun(runId);
          await Promise.all([queryClient.invalidateQueries({queryKey:['runs']}), queryClient.invalidateQueries({queryKey:['workbench']})]);
          return result.status === 'stopped' ? '运行已停止' : '已提交停止请求';
        })}><IconStop /></Action>
        {audit?.runId ? <Link className="btn sm" href={'/runs/' + encodeURIComponent(audit.runId)} title="查看最新审计运行"><IconCheck />{auditLabel}{auditNote}</Link> :
          <Action label={auditLabel + auditNote} reason={audit ? '没有可打开的审计运行' : '尚无审计结论'} onClick={() => {}}><IconCheck /></Action>}
        <button className="wb-switch" role="switch" aria-label="自动闭环" aria-checked={!!b?.loop.enabled} disabled={!!busyReason || !!unreadable}
          title={busyReason ?? unreadable ?? '切换全局自动闭环'} onClick={() => b && void act(async () => {const result = await setWishLoop(!b.loop.enabled); return result.loop_enabled ? '已启用自动闭环' : '已关闭自动闭环';})}>
          <i />自动闭环
        </button>
      </div>
      {notice && <div className={notice.error ? 'wb-error' : 'wb-notice'} role="status">{notice.error ? '操作失败 · ' : ''}<Sens>{notice.text}</Sens></div>}
    </section>
    <ColdLayer binding={b?.binding_ready && !historical ? b : undefined} statusKey={summaryState} />
    <div ref={log} className="wb-log" onScroll={e => {const el = e.currentTarget; following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;}}>
      <div className="wb-log-inner">
        <ConversationLog row={native && !row.native ? {...row,native} : row} history={relay.data?.history}
          loading={!!b?.relayAvailable && relay.isPending}
          error={relay.error ?? (b && !b.relayAvailable ? '跨端中继记录暂不可用' : undefined)} />
      </div>
    </div>
    <div className="wb-compose-status">
      <span className="wb-context-label">{usageLabel}</span>
      {usage !== null && <span className={'wb-context-track' + (usage >= 0.75 ? ' near-limit' : '')} aria-hidden="true">
        <i style={{ width: Math.min(usage * 100, 100) + '%' }} />
      </span>}
      <span className={'wb-result wb-milestone ' + milestone.style}>里程碑：{milestone.text}</span>
      <Action label="在原生窗口打开此会话" reason={busyReason ?? desktopReason} onClick={() => target && void act(async () => {
        const result = await openRelayDesktop(target);
        if (result.status === 'unavailable') throw new Error('当前对端不支持打开原生桌面');
        const handoff = result.conversation_id ?? result.wish_peer_thread_id ?? result.peer.session_id;
        return result.status === 'opened' ? '已打开原生桌面' : '请在原生桌面接手会话 · ' + handoff;
      })}><IconExternal /></Action>
    </div>
    <Composer contextKey={row.key} target={composeTarget} nativeId={row.id} driver={row.host} initialMode={b ? 'wish' : 'direct'}
      disabledReason={historical ? '请选择当前对端会话' : undefined} onSent={() => { following.current = true; scrollToEnd(); }} />
  </>;
}
