import { DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import type { WorkbenchCircuitDetail } from '../../../shared/api.ts';
import { resolveWebhookSecret } from './webhook-secret.ts';
import { credentialFilter } from './handoff.ts';
import { readPrompt } from './prompts.ts';
import { createHash, randomUUID } from 'node:crypto';
import { effectiveWishLoopPolicy, sentinelFaultTripsCircuit, wishLoopTunable, type Config } from '../config.ts';
import type { WishContract } from './bridge.ts';
import { auditFreshness, auditSnapshot, gitHead } from './audit-snapshot.ts';
import type { AuditSnapshot } from './audit-snapshot.ts';
import { bounded, clip, WishEvaluator } from './evaluator.ts';
import type { Assessment, Evaluation, SentinelErrorCode } from './evaluator.ts';
import { advanceWorkAfterEdit, clearMilestonePressure, clearTrajectoryPressure, recordCount, recordCriterionTest, recordProgress, syncAcceptance, trajectoryPacket, verifyAcceptance } from './trajectory.ts';
import type { TrajectoryState } from './trajectory.ts';
import { diagnosticText, isDispatcherWake, redactDiagnosticText, requiresDesktopAck, WishWake } from './wake.ts';
import type { Delivery, WakePacket, WakeRecord, WakeType } from './wake.ts';
import type { LastDispatcher } from './dispatcher.ts';
import { classifyAuditFailure, reportOrDecisionOnly, visualAcceptance } from './review-policy.ts';
import type { Rework } from './review-policy.ts';

export const checkpointKinds = ['scope', 'milestone', 'friction', 'outcome'] as const;
export type CheckpointKind = typeof checkpointKinds[number];
type Checkpoint = { kind: CheckpointKind; key: string; summary: string; abnormal?: boolean; terminal?: 'completed' | 'failed' | 'interrupted' };
export interface SentinelState {
  status: 'idle' | 'healthy' | 'sentinel_error' | 'keyless';
  last_code?: SentinelErrorCode;
  last_reason?: string;
  last_at?: string;
  consecutive_errors: number;
  last_action?: Assessment['action'];
}
export interface LoopState {
  baseline?: { runId: string; snapshot: AuditSnapshot };
  checkpoints?: Record<string, { state: 'claimed' | 'done'; result?: string }>;
  failed_steers?: number;
  failed_audits?: number;
  wake_count?: number;
  circuit_open?: string;
  circuit_detail?: WorkbenchCircuitDetail;
  checkpoint_epoch?: number;
  last_steer?: { turn: string; progress: string };
  audit_intent?: { checkpoint: string; turn: string; state: 'sending' | 'unknown' };
  wakes?: WakeRecord[];
  trajectory_rollup?: TrajectoryState;
  rework_count?: number;
  sentinel?: SentinelState;
}

export interface LoopFrame {
  bindingKey: string;
  wishSessionKey: string;
  workspace: string;
  session: string;
  threadId: string;
  turnId: string;
  runId: string;
  contract: WishContract;
  state: LoopState;
}

type TurnSignals = {
  messages: string[];
  diff: string;
  progressKey: string;
  startingSnapshot?: Promise<AuditSnapshot>;
  nativeEdit: boolean;
  tests: string;
  toolsWithoutProgress: number;
  testOutcomes: Map<string, boolean>;
  errors: Map<string, number>;
  subagents: Map<string, 'active' | 'terminal'>;
  pendingSpawns: Set<string>;
  finishedWaits: Set<string>;
};
type Batch = { frame: LoopFrame; points: Checkpoint[]; timer: NodeJS.Timeout };
type IdleWaits = { frame: LoopFrame; timers: Map<string, NodeJS.Timeout> };
type Guard = 'running' | 'exited' | 'blocked' | 'stale';
export interface LoopHooks {
  save(): void;
  guard(frame: LoopFrame): Guard;
  quiet(frame: LoopFrame): boolean;
  quietEpoch(frame: LoopFrame): number;
  lastDispatcher?(frame: LoopFrame): LastDispatcher | undefined;
  relay?(frame: LoopFrame, packet: WakePacket, canRoute: () => boolean): Promise<Delivery>;
  rework(frame: LoopFrame, checkpointKey: string, correction: Rework, valid: () => boolean,
    prepare: () => Promise<boolean>, dispatched: () => void): Promise<'accepted' | 'failed' | 'skipped'>;
  audit(frame: LoopFrame, checkpointKey: string, valid: () => boolean, sentinelFailure: boolean): Promise<boolean>;
  notify(packet: WakePacket): void;
  auditPassed?(frame: LoopFrame, maintenance?: Promise<void>): void;
  maintainMemory?(frame: LoopFrame, excerpt: string, valid: () => boolean): Promise<void>;
  error(): void;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const testCommand = /\b(?:task-verify|pytest|vitest|jest|ctest|go test|cargo test|node --test|npm test|pnpm test|yarn test|dotnet test|npm run (?:build|test|lint|check|typecheck))\b/i;
const bad = /^(?:failed|declined|interrupted|error)$/;
const executableItems = ['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'functionCallOutput'];
const observedMethods = new Set(['turn/completed', 'thread/compacted', 'turn/diff/updated', 'turn/plan/updated', 'error', 'item/completed']);
const pathBudget = 240;
const diffSnapshotLimit = 128;
const circuitSummaries = {
  rework_limit: 'Independent audit findings reached the automatic rework limit.',
  wake_limit: 'Intervention requests reached the configured wake limit.',
  multi_turn_compaction: 'Context compacted in multiple turns.',
  repeated_compaction: 'Context compacted repeatedly in the same turn.',
};
type CircuitCode = keyof typeof circuitSummaries;

function clearWakePressure(state: LoopState) {
  delete state.circuit_open;
  delete state.circuit_detail;
  delete state.wake_count;
}

export function clearLoopPressure(state: LoopState) {
  clearWakePressure(state);
  delete state.failed_steers;
  delete state.failed_audits;
  delete state.rework_count;
  delete state.last_steer;
  delete state.sentinel;
}

function clearStall(signals: TurnSignals) {
  signals.toolsWithoutProgress = 0;
  signals.errors.clear();
}

function fileChanges(diff: string) {
  const headers = [...diff.matchAll(/^diff --git (?:"a\/(.+?)" "b\/(.+)"|a\/(.+?) b\/(.+))\r?$/gm)];
  return new Map(headers.map((m, i) => [(m[2] ?? m[4]).trim(), hash(diff.slice(m.index, headers[i + 1]?.index).trimEnd())]));
}

function diffFingerprint(changes: ReadonlyMap<string, string>) {
  // Patch hashes already include their file headers. Sort to ignore section order.
  return hash([...changes.values()].sort().join(''));
}

function completedEdit(item: any) {
  return item?.type === 'fileChange' && item.status === 'completed' && Array.isArray(item.changes) && item.changes.length > 0;
}

function finalText(turn: any) {
  if (!Array.isArray(turn?.items)) return;
  const messages = turn.items.filter((item: any) =>
    item?.type === 'agentMessage' && item.phase !== 'analysis' && typeof item.text === 'string' && item.text.trim());
  return (messages.findLast((item: any) => item.phase === 'final_answer') ?? messages.at(-1))?.text as string | undefined;
}

export class WishLoop {
  private batches = new Map<string, Batch>();
  private idleWaits = new Map<LoopState, IdleWaits>();
  private signals = new WeakMap<LoopState, { turn: string; signals: TurnSignals }>();
  private tasks = new Map<string, Promise<void>>();
  private revisions = new WeakMap<LoopState, number>();
  private generation = 0;
  private closed = false;
  private config: Config;
  private hooks: LoopHooks;
  private home?: string;
  readonly evaluator: Pick<WishEvaluator, 'evaluate'>;
  readonly wake: Pick<WishWake, 'deliver'>;
  enabled: boolean;

  constructor(config: Config, hooks: LoopHooks,
    adapters?: { evaluator?: Pick<WishEvaluator, 'evaluate'>; wake?: Pick<WishWake, 'deliver'> }, home?: string) {
    this.config = config;
    this.home = home;
    this.hooks = hooks;
    this.enabled = config.loop_enabled === true;
    this.evaluator = adapters?.evaluator ?? new WishEvaluator(config.wish_loop, undefined, undefined, home);
    this.wake = adapters?.wake ?? new WishWake(config.wish_loop?.wake, hooks.notify, undefined, () => resolveWebhookSecret(home));
  }

  refreshConfig() {
    if (this.evaluator instanceof WishEvaluator) this.evaluator.updateConfig(this.config.wish_loop);
    if (this.wake instanceof WishWake) this.wake.updateConfig(this.config.wish_loop?.wake);
    if (!wishLoopTunable(this.config.wish_loop, 'idle_wait_softlock_ms')) {
      for (const state of this.idleWaits.keys()) this.clearIdleWait(state);
    }
  }

  isStalled(state: LoopState | undefined, turn: string | undefined) {
    return !!this.stallObservation(state, turn);
  }

  stallObservation(state: LoopState | undefined, turn: string | undefined) {
    const observed = state && this.signals.get(state);
    const limit = bounded(this.config.wish_loop?.stalled_tools, DEFAULT_WISH_LOOP.stalledTools, 2, 10000);
    if (observed && observed.turn === turn && observed.signals.toolsWithoutProgress >= limit) {
      return { completedTools: observed.signals.toolsWithoutProgress, limit };
    }
  }

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.generation++;
    for (const batch of this.batches.values()) clearTimeout(batch.timer);
    this.batches.clear();
    for (const state of this.idleWaits.keys()) this.clearIdleWait(state);
    this.signals = new WeakMap();
  }

  reset(state: LoopState) {
    this.clearState(state);
    this.signals.delete(state);
    this.hooks.save();
  }

  renewMilestone(state: LoopState) {
    this.invalidate(state);
    clearWakePressure(state);
    delete state.sentinel;
    if (state.trajectory_rollup) clearMilestonePressure(state.trajectory_rollup);
    this.signals.delete(state);
  }

  private invalidate(state: LoopState) {
    this.revisions.set(state, (this.revisions.get(state) ?? 0) + 1);
    this.clearIdleWait(state);
    for (const [key, batch] of this.batches) {
      if (batch.frame.state !== state) continue;
      clearTimeout(batch.timer);
      this.batches.delete(key);
    }
    state.checkpoint_epoch = (state.checkpoint_epoch ?? 0) + 1;
  }

  private clearState(state: LoopState) {
    this.invalidate(state);
    clearLoopPressure(state);
    if (state.trajectory_rollup) clearTrajectoryPressure(state.trajectory_rollup);
  }

  private forTurn(frame: LoopFrame) {
    let stored = this.signals.get(frame.state);
    if (stored?.turn !== frame.turnId) {
      this.clearIdleWait(frame.state);
      stored = { turn: frame.turnId, signals: {
        messages: [], diff: '', progressKey: '', nativeEdit: false, tests: '', toolsWithoutProgress: 0,
        testOutcomes: new Map(), errors: new Map(), subagents: new Map(), pendingSpawns: new Set(), finishedWaits: new Set(),
      } };
      this.signals.set(frame.state, stored);
    }
    return stored.signals;
  }

  private trajectory(frame: LoopFrame) {
    return frame.state.trajectory_rollup ??= {};
  }

  rebase(state: LoopState, turnId: string | undefined) {
    this.invalidate(state);
    clearWakePressure(state);
    if (state.trajectory_rollup) clearMilestonePressure(state.trajectory_rollup);
    const stored = this.signals.get(state);
    if (stored && stored.turn === turnId) {
      clearStall(stored.signals);
      stored.signals.testOutcomes.clear();
      stored.signals.progressKey = 'steer:' + (this.revisions.get(state) ?? 0);
    }
  }

  private clearIdleWait(state: LoopState, itemId?: string) {
    const group = this.idleWaits.get(state);
    if (!group) return;
    if (itemId !== undefined) {
      clearTimeout(group.timers.get(itemId));
      group.timers.delete(itemId);
      if (group.timers.size) return;
    } else {
      for (const timer of group.timers.values()) clearTimeout(timer);
    }
    this.idleWaits.delete(state);
  }

  turnEnded(state: LoopState | undefined, turnId: string) {
    if (state && this.idleWaits.get(state)?.frame.turnId === turnId) this.clearIdleWait(state);
  }

  forgetWaitHistory(state: LoopState) {
    this.clearIdleWait(state);
    const signals = this.signals.get(state)?.signals;
    signals?.subagents.clear();
    signals?.pendingSpawns.clear();
  }

  private observeWait(frame: LoopFrame, raw: any, signals: TurnSignals) {
    const item = raw.params?.item;
    const completed = raw.method === 'item/completed';
    const targets: string[] | undefined = Array.isArray(item?.receiverThreadIds) &&
      item.receiverThreadIds.every((id: unknown) => typeof id === 'string' && id.length > 0) ? item.receiverThreadIds : undefined;
    const terminal = (status: string) => ['completed', 'failed', 'interrupted', 'stopped', 'shutdown', 'errored'].includes(status);
    if (item?.type === 'subAgentActivity' && typeof item.agentThreadId === 'string' && item.agentThreadId) {
      if (item.kind === 'started') {
        this.clearIdleWait(frame.state);
        signals.subagents.set(item.agentThreadId, 'active');
      } else if (terminal(item.kind)) {
        signals.subagents.set(item.agentThreadId, 'terminal');
      }
    }
    if (item?.type !== 'collabAgentToolCall' || typeof item.id !== 'string') return;
    if (['spawnAgent', 'spawn', 'spawn_agent'].includes(item.tool)) {
      if (completed) signals.pendingSpawns.delete(item.id);
      else signals.pendingSpawns.add(item.id);
      if (!completed || item.status === 'completed') {
        this.clearIdleWait(frame.state);
        for (const target of targets ?? []) if (!signals.subagents.has(target)) signals.subagents.set(target, 'active');
      }
    }
    for (const target of targets ?? []) {
      const status = item.agentsStates?.[target]?.status;
      if (terminal(status)) signals.subagents.set(target, 'terminal');
      else if (status === 'running' || status === 'pendingInit') {
        this.clearIdleWait(frame.state);
        signals.subagents.set(target, 'active');
      }
    }
    if (item.tool !== 'wait') return;
    const itemId = item.id;
    if (completed) {
      signals.finishedWaits.add(itemId);
      this.clearIdleWait(frame.state, itemId);
      return;
    }
    const existing = this.idleWaits.get(frame.state);
    // A missing history or an unfamiliar target cannot establish that the wait is stuck.
    const isIdle = () => !!targets?.length && targets.every(target => signals.subagents.get(target) === 'terminal') &&
      !signals.pendingSpawns.size && ![...signals.subagents.values()].includes('active');
    if (signals.finishedWaits.has(itemId) || existing?.timers.has(itemId) || !isIdle() ||
        this.hooks.guard(frame) !== 'running') return;
    const threshold = wishLoopTunable(this.config.wish_loop, 'idle_wait_softlock_ms');
    if (!threshold) return;
    const usable = this.usable(frame);
    if (!usable()) return;
    const current = () => this.idleWaits.get(frame.state)?.timers.get(itemId) === timer && isIdle() &&
      this.hooks.guard(frame) === 'running' && usable() && wishLoopTunable(this.config.wish_loop, 'idle_wait_softlock_ms') === threshold;
    const timer = setTimeout(() => {
      void (async () => {
        if (!current() || !this.hasWakeBudget(frame)) return;
        const head = await gitHead(frame.workspace);
        if (!current() || !this.hasWakeBudget(frame) || !this.claim(frame, 'idle-wait-softlock')) return;
        await this.emitWake(frame, 'WAKE_WISH', {
          action: 'WAKE_WISH', category: 'ineffective_correction',
          reason: 'The Controller is still waiting on subagents already observed to finish in this turn.',
        }, null, false, [], 'idle_wait_softlock', head, current);
      })().catch(() => this.hooks.error()).finally(() => {
        if (this.idleWaits.get(frame.state)?.timers.get(itemId) === timer) this.clearIdleWait(frame.state, itemId);
      });
    }, threshold);
    timer.unref();
    const group = existing ?? { frame, timers: new Map() };
    group.timers.set(itemId, timer);
    this.idleWaits.set(frame.state, group);
  }

  private diagnosticRedactor() {
    const clean = this.home ? credentialFilter(this.home) : undefined;
    return (text: string) => redactDiagnosticText(text, clean);
  }

  private observe(frame: LoopFrame, raw: any, s: TurnSignals) {
    const rollup = this.trajectory(frame);
    const ledger = syncAcceptance(rollup, frame.contract);
    const runPointer = '/api/runs/' + frame.runId + '/events';
    const p = raw.params ?? {};
    const item = p.item ?? {};
    const points: Checkpoint[] = [];
    if (rollup.event_turn !== frame.turnId) {
      rollup.event_turn = frame.turnId;
      rollup.seen_events = [];
      delete rollup.compaction_alias;
      delete rollup.diff_file_digests;
      delete rollup.diff_fingerprint;
      delete rollup.last_diff_digest;
      if (rollup.acceptance?.state === 'audit_passed') rollup.acceptance = { state: 'in_progress' };
    }
    const events = rollup.seen_events ??= [];
    const seen = (id: string) => {
      const digest = hash(id);
      if (events.includes(digest)) return true;
      events.push(digest);
      return false;
    };
    const progresses = (key: string) => {
      clearStall(s);
      s.testOutcomes.clear();
      s.progressKey = hash(key);
    };
    const repeatedError = (name: string) => {
      const key = hash(name.trim().replace(/\s+/g, ' '));
      const count = (s.errors.get(key) ?? 0) + 1;
      s.errors.set(key, count);
      if (count === 2) points.push({ kind: 'friction', key: 'repeat:' + key + ':' + s.progressKey, summary: 'Repeated native or tool error', abnormal: true });
    };

    const terminal = raw.method === 'turn/completed';
    const compacted = raw.method === 'thread/compacted' || raw.method === 'item/completed' && item.type === 'contextCompaction';
    let advanced = 0;
    if (terminal) {
      const status = p.turn?.status;
      if (!['completed', 'failed', 'interrupted'].includes(status)) return { points, terminal };
      // Keep the persisted checkpoint key stable across upgrades and terminal replay.
      const key = status === 'completed' ? 'terminal-milestone' : 'terminal-' + status;
      if (frame.state.checkpoints?.[this.checkpointId(frame, key)]) return { points, terminal };
      if (Array.isArray(p.turn?.items) && p.turn.items.some(completedEdit)) s.nativeEdit = true;
      const clean = this.diagnosticRedactor();
      const final = finalText(p.turn);
      const nativeText = final && clean(final);
      if (nativeText) {
        const message = clip(nativeText.trim(), 3200);
        if (s.messages.at(-1) !== message) s.messages = [...s.messages.slice(-2), message];
      }
      const detail = typeof p.turn?.error?.message === 'string' ? clean(p.turn.error.message) : nativeText ?? s.messages.at(-1) ?? '';
      const summary = status === 'completed' ? 'Controller turn completed.' :
        clip('Controller turn ' + status + '. ' + detail, 500);
      recordProgress(rollup, summary);
      points.push({ kind: 'outcome', terminal: status, summary, key });
    } else if (compacted) {
      const id = item.id ?? p.compactionId;
      const identity = typeof id === 'string' ? 'compaction:' + id : 'anonymous-compaction';
      if (seen(identity)) return { points, terminal };
      const prior = rollup.compaction_alias;
      if (prior && prior.method !== 'paired' && prior.method !== raw.method && (!prior.id || !id || prior.id === id)) {
        rollup.compaction_alias = { method: 'paired', id: id ?? prior.id };
        return { points, terminal };
      }
      rollup.compaction_alias = { method: raw.method, id };
      const turns = rollup.compaction_turns ??= [];
      if (!turns.includes(frame.turnId)) turns.push(frame.turnId);
      rollup.compactions = (rollup.compactions ?? turns.length - 1) + 1;
      recordProgress(rollup, 'Controller context compacted.');
      points.push({ kind: 'friction', key: 'compaction:' + rollup.compactions + ':' + hash(identity), summary: 'Context compaction', abnormal: true });
    } else if (raw.method === 'turn/diff/updated' && typeof p.diff === 'string') {
      const digest = hash(p.diff);
      if (digest === rollup.last_diff_digest) {
        // Recover the full fingerprint when an older persisted diff is replayed.
        rollup.diff_fingerprint ??= diffFingerprint(fileChanges(p.diff));
      } else if (!(typeof p.id === 'string' && seen('diff:' + p.id))) {
        const changes = fileChanges(p.diff);
        const files = [...changes.keys()];
        const fingerprint = diffFingerprint(changes);
        rollup.last_diff_digest = digest;
        const modules = new Set(files.map((f) => f.includes('/') ? f.split('/')[0] : '.'));
        const shareable = files.filter((file) => !file.split(/[\\/]/).some((part) => /^(?:\.env(?:\.|$)|auth\.json$|sessions$|archived_sessions$)|credentials/i.test(part)));
        const clean = this.diagnosticRedactor();
        s.diff = files.length + ' files, ' + modules.size + ' modules. ' + clip(shareable.slice(0, 12).map(clean).join(', '), 1600);
        const prior = rollup.diff_file_digests ?? {};
        const priorFiles = Object.keys(prior);
        const snapshot = [...changes].slice(0, diffSnapshotLimit);
        for (const [file, patch] of snapshot) {
          if (prior[file] !== patch && shareable.includes(file)) recordCount(rollup.file_counts ??= {}, clip(clean(file), pathBudget), frame.turnId);
        }
        // A full legacy snapshot may omit patches. A changed raw digest cannot rule out a tail edit.
        const edited = rollup.diff_fingerprint === undefined ?
          priorFiles.length === diffSnapshotLimit || snapshot.some(([file, patch]) => prior[file] !== patch) ||
          priorFiles.some(file => !changes.has(file)) :
          fingerprint !== rollup.diff_fingerprint;
        if (edited) advanceWorkAfterEdit(rollup, frame.turnId);
        if (files.length || priorFiles.length) { progresses('diff:' + digest); advanced++; }
        rollup.diff_file_digests = Object.fromEntries(snapshot);
        rollup.diff_fingerprint = fingerprint;
        if (modules.size >= 2 && files.length >= bounded(this.config.wish_loop?.cross_module_files, DEFAULT_WISH_LOOP.crossModuleFiles, 2, 10000)) {
          points.push({ kind: 'scope', key: 'cross-module', summary: 'Cross-module diff: ' + s.diff });
        }
      }
    } else if (raw.method === 'turn/plan/updated' && Array.isArray(p.plan)) {
      const complete = p.plan.filter((entry: any) => entry?.status === 'completed' && typeof entry.step === 'string');
      const clean = this.diagnosticRedactor();
      for (const entry of complete) {
        if (seen('plan:' + entry.step)) continue;
        recordProgress(rollup, 'Stage advanced: ' + clean(entry.step));
        advanced++;
        progresses('plan:' + entry.step);
      }
    } else if (raw.method === 'error') {
      repeatedError(typeof p.error?.message === 'string' ? p.error.message : 'native error');
    } else if (raw.method === 'item/completed') {
      if (typeof item.id === 'string' && seen('item:' + item.id)) return { points, terminal };
      if (item.type === 'agentMessage' && item.phase !== 'analysis' && typeof item.text === 'string' && item.text.trim()) {
        const message = clip(this.diagnosticRedactor()(item.text).trim(), 3200);
        if (s.messages.at(-1) !== message) s.messages = [...s.messages.slice(-2), message];
      } else if (completedEdit(item)) {
        s.nativeEdit = true;
        advanceWorkAfterEdit(rollup, frame.turnId);
        progresses('edit:' + (item.id ?? events.length));
        advanced++;
      } else if (item.type === 'userMessage' && Array.isArray(item.content)) {
        const rawText = item.content.flatMap((entry: any) => entry?.type === 'text' && typeof entry.text === 'string' ? [entry.text] : []).join(' ');
        const message = rawText && clip(this.diagnosticRedactor()(rawText), 3200);
        if (message && s.messages.at(-1) !== message) s.messages = [...s.messages.slice(-2), message];
      } else if (item.type === 'subAgentActivity' && item.kind === 'completed' ||
        item.type === 'collabAgentToolCall' && item.tool === 'wait' && item.status === 'completed') {
        const child = item.agentThreadId ?? item.receiverThreadIds?.join(',');
        if (typeof child === 'string' && child && !seen('child:' + child)) {
          recordProgress(rollup, 'Subagent phase completed.');
          const role = typeof item.agentType === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item.agentType) ? item.agentType : 'subagent';
          recordCount(rollup.work_counts ??= {}, role + ' completion', frame.turnId);
          progresses('child:' + child);
          advanced++;
        }
      } else if (executableItems.includes(item.type) && typeof item.id === 'string') {
        const tool = item.command ?? item.tool ?? item.name ?? '';
        const test = typeof tool === 'string' ? tool.match(testCommand)?.[0] : undefined;
        const failed = bad.test(item.status) || item.success === false || (typeof item.exitCode === 'number' && item.exitCode !== 0);
        if (item.type === 'commandExecution' && typeof item.command === 'string' && typeof item.exitCode === 'number') {
          recordCriterionTest(rollup, ledger, frame.contract, item.command.trim(), item.exitCode !== 0, runPointer);
        }
        if (test) {
          const command = hash(tool.trim().replace(/\s+/g, ' '));
          const check = test.toLowerCase() === 'task-verify' ? /--check\s+['"]?([A-Za-z0-9_-]{1,64})(?=['"\s]|$)/.exec(tool)?.[1] : undefined;
          recordCount(rollup.work_counts ??= {}, test.toLowerCase() + (check ? ' ' + check : ''), frame.turnId);
          s.tests = test + ': ' + (failed ? 'failed' : 'completed') + (typeof item.exitCode === 'number' ? ' (exit ' + item.exitCode + ')' : '');
          rollup.acceptance = { state: failed ? 'verification_failed' : 'verification_passed', evidence: s.tests };
          if (!failed) {
            if (s.testOutcomes.get(command) === true) s.toolsWithoutProgress++;
            else clearStall(s);
          }
          s.testOutcomes.set(command, !failed);
        } else if (!failed) {
          s.toolsWithoutProgress++;
        }
        if (failed) {
          s.toolsWithoutProgress++;
          repeatedError(String(tool) + ':' + String(item.exitCode ?? item.error?.message ?? item.status));
        }
        if (s.toolsWithoutProgress === bounded(this.config.wish_loop?.stalled_tools, DEFAULT_WISH_LOOP.stalledTools, 2, 10000)) {
          points.push({ kind: 'friction', key: 'stalled:' + s.progressKey, summary: s.toolsWithoutProgress + ' tool completions without verifiable progress', abnormal: true });
        }
        if (!failed) advanced++;
      }
    }
    if (advanced) {
      const previous = rollup.steps ?? 0;
      const steps = rollup.steps = previous + advanced;
      const cadence = bounded(this.config.wish_loop?.cadence_steps, DEFAULT_WISH_LOOP.cadenceSteps, 1, 10000);
      if (Math.floor(steps / cadence) > Math.floor(previous / cadence)) {
        points.push({ kind: 'milestone', key: 'cadence:' + steps, summary: 'Progress cadence at ' + steps + ' observed steps' });
      }
    }
    return { points, terminal };
  }

  ingest(frame: LoopFrame, raw: any) {
    if (!this.enabled || this.closed) return;
    if (raw.method === 'turn/started') {
      const signals = this.forTurn(frame);
      if (frame.state.baseline?.runId !== frame.runId) signals.startingSnapshot ??= auditSnapshot(frame.workspace);
      return;
    }
    if (!observedMethods.has(raw.method) && raw.method !== 'item/started') return;
    const signals = this.forTurn(frame);
    if (raw.method === 'turn/completed') this.turnEnded(frame.state, frame.turnId);
    if (raw.method === 'item/started' || raw.method === 'item/completed') this.observeWait(frame, raw, signals);
    if (raw.method === 'item/started') return;
    const { points, terminal } = this.observe(frame, raw, signals);
    const key = frame.bindingKey + ':' + frame.threadId + ':' + frame.turnId;
    const existing = this.batches.get(key);
    this.hooks.save();
    if (!terminal && (frame.state.circuit_open || this.hooks.quiet(frame)) || ['blocked', 'stale'].includes(this.hooks.guard(frame))) {
      if (existing) { clearTimeout(existing.timer); this.batches.delete(key); }
      return;
    }
    const selected = points.filter((point) => (point.terminal || (this.config.wish_loop?.checkpoint_kinds ?? checkpointKinds).includes(point.kind)) && this.claim(frame, point.key));
    const epoch = this.hooks.quietEpoch(frame);
    if (terminal || selected.some((p) => p.abnormal)) {
      if (existing) { clearTimeout(existing.timer); this.batches.delete(key); }
      const batch = [...(existing?.points ?? []), ...selected];
      if (batch.length) this.queue(frame.bindingKey, () => this.process(frame, batch, signals, epoch), frame.state);
    } else if (selected.length) {
      if (existing) { existing.points.push(...selected); return; }
      const timer = setTimeout(() => {
        this.batches.delete(key);
        this.queue(frame.bindingKey, () => this.process(frame, selected, signals, epoch), frame.state);
      }, bounded(this.config.wish_loop?.batch_ms, DEFAULT_WISH_LOOP.batchMs, 1000, 30000));
      timer.unref();
      this.batches.set(key, { frame, points: selected, timer });
    }
  }

  private checkpointId(frame: LoopFrame, checkpoint: string) {
    const epoch = /^(?:compaction:|cadence:|repeat:|stalled:|cross-module$)/.test(checkpoint) ? frame.state.checkpoint_epoch : undefined;
    return hash(JSON.stringify([frame.bindingKey, frame.turnId, checkpoint, ...(epoch ? [epoch] : [])]));
  }

  private claim(frame: LoopFrame, checkpoint: string) {
    const id = this.checkpointId(frame, checkpoint);
    const checkpoints = frame.state.checkpoints ??= {};
    if (checkpoints[id]) return false;
    checkpoints[id] = { state: 'claimed' };
    this.hooks.save();
    return true;
  }

  private queue(key: string, action: () => Promise<void>, state?: LoopState) {
    const generation = this.generation;
    const revision = state && this.revisions.get(state);
    const next = (this.tasks.get(key) ?? Promise.resolve()).then(async () => {
      if (this.enabled && !this.closed && generation === this.generation && (!state || revision === this.revisions.get(state))) await action();
    }).catch(() => this.hooks.error());
    this.tasks.set(key, next);
    void next.then(() => { if (this.tasks.get(key) === next) this.tasks.delete(key); });
  }

  private current(frame: LoopFrame) {
    const generation = this.generation;
    const revision = this.revisions.get(frame.state);
    return () => this.enabled && !this.closed && generation === this.generation && revision === this.revisions.get(frame.state);
  }

  private usable(frame: LoopFrame, terminal = false, allowCircuit = terminal) {
    const current = this.current(frame);
    const epoch = this.hooks.quietEpoch(frame);
    return (checkQuiet = true) => {
      const guard = this.hooks.guard(frame);
      return current() && (allowCircuit || !frame.state.circuit_open) &&
        (terminal || !checkQuiet || !this.hooks.quiet(frame) && epoch === this.hooks.quietEpoch(frame)) &&
        (guard === 'running' || guard === 'exited');
    };
  }

  blocking(frame: LoopFrame, type: Extract<WakeType, 'waiting_input' | 'waiting_approval' | 'desktop_trust' | 'authentication' | 'loop_error'>, key = type as string) {
    if (!this.enabled || this.closed || !this.claim(frame, 'blocked:' + key)) return;
    void this.emitWake(frame, type, null, null, true).catch(() => this.hooks.error());
  }

  async auditStartFailed(frame: LoopFrame, key: string, current: () => boolean) {
    if (!current() || !this.claim(frame, 'audit-start-failed:' + key)) return;
    const notify = frame.state.circuit_open
      ? this.emitWake(frame, 'loop_error', null, null, true, [], 'audit_start_failed', undefined, current)
      : this.wakeWish(frame, {
        action: 'WAKE_WISH', category: 'ineffective_correction', reason: 'Independent audit failed to start.',
      }, null, [], 'audit_start_failed', current);
    await notify.catch(() => this.hooks.error());
  }

  auditResult(frame: LoopFrame, key: string, verdict: 'PASS' | 'FAIL' | null,
    freshness: 'fresh' | 'stale' | 'unknown', snapshot: AuditSnapshot, auditPointer: string, excerpt: string,
    markChanged: (snapshot: AuditSnapshot, status: 'stale' | 'unknown') => void) {
    if (!this.enabled || this.closed || !this.claim(frame, 'audit:' + key)) return;
    const usable = this.usable(frame, false, verdict === 'PASS' && freshness === 'fresh');
    this.queue(frame.bindingKey, async () => {
      if (!usable()) return;
      const fresh = async () => {
        const current = await auditSnapshot(frame.workspace);
        if (!usable()) return false;
        const state = auditFreshness(snapshot, current);
        if (state === 'fresh') return true;
        markChanged(current, state);
        await this.emitWake(frame, state === 'stale' ? 'stale_audit' : 'loop_error', null, verdict, true, [auditPointer]);
        return false;
      };
      if (freshness !== 'fresh' || !verdict) {
        await this.emitWake(frame, freshness === 'stale' ? 'stale_audit' : 'loop_error', null, verdict, true, [auditPointer]);
        return;
      }
      if (!await fresh()) return;
      const rollup = this.trajectory(frame);
      const finish = rollup.milestone?.turn === frame.turnId ? rollup.milestone : undefined;
      const reportOutcome = (this.config.wish_loop?.checkpoint_kinds ?? checkpointKinds).includes('outcome') ||
        finish?.next_milestone;
      if (verdict === 'PASS') {
        this.clearState(frame.state);
        verifyAcceptance(rollup, syncAcceptance(rollup, frame.contract), auditPointer);
        rollup.acceptance = { state: 'audit_passed', evidence: auditPointer };
        recordProgress(rollup, 'Independent audit PASS.');
        this.hooks.save();
        const maintenance = this.hooks.maintainMemory?.(frame, excerpt, this.usable(frame));
        this.hooks.auditPassed?.(frame, maintenance);
        if (!reportOutcome) return;
        const visual = visualAcceptance(frame.contract);
        const pointers = [auditPointer, ...(finish?.evidence ?? [])];
        if (visual || finish?.next_milestone) {
          await this.emitWake(frame, 'WAKE_WISH', { action: 'WAKE_WISH', reason: visual ? 'Visual acceptance is ready for review.' : 'Confirm the next milestone.', category: visual ? 'tradeoff' : 'next_milestone' }, verdict, false, pointers, 'completed');
        } else {
          await this.emitAuditPass(frame, pointers);
        }
        return;
      }
      rollup.acceptance = { state: 'audit_failed', evidence: auditPointer };
      recordProgress(rollup, 'Independent audit FAIL.');
      frame.state.rework_count ??= reworkCount(frame.state);
      frame.state.failed_audits = (frame.state.failed_audits ?? 0) + 1;
      this.hooks.save();
      const { rework, locations } = await classifyAuditFailure(frame.workspace, excerpt, this.diagnosticRedactor());
      if (!usable()) return;
      rollup.failures = [...new Set([...(rollup.failures ?? []), ...locations])].slice(-12);
      this.hooks.save();
      if (!reportOutcome) return;
      if (!rework) {
        await this.wakeWish(frame, { action: 'WAKE_WISH', category: 'tradeoff', reason: 'Audit FAIL requires a decision on scope, specification, direction or insufficient local evidence.' }, verdict, [auditPointer, ...locations]);
      } else if (reworkCount(frame.state) >= this.reworkLimit()) {
        const reason = rework.findings.map(({ file, line, issue }) => `${file}:${line} ${issue}`).join(' | ');
        await this.openCircuit(frame, 'rework_limit', verdict, [auditPointer, ...locations], reason, snapshot.git_head);
      } else {
        const dispatched = () => { frame.state.rework_count = reworkCount(frame.state) + 1; this.hooks.save(); };
        const result = await this.hooks.rework(frame, key, rework, usable, fresh, dispatched);
        if (result === 'failed') await this.wakeWish(frame, { action: 'WAKE_WISH', category: 'ineffective_correction', reason: 'The original Controller could not confirm the bounded audit rework.' }, verdict, [auditPointer, ...locations]);
      }
    });
  }

  private async process(frame: LoopFrame, points: Checkpoint[], signals: TurnSignals, epoch: number) {
    const terminal = points.find((point) => point.terminal);
    const current = this.current(frame);
    const usable = this.usable(frame, !!terminal);
    if (!usable() || !terminal && epoch !== this.hooks.quietEpoch(frame)) return;
    const pointers = ['/api/runs/' + frame.runId + '/events'];
    const policy = effectiveWishLoopPolicy(this.config.wish_loop);
    const compactionLimit = policy.compaction_limit;
    const compactionCircuit = points.some((point) => point.key.startsWith('compaction:')) &&
      (this.trajectory(frame).compactions ?? 0) >= compactionLimit;
    let outcome: string;
    if (terminal && terminal.terminal !== 'completed') {
      const reason = terminal.summary + (frame.state.circuit_open ? ' Circuit open: ' + frame.state.circuit_open : '');
      await this.emitWake(frame, 'WAKE_WISH', { action: 'WAKE_WISH', category: 'ineffective_correction', reason },
        null, false, pointers, terminal.terminal);
      outcome = 'WAKE_WISH';
    } else if (!terminal && compactionCircuit) {
      const compactions = this.trajectory(frame).compactions ?? 0;
      const turns = this.trajectory(frame).compaction_turns?.length ?? 0;
      const code = turns > 1 ? 'multi_turn_compaction' : 'repeated_compaction';
      await this.openCircuit(frame, code, null, pointers, `${compactions} native context compactions observed across ${turns} ${turns === 1 ? 'turn' : 'turns'}.`);
      outcome = code;
    } else {
      const rollup = this.trajectory(frame);
      const changedFiles = Object.keys(rollup.diff_file_digests ?? {}).length;
      // A cumulative turn diff (including an empty one after a revert) supersedes individual edits.
      const baseline = frame.state.baseline;
      const nativeChanged = rollup.last_diff_digest ? changedFiles > 0 : signals.nativeEdit;
      const start = baseline?.runId === frame.runId ? baseline.snapshot : signals.startingSnapshot && await signals.startingSnapshot;
      const treeChanged = !nativeChanged && terminal && start && auditFreshness(start, await auditSnapshot(frame.workspace)) === 'stale';
      if (!usable()) return;
      const changed = treeChanged || nativeChanged;
      const diff = signals.diff || (changed ? 'Native changes observed in this turn.' : '');
      let result: Evaluation;
      try {
        result = await this.evaluator.evaluate({
          contract: frame.contract, checkpoint: points.map((point) => point.kind + ': ' + point.summary).join('; '),
          messages: signals.messages, terminal: !!terminal, diff, tests: signals.tests, pointers,
          trajectory_rollup: trajectoryPacket(this.trajectory(frame), frame.contract),
        });
      } catch {
        result = { unavailable: 'failed', sentinel_error: true, code: 'unknown' };
      }
      if (!current() || this.hooks.guard(frame) === 'stale') return;
      const fault = 'unavailable' in result ? result : undefined;
      const last_at = new Date().toISOString();
      frame.state.sentinel = 'assessment' in result ? {
        status: 'healthy', consecutive_errors: 0, last_at, last_action: result.assessment.action,
      } : {
        status: result.code === 'keyless' ? 'keyless' : 'sentinel_error',
        consecutive_errors: (frame.state.sentinel?.consecutive_errors ?? 0) + 1,
        last_code: result.code,
        last_reason: diagnosticText(result.message, this.home ? credentialFilter(this.home) : undefined) ?? result.code,
        last_at,
      };
      this.hooks.save();
      if (!usable()) return;
      outcome = 'assessment' in result ? result.assessment.action : 'sentinel_error:' + result.code;
      const decision = 'assessment' in result ? result.assessment : undefined;
      const reviewNext = terminal && changed && decision?.action === 'WAKE_WISH' && decision.category === 'next_milestone';
      const fallback = terminal && decision?.action === 'CONTINUE_SILENT';
      const mandatoryAudit = !!(terminal && changed && fault);
      const audit = terminal && (decision?.action === 'AUDIT' || reviewNext ||
        mandatoryAudit || fallback && changed && !reportOrDecisionOnly(signals.messages.at(-1) ?? ''));
      if (reviewNext) {
        rollup.milestone = { turn: frame.turnId, evidence: [], next_milestone: true };
        this.hooks.save();
      }
      if (audit && frame.state.circuit_open && !mandatoryAudit) {
        const reason = 'Controller completed and needs review. Automatic audit paused: ' + frame.state.circuit_open;
        await this.emitWake(frame, 'WAKE_WISH', { action: 'WAKE_WISH', category: 'ineffective_correction', reason },
          null, false, pointers, terminal.terminal);
        outcome = 'WAKE_WISH';
      } else if (audit) {
        outcome = 'AUDIT';
        if (usable()) await this.hooks.audit(frame, hash(JSON.stringify(points.map((p) => p.key).sort())), () => usable(false), mandatoryAudit);
      } else if (decision?.action === 'WAKE_WISH' || fallback || terminal && fault) {
        const wake: Assessment = decision?.action === 'WAKE_WISH' ? decision : {
          action: 'WAKE_WISH', category: 'ambiguity', reason: fault ?
            'sentinel_error (' + fault.code + '): Controller completed. No current-turn changes were observed.' :
            'Controller completed. Sentinel result: ' + outcome +
            (changed ? '. The reply is a report or decision request.' : '. No current-turn changes were observed.'),
        };
        if (terminal) await this.emitWake(frame, 'WAKE_WISH', wake, null, false, pointers, terminal.terminal);
        else await this.wakeWish(frame, wake, null, pointers, undefined, undefined,
          'assessment' in result ? result.diagnostic_reason : undefined);
        outcome = 'WAKE_WISH';
      } else if (fault && (sentinelFaultTripsCircuit(policy, frame.state.sentinel.consecutive_errors, fault.code) ||
          points.some((point) => point.abnormal))) {
        await this.emitWake(frame, 'loop_error', null, null, true, pointers, outcome);
      }
    }
    if (current()) this.finish(frame, points, outcome);
  }

  private finish(frame: LoopFrame, points: Checkpoint[], outcome: string) {
    for (const point of points) frame.state.checkpoints![this.checkpointId(frame, point.key)] = { state: 'done', result: outcome };
    this.hooks.save();
  }

  private async wakeWish(frame: LoopFrame, ds: Assessment, verdict: 'PASS' | 'FAIL' | null, pointers: string[],
    detail?: string, current = this.usable(frame), diagnosticReason?: string) {
    const head = await gitHead(frame.workspace);
    if (!current()) return;
    if (ds.action === 'WAKE_WISH' && ds.category !== 'next_milestone' && !this.hasWakeBudget(frame)) {
      await this.openCircuit(frame, 'wake_limit', verdict, pointers, { ...ds, reason: diagnosticReason ?? ds.reason }, head);
    } else {
      await this.emitWake(frame, 'WAKE_WISH', ds, verdict, false, pointers, detail, head, current);
    }
  }
  private emitAuditPass(frame: LoopFrame, pointers: string[]) {
    return this.emitWake(frame, 'audit_pass', null, 'PASS', false, pointers);
  }

  private hasWakeBudget(frame: LoopFrame) {
    return (frame.state.wake_count ?? 0) < this.wakeLimit();
  }

  private wakeLimit() {
    return wishLoopTunable(this.config.wish_loop, 'max_wakes');
  }

  private reworkLimit() {
    return wishLoopTunable(this.config.wish_loop, 'max_rework');
  }

  private async openCircuit(frame: LoopFrame, code: CircuitCode, verdict: 'PASS' | 'FAIL' | null, pointers: string[],
    trigger: Assessment | string, head?: string | null) {
    const usable = this.usable(frame);
    const rollup = this.trajectory(frame);
    const compaction = code === 'multi_turn_compaction' || code === 'repeated_compaction';
    const limits = { max_wakes: this.wakeLimit(), max_rework: this.reworkLimit(),
      ...(compaction && { compactions: effectiveWishLoopPolicy(this.config.wish_loop).compaction_limit }) };
    const baseline = head === undefined ? await gitHead(frame.workspace) : head;
    if (!usable()) return;
    const credentialClean = this.home ? credentialFilter(this.home) : undefined;
    const clean = (text: string) => redactDiagnosticText(text, credentialClean);
    const summary = circuitSummaries[code];
    const reason = diagnosticText(typeof trigger === 'string' ? trigger : trigger.reason, credentialClean)
      ?.replace(/[\t\r\n]+/g, ' ').trimEnd() || summary;
    const trace = [...new Set([...pointers.map(pointer => clean(pointer).trim()).filter(pointer => pointer && pointer.length <= 4096),
      `/api/runs/${frame.runId}/events`])];
    const counters = { wake_count: frame.state.wake_count ?? 0, rework_count: reworkCount(frame.state),
      failed_audits: frame.state.failed_audits ?? 0, ...(compaction && {
        compactions: rollup.compactions ?? 0, compaction_turns: rollup.compaction_turns?.length ?? 0,
      }) };
    const circuit: WorkbenchCircuitDetail = { code, summary, reason, triggered_at: new Date().toISOString(),
      wake_event_id: null, pointers: trace, counters, limits };
    const reworkWake = code === 'rework_limit' && this.hasWakeBudget(frame);
    const decision: Assessment | null = reworkWake ? { action: 'WAKE_WISH', category: 'ineffective_correction', reason } :
      typeof trigger === 'string' ? null : { ...trigger, reason };
    await this.emitWake(frame, reworkWake ? 'WAKE_WISH' : 'circuit_open', decision, verdict,
      code === 'rework_limit' && !reworkWake, trace, code, baseline, undefined, circuit);
  }

  private async emitWake(frame: LoopFrame, type: WakeType, ds: Assessment | null, verdict: 'PASS' | 'FAIL' | null,
    forceNotify = false, pointers: string[] = [], detail?: string, head?: string | null, current = () => true,
    circuit?: WorkbenchCircuitDetail) {
    const generation = this.generation;
    const revision = this.revisions.get(frame.state);
    const currentGeneration = () => !this.closed && this.enabled && generation === this.generation && revision === this.revisions.get(frame.state);
    const git_head = head === undefined ? await gitHead(frame.workspace) : head;
    if (!currentGeneration() || !current()) return;
    const guard = this.hooks.guard(frame);
    const humanBlock = ['waiting_input', 'waiting_approval', 'desktop_trust', 'authentication'].includes(type);
    const terminalWake = type === 'WAKE_WISH' && ['completed', 'failed', 'interrupted'].includes(detail ?? '');
    const auditPass = type === 'audit_pass';
    const mode = this.config.wish_loop?.wake?.mode ?? 'last_dispatcher';
    const routed = isDispatcherWake(type) && (mode === 'relay' || mode === 'last_dispatcher');
    if (terminalWake) {
      if (guard === 'blocked' || guard === 'stale') return;
      forceNotify ||= !!frame.state.circuit_open || this.hooks.quiet(frame);
    }
    if (auditPass) {
      if (guard !== 'running' && guard !== 'exited' || frame.state.circuit_open) return;
      forceNotify = !routed;
    }
    if ((!humanBlock && !terminalWake && this.hooks.quiet(frame)) || (!forceNotify && (guard === 'blocked' || guard === 'stale'))) return;
    const intervention = type === 'WAKE_WISH' && !terminalWake && ds?.action === 'WAKE_WISH' && ds.category !== 'next_milestone';
    if (intervention) {
      if (!this.hasWakeBudget(frame)) return;
      frame.state.wake_count = (frame.state.wake_count ?? 0) + 1;
    }
    const state = this.trajectory(frame);
    const clean = this.diagnosticRedactor();
    const trajectory_rollup = trajectoryPacket(state, frame.contract);
    trajectory_rollup.progress = trajectory_rollup.progress.map(clean);
    trajectory_rollup.file_hotspots = trajectory_rollup.file_hotspots.map(({ file, ...entry }) => ({ file: clean(file), ...entry }));
    trajectory_rollup.repeated_work = trajectory_rollup.repeated_work.map(({ work, ...entry }) => ({ work: clean(work), ...entry }));
    trajectory_rollup.acceptance.evidence_pointers = trajectory_rollup.acceptance.evidence_pointers.map(clean);
    if (trajectory_rollup.acceptance.evidence !== undefined) {
      trajectory_rollup.acceptance.evidence = clean(trajectory_rollup.acceptance.evidence);
    }
    const context_pointers = circuit?.pointers ?? [...new Set([...pointers.map(clean),
      frame.runId && '/api/runs/' + frame.runId + '/events', ...frame.contract.context_pointers.slice(0, 4).map(clean)].filter(Boolean))];
    const dispatcher = routed ? this.hooks.lastDispatcher?.(frame) : undefined;
    const ds_assessment: Assessment | null = ds && { ...ds, reason: clean(ds.reason) };
    const newSession = ds_assessment?.action === 'WAKE_WISH' && ds_assessment.category === 'new_session';
    if (newSession) {
      const { attempted, pitfalls, baseline_pointers } = ds_assessment.memento;
      ds_assessment.memento = { attempted: attempted.map(clean), pitfalls: pitfalls.map(clean), baseline_pointers: baseline_pointers.map(clean) };
    }
    const packet: WakePacket = {
      event_id: randomUUID(), type, workspace: frame.workspace, session: frame.session, wish_session_key: frame.wishSessionKey,
      thread_id: frame.threadId, turn_id: frame.turnId || null, git_head, ds_assessment, audit_verdict: verdict,
      last_3_messages: this.forTurn(frame).messages.map((message) => clip(clean(message), 500)),
      context_pointers, trajectory_rollup,
      rework_count: reworkCount(frame.state), wake_count: frame.state.wake_count ?? 0,
      ...(detail && { detail: clean(detail) }),
      ...(dispatcher && { last_dispatcher: { ...dispatcher, ...(dispatcher.client_name && { client_name: clean(dispatcher.client_name) }) } }),
    };
    const auditPassReason = 'Independent audit PASS; ready to verify or advance.';
    if (type === 'WAKE_WISH' || routed || circuit) {
      const fields: Record<string, string> = { workspace: frame.workspace, session: frame.session, type,
        reason: auditPass ? auditPassReason : ds_assessment?.reason ?? circuit?.reason ?? packet.detail ?? type, status: guard, pointers: context_pointers.join(', ') };
      packet.report = clean(readPrompt(this.home, 'wakeReport').replace(/{{(workspace|session|type|reason|status|pointers)}}/g, (_, key: string) => fields[key]));
    }
    if (detail === 'failed' || detail === 'interrupted' || routed || type === 'circuit_open' || detail === 'rework_limit' || newSession) {
      packet.memento_draft = {
        tried_strategies: [...trajectory_rollup.progress.slice(-5), ...trajectory_rollup.repeated_work.slice(0, 3).map(({ work, count }) => work + ' (' + count + ' occurrences)')],
        failed_paths: (state.failures ?? []).map(clean),
        current_baseline: [...(git_head ? ['git:' + git_head] : []), ...context_pointers, '#/trajectory_rollup/acceptance'],
        common_cause: detail === 'multi_turn_compaction' ? 'Context compacted in multiple turns.' : detail === 'repeated_compaction' ?
          'Context compacted repeatedly in the same turn.' : detail === 'rework_limit' ?
          'Repeated independently audited failures exhausted bounded rework.' : detail === 'wake_limit' ?
          'Repeated intervention requests reached the binding limit.' : newSession ?
          'Fresh session requested. Compare the progress and audit evidence before changing direction.' : auditPass ? auditPassReason : ds_assessment?.reason ?? type,
      };
    }
    const record: WakeRecord = { packet };
    if (circuit) {
      if (circuit.counters) circuit.counters.wake_count = packet.wake_count;
      circuit.wake_event_id = packet.event_id;
      frame.state.circuit_open = circuit.code;
      frame.state.circuit_detail = circuit;
    }
    const existing = frame.state.wakes ?? [];
    frame.state.wakes = [...existing.filter((item, index) => index >= existing.length - 49 ||
      item.delivery?.result === 'sending' || requiresDesktopAck(item) && !item.desktop_ack_at), record];
    this.hooks.save();
    const progress = (delivery: Delivery) => {
      if (this.closed) return;
      record.delivery = delivery.attempts ? { ...delivery, attempts: delivery.attempts.map(({ reason, detail, ...attempt }) => ({ ...attempt,
        ...(reason !== undefined && { reason: clean(reason) }), ...(detail !== undefined && { detail: clean(detail) }),
      })) } : delivery;
      this.hooks.save();
    };
    const canRoute = () => currentGeneration() &&
      current() && (!auditPass || !frame.state.circuit_open) && !this.hooks.quiet(frame) &&
      ['running', 'exited'].includes(this.hooks.guard(frame)) && this.hooks.lastDispatcher?.(frame) === dispatcher;
    const relay = this.hooks.relay;
    const delivery = await this.wake.deliver(packet, forceNotify, { progress, canRoute,
      ...(routed && relay && { relay: () => relay(frame, packet, canRoute) }) });
    progress(delivery);
  }

  close() {
    this.closed = true;
    this.setEnabled(false);
  }
}

export function reworkCount(state?: LoopState) {
  return state?.rework_count ?? ((state?.failed_steers ?? 0) + (state?.failed_audits ?? 0));
}

export function sentinelState(state?: LoopState): SentinelState {
  return state?.sentinel ?? { status: 'idle', consecutive_errors: 0 };
}
