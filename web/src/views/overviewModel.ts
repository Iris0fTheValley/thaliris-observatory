import type { Harness, Overview, OverviewSystemStatus, QuotaWindow, Workbench, WorkbenchAttention } from '../lib/api.ts';
import { ago, baseName, pct } from '../lib/format.ts';
import { workspaceKey } from '../components/workbenchModel.ts';

type Loop = OverviewSystemStatus['loop'];
export type OverviewAlert = Omit<WorkbenchAttention, 'type'> & { type: WorkbenchAttention['type'] | 'sentinel_error' };
export type Status = { label: string; dot: 'live' | 'idle' | 'ended' | 'err' | 'unknown'; note?: string };

export const harnesses = ['codex', 'antigravity', 'claude'] as const;
export const names: Record<Harness, string> = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' };
const running = (status?: string) => status === 'running' || status === 'starting';

export function liveRows(overview: Overview | undefined) {
  const sessions = new Map<string, { id: string; harness: Harness; title?: string; project: string; model?: string;
    runId?: string; at: string; source: string }>();
  const indexed = new Set([...(overview?.recent ?? []), ...(overview?.live ?? [])].map(s => `${s.harness}:${s.id}`));
  const counts: Record<Harness, number> = { codex: 0, antigravity: 0, claude: 0 };
  for (const s of overview?.live ?? []) {
    const key = `${s.harness}:${s.id}`;
    if (s.status !== 'live' || sessions.has(key)) continue;
    counts[s.harness]++;
    sessions.set(key, { ...s, at: s.lastActivityAt, source: s.statusSource ?? '状态来源未知' });
  }
  for (const r of overview?.runs ?? []) {
    if (!running(r.status)) continue;
    const key = r.sessionId ? `${r.harness}:${r.sessionId}` : `run:${r.id}`;
    if (sessions.has(key)) continue;
    const source = r.id.startsWith('native-') ? 'Native' : 'Headless';
    sessions.set(key, { id: r.sessionId ?? r.id, harness: r.harness, project: r.cwd, model: r.model,
      ...(!indexed.has(key) && { runId: r.id }), at: r.startedAt, source: `${source} ${r.status === 'starting' ? '启动中' : '运行中'}` });
  }
  return { counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    rows: [...sessions.values()].sort((a, b) => b.at.localeCompare(a.at)) };
}

export function overviewAlerts(workbench: Workbench | undefined, loop: Loop | undefined): OverviewAlert[] {
  const alerts: OverviewAlert[] = (workbench?.attention ?? []).filter(a =>
    ['relay_failed', 'circuit_open', 'waiting_input', 'waiting_approval', 'sentinel_error'].includes(a.type));
  for (const b of workbench?.bindings ?? []) {
    if (b.loop.sentinel?.status !== 'sentinel_error' ||
        alerts.some(a => a.type === 'sentinel_error' && a.threadId === b.threadId)) continue;
    alerts.push({ type: 'sentinel_error', workspace: b.workspace, session: b.session, threadId: b.threadId,
      runId: b.runId, reason: b.loop.sentinel.last_code });
  }
  if (loop?.sentinel.status === 'sentinel_error' && !alerts.some(a => a.type === 'sentinel_error')) {
    alerts.push({ type: 'sentinel_error', workspace: '', session: '', threadId: null, runId: null,
      reason: loop.sentinel.last_code });
  }
  return alerts;
}

export function sentinelStatus(s: Loop['sentinel'] | undefined, now: number): Status {
  switch (s?.status) {
    case 'healthy': return { label: '正常', dot: 'live', note: [s.last_action && `最近判定：${s.last_action}`, s.last_at && ago(s.last_at, now)].filter(Boolean).join(' · ') };
    case 'idle': return { label: '待命', dot: 'ended', note: '尚无本轮哨兵评估' };
    case 'sentinel_error': return { label: '哨兵异常', dot: 'err', note: `错误码：${s.last_code ?? '未知'} · 连续 ${s.consecutive_errors} 次` };
    case 'keyless': return { label: '未配置密钥', dot: 'idle', note: '请前往配置中心填写 DeepSeek Key' };
    default: return { label: '未知', dot: 'unknown' };
  }
}

