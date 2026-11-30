import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'wouter';
import { errorDiagnostic, fetchTimelinePage, openRelayDesktop, queryClient, releaseWish, runWorkbenchCommand, stopRun,
  useIdentityDetail, usePlugins, useRelayHistory, useSessionsWhere, useWorkbench } from '../lib/api.ts';
import type { SessionRow, WorkbenchBinding, WorkbenchHandoffPolicy, WorkbenchStagedHandoff, WishTarget } from '../lib/api.ts';
import { baseName, duration } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { activeRun, attentionDiagnostic, attentionLabels, attentionWhy, auditStatus, bindingAlerts, copy, executionLabels,
  sentinelDiagnostic, shouldAlertSentinel } from '../lib/statusModel.ts';
import type { Status } from '../lib/statusModel.ts';
import { workspaceKey } from '../lib/workspaceKey.ts';
import { HarnessTag, Sens } from './ui.tsx';
import { IconChevron, IconExternal, IconReturn, IconStop } from './icons.tsx';
import { ColdLayer, Composer, ConversationLog, HistoricalMessageRows, selectWorkbenchRoute, useWorkbenchSending } from './WorkbenchConversation.tsx';
import { WorkbenchEvolution, handoffReasonLabel, shortThread } from './WorkbenchEvolution.tsx';
import type { HandoffSelection } from './WorkbenchEvolution.tsx';
import { WorkbenchHandoffPanel } from './WorkbenchHandoffPanel.tsx';
import { Diagnostic } from './Diagnostic.tsx';
import type { DiagnosticInfo } from '../lib/diagnostics.ts';
import { diagnosticText } from '../lib/diagnostics.ts';
import type { FocusRow } from './workbenchModel.ts';
import './WorkbenchFocus.css';

const details = (href: string) => withReturnContext(href, 'workbench');
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const failedPreparation = (status?: string) => status === 'failed' || status === 'stopped';
const stageKey = (stage: Pick<WorkbenchStagedHandoff, 'mode' | 'pluginId'>) => stage.mode + ':' + stage.pluginId;

function contextUsage(tokens?: number | null, window?: number | null) {
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 &&
    typeof window === 'number' && Number.isFinite(window) && window > 0
    ? { tokens, window, ratio: tokens / window } : null;
}

function HandoffPolicy({ policy, usage }: {
  policy?: WorkbenchHandoffPolicy;
  usage: ReturnType<typeof contextUsage>;
}) {
  const threshold = policy && Number.isFinite(policy.contextRatio) ? policy.contextRatio : null;
  const configured = threshold === null ? null : percent.format(threshold);
  return <div className="wb-workflow-policy">
    <span>{usage ? <>上下文 {usage.tokens.toLocaleString()} / {usage.window.toLocaleString()}（{percent.format(usage.ratio)}）</> : '上下文待采集'}</span>
    {(usage || policy?.enabled && threshold !== null) && <span className="wb-workflow-meter" aria-hidden="true">
      {usage && <i style={{ width: Math.min(usage.ratio, 1) * 100 + '%' }} />}
      {policy?.enabled && threshold !== null && <b style={{ insetInlineStart: Math.max(0, Math.min(threshold, 1)) * 100 + '%' }} />}
    </span>}
    {policy ? <details>
      <summary>自动换代{policy.enabled ? '已启用' : '已关闭'}{policy.enabled && configured ? ' · 阈值 ' + configured : ''}</summary>
      <div className="wb-policy-details">
        {configured && <span>配置的上下文阈值 {configured}</span>}
        <span>审计通过换代 {policy.onAuditPass ? '启用' : '关闭'}</span>
        <span>空闲换代 {policy.idleMs > 0 ? duration(policy.idleMs) : '关闭'}</span>
        <span>未取得上下文窗口时，{policy.fallbackTokenBudget.toLocaleString()} tokens 或 {policy.fallbackMessageLimit.toLocaleString()} 条消息触发阈值</span>
      </div>
    </details> : <span>自动换代状态未知</span>}
  </div>;
}

export function SentinelStatusStrip({ sentinel }: { sentinel?: WorkbenchBinding['loop']['sentinel'] }) {
  if (sentinel?.status !== 'sentinel_error' || shouldAlertSentinel(sentinel)) return null;
  return <section className="wb-sentinel-status" aria-label="哨兵状态">
    <strong>哨兵状态</strong>
    <Diagnostic origin="workbench" info={sentinelDiagnostic(sentinel)}
      summary={attentionWhy('sentinel_error', sentinel.last_code)} />
  </section>;
}

