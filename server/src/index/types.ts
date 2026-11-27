import type { Harness, Usage } from '../../../shared/api.ts';

/** Compact per-call tool event (persisted in the index cache). t = epoch ms. */
export interface ToolEv {
  t: number;
  n: string;
  d?: number;
  e?: 1;
}

/** One model request (deduplicated). */
export interface ReqRec {
  id: string;
  t: number;
  m?: string;
  u: Usage;
}

export interface RecentTool {
  t: number;
  n: string;
  target?: string;
  e?: 1;
  d?: number;
  id?: string;
}

export interface RateWindowSnap {
  wm: number; // window minutes
  pct: number;
  resetsAt?: number; // epoch ms
}

export interface RateSnap {
  t: number;
  limitId: string;
  planType?: string;
  windows: RateWindowSnap[];
}

export interface RatePoint {
  t: number;
  limitId: string;
  wm: number;
  pct: number;
}

/** Incremental, JSON-serializable per-transcript aggregate. */
export interface SessionState {
  harness: Harness;
  id: string;
  kind: 'session' | 'subagent';
  parentId?: string;
  rootSessionId?: string;
  depth: number;
  agentRole?: string;
  agentNickname?: string;
  agentPath?: string;
  agentType?: string;
  cwd?: string;
  title?: string;
  startedAt?: number;
  lastActivityAt?: number;
  model?: string;
  models: string[];
  usage: Usage;
  requests: ReqRec[];
  toolEvents: ToolEv[];
  pending: Record<string, number>;
  toolCalls: number;
  errors: number;
  userPrompts: number;
  compactions: number;
  recentTools: RecentTool[];
  liveDetail?: string;
  lastContextTokens?: number;
  contextWindow?: number;
  // Claude
  seenMsg?: Record<string, 1>;
  nativeCostUsd?: number;
  lastStopReason?: string;
  spawnCount?: number;
  // Codex
  turnModels?: Record<string, string>;
  openTurns?: Record<string, number>;
  hasTUR?: boolean;
  tcPrev?: Usage;
  historyStart?: number | null;
  rateSnap?: RateSnap[];
  ratePoints?: RatePoint[];
  source?: string;
  originator?: string;
  forkedFrom?: string;
  antigravityRateLimitAt?: number;
}

export interface FileEntry {
  path: string;
  harness: Harness;
  size: number;
  mtimeMs: number;
  offset: number;
  pv: number; // parser version
  state: SessionState;
  zst?: { status: 'ok' | 'partial' | 'undecodable'; error?: string };
  antigravityFile?: { identity: string; anchors: string };
  error?: string;
}

export const PARSER_VERSION = 6;
