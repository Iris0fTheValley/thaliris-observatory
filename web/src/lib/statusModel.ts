import type { Health, OverviewSystemStatus, SessionStatus, Workbench, WorkbenchAttention, WorkbenchBinding } from './api.ts';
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
};
export function interventionStatus(items?: WorkbenchAttention[]): Status {
  if (!items) return { label: copy.unknown, dot: 'unknown' };
  const kinds = [...new Set(items.filter(a => a.type !== 'audit_failed').map(a => a.type))];
  return kinds.length ? { label: kinds.map(kind => attentionLabels[kind]).join(' · '), dot: 'idle' }
    : { label: '当前无待介入阻塞', dot: 'unknown' };
}

export function workbenchIssues(workbench?: Workbench) {
  const attention = workbench?.attention ?? [];
  const failures = new Map<string, WorkbenchAttention>();
  const target = (item: {workspace: string; session: string}) => JSON.stringify([workspaceKey(item.workspace), item.session]);
  for (const item of attention) if (item.type === 'audit_failed') failures.set(target(item), item);
  for (const b of workbench?.bindings ?? []) {
    const audit = b.latestAudit;
    if (audit?.status === 'fresh' && audit.verdict === 'FAIL' && !failures.has(target(b))) {
      failures.set(target(b), { workspace: b.workspace, session: b.session, type: 'audit_failed', threadId: audit.threadId, runId: audit.runId });
    }
  }
  return { failures: [...failures.values()], intervention: attention.filter(a => a.type !== 'audit_failed') };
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