export function PreparedBanner({ binding, stage, controllerLabel, cancelReason, preview, cancel, prepareError, clearPrepareError, retry }: {
  binding?: WorkbenchBinding;
  stage?: WorkbenchStagedHandoff;
  controllerLabel?: string;
  cancelReason?: string;
  preview: (archiveId: string | null) => void;
  cancel: () => void;
  prepareError?: DiagnosticInfo;
  clearPrepareError?: () => void;
  retry?: { form: string; disabled: boolean };
}) {
  const pending = binding?.pendingNewSession;
  const creating = binding?.pendingSession;
  if (!pending && !creating && !stage && !prepareError) return null;
  if (!pending && !creating && !stage) return <section className="wb-prepared" data-state="failed" aria-label="原生线程换代">
    <Diagnostic info={prepareError ?? {}} summary="换代准备失败，后端未能建立换代准备。" origin="workbench" alert />
    <button type="button" className="wb-link" onClick={clearPrepareError}>关闭提示</button>
  </section>;
  const directRejection = stage?.firstTurnState === 'rejected';
  const wishRejection = !creating ? pending?.firstTurnFailure : null;
  const rejection = directRejection || !!wishRejection;
  const unknown = stage?.firstTurnState === 'unknown' || creating?.status === 'unknown';
  const stageError = stage?.firstTurnError;
  const directError = stage?.firstTurnState && (stageError?.nativeCategory
    ? { ...stageError, code: `${stageError.code} · ${stageError.nativeCategory}` }
    : stageError ?? (directRejection
    ? { code: 'first_turn_rejected', detail: '后端在确认新线程前拒绝了首条消息。' }
    : { code: 'first_turn_unconfirmed', detail: '后端尚未确认新线程是否收到首条消息。' }));
  const failed = !!rejection || failedPreparation(creating?.status);
  const starting = !!creating || !!pending?.automaticHandoff;
  const reason = handoffReasonLabel(stage?.reason ?? pending?.reason ?? pending?.replacementReason ?? (pending ? 'new' : null));
  const contract = binding?.contract;
  const remaining = stage?.remainingCount ?? pending?.remainingCount ?? (contract ? Math.max(0, contract.acceptanceTotal - contract.acceptanceVerified) : null);
  const pointers = stage?.contextPointerCount ?? pending?.contextPointerCount ?? contract?.contextPointers.length;
  const goal = stage?.goal ?? pending?.goal ?? contract?.goal;
  const activeThread = stage?.sessionId ?? binding?.threadId;
  const archiveId = stage?.archiveId ?? pending?.archiveId ?? null;
  const routeLabel = stage ? (stage.mode === 'wish' ? '许愿层' : '直发原生线程') + ' · ' + stage.pluginLabel : controllerLabel;
  const unavailable = unknown && stage ? '等待后端确认投递结果后才能取消或重试' : cancelReason ?? (creating ? '新线程已经开始建立，无法取消此次换代' :
    !pending && !stage ? '无待取消的换代准备' : undefined);
  return <section className="wb-prepared" data-state={failed ? 'failed' : starting || unknown ? 'starting' : 'prepared'} aria-label="原生线程换代">
    <div className="wb-prepared-body" aria-live="polite">
      <div className="wb-prepared-title">
        <strong>{rejection ? '新线程创建失败' : failed ? '换代准备失败' :
          unknown ? '新线程投递结果未知' : starting ? '新线程建立中…' : '已准备新原生会话 · 等待下一次消息触发'}</strong>
        <span>{reason}</span>
        {routeLabel && <span>{routeLabel}</span>}
      </div>
      <p>{rejection ? <>{directRejection ? (stage.firstTurnError?.code === 'thread_start_rejected' ? '后端拒绝了打开新线程的请求。' :
        '后端拒绝了新线程的首条消息。') : <Sens>{diagnosticText(wishRejection?.reason)}</Sens>}
        {' '}{activeThread ? '当前线程仍可继续。' : '可以重试首条消息。'}</> :
        failed ? '新线程尚未确认，请查看运行状态。' :
        unknown ? '请先核对原生线程的首回合。' :
        creating ? '正在确认新原生线程的首回合。' :
        pending?.automaticHandoff ? '控制器正在按自动换代策略接续。' :
        activeThread ? '向此后端发送下一条消息时，将开启新原生线程并传递交接包。' :
        '你发送下一条消息时，将自动开启首个原生线程（不会提前消耗轮次）。'}</p>
      {(failed || unknown || prepareError) && <Diagnostic origin="workbench" info={directError || {
        ...prepareError,
        detail: wishRejection?.reason ?? (creating?.runId && creating.runId === binding?.runId ? binding.runError : undefined) ?? prepareError?.detail,
        runId: creating?.runId,
        ts: creating?.runId && creating.runId === binding?.runId ? binding.runErrorAt : prepareError?.ts,
      }} />}
      <div className="wb-prepared-meta">
        {goal && <span className="wb-prepared-goal">继承目标 <Sens title={goal}>{goal}</Sens></span>}
        <span>未决验收 {remaining === null ? '未记录' : remaining + ' 项'}</span>
        <span>上下文指针 {pointers === undefined ? '未记录' : pointers + ' 条'}</span>
      </div>
    </div>
    <div className="wb-prepared-actions">
      {(archiveId || pending || stage?.firstTurnState) && <button type="button" className="btn sm" onClick={() => preview(archiveId)}>预览交接包</button>}
      {rejection && retry && <button className="btn sm" type="submit" form={retry.form} name="retry-new-thread"
        value={directRejection ? stage?.pluginId : undefined} disabled={retry.disabled}>重试创建新线程</button>}
      <button type="button" className="wb-link" aria-disabled={!!unavailable}
        title={unavailable} onClick={() => { if (!unavailable) cancel(); }}>取消换代（继续当前线程）</button>
      {unavailable && <small className="wb-prepared-unavailable">{unavailable}</small>}
    </div>
  </section>;
}

