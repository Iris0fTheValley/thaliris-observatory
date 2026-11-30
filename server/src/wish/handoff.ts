import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HandoffReason, WorkbenchHandoffArchive, WorkbenchHandoffPolicy } from '../../../shared/api.ts';
import { workbenchConfig, type Runtime } from '../config.ts';
import { indexedMemory } from '../plugins/files.ts';
import { gitHead } from './audit-snapshot.ts';
import type { WishContract } from './bridge.ts';
import { prepareDispatchContext } from './context-prep.ts';
import { localKey } from './evaluator.ts';
import { inspectWorkspace } from './inspect.ts';
import type { WorkspaceSentinelOptions } from './memory-maintainer.ts';
import { trajectoryPacket, type TrajectoryState } from './trajectory.ts';
import { redactDiagnosticText } from './wake.ts';
import { resolveWebhookSecret } from './webhook-secret.ts';

export type { HandoffReason };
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

export function handoffPolicy(rt: Runtime): WorkbenchHandoffPolicy {
  const c = workbenchConfig(rt.config);
  return { enabled: c.handoff_enabled, contextRatio: c.handoff_context_ratio, idleMs: c.handoff_idle_ms,
    onAuditPass: c.handoff_on_audit_pass, fallbackTokenBudget: c.handoff_fallback_token_budget,
    fallbackMessageLimit: c.handoff_fallback_message_limit };
}

