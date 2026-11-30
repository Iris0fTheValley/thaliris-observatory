import type { Harness, Overview, OverviewSystemStatus, QuotaWindow, Workbench } from '../lib/api.ts';
import type { DiagnosticInfo } from '../lib/diagnostics.ts';
import { ago, baseName, pct } from '../lib/format.ts';
import { activeRun, attentionDiagnostic, attentionWhy, auditStatus, circuitDiagnostic, circuitFacts, copy, loopCounter,
  running, sentinelDiagnostic, shouldAlertSentinel, workbenchDiagnosticIssues } from '../lib/statusModel.ts';
import type { DiagnosticAttention, Status } from '../lib/statusModel.ts';
import { workspaceKey } from '../lib/workspaceKey.ts';

type Loop = OverviewSystemStatus['loop'];
export type OverviewAlert = DiagnosticAttention;
type MetricStatus = Status & { diagnosis?: { info: DiagnosticInfo; summary?: string; facts?: string } };
const sameBinding = (a: { workspace: string; session: string }, b: { workspace: string; session: string }) =>
  a.session === b.session && workspaceKey(a.workspace) === workspaceKey(b.workspace);

export const harnesses = ['codex', 'antigravity', 'claude'] as const;
export const names: Record<Harness, string> = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' };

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
    counts[r.harness]++;
    const source = r.id.startsWith('native-') ? 'Native' : 'Headless';
    sessions.set(key, { id: r.sessionId ?? r.id, harness: r.harness, project: r.cwd, model: r.model, title: r.prompt,
      ...(!indexed.has(key) && { runId: r.id }), at: r.startedAt, source: `${source} ${r.status === 'starting' ? '启动中' : '运行中'}` });
  }
  return { counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    rows: [...sessions.values()].sort((a, b) => b.at.localeCompare(a.at)) };
}

export function overviewAlerts(workbench: Workbench | undefined, loop: Loop | undefined): OverviewAlert[] {
  const { failures, intervention } = workbenchDiagnosticIssues(workbench);
  const alerts: OverviewAlert[] = [...failures, ...intervention];
  for (const row of loop?.bindings ?? []) {
    const observed = (type: OverviewAlert['type']) => alerts.some(a => a.type === type && sameBinding(a, row));
    const scope = { workspace: row.workspace, session: row.session, threadId: null, runId: row.runId ?? null };
    if (row.circuitOpen && !observed('circuit_open')) {
      alerts.push({ ...scope, ...circuitDiagnostic(row.circuitDetail, row.circuitReason), type: 'circuit_open' });
    }
    if (row.relayFailed && !observed('relay_failed')) {
      alerts.push({ ...scope, type: 'relay_failed', eventId: row.relayEventId, code: row.relayError, detail: row.relayErrorDetail, ts: row.relayErrorAt });
    }
    if (row.status === 'failed' && !observed('run_failed')) {
      alerts.push({ ...scope, type: 'run_failed', detail: row.runError, ts: row.runErrorAt });
    }
  }
  const sentinel = loop?.sentinel;
  if (sentinel && shouldAlertSentinel(sentinel, loop?.policy) && !alerts.some(a => a.type === 'sentinel_error')) {
    alerts.push({ type: 'sentinel_error', workspace: '', session: '', threadId: null, runId: null,
      ...sentinelDiagnostic(sentinel) });
  }
  return alerts;
}

export function overviewAlertDiagnostic(alert: OverviewAlert, workbench?: Workbench, loop?: Loop) {
  const binding = workbench?.bindings.find(row => sameBinding(alert, row));
  const diagnosis = attentionDiagnostic(alert, binding, workbench?.loopPolicy ?? loop?.policy);
  if (alert.type === 'circuit_open' && !binding?.loop?.circuit_detail) {
    const row = loop?.bindings?.find(row => row.circuitOpen && sameBinding(alert, row));
    if (row) return {
      info: { ...diagnosis.info, ...circuitDiagnostic(row.circuitDetail, row.circuitReason ?? diagnosis.info.code) },
      summary: attentionWhy('circuit_open', row.circuitDetail?.code ?? row.circuitReason ?? diagnosis.info.code),
      facts: circuitFacts(row.circuitDetail, { wake: row.wakeCount, rework: row.reworkCount }, loop?.policy ?? workbench?.loopPolicy),
    };
  }
  if (alert.type === 'sentinel_error' && !alert.workspace && loop?.sentinel) {
    return { ...diagnosis, facts: loopCounter('连续异常', loop.sentinel.consecutive_errors) };
  }
  return diagnosis;
}