function HistoricalThread({ threadId, close }: { threadId: string; close: () => void }) {
  const thread = useQuery({
    queryKey: ['workbenchHistoricalThread', threadId],
    queryFn: ({ signal }) => fetchTimelinePage('codex', threadId, 0, 'chat', signal),
    retry: false,
  });
  return <section className="wb-inspection" aria-label="历史代际只读视图">
    <header className="wb-inspection-head">
      <h3>历史代际 <Sens title={threadId}>{shortThread(threadId)}</Sens></h3>
      <button type="button" className="wb-link" onClick={close}>返回当前会话</button>
    </header>
    <p className="wb-evidence-attribution">正在查看历史代际只读视图 · 下方发令台仍发往当前活跃线程</p>
    <Link href={details('/sessions/codex/' + encodeURIComponent(threadId))}>查看旧线程完整时间线</Link>
    {thread.isPending ? <p role="status">正在读取旧线程原文…</p> :
      thread.isError ? <Diagnostic info={errorDiagnostic(thread.error)} summary="旧线程原文暂不可读取。" origin="workbench" alert /> :
      <HistoricalMessageRows timeline={thread.data.timeline} />}
    {thread.data && (thread.data.timelineMatched ?? 0) > thread.data.timeline.length &&
      <p>此处展示首段对话，续读请打开完整时间线。</p>}
  </section>;
}

