import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionId } from './dispatcher.ts';
import type { LastDispatcher } from './dispatcher.ts';
import { pathIdentity } from './workspace.ts';
import { credentialFilter } from './handoff.ts';
import { diagnosticText, relayErrorDetail, wishSessionKey } from './wake.ts';
import type { WakePacket } from './wake.ts';

export type RelayKind = 'claude-code' | 'antigravity' | 'codex-desktop' | 'dsh';
export type DesktopVisibility = 'visible' | 'openable' | 'unknown' | 'unavailable';
export type ActiveWishPeer = { kind: RelayKind; session_id: string; workspace: string; updated_at: string; desktop_visibility: DesktopVisibility };
export type RelayInput = { sender: 'user' | 'system'; text: string; switch_to?: RelayKind; event_id?: string };
export type RelayBinding = {
  workspace: string; session: string; threadId: string; last_dispatcher?: LastDispatcher; dispatcher_sequence?: number;
  active_wish_peer?: ActiveWishPeer; relay_transcript?: string;
};
export type RelayPacket = Omit<WakePacket, 'last_dispatcher'> & {
  relay: Pick<RelayInput, 'sender' | 'text'>; target_session_id?: string;
  fallback_from?: NonNullable<WakePacket['fallback_from']> & { may_have_executed?: true };
};
export type RelayFailure = { status: 'failed' | 'unknown' | 'blocked'; reason: string; detail?: string; http_status?: number; terminal_code?: string; blocking_event_id?: string };
export type RelayCompletion = { status: 'completed' | 'accepted'; session_id: string; result: string; desktop_visibility: DesktopVisibility };
export type RelayOutcome = RelayFailure | RelayCompletion;
export type RelayOpen = {
  status: 'opened' | 'handoff' | 'unavailable' | 'blocked' | 'unknown'; reason?: string; peer: ActiveWishPeer;
  desktop_project_id?: string; conversation_id?: string; controller_thread_id?: string; wish_peer_thread_id?: string;
  controller_release?: 'unsubscribed' | 'released';
};
type UnlockRequest = { event_id: string; wish_session_key: string; workspace: string; blocking_event_id?: string };
export type RelayDriver = { unlock?(request: UnlockRequest, canSend: () => boolean): Promise<{ cleared: boolean }>; send(packet: RelayPacket, canSend: () => boolean): Promise<RelayOutcome>; receipt?(packet: RelayPacket, canSend: () => boolean): Promise<RelayOutcome | undefined>; recover?(packet: RelayPacket, failure: RelayFailure, canSend: () => boolean): Promise<void>; open?(peer: ActiveWishPeer, canOpen: () => boolean): Promise<RelayOpen> };
type RelayEventBase = { event_id: string; ts: string };
export type RelayEntry = RelayEventBase & (
  | { sender: RelayInput['sender']; text: string; switch_to?: RelayKind; turn_id?: string | null; source_sequence?: number; wish_session_key?: string; retry_of?: string }
  | { sender: 'fallback'; from: RelayKind; to: RelayKind; reason: string; fallback_reason?: string; may_have_executed?: true }
  | { sender: 'peer'; kind: RelayKind; session_id: string; text: string; desktop_visibility: DesktopVisibility; source_sequence?: number; superseded?: true; delivery_state?: 'accepted' }
  | { sender: 'relay'; kind?: RelayKind; target_session_id?: string; status: 'sending' | RelayFailure['status']; reason?: string; detail?: string; http_status?: number; terminal_code?: string; blocking_event_id?: string; source_sequence?: number; final?: true }
);
export type RelayResult = RelayOutcome & { event_id: string; kind?: RelayKind; deduplicated?: true };

export function relayKind(value: unknown): RelayKind | undefined {
  if (value === 'codex-cli' || value === 'codex-desktop') return 'codex-desktop';
  if (value === 'claude-desktop' || value === 'claude-code') return 'claude-code';
  if (value === 'antigravity' || value === 'dsh') return value;
}

