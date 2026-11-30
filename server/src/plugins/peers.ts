import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DEFAULT_DEEPSEEK_MODEL, DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import type { RunStreamEvent } from '../../../shared/api.ts';
import type { BackendPluginConfig, Runtime } from '../config.ts';
import { bounded, completionEndpoint, localKey } from '../wish/evaluator.ts';
import { contextUsage, type HandoffMessage } from '../wish/handoff.ts';
import { configuredRelayDriver } from '../wish/relay-drivers.ts';
import { delivered, type RelayDriver, type RelayKind, type RelayPacket } from '../wish/relay.ts';
import { wishSessionKey } from '../wish/wake.ts';
import { attachmentText, busySession, FirstTurnRejected, type BackendPlugin, type BackendSession, type BackendTurn,
  type BackendTurnReceipt } from './types.ts';

type PeerSend = (session: BackendSession, turn: BackendTurn, text: string) => Promise<BackendTurnReceipt>;
export type PeerDriverOptions = NonNullable<BackendPluginConfig['options']> & { context_window?: number };

function peerPlugin(send: PeerSend, openNative?: BackendPlugin['openNative']): BackendPlugin {
  type Listener = (event: RunStreamEvent) => void;
  const events = new WeakMap<BackendSession, { seq: number; listeners: Set<Listener> }>();
  const publish = (session: BackendSession, kind: RunStreamEvent['kind'], text?: string) => {
    const stream = events.get(session);
    if (!stream) return;
    const event = { seq: ++stream.seq, ts: new Date().toISOString(), kind, text };
    for (const listener of stream.listeners) listener(event);
  };
  return {
    async openSession(opts) {
      const session = { ...opts, sessionId: null, status: 'idle' };
      events.set(session, { seq: 0, listeners: new Set() });
      return session;
    },
    async sendTurn(session, turn) {
      if (busySession(session.status)) throw new Error('Session has an active or unresolved turn');
      const prompt = attachmentText(turn.text, turn.attachments) +
        (turn.contextPointers.length ? '\n\nContext pointers:\n' + turn.contextPointers.join('\n') : '');
      session.status = 'running';
      publish(session, 'init');
      try {
        const receipt = await send(session, turn, prompt);
        session.status = receipt.status;
        session.sessionId = receipt.sessionId;
        if (receipt.status === 'completed') session.boundary = { ...session.boundary, completedAt: Date.now() };
        publish(session, receipt.status === 'completed' || receipt.status === 'accepted' ? 'result' : 'error', receipt.result);
        return receipt;
      } catch (error) {
        session.status = error instanceof FirstTurnRejected ? 'failed' : 'unknown';
        publish(session, 'error', session.status === 'failed' ? 'Peer rejected the first turn' : 'Peer turn outcome is unknown');
        throw error;
      }
    },
    streamEvents(session, listener) {
      const stream = events.get(session);
      stream?.listeners.add(listener);
      return () => { stream?.listeners.delete(listener); };
    },
    async closeSession(session) {
      if (busySession(session.status)) throw new Error('Session has an active or unresolved turn');
      events.delete(session);
    },
    ...(openNative && { openNative }),
  };
}

const relayRefusals = new Set(['invalid_claude_executable', 'claude_spawn_failed', 'invalid_loopback_endpoint',
  'webhook_secret_missing', 'source_no_longer_current']);
const refusedHttp = [400, 401, 403, 404, 405, 413, 415, 422, 429];

