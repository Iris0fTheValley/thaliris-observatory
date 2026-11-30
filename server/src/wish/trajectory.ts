import { createHash } from 'node:crypto';
import { DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import type { WishContract } from './bridge.ts';

type Count = { count: number; turns: number; last_turn: string; since_edit?: number };
const { fileHotspotSingleTurnCount, repeatedWorkSingleTurnCount } = DEFAULT_WISH_LOOP as typeof DEFAULT_WISH_LOOP & {
  fileHotspotSingleTurnCount: number;
  repeatedWorkSingleTurnCount: number;
};
type Acceptance = {
  state: 'in_progress' | 'verification_passed' | 'verification_failed' | 'milestone_reported' | 'audit_passed' | 'audit_failed';
  evidence?: string;
};
type CriterionState = 'unknown' | 'in_progress' | 'reported' | 'verified' | 'failed';
type Criterion = { id: string; state: CriterionState; evidence?: string };
type AcceptanceLedger = { contract_sha256: string; scope_sha256: string; items: Criterion[] };

export interface TrajectoryRollup {
  progress: string[];
  file_hotspots: { file: string; count: number; turns: number }[];
  repeated_work: { work: string; count: number; turns: number }[];
  acceptance: Acceptance & {
    contract_sha256: string;
    items: { id: string; state: CriterionState; evidence?: number }[];
    evidence_pointers: string[];
  };
}

export interface TrajectoryState {
  progress?: string[];
  file_counts?: Record<string, Count>;
  work_counts?: Record<string, Count>;
  acceptance?: Acceptance;
  acceptance_ledger?: AcceptanceLedger;
  milestone?: { turn: string; evidence: string[]; next_milestone: boolean };
  compaction_turns?: string[];
  compactions?: number;
  compaction_alias?: { method: string; id?: string };
  failures?: string[];
  event_turn?: string;
  seen_events?: string[];
  diff_file_digests?: Record<string, string>;
  diff_fingerprint?: string;
  last_diff_digest?: string;
  steps?: number;
}

export function clip(value: string, budget: number) {
  let used = 0;
  let result = '';
  for (const char of value) {
    used += Buffer.byteLength(JSON.stringify(char).slice(1, -1));
    if (used > budget) return result + '…';
    result += char;
  }
  return result;
}

const digest = (value: unknown, encoding: 'hex' | 'base64url' = 'hex') =>
  createHash('sha256').update(JSON.stringify(value)).digest(encoding);

export const contractKey = (contract: WishContract) => digest([contract.goal, contract.acceptance, contract.autonomy]);

function ledgerFor(state: TrajectoryState, contract: WishContract): AcceptanceLedger {
  const contract_sha256 = contractKey(contract);
  const previous = state.acceptance_ledger;
  if (previous?.contract_sha256 === contract_sha256) return previous;
  const scope_sha256 = digest([contract.goal, contract.autonomy]);
  const prior = new Map((previous?.scope_sha256 === scope_sha256 ? previous.items : []).map((item) => [item.id, item]));
  const occurrences = new Map<string, number>();
  const items = contract.acceptance.map((criterion): Criterion => {
    const hash = digest(criterion, 'base64url');
    const occurrence = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, occurrence);
    const id = `${hash}.${occurrence}`;
    return prior.get(id) ?? { id, state: 'unknown' };
  });
  return { contract_sha256, scope_sha256, items };
}

export function syncAcceptance(state: TrajectoryState, contract: WishContract) {
  const ledger = ledgerFor(state, contract);
  if (state.acceptance_ledger && state.acceptance_ledger !== ledger) state.acceptance = { state: 'in_progress' };
  return state.acceptance_ledger = ledger;
}

export function recordCriterionTest(state: TrajectoryState, ledger: AcceptanceLedger, contract: WishContract,
  command: string, failed: boolean, evidence: string) {
  const index = contract.acceptance.indexOf(command);
  if (index < 0 || index !== contract.acceptance.lastIndexOf(command)) return;
  const criterion = ledger.items[index];
  if (!failed && criterion.state !== 'unknown' && criterion.state !== 'failed') return;
  const items = ledger.items.slice();
  items[index] = { id: criterion.id, state: failed ? 'failed' : 'in_progress', evidence };
  state.acceptance_ledger = { ...ledger, items };
}