export function relayEventId(value: unknown) {
  if (typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) return value.toLowerCase();
}

export function desktopVisibility(value: unknown): DesktopVisibility | undefined {
  if (value === 'visible' || value === 'openable' || value === 'unavailable' || value === 'unknown') return value;
}

const recoverable = new Set(['webhook_connection_failed', 'sidecar_unreachable', 'timeout', 'agentapi_timeout',
  'agentapi_spawn_failed', 'agentapi_unavailable', 'agentapi_nonzero_exit', 'agentapi_interrupted', 'webhook_secret_missing',
  'invalid_signature', 'invalid_session', 'native_transport_disconnected', 'claude_spawn_failed']);
const authentication = new Set(['http_401', 'http_403', 'authentication_failed', 'agentapi_authentication', 'authentication', 'unauthorized']);
const quota = new Set(['quota', 'agentapi_quota', 'http_429', 'rate_limit', 'insufficient_quota']);

export function delivered(result: RelayOutcome): result is RelayCompletion {
  return result.status === 'completed' || result.status === 'accepted';
}

export function classifyRelayFailure(failure: RelayFailure) {
  if (failure.status === 'blocked' || ['waiting_input', 'waiting_approval', 'desktop_trust', 'source_no_longer_current'].includes(failure.reason)) return 'blocked';
  if (quota.has(failure.reason) || failure.http_status === 429) return 'quota_exhausted';
  if (failure.reason === 'key_delivery_unknown' && failure.http_status === 503 && failure.status === 'failed' && sessionId(failure.blocking_event_id)) return 'recoverable';
  if (recoverable.has(failure.reason)) return 'recoverable';
  if (authentication.has(failure.reason)) return 'authentication';
  return 'unclassified';
}

type SendContext = { packet?: WakePacket; retryOf?: string; canSend?: () => boolean };
type RelayHooks = {
  save(): void;
  guard(binding: RelayBinding): string | undefined;
  emit(binding: RelayBinding, entry: RelayEntry): void;
  driver(binding: RelayBinding, kind: RelayKind): RelayDriver | undefined;
  fallback(): unknown[];
  dispatch(binding: RelayBinding, send: () => Promise<RelayOutcome>): Promise<RelayOutcome>;
};

function completed(entry: Extract<RelayEntry, { sender: 'peer' }>): RelayResult {
  return { status: entry.delivery_state ?? 'completed', kind: entry.kind, session_id: entry.session_id, result: entry.text,
    desktop_visibility: entry.desktop_visibility, event_id: entry.event_id };
}

/** A local one-turn mailbox per bound native Controller, with durable event receipts. */
export class WishRelay {
  private queues = new Map<string, Promise<unknown>>();
  private closed = false;
  private home: string;
  private hooks: RelayHooks;

  constructor(home: string, hooks: RelayHooks) { this.home = home; this.hooks = hooks; }

  private relative(binding: RelayBinding) {
    const key = createHash('sha256').update(JSON.stringify([pathIdentity(binding.workspace), binding.session, binding.threadId])).digest('hex');
    const relative = `relay_transcript/${key}.jsonl`;
    if (binding.relay_transcript !== undefined && binding.relay_transcript !== relative) throw new Error('Relay transcript pointer does not match this binding');
    return relative;
  }

  private file(relative: string) {
    const file = path.join(this.home, relative);
    const dir = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (dir && !dir.isDirectory() || entry && !entry.isFile()) throw new Error('Relay transcript path is not a regular local file');
    return file;
  }

  history(binding: RelayBinding): RelayEntry[] {
    const file = this.file(this.relative(binding));
    if (!fs.existsSync(file)) return [];
    const text = fs.readFileSync(file, 'utf8');
    if (text && !text.endsWith('\n')) throw new Error('Relay transcript has an incomplete record; inspect the original evidence before dispatch');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  /** Bounded lookup for status displays. An incomplete or oversized final record is unknown. */
  latest(binding: RelayBinding): RelayEntry | undefined {
    try {
      const file = this.file(this.relative(binding));
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const count = Math.min(size, 32 * 1024);
        if (!count) return;
        const bytes = Buffer.alloc(count);
        if (fs.readSync(fd, bytes, 0, count, size - count) !== count || bytes[count - 1] !== 10) return;
        const start = bytes.lastIndexOf(10, count - 2);
        if (start < 0 && size > count) return;
        return JSON.parse(bytes.toString('utf8', start + 1, count - 1));
      } finally { fs.closeSync(fd); }
    } catch { return; }
  }

