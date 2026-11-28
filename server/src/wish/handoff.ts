import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_HANDOFF } from '../../../shared/defaults.mjs';
import { workbenchConfig, type Config, type Runtime } from '../config.ts';
import { indexedMemory } from '../plugins/files.ts';
import { gitHead } from './audit-snapshot.ts';
import type { WishContract } from './bridge.ts';
import { prepareDispatchContext } from './context-prep.ts';
import { inspectWorkspace } from './inspect.ts';
import type { WorkspaceSentinelOptions } from './memory-maintainer.ts';
import { trajectoryPacket, type TrajectoryState } from './trajectory.ts';

export type HandoffReason = 'idle' | 'context' | 'audit_pass' | 'new' | 'handoff' | 'compact' | 'backend_changed';
export interface HandoffBoundary {
  completedAt?: number;
  completedTurnId?: string;
  contextTokens?: number;
  contextWindow?: number;
  contextMessageCount?: number;
  contextTurnId?: string;
  milestone?: boolean;
  scheduled?: 'context' | 'audit_pass';
}

export function contextUsage(value: unknown): Pick<HandoffBoundary, 'contextTokens' | 'contextWindow'> {
  const usage = value as { last?: { totalTokens?: number }; modelContextWindow?: number } | undefined;
  const contextTokens = usage?.last?.totalTokens;
  const contextWindow = usage?.modelContextWindow;
  if (typeof contextTokens !== 'number' || !Number.isFinite(contextTokens) || contextTokens < 0) return {};
  return typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
    ? { contextTokens, contextWindow } : { contextTokens };
}

type ContextFallbackLimits = {
  handoff_fallback_token_budget: number;
  handoff_fallback_message_limit: number;
};
const fallbackDefaults = DEFAULT_HANDOFF as typeof DEFAULT_HANDOFF & Readonly<ContextFallbackLimits>;