export function verifyAcceptance(state: TrajectoryState, ledger: AcceptanceLedger, evidence: string) {
  state.acceptance_ledger = { ...ledger, items: ledger.items.map(({ id }) => ({ id, state: 'verified', evidence })) };
}

export function recordProgress(state: TrajectoryState, text: string) {
  const message = clip(text.replace(/\s+/g, ' ').trim(), 220);
  if (message && state.progress?.at(-1) !== message) state.progress = [...(state.progress ?? []).slice(-7), message];
}

export function clearMilestonePressure(state: TrajectoryState) {
  delete state.progress;
  delete state.work_counts;
  delete state.steps;
  delete state.milestone;
  delete state.compaction_turns;
  delete state.compactions;
  delete state.compaction_alias;
}

export function clearTrajectoryPressure(state: TrajectoryState) {
  clearMilestonePressure(state);
  delete state.file_counts;
  delete state.acceptance;
  delete state.failures;
  delete state.diff_file_digests;
  delete state.diff_fingerprint;
  delete state.last_diff_digest;
}

export function recordCount(counts: Record<string, Count>, key: string, turn: string) {
  const entry = Object.hasOwn(counts, key) ? counts[key] : undefined;
  if (!entry && Object.keys(counts).length >= 128) {
    const oldest = Object.keys(counts).find((name) => counts[name].last_turn !== turn) ?? Object.keys(counts)[0];
    delete counts[oldest];
  }
  Object.defineProperty(counts, key, { enumerable: true, writable: true, configurable: true, value: {
    count: (entry?.count ?? 0) + 1,
    turns: (entry?.turns ?? 0) + Number(entry?.last_turn !== turn),
    last_turn: turn,
    ...(entry?.since_edit !== undefined && { since_edit: (entry.last_turn === turn ? entry.since_edit : 0) + 1 }),
  } });
}

export function advanceWorkAfterEdit(state: TrajectoryState, turn: string) {
  for (const entry of Object.values(state.work_counts ?? {})) {
    if (entry.last_turn === turn) entry.since_edit = 0;
  }
}

export function trajectoryPacket(state: TrajectoryState, contract: WishContract): TrajectoryRollup {
  const rank = (counts: Record<string, Count> | undefined, singleTurnMin: number, sameTurnCount = (value: Count) => value.count) =>
    Object.entries(counts ?? {})
      .map(([key, value]) => ({ key, turns: value.turns, count: value.turns >= 2 ? value.count : sameTurnCount(value) }))
      .filter(({ turns, count }) => turns >= 2 || count >= singleTurnMin)
      .sort((a, b) => b.turns - a.turns || b.count - a.count).slice(0, 8);
  const ledger = ledgerFor(state, contract);
  const acceptance: Acceptance = state.acceptance && state.acceptance.state !== 'milestone_reported'
    ? state.acceptance : { state: 'in_progress' };
  const evidence_pointers = [...new Set(ledger.items.flatMap(({ evidence }) => evidence ? [evidence] : []))];
  return {
    progress: (state.progress ?? []).slice(-8),
    file_hotspots: rank(state.file_counts, fileHotspotSingleTurnCount).map(({ key: file, count, turns }) => ({ file, count, turns })),
    repeated_work: rank(state.work_counts, repeatedWorkSingleTurnCount, ({ since_edit, count }) => since_edit ?? count)
      .map(({ key: work, count, turns }) => ({ work, count, turns })),
    acceptance: {
      ...acceptance, contract_sha256: ledger.contract_sha256,
      items: ledger.items.map(({ id, state, evidence }) => ({ id, state, ...(evidence && { evidence: evidence_pointers.indexOf(evidence) }) })),
      evidence_pointers,
    },
  };
}
