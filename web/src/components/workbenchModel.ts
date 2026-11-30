import type { Harness, SessionRow, Workbench, WorkbenchAttention, WorkbenchBinding } from '../lib/api.ts';
import { readableTitle, sessionName } from '../lib/format.ts';
import { executionTone, workbenchIssues } from '../lib/statusModel.ts';
import type { Tone } from '../lib/statusModel.ts';
import { workspaceKey } from '../lib/workspaceKey.ts';

export type Host = Harness;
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
  workflow?: string;
  binding?: WorkbenchBinding;
  controller?: boolean;
  activePeer?: boolean;
  historical?: boolean;
  alerts: WorkbenchAttention[];
  runId?: string | null;
}

const nativeKey = (host: Host, id: string) => `native:${host}:${id}`;
export const workKey = (item: { workspace: string; session: string }) => `work:${workspaceKey(item.workspace)}:${item.session}`;
export const isWorkflow = (row: FocusRow) => row.workflow !== undefined;

export function preparedWorkflow(workspace: string, session: string): FocusRow {
  const key = workKey({ workspace, session });
  return { key, contextKey: key, host: 'codex', id: '', workspace, workflow: session, title: session,
    controller: true, status: 'idle', alerts: [] };
}

export function collectRows(index: SessionRow[], wb?: Workbench): FocusRow[] {
  const native = new Map<string, FocusRow>();
  const workflows = new Map<string, FocusRow>();
  const owners = new Map<string, FocusRow>();
  const retired = new Set((wb?.retiredThreadIds ?? []).map(id => nativeKey('codex', id)));
  for (const s of index) {
    const key = nativeKey(s.harness, s.id);
    native.set(key, { key, contextKey: key, host: s.harness, id: s.id, workspace: s.project, title: sessionName(s),
      updated: s.lastActivityAt, status: s.status, native: s, alerts: [] });
  }

  for (const b of wb?.bindings ?? []) {
    const base = preparedWorkflow(b.workspace, b.session);
    const key = nativeKey('codex', b.threadId);
    const s = b.threadId ? native.get(key)?.native : undefined;
    const updated = [s?.lastActivityAt, b.recentMessages.at(-1)?.ts, b.last_dispatcher?.dispatched_at]
      .filter((ts): ts is string => !!ts).sort().at(-1);
    const row = { ...base, binding: b, id: b.threadId, runId: b.runId, native: s, updated, status: executionTone(b.status),
      title: readableTitle(s?.title, b.session || b.threadId.slice(0, 8)) };
    workflows.set(row.key, row);
    if (row.id) {
      owners.set(key, row);
      native.delete(key);
    }
  }

  function observe(workflow: FocusRow | undefined, host: Host, id: string, workspace: string, kind: 'peer' | 'history' | 'pending', updated?: string) {
    const key = nativeKey(host, id);
    if (!id || retired.has(key) || owners.get(key)?.id === id) return;
    const previous = native.get(key);
    if (previous?.activePeer && kind === 'history') return;
    if (workflow) owners.set(key, workflow);
    native.set(key, {
      key, contextKey: workflow?.key ?? key, host, id, workspace, title: previous?.title ?? id.slice(0, 8),
      updated: [previous?.updated, updated].filter((ts): ts is string => !!ts).sort().at(-1),
      native: previous?.native, status: kind === 'history' ? 'ended' : previous?.status ?? 'unknown',
      activePeer: kind === 'peer', historical: kind === 'history', alerts: [],
    });
  }

  for (const workflow of workflows.values()) {
    const b = workflow.binding!;
    for (const thread of b.retiredThreads ?? []) {
      const key = nativeKey('codex', thread.threadId);
      retired.add(key);
      if (!owners.has(key)) owners.set(key, workflow);
    }
  }
  for (const key of retired) native.delete(key);
  for (const workflow of workflows.values()) {
    const b = workflow.binding!;
    if (b.pendingSession) observe(workflow, 'codex', b.pendingSession.threadId, b.workspace, 'pending');
    const peer = b.active_wish_peer;
    if (peer?.kind === 'claude-code' || peer?.kind === 'codex-desktop') {
      observe(workflow, peer.kind === 'claude-code' ? 'claude' : 'codex', peer.session_id, b.workspace, 'peer', peer.updated_at);
    }
  }
  for (const s of wb?.antigravitySessions ?? []) {
    const workflow = workflows.get(workKey(s));
    if (workflow || !native.has(nativeKey('antigravity', s.session_id))) {
      observe(workflow, 'antigravity', s.session_id, workflow?.workspace ?? s.workspace, s.active ? 'peer' : 'history', s.updated_at);
    }
  }

  const { failures, intervention } = workbenchIssues(wb);
  for (const item of [...failures, ...intervention]) {
    const key = workKey(item);
    const workflow = workflows.get(key) ?? { ...preparedWorkflow(item.workspace, item.session), status: 'unknown' as const };
    workflow.alerts.push(item);
    workflows.set(key, workflow);
    const thread = item.threadId && native.get(nativeKey('codex', item.threadId));
    if (thread) {
      thread.alerts.push(item);
      if (!owners.has(thread.key)) owners.set(thread.key, workflow);
    }
  }

  // Resolve descendants through indexed ancestry, including a parent consumed by a workflow.
  for (const row of native.values()) {
    let key = row.key;
    const seen = new Set<string>();
    while (!seen.has(key)) {
      const owner = owners.get(key);
      if (owner) {
        row.contextKey = owner.key;
        row.workspace = owner.workspace;
        owners.set(row.key, owner);
        break;
      }
      seen.add(key);
      const parent = native.get(key)?.native?.parentId;
      if (!parent) break;
      key = nativeKey(row.host, parent);
    }
  }
  return [...workflows.values(), ...native.values()].sort((a, b) =>
    Number(isWorkflow(b)) - Number(isWorkflow(a)) ||
    Number(b.workflow === 'main') - Number(a.workflow === 'main') ||
    Number(!!b.alerts.length) - Number(!!a.alerts.length) ||
    Number(b.status === 'live') - Number(a.status === 'live') ||
    (b.updated ?? '').localeCompare(a.updated ?? ''));
}

