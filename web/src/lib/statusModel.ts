import { sentinelFaultTripsCircuit } from '../../../shared/api.ts';
import { DEFAULT_SENTINEL_POLICY } from '../../../shared/wish-policy.mjs';
import type { Health, OverviewSystemStatus, SessionStatus, WishLoopPolicy, Workbench, WorkbenchAttention, WorkbenchBinding, WorkbenchCircuitDetail } from './api.ts';
import type { DiagnosticInfo } from './diagnostics.ts';
import { workspaceKey } from './workspaceKey.ts';

export const copy = {
  loading: '正在读取…',
  workbenchLoading: '正在读取工作台状态…',
  serviceLoading: '正在读取服务状态…',
  workbenchError: '工作台状态读取失败',
  serviceError: '服务状态读取失败',
  sessionsError: '会话列表读取失败',
  noRunning: '当前没有正在运行的会话',
  noMatch: '没有匹配的项目或会话',
  noSessions: '暂无可展示的会话记录',
  unknown: '状态未知',
  quotaUnknown: '额度未知',
  portUnknown: '端口未上报',
};

export type Tone = SessionStatus | 'err';
export type Status = { label: string; dot: Tone; note?: string };
export type ConnectionPhase = 'connected' | 'reconnecting' | 'disconnected';
export const connectionStatus: Record<ConnectionPhase, Status> = {
  connected: { label: '实时已连接', dot: 'live' },
  reconnecting: { label: '重连中…', dot: 'idle' },
  disconnected: { label: '实时连接已断开', dot: 'err' },
};

export function serviceStatus(system: OverviewSystemStatus | undefined, health: Health | undefined, failed: boolean, loading: boolean): Status {
  if (system?.backend.ok === false) return { label: '后端离线', dot: 'err' };
  if (system?.sidecar.configured && (system.sidecar.error || system.sidecar.statusCode && !system.sidecar.ok)) {
    return { label: '部分服务异常', dot: 'idle' };
  }
  if (system?.backend.ok || health) return { label: '本地服务在线', dot: 'live' };
  if (failed) return { label: '后端离线', dot: 'err' };
  return { label: loading ? copy.serviceLoading : '服务状态未知', dot: 'unknown' };
}

export const executionLabels: Record<Tone, string> = {
  live: '执行中', idle: '空闲', ended: '已结束', err: '执行异常', unknown: copy.unknown,
};
export const running = (status?: string) => status === 'running' || status === 'starting';
export const activeRun = (status?: string) => running(status) || status === 'waiting_input' || status === 'waiting_approval';
export function executionTone(status?: string): Tone {
  if (running(status) || status === 'live') return 'live';
  if (status === 'failed' || status === 'err') return 'err';
  if (status === 'exited' || status === 'stopped' || status === 'ended') return 'ended';
  if (status === 'idle' || status === 'waiting_input' || status === 'waiting_approval') return 'idle';
  return 'unknown';
}
export const executionStatus = (status?: string): Status => {
  const dot = executionTone(status);
  return { label: executionLabels[dot], dot };
};

export const auditLabels = { PASS: '验收通过', FAIL: '验收未通过 · 待返工' };
export function auditStatus(audit?: WorkbenchBinding['latestAudit']): Status {
  if (!audit?.verdict) return { label: '尚无验收', dot: 'unknown', ...(audit && { note: '时效未知' }) };
  const freshness = audit.status === 'fresh' ? '当前回合' : audit.status === 'stale' ? '历史结果（已过期）' : '时效未知';
  return { label: audit.verdict === 'FAIL' && audit.status !== 'fresh' ? '验收未通过' : auditLabels[audit.verdict],
    dot: audit.status !== 'fresh' ? 'unknown' : audit.verdict === 'PASS' ? 'live' : 'err', note: freshness };
}

export const attentionLabels = {
  circuit_open: '闭环熔断', waiting_approval: '等待批准', waiting_input: '等待输入', audit_failed: auditLabels.FAIL,
  relay_failed: '唤醒投递失败', stalled: '疑似卡死', desktop_trust: '等待桌面信任', authentication: '需要重新认证',
  sentinel_error: '哨兵异常', run_failed: '运行失败',
};

