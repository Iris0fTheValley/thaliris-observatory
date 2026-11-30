import type { RunStreamEvent, WorkbenchSessionInput, WorkbenchTurnResult, WorkbenchUpload } from '../../../shared/api.ts';
import type { HandoffBoundary } from '../wish/handoff.ts';

export interface OpenSessionOptions {
  workspace: string;
  session: string;
  mode: WorkbenchSessionInput['mode'];
  model?: string;
  reasoningEffort?: string;
}

export interface BackendTurn extends Pick<OpenSessionOptions, 'mode' | 'model' | 'reasoningEffort'> {
  text: string;
  attachments: WorkbenchUpload[];
  contextPointers: string[];
  onLateFirstTurn?: (outcome: WorkbenchTurnResult | FirstTurnRejected) => void;
}

export class FirstTurnRejected extends Error {
  readonly code: string;
  constructor(message: string, code = 'first_turn_rejected') { super(message); this.code = code; }
}

export type BackendTurnReceipt = WorkbenchTurnResult & { firstTurnFailure?: { code: string; detail?: string } };

export interface BackendSession extends OpenSessionOptions {
  sessionId: string | null;
  runId?: string;
  status: string;
  boundary?: HandoffBoundary;
}

export interface BackendPlugin {
  openSession(opts: OpenSessionOptions): Promise<BackendSession>;
  sendTurn(session: BackendSession, turn: BackendTurn): Promise<BackendTurnReceipt>;
  streamEvents(session: BackendSession, onEvent: (event: RunStreamEvent) => void): () => void;
  closeSession(session: BackendSession, releaseOwnedTransport?: boolean): Promise<void>;
  compactSession?(session: BackendSession): Promise<void>;
  openNative?(session: BackendSession): Promise<unknown>;
}

export const busySession = (status?: string) => ['starting', 'running', 'waiting_input', 'waiting_approval', 'accepted', 'unknown', 'compacting'].includes(status ?? '');

export function attachmentText(text: string, attachments: WorkbenchUpload[]) {
  return attachments.length ? text + '\n\nAttached local files:\n' + attachments.map(file => JSON.stringify(file.absolutePath)).join('\n') : text;
}