export const isTemporary = (key: string) => /(?:^|\/)(?:wish-e2e-[^/]*|test-[^/]*|temp|tmp)(?:\/|$)/i.test(key);
const recentWindow = 7 * 24 * 60 * 60 * 1000;
export type WorkflowProject = { key: string; workspace: string; workflows: FocusRow[]; observations: FocusRow[]; rank: number };

export function projectGroups(rows: FocusRow[], filter: string, attentionOnly: boolean, now: number) {
  const query = filter.trim().replaceAll('\\', '/').toLowerCase();
  const matches = (value?: string) => value?.replaceAll('\\', '/').toLowerCase().includes(query);
  const groups = new Map<string, WorkflowProject>();
  for (const row of rows) {
    const key = workspaceKey(row.workspace);
    const group = groups.get(key) ?? { key, workspace: row.workspace, workflows: [], observations: [], rank: 0 };
    groups.set(key, group);
    const managed = isWorkflow(row);
    const recent = row.updated && Date.parse(row.updated) >= now - recentWindow;
    if (!row.historical) group.rank = Math.max(group.rank, row.alerts.length ? 4 : row.status === 'live' ? 3 :
      managed && (!row.updated || !!row.binding?.pendingNewSession || !!row.binding?.pendingSession) ? 2 : recent ? 1 : 0);
    if (attentionOnly && !row.alerts.length) continue;
    if (query && ![row.workspace, row.title, row.workflow, row.id, row.host, row.native?.title, row.native?.project,
      row.native?.agentNickname, row.native?.agentRole, row.native?.model, row.native?.thalirisTaskId].some(matches)) continue;
    (managed ? group.workflows : group.observations).push(row);
  }
  const visible = [...groups.values()].filter(group => group.workflows.length || group.observations.length)
    .sort((a, b) => Number(!!b.workflows.length) - Number(!!a.workflows.length) || b.rank - a.rank || a.key.localeCompare(b.key));
  const inHistory = (group: WorkflowProject) => !group.rank || isTemporary(group.key);
  return {
    primary: visible.filter(group => !inHistory(group)),
    history: visible.filter(inHistory),
  };
}