export function relayPlugin(rt: Runtime, kind: 'claude-code' | 'antigravity', options: BackendPluginConfig['options'],
    override?: (kind: RelayKind) => RelayDriver | undefined): BackendPlugin {
  const keys = new WeakMap<BackendSession, string>();
  const visibility = new WeakMap<BackendSession, 'visible' | 'openable' | 'unknown' | 'unavailable'>();
  function driver(turn?: BackendTurn) {
    const config = { ...rt.config, wish_relay: { ...rt.config.wish_relay,
      ...(options?.timeout_ms !== undefined && { timeout_ms: options.timeout_ms }),
      ...(kind === 'claude-code' && options?.executable !== undefined && { claude_executable: options.executable }),
      ...(kind === 'antigravity' && options?.endpoint !== undefined && { antigravity_url: options.endpoint }),
    } };
    return override?.(kind) ?? configuredRelayDriver(config, kind, { home: rt.home,
      ...(kind === 'claude-code' && { spawnClaude: (executable, args, spawnOptions) => {
        const resolved = options?.executable ?? executable;
        const prefix = resolved === rt.config.claudeCommand[0] ? rt.config.claudeCommand.slice(1) : [];
        return spawn(resolved, [...prefix, ...args, ...(turn?.model ? ['--model', turn.model] : []),
          ...(turn?.reasoningEffort ? ['--effort', turn.reasoningEffort] : [])], {
          ...spawnOptions, env: { ...spawnOptions.env, AGENT_BRIDGE_DEPTH: '1' },
        });
      } }),
    });
  }
  return peerPlugin(async (session, turn, text) => {
    const transport = driver(turn);
    const event_id = randomUUID();
    const key = keys.get(session) ?? wishSessionKey(session.workspace, session.session + ':' + randomUUID());
    keys.set(session, key);
    if (!transport) {
      if (turn.onLateFirstTurn) throw new FirstTurnRejected('Relay driver is unavailable', 'relay_driver_unavailable');
      return { session: session.session, sessionId: session.sessionId, turnId: event_id, status: 'blocked', result: 'Relay driver is unavailable' };
    }
    const packet: RelayPacket = {
      event_id, type: 'WAKE_WISH', workspace: session.workspace, session: session.session,
      wish_session_key: key, thread_id: '', turn_id: null, git_head: null, ds_assessment: null, audit_verdict: null,
      last_3_messages: [], context_pointers: turn.contextPointers, rework_count: 0, wake_count: 0,
      relay: { sender: 'user', text },
      ...(session.sessionId && { target_session_id: session.sessionId }),
    };
    const result = await transport.send(packet, () => true);
    if (delivered(result)) {
      visibility.set(session, result.desktop_visibility);
      return { session: session.session, sessionId: result.session_id, turnId: event_id, status: result.status, result: result.result };
    }
    if (turn.onLateFirstTurn && result.status !== 'unknown' &&
        (relayRefusals.has(result.reason) || kind === 'antigravity' &&
          (refusedHttp.some(status => result.reason === 'http_' + status) ||
           result.http_status === 503 && result.terminal_code === 'key_delivery_unknown' &&
           result.blocking_event_id && result.blocking_event_id !== event_id))) {
      throw new FirstTurnRejected(result.detail || result.reason, result.terminal_code ?? result.reason);
    }
    return { session: session.session, sessionId: session.sessionId, turnId: event_id, status: result.status, result: result.reason,
      ...(turn.onLateFirstTurn && { firstTurnFailure: { code: result.terminal_code ?? result.reason, detail: result.detail } }) };
  }, kind === 'antigravity' ? async session => {
    if (!session.sessionId) throw new Error('No native peer session is available');
    return driver()?.open?.({ kind, workspace: session.workspace, session_id: session.sessionId,
      updated_at: new Date(session.boundary?.completedAt ?? 0).toISOString(), desktop_visibility: visibility.get(session) ?? 'unknown' }, () => true);
  } : undefined);
}

export function deepseekPlugin(rt: Runtime, options: PeerDriverOptions | undefined, fetcher: typeof fetch = fetch) {
  const histories = new WeakMap<BackendSession, HandoffMessage[]>();
  const plugin = peerPlugin(async (session, turn, text) => {
    const settings = rt.config.wish_loop;
    const endpoint = completionEndpoint(options?.endpoint ?? settings?.ds_base_url);
    const key = localKey(rt.home);
    if (!endpoint || typeof key !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(key.trim())) {
      if (turn.onLateFirstTurn) throw new FirstTurnRejected('DeepSeek provider is unavailable', 'provider_unavailable');
      return { session: session.session, sessionId: session.sessionId, status: 'blocked', result: 'DeepSeek provider is unavailable' };
    }
    const messages: HandoffMessage[] = [...(histories.get(session) ?? []), { role: 'user', content: text }];
    const effort = turn.reasoningEffort ?? settings?.ds_reasoning_effort ?? 'disabled';
    const model = turn.model ?? settings?.ds_model ?? DEFAULT_DEEPSEEK_MODEL;
    const response = await fetcher(endpoint, {
      method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(bounded(options?.timeout_ms ?? settings?.ds_timeout_ms, DEFAULT_WISH_LOOP.relayTimeoutMs, 1, 600_000)),
      headers: { Authorization: 'Bearer ' + key.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        ...(effort === 'disabled' ? { thinking: { type: 'disabled' } } : { reasoning_effort: effort }),
        messages,
      }),
    });
    if (!response.ok) {
      if (turn.onLateFirstTurn && refusedHttp.includes(response.status)) {
        throw new FirstTurnRejected('Provider HTTP ' + response.status, 'http_' + response.status);
      }
      return { session: session.session, sessionId: session.sessionId, status: 'failed', result: 'Provider HTTP ' + response.status };
    }
    const body = await response.json() as {
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
      usage?: { total_tokens?: unknown; model_context_window?: unknown };
    } | null;
    const choice = Array.isArray(body?.choices) ? body.choices[0] : undefined;
    const result = choice?.message?.content;
    if (choice?.finish_reason !== 'stop' || typeof result !== 'string' || result.includes(key.trim())) throw new Error('Provider returned an unconfirmed result');
    const history: HandoffMessage[] = [...messages, { role: 'assistant', content: result }];
    histories.set(session, history);
    const providerWindow = body?.usage?.model_context_window;
    const contextWindow = typeof providerWindow === 'number' && Number.isSafeInteger(providerWindow) && providerWindow > 0
      ? providerWindow : options?.context_window;
    session.boundary = {
      ...contextUsage({ last: { totalTokens: body?.usage?.total_tokens }, modelContextWindow: contextWindow }),
      contextMessageCount: history.length,
    };
    return { session: session.session, sessionId: session.sessionId ?? randomUUID(), status: 'completed', result };
  });
  return Object.assign(plugin, { history: (session: BackendSession): readonly HandoffMessage[] | undefined => histories.get(session) });
}