export function loopStatus(loop: Loop | undefined, workbench: Workbench | undefined): Status {
  const enabled = loop?.enabled ?? workbench?.bindings[0]?.loop.enabled;
  if (enabled === undefined) return { label: '未知', dot: 'unknown' };
  if (!enabled) return { label: '循环已关闭', dot: 'ended' };
  const circuit = workbench?.bindings.find(b => b.loop.circuit_open)?.loop.circuit_open;
  const attention = workbench?.attention.find(a => a.type === 'circuit_open');
  if (loop?.circuitOpenCount || circuit || attention) return { label: '熔断暂停', dot: 'err', note: circuit || attention?.reason || '熔断原因未知' };
  const runningTurns = loop?.runningTurns ?? workbench?.bindings.filter(b => running(b.status)).length;
  if (runningTurns) {
    const counters = workbench && (workbench.bindings.length >= (loop?.activeBindings ?? 0))
      ? workbench.bindings.map(b => ({ reworkCount: b.loop.rework_count, wakeCount: b.loop.wake_count }))
      : loop && loop.bindings.length >= loop.activeBindings ? loop.bindings : undefined;
    const total = (key: 'reworkCount' | 'wakeCount') => counters?.reduce((sum, b) => sum + b[key], 0) ?? '未知';
    return { label: '自动循环运行中', dot: 'live', note: `返工 ${total('reworkCount')} · 唤醒 ${total('wakeCount')}` };
  }
  return { label: '自动循环就绪', dot: 'live', note: `活跃绑定 ${loop?.activeBindings ?? workbench?.bindings.length ?? '未知'} 个` };
}

const stageLabels: Record<string, string> = {
  active: '执行中', running: '执行中', starting: '执行中', executing: '执行中',
  readonly_review: '只读审查中', read_only_review: '只读审查中',
  approved_pending_resume: '已过审待续接', waiting_input: '等待输入', waiting_approval: '等待批准',
};
export function taskStage(overview: Overview | undefined, workbench: Workbench | undefined) {
  const loop = overview?.system?.loop;
  const tasks = overview?.thaliris.filter(t => t.status === 'ACTIVE') ?? [];
  const live = overview?.live.filter(s => s.status === 'live') ?? [];
  const active = (status?: string) => running(status) || status === 'waiting_input' || status === 'waiting_approval';
  const byBinding = (b: { workspace: string; session: string }) => loop?.bindings.find(row =>
    row.session === b.session && workspaceKey(row.workspace) === workspaceKey(b.workspace));
  const binding = workbench?.bindings.find(b => active(b.status))
    ?? workbench?.bindings.find(b => live.some(s => s.harness === 'codex' && s.id === b.threadId))
    ?? workbench?.bindings.find(b => tasks.some(t => t.controllerSessionId === b.threadId))
    ?? workbench?.bindings.find(b => b.latestAudit?.status === 'fresh' && b.latestAudit.verdict === 'PASS' && b.release?.state === 'unsubscribed');
  const row = binding ? byBinding(binding) : loop?.bindings.find(b => active(b.status));
  const task = binding ? tasks.find(t => t.controllerSessionId === binding.threadId)
    : !row ? tasks.find(t => (t.activity?.liveSessions ?? 0) > 0 || live.some(s => s.thalirisTaskId === t.id)) : undefined;
  const ws = binding?.workspace ?? row?.workspace ?? task?.workspace;
  if (!binding && !row && !task) return { label: overview && workbench ? '无进行中任务' : '未知' };

  const verdict = row?.lastAuditVerdict ?? binding?.latestAudit?.verdict;
  const status = binding?.status ?? row?.status;
  const stage = row?.taskStage || task?.milestone;
  const normStage = stage?.toLowerCase().replaceAll('-', '_');
  const mapped = normStage && stageLabels[normStage];
  const label = mapped || stage || (status === 'waiting_input' || status === 'waiting_approval' ? stageLabels[status]
    : !active(status) && binding?.latestAudit?.status === 'fresh' && verdict === 'PASS' ? '已过审待续接' : '执行中');
  return { label, note: [ws && baseName(ws), verdict ? `审查 ${verdict}` : '待审查'].filter(Boolean).join(' · ') };
}

export function nativeQuota(windows: QuotaWindow[], harness: Harness, now: number) {
  const current = windows.filter(w => w.harness === harness && !w.stale && w.usedPercent.provenance === 'native'
    && w.usedPercent.value != null && Number.isFinite(w.usedPercent.value) && (!w.resetsAt || Date.parse(w.resetsAt) > now));
  const w = current.sort((a, b) => (b.observedAt ?? '').localeCompare(a.observedAt ?? '') || a.windowMinutes - b.windowMinutes)[0];
  return w ? `${w.label} ${pct(w.usedPercent.value)}` : '额度未知';
}