function fallbackLimit(config: Config, key: keyof ContextFallbackLimits) {
  const value = (config as Config & Partial<ContextFallbackLimits>)[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallbackDefaults[key];
}

export function handoffReason(rt: Runtime, boundary: HandoffBoundary | undefined, now = Date.now()): HandoffReason | undefined {
  const c = workbenchConfig(rt.config);
  if (!c.handoff_enabled || !boundary?.completedAt) return;
  if (c.handoff_on_audit_pass && boundary.milestone) return 'audit_pass';
  if (boundary.contextTokens !== undefined && boundary.contextWindow && boundary.contextTokens / boundary.contextWindow >= c.handoff_context_ratio) return 'context';
  if (!boundary.contextWindow && boundary.contextMessageCount !== undefined && (
    (boundary.contextTokens ?? 0) >= fallbackLimit(rt.config, 'handoff_fallback_token_budget') ||
    boundary.contextMessageCount >= fallbackLimit(rt.config, 'handoff_fallback_message_limit')
  )) return 'context';
  if (c.handoff_idle_ms && now - boundary.completedAt >= c.handoff_idle_ms) return 'idle';
}

export function handoffDelay(rt: Runtime, boundary: HandoffBoundary | undefined, now = Date.now()) {
  if (handoffReason(rt, boundary, now)) return 0;
  const config = workbenchConfig(rt.config);
  if (config.handoff_enabled && config.handoff_idle_ms && boundary?.completedAt) {
    return boundary.completedAt + config.handoff_idle_ms - now;
  }
}

export function scheduleHandoff(rt: Runtime, boundary: HandoffBoundary) {
  const reason = handoffReason(rt, boundary);
  boundary.scheduled = reason === 'context' || reason === 'audit_pass' ? reason : undefined;
}

export function noteHandoffCompletion(rt: Runtime, boundary: HandoffBoundary, turnId: string, completedAt: number) {
  if (boundary.completedTurnId === turnId) return;
  if (boundary.contextTurnId !== turnId) {
    delete boundary.contextTokens;
    delete boundary.contextWindow;
  }
  Object.assign(boundary, { completedAt, completedTurnId: turnId, milestone: false });
  scheduleHandoff(rt, boundary);
}

export interface CompactBoundary { turnId?: string; observed?: boolean }

export function compactionComplete(state: CompactBoundary, event: { method?: string; params?: any }) {
  const p = event.params ?? {};
  const isCompaction = event.method === 'thread/compacted' || event.method === 'item/completed' && p.item?.type === 'contextCompaction';
  const turnId = p.turnId ?? p.turn?.id;
  if (event.method === 'thread/compacted' && !turnId && !state.turnId) return true;
  if (isCompaction && typeof turnId === 'string' && (!state.turnId || state.turnId === turnId)) {
    state.turnId = turnId;
    state.observed = true;
  }
  if (event.method !== 'turn/completed' || !['completed', 'failed', 'interrupted'].includes(p.turn?.status)) return false;
  if (state.turnId && state.turnId !== turnId) return false;
  return state.observed === true || Array.isArray(p.turn?.items) && p.turn.items.some((item: any) => item?.type === 'contextCompaction');
}

export interface HandoffSource {
  workspace: string;
  session: string;
  sessionId: string;
  runId?: string;
  contract: WishContract;
  trajectory?: TrajectoryState;
  memoryAtStart?: string[];
  priorArchiveId?: string;
  messages?: readonly HandoffMessage[];
}

export interface HandoffMessage { role: 'user' | 'assistant'; content: string }

const archiveDirectory = (rt: Runtime) => path.join(fs.realpathSync.native(rt.home), 'workbench-handoffs');
const archiveDigest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const messageBytes = (messages: readonly HandoffMessage[]) => JSON.stringify(messages, null, 2) + '\n';
const messageArchive = (rt: Runtime, bytes: string) => path.join(archiveDirectory(rt), archiveDigest(bytes) + '.messages.json');

async function changedFiles(rt: Runtime, workspace: string) {
  try {
    const result = await inspectWorkspace(workspace, { operation: 'git_status', limit: 16000 }, rt.config.claudeHome);
    const page = result as { text?: string; next_offset?: number | null };
    const names = (page.text ?? '').split('\n').flatMap(line => {
      if (line.length < 4) return [];
      try { return [JSON.parse(line.slice(3)) as string]; }
      catch { return []; }
    });
    return { names: [...new Set(names)].sort().slice(0, 100), incomplete: names.length > 100 || page.next_offset != null };
  } catch { return { names: null, incomplete: true }; }
}

export async function buildHandoff(rt: Runtime, source: HandoffSource, reason: HandoffReason,
    adapters?: Pick<WorkspaceSentinelOptions, 'fetcher' | 'getKey' | 'onDiagnostic'>) {
  const [prepared, git_head, files] = await Promise.all([
    prepareDispatchContext({ ...adapters, workspace: source.workspace, contract: source.contract, config: rt.config.wish_loop, home: rt.home }),
    gitHead(source.workspace),
    changedFiles(rt, source.workspace),
  ]);
  const rollup = trajectoryPacket(source.trajectory ?? {}, source.contract);
  const originalMemory = new Set(source.memoryAtStart);
  const memory = [...indexedMemory(source.workspace).keys()].sort();
  const context_pointers = [...new Set([...source.contract.context_pointers, ...prepared, ...rollup.acceptance.evidence_pointers,
    ...(memory.length ? [path.posix.join('.agent-memory', 'INDEX.md')] : [])])];
  const body = {
    version: 1,
    prior: { workspace: source.workspace, session: source.session, session_id: source.sessionId,
      run_id: source.runId ?? null, archive_id: source.priorArchiveId ?? null,
      ...(source.messages && { transcript_path: messageArchive(rt, messageBytes(source.messages)) }) },
    reason,
    goal: source.contract.goal,
    autonomy: source.contract.autonomy,
    acceptance: source.contract.acceptance.map((criterion, index) => ({
      criterion, state: rollup.acceptance.items[index]?.state ?? 'unknown',
      evidence: rollup.acceptance.evidence_pointers[rollup.acceptance.items[index]?.evidence ?? -1] ?? null,
    })),
    remaining_or_unknown: source.contract.acceptance.filter((_, index) => rollup.acceptance.items[index]?.state !== 'verified'),
    git_head,
    changed_files: files.names,
    changed_files_incomplete: files.incomplete,
    context_pointers,
    memento: {
      progress: rollup.progress,
      tried_strategies: rollup.repeated_work.map(item => item.work),
      pitfalls: source.trajectory?.failures ?? [],
      new_memory_entries: source.memoryAtStart ? memory.filter(entry => !originalMemory.has(entry)) : null,
    },
  };
  const archive_id = archiveDigest(JSON.stringify(body));
  return { ...body, archive_id };
}

export type HandoffPacket = Awaited<ReturnType<typeof buildHandoff>>;

function writeArchive(file: string, bytes: string) {
  try { fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size !== Buffer.byteLength(bytes) || fs.readFileSync(file, 'utf8') !== bytes) {
      throw new Error('Handoff archive collision; existing bytes preserved');
    }
  }
}

export function archiveHandoff(rt: Runtime, packet: HandoffPacket, messages?: readonly HandoffMessage[]) {
  const dir = archiveDirectory(rt);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) throw new Error('Unsafe handoff archive directory');
  if (messages) {
    const bytes = messageBytes(messages);
    const file = messageArchive(rt, bytes);
    if (file !== packet.prior.transcript_path) throw new Error('Handoff transcript changed during archive preparation');
    writeArchive(file, bytes);
  }
  writeArchive(path.join(dir, packet.archive_id + '.json'), JSON.stringify(packet, null, 2) + '\n');
  return packet.archive_id;
}

export function handoffText(packet: HandoffPacket) {
  return 'Session continuity evidence. Preserve the current human task and authority. Verify claims and unresolved work before proceeding.\n' + JSON.stringify(packet);
}

export const continuityInstruction = 'Use this packet and its linked artifacts as continuity evidence. Preserve the existing human authorization, goal, scope, constraints, autonomy and acceptance. Verify progress and resume any unfinished authorized work now. Keep the same authorization after a milestone PASS. When the existing task is complete, report the result and stop.';