export function sentinelStatus(s: Loop['sentinel'] | undefined, now: number): MetricStatus {
  switch (s?.status) {
    case 'healthy': return { label: '正常', dot: 'live', note: [s.last_action && `最近判定：${s.last_action}`, s.last_at && ago(s.last_at, now)].filter(Boolean).join(' · ') };
    case 'idle': return { label: '待命', dot: 'ended', note: '尚无本轮哨兵评估' };
    case 'sentinel_error': return { label: '哨兵异常', dot: 'err', diagnosis: {
      info: sentinelDiagnostic(s), summary: attentionWhy('sentinel_error', s.last_code),
      facts: loopCounter('连续异常', s.consecutive_errors),
    } };
    case 'keyless': return { label: '未配置密钥', dot: 'idle', note: '请前往配置中心填写 DeepSeek Key' };
    default: return { label: copy.unknown, dot: 'unknown' };
  }
}

export function loopStatus(loop: Loop | undefined, workbench: Workbench | undefined): MetricStatus {
  const enabled = loop?.enabled ?? workbench?.bindings[0]?.loop?.enabled;
  if (enabled === undefined) return { label: copy.unknown, dot: 'unknown' };
  if (!enabled) return { label: '循环已关闭', dot: 'ended' };
  const circuit = overviewAlerts(workbench, loop).find(a => a.type === 'circuit_open');
  if (loop?.circuitOpenCount || circuit) return {
    label: '熔断暂停', dot: 'err',
    note: loop?.circuitOpenCount && loop.circuitOpenCount > 1 ? `${loop.circuitOpenCount} 个绑定熔断` : undefined,
    diagnosis: circuit ? overviewAlertDiagnostic(circuit, workbench, loop) : {
      info: {}, summary: '闭环已暂停，尚无对应的熔断详情。',
    },
  };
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
  done: '已完成', completed: '已完成', rework: '待返工',
};
export function taskStage(overview: Overview | undefined, workbench: Workbench | undefined) {
  const loop = overview?.system?.loop;
  const tasks = overview?.thaliris.filter(t => t.status === 'ACTIVE') ?? [];
  const live = overview?.live.filter(s => s.status === 'live') ?? [];
  const byBinding = (b: { workspace: string; session: string }) => loop?.bindings.find(row =>
    row.session === b.session && workspaceKey(row.workspace) === workspaceKey(b.workspace));
  const binding = workbench?.bindings.find(b => activeRun(b.status))
    ?? workbench?.bindings.find(b => live.some(s => s.harness === 'codex' && s.id === b.threadId))
    ?? workbench?.bindings.find(b => tasks.some(t => t.controllerSessionId === b.threadId))
    ?? workbench?.bindings.find(b => b.latestAudit?.status === 'fresh' && b.latestAudit.verdict === 'PASS' && b.release?.state === 'unsubscribed');
  const row = binding ? byBinding(binding) : loop?.bindings.find(b => activeRun(b.status));
  const task = binding ? tasks.find(t => t.controllerSessionId === binding.threadId)
    : !row ? tasks.find(t => (t.activity?.liveSessions ?? 0) > 0 || live.some(s => s.thalirisTaskId === t.id)) : undefined;
  const ws = binding?.workspace ?? row?.workspace ?? task?.workspace;
  if (!binding && !row && !task) return { label: overview && workbench ? '无进行中任务' : copy.unknown };

  const latestAudit = binding?.latestAudit;
  const audit = auditStatus(latestAudit);
  const status = binding?.status ?? row?.status;
  const stage = row?.taskStage || task?.milestone;
  const normStage = stage?.toLowerCase().replaceAll('-', '_');
  const mapped = normStage && stageLabels[normStage];
  const settledAudit = !activeRun(status) && latestAudit?.status === 'fresh' ? latestAudit.verdict : undefined;
  const label = settledAudit === 'FAIL' ? stageLabels.rework : mapped || stage
    || (status === 'waiting_input' || status === 'waiting_approval' ? stageLabels[status]
      : settledAudit === 'PASS' ? stageLabels.approved_pending_resume : stageLabels.executing);
  return { label, note: [ws && baseName(ws), binding && [audit.label, audit.note].filter(Boolean).join(' · ')].filter(Boolean).join(' · '),
    href: task ? '/thaliris/' + encodeURIComponent(task.id) : undefined };
}

export function nativeQuota(windows: QuotaWindow[], harness: Harness, now: number) {
  const current = windows.filter(w => w.harness === harness && !w.stale && w.usedPercent.provenance === 'native'
    && w.usedPercent.value != null && Number.isFinite(w.usedPercent.value) && (!w.resetsAt || Date.parse(w.resetsAt) > now));
  const w = current.sort((a, b) => (b.observedAt ?? '').localeCompare(a.observedAt ?? '') || a.windowMinutes - b.windowMinutes)[0];
  return w ? `${w.label} ${pct(w.usedPercent.value)}` : copy.quotaUnknown;
}