type AttentionType = keyof typeof attentionLabels;
export type DiagnosticAttention = Omit<WorkbenchAttention, 'type'> & DiagnosticInfo & { type: AttentionType };
const attentionSummaries: Record<AttentionType, string> = {
  circuit_open: '自动接续已暂停，闭环触发熔断。',
  waiting_approval: '当前回合需要人工批准才能继续。',
  waiting_input: '当前回合正在等待人工输入。',
  audit_failed: '当前回合的独立验收未通过，等待处理未通过项。',
  relay_failed: '唤醒消息未确认送达，自动接续受阻。',
  stalled: '当前回合长时间未有进展，可能已卡住。',
  desktop_trust: '原生桌面正在等待项目授权。',
  authentication: '后端需要登录或重新认证。',
  sentinel_error: '哨兵本次未能完成评估。',
  run_failed: '后端报告当前运行失败。',
};
const circuitSummaries: Record<string, string> = {
  wake_limit: '唤醒次数已达到上限，自动接续暂停。',
  rework_limit: '独立验收未通过，返工次数已达到上限。',
  multi_turn_compaction: '多个回合发生上下文压缩，自动接续暂停。',
  repeated_compaction: '当前回合反复压缩上下文，自动接续暂停。',
};
const sentinelSummaries: Record<string, string> = {
  http_401: '哨兵评估服务的身份验证失败。',
  http_403: '哨兵评估服务拒绝访问，请核对密钥权限。',
  http_429: '哨兵评估服务限制了请求频率。',
  http_4xx: '哨兵评估服务拒绝了请求。',
  http_5xx: '哨兵评估服务报告了服务器端错误。',
  timeout: '哨兵评估请求超时。',
  connection_failed: '无法连接哨兵评估服务。',
  invalid_json: '哨兵评估服务返回的数据格式无效。',
  incomplete_stop: '哨兵评估服务的响应提前结束，未返回完整判定。',
  packet_too_large: '哨兵评估所需的数据超出大小限制。',
  keyless: '哨兵尚未配置 DeepSeek 密钥。',
  invalid_config: '哨兵评估服务的配置无效。',
  credential_leak: '哨兵检测到评估数据含有凭据，已停止本次评估。',
  unknown: '哨兵评估失败，原因未知。',
};
const relaySummaries: Record<string, string> = {
  sidecar_unreachable: '无法连接中继服务，尚未确认唤醒消息送达。',
  webhook_connection_failed: '无法连接中继服务，尚未确认唤醒消息送达。',
  timeout: '中继请求超时，尚未确认唤醒消息是否送达。',
  agentapi_timeout: '中继请求超时，尚未确认唤醒消息是否送达。',
  native_outcome_unknown: '原生线程尚未确认是否收到唤醒消息。',
  authentication_failed: '中继后端鉴权失败，唤醒消息未送达。',
  target_not_configured: '尚未配置唤醒投递的目标后端。',
};
const reasonSummaries: Partial<Record<AttentionType, Record<string, string>>> = {
  circuit_open: circuitSummaries,
  sentinel_error: sentinelSummaries,
  relay_failed: relaySummaries,
};

export function attentionWhy(type: AttentionType, code?: string | null) {
  const reasons = reasonSummaries[type];
  return (code && reasons && Object.hasOwn(reasons, code) ? reasons[code] : undefined) ?? attentionSummaries[type];
}

export function loopCounter(label: string, count?: number, limit?: number) {
  if (typeof count !== 'number' || !Number.isFinite(count)) return;
  return label + ' ' + count + (typeof limit === 'number' && Number.isFinite(limit) ? ' / ' + limit : ' 次');
}

export function circuitDiagnostic(detail?: WorkbenchCircuitDetail | null, code?: string | null): DiagnosticInfo {
  return detail ? { ...detail, ts: detail.triggered_at, eventId: detail.wake_event_id ?? undefined } : { code: code ?? undefined };
}

export function circuitFacts(detail?: WorkbenchCircuitDetail | null, counts?: { wake?: number; rework?: number }, policy?: WishLoopPolicy) {
  return [
    loopCounter('唤醒', detail?.counters?.wake_count ?? counts?.wake, detail?.limits?.max_wakes),
    loopCounter('返工', detail?.counters?.rework_count ?? counts?.rework, detail?.limits?.max_rework),
    loopCounter('验收失败', detail?.counters?.failed_audits),
    loopCounter('上下文压缩', detail?.counters?.compactions, detail?.limits?.compactions ?? policy?.compaction_limit),
    loopCounter('发生压缩的回合', detail?.counters?.compaction_turns),
  ].filter(Boolean).join(' · ');
}

export function sentinelDiagnostic(sentinel: OverviewSystemStatus['loop']['sentinel']): DiagnosticInfo {
  return { code: sentinel.last_code, detail: sentinel.last_reason, ts: sentinel.last_at };
}

export function shouldAlertSentinel(sentinel?: OverviewSystemStatus['loop']['sentinel'], policy = DEFAULT_SENTINEL_POLICY) {
  return sentinel?.status === 'sentinel_error' && (sentinel.alerting ??
    sentinelFaultTripsCircuit(policy, sentinel.consecutive_errors, sentinel.last_code));
}