export function WorkbenchFocus({ row, bindingUnavailable, returnToCurrent }: {
  row: FocusRow;
  bindingUnavailable: boolean;
  returnToCurrent?: () => void;
}) {
  const { data: workbench } = useWorkbench();
  const { data: plugins } = usePlugins();
  const binding = row.binding;
  const target: WishTarget | null = binding ? { workspace: binding.workspace, session: binding.session } :
    row.workspace && row.workflow ? { workspace: row.workspace, session: row.workflow } : null;
  const identity = useIdentityDetail(row.workspace);
  const version = identity.data?.version == null ? '' : `v${identity.data.version}`;
  const identityLabel = identity.data?.state === 'ABSENT' ? '待建立' :
    identity.data?.state === 'CURRENT' ? version :
    identity.data ? `${version} 待核对` : identity.isError ? copy.unknown : copy.loading;
  const canReadRelay = !!binding?.threadId && binding.relayAvailable;
  const relay = useRelayHistory(canReadRelay ? target : null);
  const indexed = useSessionsWhere<SessionRow>({ id: row.id, harness: row.host, fields: 'lean' }, !!row.id && !row.native, 1);
  const native = row.native ?? indexed.data?.[0];
  const usage = contextUsage(binding?.handoff?.contextTokens, binding?.handoff?.contextWindow) ??
    contextUsage(native?.lastContextTokens, native?.contextWindow);
  const audit = binding?.latestAudit;
  const auditState: Status = bindingUnavailable ? { label: copy.unknown, dot: 'unknown' } : auditStatus(audit);
  const alerts = !bindingUnavailable && binding ? bindingAlerts(binding, row.alerts) : [];
  const pending = binding?.pendingNewSession;
  const creating = binding?.pendingSession;
  const stagedHandoffs = (workbench?.stagedHandoffs ?? []).filter(stage =>
    target && stage.session === target.session && workspaceKey(stage.workspace) === workspaceKey(target.workspace));
  const controllerPluginId = pending?.pluginId ?? plugins?.find(plugin => plugin.driver === 'codex' && plugin.modes.includes('wish'))?.id;
  const controllerPlugin = plugins?.find(plugin => plugin.id === controllerPluginId && plugin.driver === 'codex' && plugin.modes.includes('wish'));
  const firstTurnFailure = !creating ? pending?.firstTurnFailure : null;
  const composerForm = useId();
  const sending = useWorkbenchSending(row.contextKey);
  const runId = binding?.runId ?? row.runId;
  const peer = relay.data?.active_wish_peer ?? binding?.active_wish_peer;
  const guard = row.alerts.find(a => ['waiting_input', 'waiting_approval', 'desktop_trust', 'authentication'].includes(a.type));
  const runActive = activeRun(binding?.status);
  const ready = !bindingUnavailable && !!binding?.binding_ready && !!binding.threadId && !creating;
  const releaseVisible = ready && !binding.release && !runActive && binding.status !== 'unknown';
  const desktopVisible = ready && binding.relayAvailable && !!peer && peer.desktop_visibility !== 'unavailable' && !runActive && binding.status !== 'unknown' && !guard;
  const summaryState = JSON.stringify([row.status, binding?.status, runId, binding?.loop.circuit_open, audit?.status, audit?.verdict, row.alerts.map(a => a.type)]);
  const [busy, setBusy] = useState<'release' | 'desktop' | 'stop' | 'cancel'>();
  const [notice, setNotice] = useState<{text: string; error?: DiagnosticInfo}>();
  const [prepareError, setPrepareError] = useState<DiagnosticInfo>();
  const [inspection, setInspection] = useState<HandoffSelection>();
  const log = useRef<HTMLDivElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previousScroll = useRef(0);
  useLayoutEffect(() => { if (sending) setNotice(undefined); }, [sending]);
  const selectedStage = inspection?.kind === 'pending' && inspection.stageKey
    ? stagedHandoffs.find(stage => stageKey(stage) === inspection.stageKey && stage.archiveId === inspection.archiveId) : undefined;
  const selectedInspection = inspection?.kind === 'pending' &&
    !(inspection.stageKey ? selectedStage : pending && pending.archiveId === inspection.archiveId) ? undefined : inspection;
  function scrollToEnd() {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }
  useLayoutEffect(() => {
    if (selectedInspection) {
      if (log.current) log.current.scrollTop = 0;
      return;
    }
    const inner = conversation.current;
    if (!inner) return;
    if (following.current) scrollToEnd();
    else if (log.current) log.current.scrollTop = previousScroll.current;
    const observer = new ResizeObserver(() => { if (following.current) scrollToEnd(); });
    observer.observe(inner);
    if (log.current) observer.observe(log.current);
    return () => observer.disconnect();
  }, [row.id, selectedInspection]);
  function open(selection: HandoffSelection) {
    if (!selectedInspection && log.current) previousScroll.current = log.current.scrollTop;
    setInspection(selection);
  }
  function close() { setInspection(undefined); }
  async function act(action: NonNullable<typeof busy>, execute: () => Promise<string>) {
    if (busy) return;
    setBusy(action);
    setNotice(undefined);
    try { setNotice({ text: await execute() }); }
    catch (e) { setNotice({ text: ({ release: '交回桌面失败', desktop: '打开原生桌面失败', stop: '停止运行失败',
      cancel: '取消换代失败' })[action], error: errorDiagnostic(e) }); }
    finally { setBusy(undefined); }
  }
  const cancelReason = busy || sending ? '正在处理操作' : bindingUnavailable ? copy.workbenchError :
    !target ? '缺少工作流目标，无法取消此次换代' : undefined;
  const disabledReason = bindingUnavailable ? copy.workbenchError : creating ? '正在确认新线程，暂不可发送' :
    busy === 'cancel' ? '正在取消换代，暂不可发送' : binding && !binding.binding_ready ? '会话绑定尚未就绪' : undefined;
  const timelineHref = native ? details('/sessions/' + native.harness + '/' + encodeURIComponent(native.id)) :
    runId ? details('/runs/' + encodeURIComponent(runId)) : undefined;
  const workflow = row.workflow || binding?.session || row.title;
  function cancelPrepared(route: Pick<WorkbenchStagedHandoff, 'workspace' | 'session' | 'mode' | 'pluginId'>, hasThread: boolean, archiveId: string | null, stage?: WorkbenchStagedHandoff) {
    void act('cancel', async () => {
      await runWorkbenchCommand({ ...route, command: 'cancel_new' });
      if (stage?.firstTurnState === 'rejected') selectWorkbenchRoute(row.contextKey, { mode: stage.mode, pluginId: stage.pluginId });
      setPrepareError(undefined);
      if (selectedInspection?.kind === 'pending' && selectedInspection.archiveId === archiveId &&
          selectedInspection.stageKey === (stage && stageKey(stage))) close();
      return hasThread ? '已取消换代，继续当前线程' : '已取消新会话准备';
    });
  }

  return <>
    <section className="wb-workflow-head">
      <div className="wb-workflow-title">
        <h1><Sens title={workflow}>{workflow}</Sens></h1>
        <div className="wb-workflow-links">
          {timelineHref && <Link href={timelineHref}>完整时间线 <IconChevron /></Link>}
          {row.historical && returnToCurrent && <button type="button" className="wb-link" onClick={returnToCurrent}>查看当前绑定会话</button>}
          {runId && runActive && <button type="button" className="btn sm" disabled={!!busy} onClick={() => void act('stop', async () => {
            const result = await stopRun(runId);
            await Promise.all([queryClient.invalidateQueries({ queryKey: ['runs'] }), queryClient.invalidateQueries({ queryKey: ['workbench'] })]);
            return result.status === 'stopped' ? '运行已停止' : '已提交停止请求';
          })}><IconStop />停止运行</button>}
        </div>
      </div>
      <div className="wb-workflow-meta">
        <HarnessTag h={row.host} />
        <Sens title={row.workspace}>{baseName(row.workspace)}</Sens>
        <span className="wb-state"><i className={`sdot ${bindingUnavailable ? 'unknown' : row.status}`} />
          {executionLabels[bindingUnavailable ? 'unknown' : row.status]}</span>
        {row.workspace && <Link href={details('/identities?workspace=' + encodeURIComponent(row.workspace))}>项目身份 {identityLabel}</Link>}
        {binding && <span className="wb-workflow-audit" data-tone={auditState.dot}>
          {audit?.runId && !bindingUnavailable ? <Link href={details('/runs/' + encodeURIComponent(audit.runId))} title={auditState.note}>{auditState.label}</Link> :
            <span title={auditState.note}>{auditState.label}</span>}
          {auditState.note && audit?.status !== 'fresh' && <small> · {auditState.note}</small>}
        </span>}
      </div>
      <HandoffPolicy policy={bindingUnavailable ? undefined : workbench?.handoffPolicy} usage={usage} />
      {!bindingUnavailable && <SentinelStatusStrip sentinel={binding?.loop?.sentinel} />}
      {alerts.length > 0 && <div className="wb-focus-diagnostics" aria-label="当前工作流诊断">
        {alerts.map(a => <div key={a.type + (a.eventId ?? '')}>
          <strong>{attentionLabels[a.type]}</strong>
          <Diagnostic origin="workbench" {...attentionDiagnostic(a, binding, workbench?.loopPolicy)} />
        </div>)}
      </div>}
      {notice && (notice.error ? <Diagnostic info={notice.error} summary={notice.text} origin="workbench" alert /> :
        <div className="wb-notice" role="status">{notice.text}</div>)}
    </section>
    <PreparedBanner binding={binding} controllerLabel={controllerPlugin ? '许愿层 · ' + controllerPlugin.label : undefined}
      cancelReason={cancelReason ?? (!controllerPlugin ? '当前后端不可用' : undefined)}
      prepareError={prepareError} clearPrepareError={() => setPrepareError(undefined)}
      retry={{ form: composerForm, disabled: !controllerPlugin || !!cancelReason || !!disabledReason }}
      preview={archiveId => open({ kind: 'pending', archiveId })}
      cancel={() => {
        if (target && controllerPluginId) cancelPrepared({ ...target, mode: 'wish', pluginId: controllerPluginId }, !!binding?.threadId, pending?.archiveId ?? null);
      }} />
    {stagedHandoffs.map(stage => {
      const available = plugins?.some(plugin => plugin.id === stage.pluginId && plugin.modes.includes(stage.mode));
      return <PreparedBanner key={stageKey(stage)} stage={stage}
        cancelReason={cancelReason ?? (!available ? '当前后端不可用' : undefined)}
        retry={{ form: composerForm, disabled: !available || !!cancelReason || !!disabledReason }}
        preview={archiveId => open({ kind: 'pending', archiveId, stageKey: stageKey(stage) })}
        cancel={() => cancelPrepared({ workspace: stage.workspace, session: stage.session, mode: stage.mode, pluginId: stage.pluginId }, !!stage.sessionId, stage.archiveId, stage)} />;
    })}
    {binding && <WorkbenchEvolution binding={binding} activeSince={native?.startedAt} open={open} />}
    <div ref={log} className="wb-log" onScroll={e => {
      if (!selectedInspection) {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
        previousScroll.current = el.scrollTop;
      }
    }}>
      {selectedInspection?.kind === 'history' ? <HistoricalThread key={selectedInspection.threadId} threadId={selectedInspection.threadId} close={close} /> :
        selectedInspection ? <WorkbenchHandoffPanel key={selectedInspection.kind + selectedInspection.archiveId + (selectedStage ? stageKey(selectedStage) : '')}
          binding={selectedStage ? undefined : binding} stage={selectedStage}
          selection={selectedInspection} close={close} /> : null}
      <div ref={conversation} className="wb-log-inner wb-current-stream" hidden={!!selectedInspection}>
        {indexed.isError && <Diagnostic info={errorDiagnostic(indexed.error)} summary="原生线程索引读取失败" origin="workbench" alert />}
        <ColdLayer binding={ready ? binding : undefined} statusKey={summaryState} />
        <ConversationLog row={native && !row.native ? { ...row, native } : row} history={relay.data?.history}
          loading={canReadRelay && relay.isPending}
          error={relay.error ?? (binding?.threadId && !binding.relayAvailable ? '跨端中继记录暂不可用' : undefined)} />
      </div>
    </div>
    {target && (releaseVisible || desktopVisible) && <div className="wb-native-actions" aria-label="原生桌面">
      {desktopVisible && <button type="button" className="wb-link" disabled={!!busy} title={peer.session_id === row.id ? '打开当前原生线程' : '打开此工作流的当前对端'}
        onClick={() => void act('desktop', async () => {
          const result = await openRelayDesktop(target);
          if (result.status === 'unavailable') throw new Error(result.reason ?? '当前对端不支持打开原生桌面');
          return result.status === 'opened' ? '已打开原生桌面' : '请在原生桌面接手会话';
        })}><IconExternal />{peer.session_id === row.id ? '打开原生桌面' : '打开对端桌面'}</button>}
      {releaseVisible && <button type="button" className="wb-link" disabled={!!busy} onClick={() => void act('release', async () => {
        const result = await releaseWish(target);
        return result.release.state === 'released' ? '已交回桌面' : '已解除订阅，可从桌面接手';
      })}><IconReturn />交回桌面</button>}
    </div>}
    <Composer contextKey={row.contextKey} target={target} driver={row.host} initialMode="wish"
      workflowName={workflow} controllerPrepared={!!pending?.prepared} stagedHandoffs={stagedHandoffs}
      formId={composerForm} firstTurnFailure={firstTurnFailure ? { pluginId: controllerPluginId, reason: firstTurnFailure.reason } : undefined}
      disabledReason={disabledReason} onHandoffError={setPrepareError} onSent={() => {
        following.current = true;
        if (!selectedInspection) scrollToEnd();
      }} />
  </>;
}
