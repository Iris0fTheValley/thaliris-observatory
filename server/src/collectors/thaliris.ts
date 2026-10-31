// Thaliris ledger collector. STRICTLY READ-ONLY. Never invokes runner commands and never reads
// authority state (~/.thaliris/**/task-authority*, project identity, host-maintenance).
import fs from 'node:fs';
import path from 'node:path';
import type { Harness, ThalirisHandoff, ThalirisTaskDetail, ThalirisTaskSummary } from '../../../shared/api.ts';
import { sha256, toIso } from '../util/misc.ts';

const CTX = '.context';

export interface ClaudeDispatch {
  tool_use_id?: string;
  agent_id?: string | null;
  role?: string;
  subagent_type?: string;
  parent?: string;
  handoff_id?: string | null;
  requested_model?: string;
  requested_effort?: string | null;
  native_status?: string;
  observed_model?: string;
  created_at?: string;
  events?: { at?: string; event?: string }[];
}

export interface CodexChild {
  agent_id_hash?: string;
  agent_type?: string;
  role?: string;
  depth?: number;
  parent_agent_id_hash?: string | null;
  handoff_id?: string | null;
  session_id_hash?: string;
  native_terminal_status?: string;
  started?: number;
  stop_observed?: number;
  handoff_created_at_ns?: number;
}

export interface TaskRec {
  id: string;
  workspace: string;
  statePath: string;
  mtimeMs: number;
  state: any;
  claudeDispatches: ClaudeDispatch[];
  codexChildren: CodexChild[];
  codexRouting: Map<string, { model?: string; expectedModel?: string; effort?: string }>;
  codexOwnerSessionHash?: string;
}

export interface ThalirisIndex {
  tasks: Map<string, TaskRec>;
  /** Claude subagent agentId → task + dispatch */
  claudeAgent: Map<string, { taskId: string; d: ClaudeDispatch }>;
  /** sha256(sessionId)[:16] → task id (from ~/.thaliris/claude/sessions) */
  claudeSessionHash16: Map<string, string>;
  /** sha256(codex thread id) → task + child */
  codexAgentHash: Map<string, { taskId: string; c?: CodexChild }>;
  /** sha256(codex session id) → task */
  codexSessionHash: Map<string, string>;
  errors: string[];
  filesRead: number;
  lastScan: string;
}