export function attentionDiagnostic(item: DiagnosticAttention, binding?: WorkbenchBinding, policy?: WishLoopPolicy) {
  const loop = binding?.loop;
  const circuit = loop?.circuit_detail;
  const data: DiagnosticInfo = item.type === 'circuit_open' && circuit
    ? { ...item, ...circuitDiagnostic(circuit), eventId: circuit.wake_event_id ?? item.eventId } : item;
  return {
    info: data,
    summary: attentionWhy(item.type, data.code ?? data.reason),
    facts: item.type === 'circuit_open' ? circuitFacts(circuit, { wake: loop?.wake_count, rework: loop?.rework_count }, policy)
      : item.type === 'sentinel_error' && loop?.sentinel ? loopCounter('连续异常', loop.sentinel.consecutive_errors) : undefined,
  };
}

export function bindingAlerts(binding: WorkbenchBinding, observed: readonly DiagnosticAttention[], policy?: WishLoopPolicy): DiagnosticAttention[] {
  const alerts = [...observed];
  const { workspace, session, threadId, runId, loop } = binding;
  const scope = { workspace, session, threadId, runId };
  if (loop?.circuit_open && !alerts.some(a => a.type === 'circuit_open')) {
    alerts.push({ ...scope, ...circuitDiagnostic(loop.circuit_detail, loop.circuit_open), type: 'circuit_open' });
  }
  if (loop?.sentinel && shouldAlertSentinel(loop.sentinel, policy) && !alerts.some(a => a.type === 'sentinel_error')) {
    alerts.push({ ...scope, ...sentinelDiagnostic(loop.sentinel), type: 'sentinel_error' });
  }
  if (binding.status === 'failed' && !alerts.some(a => a.type === 'run_failed')) {
    alerts.push({ ...scope, detail: binding.runError, ts: binding.runErrorAt, type: 'run_failed' });
  }
  return alerts;
}
export function interventionStatus(items?: readonly DiagnosticAttention[]): Status {
  if (!items) return { label: copy.unknown, dot: 'unknown' };
  const kinds = [...new Set(items.filter(a => a.type !== 'audit_failed').map(a => a.type))];
  return kinds.length ? { label: kinds.map(kind => attentionLabels[kind]).join(' · '), dot: 'idle' }
    : { label: '当前无待介入阻塞', dot: 'unknown' };
}

export function workbenchIssues(workbench?: Workbench) {
  const attention = workbench?.attention ?? [];
  const failures = new Map<string, WorkbenchAttention>();
  const target = (item: {workspace: string; session: string}) => JSON.stringify([workspaceKey(item.workspace ?? ''), item.session]);
  for (const item of attention) if (item.type === 'audit_failed') failures.set(target(item), item);
  for (const b of workbench?.bindings ?? []) {
    const audit = b.latestAudit;
    if (audit?.status === 'fresh' && audit.verdict === 'FAIL' && !failures.has(target(b))) {
      failures.set(target(b), { workspace: b.workspace, session: b.session, type: 'audit_failed', threadId: audit.threadId, runId: audit.runId });
    }
  }
  return { failures: [...failures.values()], intervention: attention.filter(a => a.type !== 'audit_failed') };
}

export function workbenchDiagnosticIssues(workbench?: Workbench) {
  const issues = workbenchIssues(workbench);
  const intervention: DiagnosticAttention[] = [...issues.intervention];
  for (const binding of workbench?.bindings ?? []) {
    const existing = intervention.filter(a => binding.threadId && a.threadId === binding.threadId ||
      a.session === binding.session && workspaceKey(a.workspace ?? '') === workspaceKey(binding.workspace ?? ''));
    intervention.push(...bindingAlerts(binding, existing, workbench?.loopPolicy).slice(existing.length));
  }
  return { ...issues, intervention };
}

export function issueSummary(workbench?: Workbench): string {
  const { failures, intervention } = workbenchIssues(workbench);
  return [
    failures.length && `${failures.length} 项验收未通过待返工`,
    intervention.length && `${intervention.length} 项待介入`,
  ].filter(Boolean).join(' · ');
}

export function handoffStatus(b?: WorkbenchBinding): Status {
  if (b?.pendingSession) return b.pendingSession.status === 'unknown' || b.pendingSession.status === 'failed'
    ? { label: '换代状态未知', dot: 'unknown' } : { label: '新线程建立中', dot: 'idle' };
  if (b?.pendingNewSession) return { label: b.pendingNewSession.automaticHandoff ? '新线程建立中' : b.threadId
    ? '待换代（下条消息开启新线程）' : '待建立（首条消息开启新线程）', dot: 'idle' };
  if (b?.handoff?.scheduled) return { label: '待换代（已安排自动接续）', dot: 'idle' };
  if (b?.threadId && (b.handoff?.priorArchiveId || b.retiredThreads?.some(t => t.retirementKind === 'new-session'))) {
    return { label: '已换代接续', dot: 'live' };
  }
  if (b?.binding_ready && b.threadId && b.handoff !== undefined) return { label: '当前线程稳定', dot: 'unknown' };
  return { label: '换代状态未知', dot: 'unknown' };
}
