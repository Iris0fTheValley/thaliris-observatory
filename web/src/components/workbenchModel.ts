import type { Harness, SessionRow, SessionStatus, Workbench, WorkbenchAttention, WorkbenchBinding } from '../lib/api.ts';
import { sessionName } from '../lib/format.ts';

export type Host = Harness | 'antigravity';
export type DisplayStatus = SessionStatus | 'err';
export const statusLabels: Record<DisplayStatus, string> = { live: '运行中', idle: '空闲', ended: '已结束', unknown: '未知', err: '异常' };
export const attentionLabels = {
  circuit_open: '闭环熔断', waiting_approval: '等待批准', waiting_input: '等待输入', audit_failed: '审计未通过',
  relay_failed: '唤醒投递失败', stalled: '疑似卡死', desktop_trust: '等待桌面信任', authentication: '需要重新认证',
};
export const activeRun = (status?: string) => ['running', 'starting', 'waiting_input', 'waiting_approval'].includes(status ?? '');
export const workspaceKey = (value: string) => {
  const normal = value.replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[a-z]:|^\/\//i.test(normal) ? normal.toLowerCase() : normal;
};

export interface FocusRow {
  key: string;
  host: Host;
  id: string;
  title: string;
  workspace: string;
  status: DisplayStatus;
  updated?: string;
  native?: SessionRow;
  binding?: WorkbenchBinding;
  controller?: boolean;
  activePeer?: boolean;
  alerts: WorkbenchAttention[];
  runId?: string | null;
}

function runState(raw?: string): DisplayStatus {
  if (raw === 'starting' || raw === 'running') return 'live';
  if (raw === 'failed' || raw === 'waiting_approval' || raw === 'waiting_input') return 'err';
  if (raw === 'exited' || raw === 'stopped') return 'ended';
  return raw === 'idle' ? 'idle' : 'unknown';
}

export function collectRows(native: SessionRow[], wb?: Workbench): FocusRow[] {
  const rows = new Map<string, FocusRow>();
  const indexed = new Map(native.map(s => [`${s.harness}:${s.id}`, s]));
  for (const s of native) {
    const key = `${s.harness}:${s.id}`;
    rows.set(key, { key, host: s.harness, id: s.id, workspace: s.project, title: sessionName(s), updated: s.lastActivityAt, status: s.status, native: s, alerts: [] });
  }
  const bindings = new Map<string, WorkbenchBinding>();
  const targetKey = (t: {workspace: string; session: string}) => JSON.stringify([workspaceKey(t.workspace), t.session]);
  function boundRow(b: WorkbenchBinding, host: Host, id: string, controller: boolean, timestamp?: string, activePeer = false) {
    const indexKey = host + ':' + id;
    const s = indexed.get(indexKey);
    // A session may be a peer for more than one Wish binding. Its actions must keep that binding's address.
    const key = JSON.stringify([targetKey(b), host, id]);
    rows.delete(indexKey);
    const alerts = (wb?.attention ?? []).filter(a => targetKey(a) === targetKey(b) && (a.threadId === id || (controller && !a.threadId)));
    const updated = [s?.lastActivityAt, timestamp].filter((t): t is string => !!t).sort().at(-1);
    const status = controller ? runState(b.status) : s?.status ?? 'unknown';
    rows.set(key, { key, host, id, workspace: b.workspace, title: s ? sessionName(s) : controller ? b.session : id, updated,
      native: s, binding: b, controller, activePeer, status: alerts.length ? 'err' : status, alerts, runId: controller ? b.runId : undefined });
  }
  for (const b of wb?.bindings ?? []) {
    bindings.set(targetKey(b), b);
    const peer = b.active_wish_peer;
    boundRow(b, 'codex', b.threadId, true, b.recentMessages.at(-1)?.ts ?? b.last_dispatcher?.dispatched_at, peer?.session_id === b.threadId && peer.kind === 'codex-desktop');
    if (peer && peer.kind !== 'dsh' && peer.kind !== 'antigravity') {
      const host = peer.kind === 'claude-code' ? 'claude' : 'codex';
      if (host !== 'codex' || peer.session_id !== b.threadId) boundRow(b, host, peer.session_id, false, peer.updated_at, true);
    }
  }
  for (const s of wb?.antigravitySessions ?? []) {
    const binding = bindings.get(targetKey(s));
    if (binding) boundRow(binding, 'antigravity', s.session_id, false, s.updated_at, s.active);
    else {
      const key = JSON.stringify([targetKey(s), 'antigravity', s.session_id]);
      rows.set(key, { key, host: 'antigravity', id: s.session_id, workspace: s.workspace, title: s.session_id, updated: s.updated_at, status: 'unknown', alerts: [] });
    }
  }
  // Registration failures have no thread yet. Audits and pending replacements can identify other threads.
  for (const a of wb?.attention ?? []) {
    if ([...rows.values()].some(r => r.alerts.includes(a))) continue;
    const id = a.threadId ?? '';
    const key = JSON.stringify(['attention', targetKey(a), id]);
    const previous = rows.get(key);
    if (previous) { previous.alerts.push(a); continue; }
    const s = indexed.get('codex:' + id);
    if (s) rows.delete('codex:' + id);
    rows.set(key, { key, host: 'codex', id, title: s ? sessionName(s) : a.session, workspace: a.workspace, native: s, status: 'err', updated: s?.lastActivityAt,
      alerts: [a], runId: a.runId });
  }
  return [...rows.values()].sort((a, b) => Number(!!b.binding) - Number(!!a.binding) || Number(b.controller ?? false) - Number(a.controller ?? false)
    || Number(b.status === 'live') - Number(a.status === 'live') || (b.updated ?? '').localeCompare(a.updated ?? ''));
}
