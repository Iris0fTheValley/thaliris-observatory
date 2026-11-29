import type { Harness, SessionRow, Workbench, WorkbenchAttention, WorkbenchBinding } from '../lib/api.ts';
import { readableTitle, sessionName } from '../lib/format.ts';
import { executionTone, workbenchIssues } from '../lib/statusModel.ts';
import type { Tone } from '../lib/statusModel.ts';
import { workspaceKey } from '../lib/workspaceKey.ts';

export type Host = Harness;
export type RailMode = 'prioritized' | 'all' | 'bound';

export interface FocusRow {
  key: string;
  contextKey: string;
  host: Host;
  id: string;
  title: string;
  workspace: string;
  status: Tone;
  updated?: string;
  native?: SessionRow;
  binding?: WorkbenchBinding;
  controller?: boolean;
  activePeer?: boolean;
  historical?: boolean;
  alerts: WorkbenchAttention[];
  runId?: string | null;
}

const nativeKey = (host: Host, id: string) => `native:${host}:${id}`;
export const workKey = (item: { workspace: string; session: string }) => `work:${workspaceKey(item.workspace)}:${item.session}`;

export function collectRows(native: SessionRow[], wb?: Workbench): FocusRow[] {
  const rows = new Map<string, FocusRow>();
  const indexed = new Map(native.map(s => [nativeKey(s.harness, s.id), s]));
  for (const s of native) {
    const key = nativeKey(s.harness, s.id);
    rows.set(key, { key, contextKey: key, host: s.harness, id: s.id, workspace: s.project, title: sessionName(s),
      updated: s.lastActivityAt, status: s.status, native: s, alerts: [] });
  }

  const bindings = new Map<string, WorkbenchBinding>();
  const { failures, intervention } = workbenchIssues(wb);
  const attention = [...failures, ...intervention];
  function boundRow(b: WorkbenchBinding, host: Host, id: string, kind: 'controller' | 'peer' | 'history', timestamp?: string) {
    const contextKey = workKey(b);
    const indexKey = nativeKey(host, id);
    const s = indexed.get(indexKey);
    const controller = kind === 'controller';
    const key = controller ? contextKey : `${kind}:${contextKey}:${host}:${id}`;
    rows.delete(indexKey);
    const alerts = attention.filter(a => workKey(a) === contextKey && (controller || a.threadId === id));
    const updated = [s?.lastActivityAt, timestamp].filter((t): t is string => !!t).sort().at(-1);
    const status = controller ? executionTone(b.status) : s?.status ?? (kind === 'history' ? 'ended' : 'unknown');
    const title = controller ? readableTitle(s?.title, b.session || id.slice(0, 8))
      : s ? sessionName(s) : id.slice(0, 8);
    rows.set(key, { key, contextKey, host, id, workspace: b.workspace, title,
      updated, native: s, binding: b, controller, activePeer: kind === 'peer', historical: kind === 'history',
      status, alerts, runId: controller ? b.runId : undefined });
  }

  for (const b of wb?.bindings ?? []) {
    const contextKey = workKey(b);
    bindings.set(contextKey, b);
    const peer = b.active_wish_peer;
    boundRow(b, 'codex', b.threadId, 'controller', b.recentMessages.at(-1)?.ts ?? b.last_dispatcher?.dispatched_at);
    for (const t of b.retiredThreads ?? []) boundRow(b, 'codex', t.threadId, 'history', t.retiredAt);
    if (peer && (peer.kind === 'claude-code' || peer.kind === 'codex-desktop') && peer.session_id !== b.threadId) {
      boundRow(b, peer.kind === 'claude-code' ? 'claude' : 'codex', peer.session_id, 'peer', peer.updated_at);
    }
  }
  for (const s of wb?.antigravitySessions ?? []) {
    const binding = bindings.get(workKey(s));
    if (binding) boundRow(binding, 'antigravity', s.session_id, s.active ? 'peer' : 'history', s.updated_at);
    else {
      const key = nativeKey('antigravity', s.session_id);
      if (!rows.has(key)) rows.set(key, { key, contextKey: key, host: 'antigravity', id: s.session_id, workspace: s.workspace,
        title: s.session_id.slice(0, 8), updated: s.updated_at, status: 'unknown', alerts: [] });
    }
  }
  for (const a of attention) {
    const contextKey = workKey(a);
    if (bindings.has(contextKey)) continue;
    const id = a.threadId ?? '';
    const key = id ? nativeKey('codex', id) : contextKey;
    const previous = rows.get(key);
    if (previous) { previous.alerts.push(a); continue; }
    rows.set(key, { key, contextKey: key, host: 'codex', id, title: a.session, workspace: a.workspace,
      status: 'unknown', alerts: [a], runId: a.runId });
  }
  return [...rows.values()].sort((a, b) => Number(!!b.controller) - Number(!!a.controller)
    || Number(!!b.activePeer) - Number(!!a.activePeer) || Number(!!a.historical) - Number(!!b.historical)
    || Number(b.status === 'live') - Number(a.status === 'live') || Number(!!b.alerts.length) - Number(!!a.alerts.length)
    || Number(!!a.native?.parentId) - Number(!!b.native?.parentId) || (b.updated ?? '').localeCompare(a.updated ?? ''));
}

export const isTemporary = (key: string) => /(?:^|\/)(?:wish-e2e-[^/]*|test-[^/]*|temp|tmp)(?:\/|$)/i.test(key);
const recentDays = 7 * 24 * 60 * 60 * 1000;
export function projectGroups(rows: FocusRow[], filter: string, mode: RailMode, now: number) {
  const query = filter.trim().toLowerCase();
  const grouped = new Map<string, { key: string; items: FocusRow[]; rank: number }>();
  for (const row of rows) {
    const key = workspaceKey(row.workspace);
    const group = grouped.get(key) ?? { key, items: [], rank: 0 };
    grouped.set(key, group);
    const recent = row.updated && Date.parse(row.updated) >= now - recentDays;
    group.rank = Math.max(group.rank, row.controller || row.activePeer ? 4 : row.status === 'live' ? 3 : row.alerts.length ? 2 : recent ? 1 : 0);
    if (mode === 'bound' && !query && !row.binding) continue;
    if (query && ![row.title, row.native?.title, row.workspace, row.id, row.host, row.binding?.session].some(
      value => value?.toLowerCase().includes(query))) continue;
    group.items.push(row);
  }
  const visible = [...grouped.values()].filter(group => group.items.length).sort((a, b) => b.rank - a.rank);
  return {
    primary: visible.filter(group => group.rank && !isTemporary(group.key)),
    history: visible.filter(group => !group.rank || isTemporary(group.key)),
  };
}