export function handoffReason(rt: Runtime, boundary: HandoffBoundary | undefined, now = Date.now()): HandoffReason | undefined {
  const c = workbenchConfig(rt.config);
  if (!c.handoff_enabled || !boundary?.completedAt) return;
  if (c.handoff_on_audit_pass && boundary.milestone) return 'audit_pass';
  if (boundary.contextTokens !== undefined && boundary.contextWindow && boundary.contextTokens / boundary.contextWindow >= c.handoff_context_ratio) return 'context';
  if (!boundary.contextWindow && boundary.contextMessageCount !== undefined && (
    (boundary.contextTokens ?? 0) >= c.handoff_fallback_token_budget ||
    boundary.contextMessageCount >= c.handoff_fallback_message_limit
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
const archiveDigest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const messageBytes = (messages: readonly HandoffMessage[], clean: (text: string) => string) =>
  JSON.stringify(messages.map(({ role, content }) => ({ role, content: clean(content) })), null, 2) + '\n';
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
    adapters?: Pick<WorkspaceSentinelOptions, 'fetcher' | 'getKey' | 'onDiagnostic'>): Promise<HandoffPacket> {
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
  const filter = credentialFilter(rt.home);
  const clean = (text: string) => redactDiagnosticText(text, filter);
  const body = {
    version: 1 as const,
    prior: { workspace: source.workspace, session: source.session, session_id: source.sessionId,
      run_id: source.runId ?? null, archive_id: source.priorArchiveId ?? null,
      ...(source.messages && { transcript_path: messageArchive(rt, messageBytes(source.messages, clean)) }) },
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
  const sanitized = sanitizeHandoffBody(body, clean);
  const archive_id = archiveDigest(JSON.stringify(sanitized));
  return { ...sanitized, archive_id };
}

export type HandoffPacket = Omit<WorkbenchHandoffArchive, 'transcriptAvailable'>;

export function credentialFilter(home: string) {
  const raw = localKey(home);
  const secrets = [typeof raw === 'string' ? raw.trim() : '', resolveWebhookSecret(home)].filter((v): v is string => !!v);
  return (text: string) => secrets.reduce((clean, secret) => clean.replaceAll(secret, '[redacted]'), text);
}

function sanitizeHandoffBody<T extends Omit<HandoffPacket, 'archive_id'>>(packet: T, clean: (text: string) => string): T {
  const { memento } = packet;
  return {
    ...packet,
    goal: clean(packet.goal), autonomy: clean(packet.autonomy),
    acceptance: packet.acceptance.map(({ criterion, state, evidence }) => ({
      criterion: clean(criterion), state, evidence: evidence === null ? null : clean(evidence),
    })),
    remaining_or_unknown: packet.remaining_or_unknown.map(clean),
    changed_files: packet.changed_files?.map(clean) ?? null, context_pointers: packet.context_pointers.map(clean),
    memento: { progress: memento.progress.map(clean), tried_strategies: memento.tried_strategies.map(clean),
      pitfalls: memento.pitfalls.map(clean), new_memory_entries: memento.new_memory_entries?.map(clean) ?? null },
  };
}

function safeArchiveDirectory(dir: string) {
  return fs.lstatSync(dir).isDirectory() && fs.realpathSync.native(dir) === dir;
}

const validArchiveId = (id: unknown): id is string => typeof id === 'string' && id.length === 64 && /^[0-9a-f]+$/.test(id);
const handoffReasons = new Set<HandoffReason>(['idle', 'context', 'audit_pass', 'new', 'handoff', 'compact', 'backend_changed']);
const acceptanceStates = new Set<HandoffPacket['acceptance'][number]['state']>(['unknown', 'in_progress', 'reported', 'verified', 'failed']);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isHandoffReason = (value: unknown): value is HandoffReason => handoffReasons.has(value as HandoffReason);
const isGitHead = (value: unknown): value is string =>
  isText(value) && (value.length === 40 || value.length === 64) && /^[0-9a-f]+$/.test(value);

function isAcceptanceItem(value: unknown): value is HandoffPacket['acceptance'][number] {
  return isRecord(value) && isText(value.criterion) &&
    acceptanceStates.has(value.state as HandoffPacket['acceptance'][number]['state']) &&
    (value.evidence === null || isText(value.evidence));
}

function readPacket(dir: string, archiveId: string): HandoffPacket | undefined {
  try {
    const file = path.join(dir, archiveId + '.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return;
    const packet: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(packet) || packet.version !== 1 || packet.archive_id !== archiveId) return;
    // The writer hashes the compact JSON body in property order before adding the ID.
    const { archive_id, ...body } = packet;
    if (archiveDigest(JSON.stringify(body)) !== archive_id) return;
    const { prior, reason, goal, autonomy, acceptance, remaining_or_unknown, git_head, changed_files,
      changed_files_incomplete, context_pointers, memento } = body;
    if (!isRecord(prior) || !isText(prior.workspace) || !isText(prior.session) || !isText(prior.session_id) ||
        (prior.run_id !== null && !isText(prior.run_id)) || (prior.archive_id !== null && !validArchiveId(prior.archive_id)) ||
        (prior.transcript_path !== undefined && !isText(prior.transcript_path))) return;
    if (!isHandoffReason(reason) || !isText(goal) || !isText(autonomy) ||
        !Array.isArray(acceptance) || !acceptance.every(isAcceptanceItem) || !isTextList(remaining_or_unknown) ||
        (git_head !== null && !isGitHead(git_head)) || (changed_files !== null && !isTextList(changed_files)) ||
        typeof changed_files_incomplete !== 'boolean' || !isTextList(context_pointers)) return;
    if (!isRecord(memento) || !isTextList(memento.progress) || !isTextList(memento.tried_strategies) ||
        !isTextList(memento.pitfalls) || (memento.new_memory_entries !== null && !isTextList(memento.new_memory_entries))) return;
    return {
      version: 1, archive_id: archiveId,
      prior: { workspace: prior.workspace, session: prior.session, session_id: prior.session_id,
        run_id: prior.run_id, archive_id: prior.archive_id,
        ...(prior.transcript_path !== undefined && { transcript_path: prior.transcript_path }) },
      reason, goal, autonomy,
      acceptance: acceptance.map(({ criterion, state, evidence }) => ({ criterion, state, evidence })),
      remaining_or_unknown, git_head, changed_files, changed_files_incomplete, context_pointers,
      memento: { progress: memento.progress, tried_strategies: memento.tried_strategies,
        pitfalls: memento.pitfalls, new_memory_entries: memento.new_memory_entries },
    };
  } catch { /* Missing and unreadable archives are unavailable. */ }
}

function hasArchivedTranscript(dir: string, file: string | undefined) {
  if (!file) return false;
  const name = path.basename(file);
  const suffix = '.messages.json';
  const digest = name.slice(0, -suffix.length);
  if (!name.endsWith(suffix) || !validArchiveId(digest) || path.join(dir, name) !== file) return false;
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.nlink === 1 && archiveDigest(fs.readFileSync(file)) === digest;
  } catch { return false; }
}

export function readArchivedHandoff(rt: Runtime, archiveId: string): WorkbenchHandoffArchive | undefined {
  if (!validArchiveId(archiveId)) return;
  try {
    const dir = archiveDirectory(rt);
    if (!safeArchiveDirectory(dir)) return;
    const packet = readPacket(dir, archiveId);
    if (!packet) return;
    const filter = credentialFilter(rt.home);
    const clean = (text: string) => redactDiagnosticText(text, filter);
    const { prior } = packet;
    return {
      ...sanitizeHandoffBody(packet, clean),
      prior: { workspace: clean(prior.workspace), session: clean(prior.session), session_id: clean(prior.session_id),
        run_id: prior.run_id === null ? null : clean(prior.run_id), archive_id: prior.archive_id,
        ...(prior.transcript_path !== undefined && { transcript_path: clean(prior.transcript_path) }) },
      transcriptAvailable: hasArchivedTranscript(dir, prior.transcript_path),
    };
  } catch { /* Missing and unsafe archive directories are unavailable. */ }
}

export function* archivedHandoffLinks(rt: Runtime) {
  try {
    const dir = archiveDirectory(rt);
    if (!safeArchiveDirectory(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!validArchiveId(id)) continue;
      const packet = readPacket(dir, id);
      if (packet) yield { id, prior: packet.prior, reason: packet.reason };
    }
  } catch { /* A missing archive directory has no links. */ }
}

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
  if (!safeArchiveDirectory(dir)) throw new Error('Unsafe handoff archive directory');
  if (messages) {
    const filter = credentialFilter(rt.home);
    const bytes = messageBytes(messages, text => redactDiagnosticText(text, filter));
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