function readJson(p: string): any {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function listDir(p: string): string[] {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}

export function loadThaliris(workspaces: string[], thalirisHome: string): ThalirisIndex {
  const idx: ThalirisIndex = {
    tasks: new Map(),
    claudeAgent: new Map(),
    claudeSessionHash16: new Map(),
    codexAgentHash: new Map(),
    codexSessionHash: new Map(),
    errors: [],
    filesRead: 0,
    lastScan: new Date().toISOString(),
  };
  for (const ws of workspaces) {
    const ctx = path.join(ws, CTX);
    const tasksDir = path.join(ctx, 'tasks');
    for (const tid of listDir(tasksDir)) {
      const statePath = path.join(tasksDir, tid, 'state.json');
      let state: any;
      let mtimeMs = 0;
      try {
        state = readJson(statePath);
        mtimeMs = fs.statSync(statePath).mtimeMs;
        idx.filesRead++;
      } catch (e: any) {
        if (fs.existsSync(statePath)) idx.errors.push(`${tid}/state.json: ${e?.message ?? e}`);
        continue;
      }
      const id = String(state.task_id ?? tid);
      const rec: TaskRec = { id, workspace: ws, statePath, mtimeMs, state, claudeDispatches: [], codexChildren: [], codexRouting: new Map() };
      const lc = path.join(tasksDir, tid, 'claude-lifecycle.json');
      if (fs.existsSync(lc)) {
        try {
          const j = readJson(lc);
          idx.filesRead++;
          rec.claudeDispatches = Array.isArray(j.dispatches) ? j.dispatches : [];
          for (const d of rec.claudeDispatches) if (d.agent_id) idx.claudeAgent.set(d.agent_id, { taskId: id, d });
        } catch (e: any) {
          idx.errors.push(`${tid}/claude-lifecycle.json: ${e?.message ?? e}`);
        }
      }
      idx.tasks.set(id, rec);
    }
    // Codex adapter lifecycle: audit/lifecycle/<sha256(task_id)[:24]>.json
    const byHash24 = new Map<string, TaskRec>();
    for (const t of idx.tasks.values()) if (t.workspace === ws) byHash24.set(sha256(t.id).slice(0, 24), t);
    const lifeDir = path.join(ctx, 'audit', 'lifecycle');
    for (const f of listDir(lifeDir)) {
      if (!f.endsWith('.json')) continue;
      const t = byHash24.get(f.slice(0, -5));
      if (!t) continue;
      try {
        const j = readJson(path.join(lifeDir, f));
        idx.filesRead++;
        t.codexChildren = Array.isArray(j.children) ? j.children : [];
        t.codexOwnerSessionHash = j.owner_session_id_hash ?? j.session_id_hash;
        for (const c of t.codexChildren) if (c.agent_id_hash) idx.codexAgentHash.set(c.agent_id_hash, { taskId: t.id, c });
        for (const r of Array.isArray(j.native_routing_observations) ? j.native_routing_observations : []) {
          if (!r?.agent_id_hash) continue;
          t.codexRouting.set(r.agent_id_hash, {
            model: r.routing?.model?.observed,
            expectedModel: r.routing?.model?.expected,
            effort: r.routing?.reasoningEffort?.observed ?? r.routing?.reasoningEffort?.expected,
          });
        }
        if (t.codexOwnerSessionHash) idx.codexSessionHash.set(t.codexOwnerSessionHash, t.id);
      } catch (e: any) {
        idx.errors.push(`audit/lifecycle/${f}: ${e?.message ?? e}`);
      }
    }
    for (const [sub, key, target] of [
      ['agent-tasks', 'agent_id_hash', 'agent'],
      ['session-tasks', 'session_id_hash', 'session'],
    ] as const) {
      const dir = path.join(ctx, 'audit', sub);
      for (const f of listDir(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = readJson(path.join(dir, f));
          idx.filesRead++;
          const h = String(j[key] ?? f.slice(0, -5));
          if (!j.task_id) continue;
          if (target === 'agent') {
            if (!idx.codexAgentHash.has(h)) idx.codexAgentHash.set(h, { taskId: j.task_id });
          } else idx.codexSessionHash.set(h, j.task_id);
        } catch (e: any) {
          idx.errors.push(`audit/${sub}/${f}: ${e?.message ?? e}`);
        }
      }
    }
  }
  // Claude session → task association (outside the repo). Only the plain session association files.
  const sessDir = path.join(thalirisHome, 'claude', 'sessions');
  for (const f of listDir(sessDir)) {
    const m = /^([0-9a-f]{16})\.json$/.exec(f);
    if (!m) continue;
    try {
      const j = readJson(path.join(sessDir, f));
      idx.filesRead++;
      if (typeof j.task_id === 'string') idx.claudeSessionHash16.set(m[1], j.task_id);
    } catch {
      /* ignore */
    }
  }
  return idx;
}

// ---------------------------------------------------------------- shaping

export interface SessionLookup {
  /** Claude top-level session ids known to the indexer */
  claudeSessionIds: string[];
  /** Codex thread ids known to the indexer */
  codexThreadIds: string[];
  hash: (id: string) => string; // memoized sha256
}

function milestoneText(m: unknown): string | undefined {
  if (m == null) return undefined;
  if (typeof m === 'string') return m;
  if (typeof m === 'object') {
    const o: any = m;
    return o.title ?? o.name ?? o.label ?? o.id ?? JSON.stringify(o);
  }
  return String(m);
}

function ec(state: any) {
  const e = state?.evidence_continuity ?? {};
  return {
    requirements: Array.isArray(e.requirements) ? e.requirements : [],
    handoffs: Array.isArray(e.handoffs) ? e.handoffs : [],
    observations: Array.isArray(e.observations) ? e.observations : [],
    judgments: Array.isArray(e.judgments) ? e.judgments : [],
  };
}

function judgmentOrder(id: string): number {
  const m = /(\d+)/.exec(id);
  return m ? Number(m[1]) : 0;
}

function latestJudgments(judgments: any[]): Map<string, any> {
  const latest = new Map<string, any>();
  for (const j of [...judgments].sort((a, b) => judgmentOrder(a.id) - judgmentOrder(b.id))) latest.set(j.requirement_ref, j);
  return latest;
}

function harnessOf(t: TaskRec): Harness | undefined {
  if (t.claudeDispatches.length && !t.codexChildren.length) return 'claude';
  if (t.codexChildren.length && !t.claudeDispatches.length) return 'codex';
  if (t.claudeDispatches.length) return 'claude';
  return t.codexOwnerSessionHash ? 'codex' : undefined;
}

export function controllerSessionOf(t: TaskRec, idx: ThalirisIndex, look: SessionLookup): string | undefined {
  for (const sid of look.claudeSessionIds) {
    if (idx.claudeSessionHash16.get(look.hash(sid).slice(0, 16)) === t.id) return sid;
  }
  if (t.codexOwnerSessionHash) {
    for (const tid of look.codexThreadIds) if (look.hash(tid) === t.codexOwnerSessionHash) return tid;
  }
  for (const tid of look.codexThreadIds) if (idx.codexSessionHash.get(look.hash(tid)) === t.id) return tid;
  return undefined;
}

export function summarizeTask(t: TaskRec, idx: ThalirisIndex, look: SessionLookup): ThalirisTaskSummary {
  const s = t.state;
  const e = ec(s);
  const latest = latestJudgments(e.judgments);
  const incorporated = new Set<string>();
  for (const j of e.judgments) for (const r of j.observation_refs ?? []) incorporated.add(r);
  let unresolved = 0;
  for (const j of latest.values()) if (j.outcome !== 'satisfied' && j.outcome !== 'no-current-impact') unresolved++;
  const harness = harnessOf(t);
  return {
    id: t.id,
    workspace: t.workspace,
    status: String(s.status ?? 'UNKNOWN'),
    revision: Number(s.revision ?? 0),
    goal: typeof s.goal === 'string' ? s.goal : undefined,
    milestone: milestoneText(s.current_milestone),
    executionMode: typeof s.execution_mode === 'string' ? s.execution_mode : undefined,
    counts: {
      requirements: e.requirements.length,
      handoffs: e.handoffs.length,
      openObservations: e.observations.filter((o: any) => !incorporated.has(o.id)).length,
      unresolvedJudgments: unresolved,
    },
    harness,
    controllerSessionId: controllerSessionOf(t, idx, look),
    updatedAt: t.mtimeMs ? new Date(t.mtimeMs).toISOString() : undefined,
    updatedAtProvenance: 'file mtime',
  };
}

export function taskDetail(t: TaskRec, idx: ThalirisIndex, look: SessionLookup): ThalirisTaskDetail {
  const sum = summarizeTask(t, idx, look);
  const s = t.state;
  const e = ec(s);
  const latest = latestJudgments(e.judgments);
  const incorporated = new Set<string>();
  for (const j of e.judgments) for (const r of j.observation_refs ?? []) incorporated.add(r);

  // Codex agent hash → thread id
  const codexByHash = new Map<string, string>();
  if (t.codexChildren.length) for (const tid of look.codexThreadIds) codexByHash.set(look.hash(tid), tid);

  const handoffs: ThalirisHandoff[] = [];
  const seen = new Set<string>();
  const dispatchByHandoff = new Map<string, ClaudeDispatch>();
  for (const d of t.claudeDispatches) if (d.handoff_id) dispatchByHandoff.set(d.handoff_id, d);
  const childByHandoff = new Map<string, CodexChild>();
  for (const c of t.codexChildren) if (c.handoff_id) childByHandoff.set(c.handoff_id, c);

  const fromDispatch = (h: ThalirisHandoff, d: ClaudeDispatch) => {
    h.harness = 'claude';
    h.role = d.role ?? h.role;
    h.requestedModel = d.requested_model ?? undefined;
    h.model = d.observed_model ?? undefined;
    h.effort = d.requested_effort ?? undefined;
    h.nativeStatus = d.native_status;
    h.agentId = d.agent_id ?? undefined;
    h.sessionId = d.agent_id ?? undefined;
    const evs = d.events ?? [];
    h.startedAt = toIso(evs.find((x) => x.event === 'launched' || x.event === 'running')?.at ?? d.created_at);
    h.endedAt = toIso([...evs].reverse().find((x) => x.event === 'stopped' || x.event === 'completed')?.at);
  };
  const fromChild = (h: ThalirisHandoff, c: CodexChild) => {
    h.harness = 'codex';
    h.role = c.role ?? h.role;
    h.nativeStatus = c.native_terminal_status ?? (c.started ? 'started' : undefined);
    const thread = c.agent_id_hash ? codexByHash.get(c.agent_id_hash) : undefined;
    h.sessionId = thread;
    h.agentId = thread;
    const r = c.agent_id_hash ? t.codexRouting.get(c.agent_id_hash) : undefined;
    if (r) {
      h.model = r.model;
      h.requestedModel = r.expectedModel;
      h.effort = r.effort;
    }
    if (typeof c.handoff_created_at_ns === 'number') h.startedAt = new Date(c.handoff_created_at_ns / 1e6).toISOString();
  };

  for (const h0 of e.handoffs) {
    const h: ThalirisHandoff = {
      id: String(h0.id),
      candidate: h0.candidate,
      requirementRefs: Array.isArray(h0.requirement_refs) ? h0.requirement_refs : [],
      parentHandoffId: h0.parent_handoff_id ?? undefined,
    };
    const d = dispatchByHandoff.get(h.id);
    if (d) fromDispatch(h, d);
    const c = childByHandoff.get(h.id);
    if (c && !d) fromChild(h, c);
    seen.add(h.id);
    handoffs.push(h);
  }
  // Dispatches/children without a ledger handoff (unbound) are still shown.
  for (const d of t.claudeDispatches) {
    if (d.handoff_id && seen.has(d.handoff_id)) continue;
    const h: ThalirisHandoff = { id: d.handoff_id ?? `unbound:${d.agent_id ?? d.tool_use_id ?? '?'}`, requirementRefs: [] };
    fromDispatch(h, d);
    seen.add(h.id);
    handoffs.push(h);
  }
  for (const c of t.codexChildren) {
    if (c.handoff_id && seen.has(c.handoff_id)) continue;
    const h: ThalirisHandoff = { id: c.handoff_id ?? `unbound:${(c.agent_id_hash ?? '?').slice(0, 12)}`, requirementRefs: [] };
    fromChild(h, c);
    seen.add(h.id);
    handoffs.push(h);
  }

  const terminal = (st?: string) => !!st && /^(stopped|completed|done|finished|failed|errored|cancelled|shutdown)$/i.test(st);
  const nativeTotal = t.claudeDispatches.length + t.codexChildren.length;
  const nativeDone = t.claudeDispatches.filter((d) => terminal(d.native_status)).length + t.codexChildren.filter((c) => terminal(c.native_terminal_status)).length;

  const vr: any[] = Array.isArray(s.verification_results) ? s.verification_results : [];
  const lastVr = vr[vr.length - 1];
  const vrStatus = lastVr ? (lastVr.status ?? lastVr.outcome ?? lastVr.result ?? lastVr.verdict) : undefined;

  const outcomes: Record<string, number> = {};
  for (const j of latest.values()) outcomes[j.outcome] = (outcomes[j.outcome] ?? 0) + 1;
  const judged = latest.size;

  return {
    ...sum,
    requirements: e.requirements.map((r: any) => ({ id: String(r.id), label: String(r.label ?? r.workchain_ref ?? r.id), latestOutcome: latest.get(r.id)?.outcome })),
    handoffs,
    observations: e.observations.map((o: any) => ({
      id: String(o.id),
      text: String(o.text ?? ''),
      sources: Array.isArray(o.source_refs) ? o.source_refs.map(String) : [],
      handoffId: o.handoff_id ?? undefined,
      incorporated: incorporated.has(o.id),
    })),
    judgments: e.judgments.map((j: any) => ({
      id: String(j.id),
      requirement: String(j.requirement_ref ?? ''),
      candidate: String(j.candidate ?? ''),
      outcome: String(j.outcome ?? ''),
      reasoning: typeof j.reasoning === 'string' ? j.reasoning : undefined,
    })),
    records: (Array.isArray(s.records) ? s.records : []).map((r: any) => ({ id: String(r.id), kind: String(r.kind ?? ''), text: String(r.text ?? '') })),
    activeWork: (Array.isArray(s.active_work) ? s.active_work : []).map((x: any) => (typeof x === 'string' ? x : JSON.stringify(x))),
    pending: (Array.isArray(s.pending_results) ? s.pending_results : []).map((x: any) => (typeof x === 'string' ? x : JSON.stringify(x))),
    facts: {
      coreStatus: String(s.status ?? 'UNKNOWN'),
      nativeCompleted: nativeTotal ? `${nativeDone}/${nativeTotal} native dispatches terminal` : undefined,
      tests: vr.length ? `${vr.length} verification result(s)${vrStatus ? `; last: ${String(vrStatus)}` : ''}` : undefined,
      productAcceptance: judged
        ? `Controller judgments (latest per requirement): ${Object.entries(outcomes)
            .map(([k, v]) => `${v} ${k}`)
            .join(', ')}; ${Math.max(0, e.requirements.length - judged)} requirement(s) unjudged`
        : undefined,
    },
  };
}