  private append(binding: RelayBinding, entry: RelayEntry) {
    const relative = this.relative(binding);
    const file = this.file(relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (binding.relay_transcript !== relative) {
      binding.relay_transcript = relative;
      this.hooks.save();
    }
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600, flush: true });
    this.hooks.emit(binding, entry);
  }

  private queue<T>(binding: RelayBinding, action: () => Promise<T>) {
    const key = this.relative(binding);
    const next = (this.queues.get(key) ?? Promise.resolve()).then(action);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return next;
  }

  private current(binding: RelayBinding, history: RelayEntry[]) {
    const peer = binding.active_wish_peer;
    const last = history.findLast((entry) => entry.sender === 'peer' && !entry.superseded);
    // The transcript is written first, so interrupted pointer updates recover from it.
    if (last?.sender === 'peer' && (!peer || last.ts >= peer.updated_at)) return this.peer(binding, last);
    return peer && pathIdentity(peer.workspace) === pathIdentity(binding.workspace) && sessionId(peer.session_id) && relayKind(peer.kind) === peer.kind ? peer : undefined;
  }

  activePeer(binding: RelayBinding, history = this.history(binding)) { return this.current(binding, history); }

  private peer(binding: RelayBinding, entry: Extract<RelayEntry, { sender: 'peer' }>): ActiveWishPeer {
    return { kind: entry.kind, workspace: binding.workspace, session_id: entry.session_id, updated_at: entry.ts, desktop_visibility: entry.desktop_visibility };
  }

  private reason(binding: RelayBinding, canSend?: () => boolean) {
    return this.closed ? 'relay_closed' : this.hooks.guard(binding) ?? (canSend && !canSend() ? 'source_no_longer_current' : undefined);
  }

  send(binding: RelayBinding, input: RelayInput, context?: SendContext): Promise<RelayResult> {
    return this.queue(binding, () => this.dispatch(binding, input, context));
  }

  private async dispatch(binding: RelayBinding, input: RelayInput, context?: SendContext): Promise<RelayResult> {
    const event_id = input.event_id ?? randomUUID();
    const sourceGuard = context?.canSend;
    const basePacket = context?.packet ?? {
      event_id, type: 'WAKE_WISH' as const, workspace: binding.workspace, session: binding.session,
      wish_session_key: wishSessionKey(binding.workspace, binding.session), thread_id: binding.threadId, turn_id: null,
      git_head: null, ds_assessment: null, audit_verdict: null, last_3_messages: [], context_pointers: [], rework_count: 0, wake_count: 0,
    };
    const history = this.history(binding);
    const clean = credentialFilter(this.home);
    const record = (entry: Omit<Extract<RelayEntry, { sender: 'relay' }>, keyof RelayEventBase | 'sender'>) =>
      this.append(binding, { ...entry, ...(entry.detail !== undefined && { detail: diagnosticText(entry.detail, clean) ?? undefined }),
        sender: 'relay', event_id, ts: new Date().toISOString() });
    const prior = history.filter((entry) => entry.event_id === event_id);
    const request = prior.find((entry) => entry.sender === 'user' || entry.sender === 'system');
    if (request?.sender === 'user' || request?.sender === 'system') {
      if (request.text !== input.text || request.sender !== input.sender || request.switch_to !== input.switch_to) throw new Error('Relay event ID already belongs to a different message');
      const reply = prior.findLast((entry) => entry.sender === 'peer');
      if (reply) return { ...completed(reply), deduplicated: true };
      const last = prior.at(-1);
      if (last?.sender === 'relay' && last.status !== 'sending') {
        const detail = diagnosticText(last.detail, clean);
        return { event_id, status: last.status, kind: last.kind, reason: last.reason ?? 'delivery_failed', http_status: last.http_status,
          terminal_code: last.terminal_code, ...(detail && { detail }), deduplicated: true };
      }
      return { event_id, status: 'unknown', reason: 'prior_dispatch_outcome_unknown', deduplicated: true };
    }

    const initialBlock = this.reason(binding, sourceGuard);
    if (initialBlock) return { event_id, status: 'blocked', reason: initialBlock };
    this.append(binding, { event_id, ts: new Date().toISOString(), sender: input.sender, text: input.text, turn_id: basePacket.turn_id, wish_session_key: basePacket.wish_session_key,
      ...(context?.retryOf && { retry_of: context.retryOf }),
      source_sequence: binding.dispatcher_sequence ?? 0, ...(input.switch_to && { switch_to: input.switch_to }) });
    const current = this.current(binding, history);
    const currentReceipt = history.findLast((entry) => entry.sender === 'peer' && !entry.superseded);
    const source = binding.last_dispatcher;
    const sourceKind = relayKind(source?.client_kind);
    const sourceSequence = binding.dispatcher_sequence ?? 0;
    const peerSequence = currentReceipt?.sender === 'peer' ? currentReceipt.source_sequence ?? 0 : 0;
    const newerSource = !!sourceKind && sourceSequence > peerSequence;
    const primary = input.switch_to ?? sourceKind ?? current?.kind;
    const order = new Set(context?.retryOf ? [primary] : [primary, ...this.hooks.fallback().map(relayKind)]);
    let fallbackReason: string | undefined;
    let previous: RelayPacket['fallback_from'];
    let last: RelayFailure = { status: 'failed', reason: 'no_routable_peer' };
    let mayHaveExecuted = false;
    let lastKind: RelayKind | undefined;
    for (const kind of order) {
      if (!kind) continue;
      const canSend = () => !this.reason(binding, sourceGuard) && (binding.dispatcher_sequence ?? 0) === sourceSequence;
      const block = this.reason(binding, sourceGuard) ?? ((binding.dispatcher_sequence ?? 0) !== sourceSequence ? 'source_no_longer_current' : undefined);
      if (block) { last = { status: 'blocked', reason: block }; break; }
      const driver = this.hooks.driver(binding, kind);
      if (!driver && kind !== primary) continue;
      // A native Desktop caller ID is not a Claude Code session ID.
      const sameHarness = sourceKind === kind && source?.client_kind !== 'claude-desktop' &&
        (kind !== 'codex-desktop' || source?.session_source !== 'index');
      const fromSource = sameHarness ? sessionId(source?.caller_session_id) : undefined;
      const remembered = history.findLast((entry) => entry.sender === 'peer' && entry.kind === kind && !entry.superseded);
      const linkedReceipt = remembered?.sender === 'peer' && remembered.source_sequence === sourceSequence;
      let target = sourceKind === kind && (newerSource || !linkedReceipt && fromSource) ? fromSource :
        current?.kind === kind ? current.session_id : remembered?.sender === 'peer' ? remembered.session_id : fromSource;
      if (kind === 'codex-desktop' && input.sender === 'system' && target === binding.threadId) target = fromSource !== binding.threadId ? fromSource : undefined;
      const { last_dispatcher: _source, caller_cwd: _cwd, caller_session_id: _session, fallback_from: _fallback, ...wake } = basePacket;
      const packet: RelayPacket = { ...wake, event_id, relay: { sender: input.sender, text: input.text },
        wake_target: { client_kind: kind, session_mode: target ? 'resume' : 'new' }, ...(target && { target_session_id: target }),
        ...(previous && { fallback_from: previous }) };
      if (previous) this.append(binding, { sender: 'fallback', event_id, ts: new Date().toISOString(), from: previous.client_kind as RelayKind,
        to: kind, reason: previous.reason, fallback_reason: fallbackReason });
      record({ status: 'sending', kind, ...(target && { target_session_id: target }) });
      let outcome: RelayOutcome;
      try {
        if (!driver) outcome = { status: 'failed', reason: 'target_not_configured' };
        else if ((!current && !remembered || newerSource) && kind === 'claude-code' && source?.client_kind === 'claude-desktop' && !input.switch_to) {
          outcome = { status: 'failed', reason: 'claude_desktop_route_unavailable' };
        } else outcome = await this.hooks.dispatch(binding, () => driver.send(packet, canSend));
      } catch (error) { outcome = { status: 'unknown', reason: 'driver_outcome_unknown', detail: relayErrorDetail(error, clean) }; }
      const lockedByOther = !delivered(outcome) && outcome.reason === 'key_delivery_unknown' &&
        outcome.status === 'failed' && outcome.http_status === 503 && !!sessionId(outcome.blocking_event_id) && outcome.blocking_event_id !== event_id;
      let retried = false;
      if (!context?.retryOf && driver && !delivered(outcome) && ['recoverable', 'authentication'].includes(classifyRelayFailure(outcome))) {
        record({ ...outcome, kind });
        mayHaveExecuted ||= outcome.status === 'unknown';
        if (outcome.status === 'unknown') {
          // Only read the original event receipt. A subsequent refusal cannot disprove a prior submission.
          const recovered = canSend() && await driver.receipt?.(packet, canSend).catch(() => undefined);
          if (!recovered || !delivered(recovered)) { last = outcome; lastKind = kind; break; }
          outcome = recovered;
        } else try {
          await new Promise(resolve => setTimeout(resolve, 100));
          if (canSend() && outcome.reason === 'key_delivery_unknown') {
            if (!lockedByOther || !driver.unlock) throw new Error('Sidecar unlock unavailable');
            await driver.unlock({ event_id, workspace: binding.workspace, wish_session_key: packet.wish_session_key,
              blocking_event_id: outcome.blocking_event_id }, canSend);
          } else if (canSend()) await driver.recover?.(packet, outcome, canSend);
          if (!canSend()) outcome = { status: 'blocked', reason: 'source_no_longer_current' };
          else {
            retried = true;
            record({ status: 'sending', kind, ...(target && { target_session_id: target }) });
            outcome = await this.hooks.dispatch(binding, () => driver.send(packet, canSend));
          }
        } catch (error) {
          const detail = relayErrorDetail(error, clean);
          if (!delivered(outcome) && outcome.reason === 'key_delivery_unknown' && !retried) outcome = { ...outcome, reason: 'sidecar_unlock_failed', detail: detail ?? outcome.detail };
          else outcome = { status: 'unknown', reason: 'driver_outcome_unknown', detail };
        }
      }
      if (delivered(outcome)) {
        const latestSequence = binding.dispatcher_sequence ?? 0;
        const latestSource = binding.last_dispatcher;
        const sourceChanged = latestSequence !== sourceSequence && (relayKind(latestSource?.client_kind) !== kind ||
          sessionId(latestSource?.caller_session_id) !== outcome.session_id);
        const superseded = this.closed || sourceChanged || sourceGuard && !sourceGuard();
        const entry = { sender: 'peer', event_id, ts: new Date().toISOString(), kind, session_id: outcome.session_id,
          text: outcome.result, ...(outcome.status === 'accepted' && { delivery_state: 'accepted' as const }), desktop_visibility: outcome.desktop_visibility, source_sequence: sourceChanged ? sourceSequence : latestSequence,
          ...(superseded && { superseded: true as const }) } as const;
        this.append(binding, entry);
        if (!superseded) {
          binding.active_wish_peer = this.peer(binding, entry);
          this.hooks.save();
        }
        return completed(entry);
      }
      last = outcome;
      lastKind = kind;
      mayHaveExecuted ||= outcome.status === 'unknown';
      record({ ...outcome, kind });
      const classification = classifyRelayFailure(outcome);
      fallbackReason = classification === 'quota_exhausted' ? classification : retried && ['authentication', 'recoverable'].includes(classification) ? 'hard_failure_after_recovery' : undefined;
      if (classification === 'blocked') last = { ...outcome, status: 'blocked' };
      if (lockedByOther || mayHaveExecuted || !fallbackReason) break;
      previous = { client_kind: kind, reason: outcome.reason };
    }
    if (mayHaveExecuted && last.status === 'failed') last = { status: 'unknown', reason: 'prior_attempt_may_have_executed', detail: last.detail };
    const { detail: rawDetail, ...terminal } = last;
    const detail = diagnosticText(rawDetail, clean);
    const failure = { ...terminal, ...(detail && { detail }), ...(lastKind && { kind: lastKind }) };
    record({ ...failure, source_sequence: sourceSequence, final: true });
    return { ...failure, event_id };
  }

  unlockRetry(binding: RelayBinding, expectedEvent: string | undefined, packetFor: (event: string, sender: RelayInput['sender']) => WakePacket | undefined, currentTurn?: () => string | undefined) {
    return this.queue(binding, async () => {
      const history = this.history(binding);
      const last = history.at(-1);
      if (last?.sender !== 'relay' || !last.final || (last.status !== 'unknown' && last.status !== 'failed') ||
          (expectedEvent && last.event_id !== expectedEvent)) throw new Error('The selected delivery is no longer the latest failure');
      const request = history.find(entry => entry.event_id === last.event_id && (entry.sender === 'user' || entry.sender === 'system'));
      if (!request || (request.sender !== 'user' && request.sender !== 'system')) throw new Error('Original relay request unavailable');
      const original = request.retry_of ?? last.event_id;
      const packet = packetFor(original, request.sender);
      const key = request.wish_session_key ?? packet?.wish_session_key;
      if (!key || (packet && packet.wish_session_key !== key)) throw new Error('Original Wish session key unavailable');
      if (!packet && last.status === 'failed') throw new Error('Original wake context unavailable');
      const canSend = () => !this.reason(binding) &&
        (request.source_sequence === undefined || request.source_sequence === (binding.dispatcher_sequence ?? 0)) &&
        (request.turn_id === undefined || request.turn_id === (currentTurn?.() ?? null)) && (!packet?.turn_id || packet.turn_id === currentTurn?.());
      if (!canSend()) throw new Error('source_no_longer_current');
      const driver = last.kind && this.hooks.driver(binding, last.kind);
      let cleared = false;
      if (last.kind === 'antigravity') {
        if (!driver?.unlock) throw new Error('Sidecar unlock unavailable');
        const unlock = await driver.unlock({ event_id: last.event_id, workspace: binding.workspace, wish_session_key: key,
          blocking_event_id: last.blocking_event_id ?? last.event_id }, canSend);
        cleared = unlock.cleared;
      }
      if (last.status === 'unknown') {
        if (last.kind !== 'antigravity') throw new Error('prior_dispatch_outcome_unknown');
        return { status: 'unlocked' as const, event_id: last.event_id, cleared };
      }
      if (!canSend()) throw new Error('source_no_longer_current');
      return this.dispatch(binding, { sender: request.sender, text: request.text, switch_to: last.kind ?? request.switch_to },
        { packet, canSend, retryOf: original });
    });
  }

  open(binding: RelayBinding): Promise<RelayOpen> {
    return this.queue(binding, async () => {
      const peer = this.activePeer(binding);
      if (!peer) throw new Error('No completed relay peer for this binding');
      const block = this.reason(binding);
      if (block) return { status: 'blocked', reason: block, peer,
        ...(peer.kind === 'codex-desktop' && { controller_thread_id: binding.threadId, wish_peer_thread_id: peer.session_id }) };
      return await this.hooks.driver(binding, peer.kind)?.open?.(peer, () => !this.reason(binding)) ??
        { status: 'unavailable', reason: 'desktop_handoff_unsupported', peer };
    });
  }

  close() { this.closed = true; }
}
