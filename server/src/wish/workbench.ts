import type { RunStreamEvent } from '../../../shared/api.ts';
import type { WishBridge } from './bridge.ts';
import { relayKind } from './relay.ts';
import { normalizeCallMetadata } from './dispatcher.ts';
import { resolveWebhookSecret } from './webhook-secret.ts';
import { localKey } from './evaluator.ts';
import { reworkCount, sentinelState } from './loop.ts';
import type { ActiveWishPeer, DesktopVisibility, RelayEntry } from './relay.ts';
import { contractKey } from './trajectory.ts';
import { pathIdentity } from './workspace.ts';

type Binding = WishBridge['bindings'][string];
type Audit = Binding['audits'][number];
type AttentionType = 'circuit_open' | 'waiting_approval' | 'waiting_input' | 'audit_failed' | 'stalled' | 'desktop_trust' | 'authentication' | 'relay_failed';
type Attention = { type: AttentionType; reason?: string; eventId?: string; workspace: string; session: string; threadId: string; runId: string | null };
type ModelMessage = { runId: string; ts: string; text: string };
type ToolActivity = { ts: string; name: string; status: string };

function credentialFilter(home: string) {
  const raw = localKey(home);
  const secrets = [typeof raw === 'string' ? raw.trim() : '', resolveWebhookSecret(home)].filter((v): v is string => !!v);
  return (text: string) => secrets.reduce((clean, secret) => clean.replaceAll(secret, '[redacted]'), text);
}

function threadRuns(wish: WishBridge) {
  const byThread = new Map<string, string[]>();
  for (const run of wish.runs.list()) {
    if (!run.sessionId || !run.id.startsWith('native-')) continue;
    const ids = byThread.get(run.sessionId) ?? [];
    ids.push(run.id);
    byThread.set(run.sessionId, ids);
  }
  return byThread;
}

function recentEvents(wish: WishBridge, b: Binding, clean: (s: string) => string, ids: string[]) {
  const messages: ModelMessage[] = [], tools: ToolActivity[] = [];
  const runIds = new Set([b.runId, ...ids, ...b.receipts.map(r => r.runId).reverse()]);
  for (const runId of runIds) {
    if (!runId) continue;
    const run = wish.runs.get(runId);
    if (!run || run.sessionId !== b.threadId) continue;
    const items = new Map<string, ModelMessage>();
    const add = (id: string, text: unknown, ts: string) => {
      if (typeof text === 'string' && text.trim()) items.set(id, { runId, ts: items.get(id)?.ts ?? ts, text });
    };
    for (const e of wish.runs.backlog(runId)) {
      const raw = e.raw as { method?: string; params?: { threadId?: string; item?: NativeItem; turn?: { items?: NativeItem[] } } } | undefined;
      if (raw?.params?.threadId && raw.params.threadId !== b.threadId) continue;
      const item = raw?.params?.item;
      if (raw?.method === 'turn/completed' && Array.isArray(raw.params?.turn?.items)) {
        for (const [index, entry] of raw.params.turn.items.entries()) {
          if (entry?.type === 'agentMessage') add(entry.id ?? e.seq + ':' + index, entry.text, e.ts);
        }
      } else if (raw?.method === 'item/completed' && item?.type === 'agentMessage') {
        add(item.id ?? String(e.seq), item.text, e.ts);
      } else if (e.kind === 'assistant' && !raw?.method) {
        add(String(e.seq), e.text, e.ts);
      }
      if (runId === b.runId) {
        const tool = toolActivity(e, raw?.method, item);
        if (tool) tools.push({ ...tool, name: clean(tool.name) });
      }
    }
    // A reattached native turn can have a persisted lastText without replayed item events.
    const last = [...items.values()].at(-1);
    if (run.lastText && (!last || !last.text.startsWith(run.lastText))) add('last', run.lastText, run.endedAt ?? run.startedAt);
    messages.unshift(...Array.from(items.values()).slice(-3));
    if (messages.length >= 3) break;
  }
  return { messages: messages.slice(-3).map(m => ({ ...m, text: clean(m.text) })), tools: tools.slice(-6) };
}

type NativeItem = { id?: string; type?: string; text?: string; tool?: string; name?: string; status?: string; exitCode?: number; success?: boolean };
function toolActivity(e: RunStreamEvent, method?: string, item?: NativeItem): ToolActivity | undefined {
  if (e.tool && (e.kind === 'tool_call' || e.kind === 'tool_result')) {
    return { ts: e.ts, name: e.tool.name, status: e.kind === 'tool_call' ? 'started' : e.tool.isError ? 'failed' : 'completed' };
  }
  if ((method !== 'item/started' && method !== 'item/completed') || !item?.type ||
      !['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch'].includes(item.type)) return;
  const failed = item.success === false || item.status === 'failed' || typeof item.exitCode === 'number' && item.exitCode !== 0;
  return { ts: e.ts, name: item.tool ?? item.name ?? item.type, status: method === 'item/started' ? 'started' : failed ? 'failed' : 'completed' };
}

function relayView(wish: WishBridge, b: Binding) {
  try {
    const history = wish.relay.history(b);
    return { available: true, history, peer: wish.relay.activePeer(b, history) ?? null };
  } catch {
    // Keep other bindings observable when a transcript has an incomplete record.
    return { available: false, history: [], peer: null };
  }
}

function auditFreshness(b: Binding, target?: Audit) {
  const audit = target?.auditSnapshot;
  const status = audit?.result?.status;
  if (status !== 'fresh') return status;
  if (!audit?.sourceTurn || !audit.sourceRun || !b.turnId || !b.runId || audit.sourceContract && !b.contract) return 'unknown';
  return audit.sourceTurn !== b.turnId || audit.sourceRun !== b.runId ||
    (audit.sourceContract && b.contract && audit.sourceContract !== contractKey(b.contract)) ? 'stale' : 'fresh';
}

function attentionFor(wish: WishBridge, b: Binding, history: RelayEntry[], clean: (text: string) => string) {
  const items = new Map<string, Attention>();
  const add = (type: AttentionType, target: { threadId: string; runId?: string } = b) => {
    items.set(JSON.stringify([type, target.threadId]), {
      type, workspace: b.workspace, session: b.session, threadId: target.threadId, runId: target.runId ?? null,
    });
  };
  for (const t of [b, ...b.audits]) {
    const status = t.runId && wish.runs.get(t.runId)?.status;
    if (status === 'waiting_input' || status === 'waiting_approval') add(status, t);
  }
  if (b.loop?.circuit_open) add('circuit_open');
  const human = b.humanBlock;
  const latestSuccess = history.findLast(entry => entry.sender === 'peer' && !entry.superseded);
  const recovered = human?.created_at && [b.last_dispatcher?.dispatched_at, b.authRecoveredAt, latestSuccess?.ts]
    .some(stamp => stamp && stamp > human.created_at!);
  if (human && human.turnId === b.turnId && (human.type !== 'authentication' || !recovered)) add(human.type);
  if (wish.loop.enabled && b.runId && wish.runs.get(b.runId)?.status === 'running' && wish.loop.isStalled(b.loop, b.turnId)) add('stalled');
  const latest = b.audits.at(-1);
  if (latest?.auditSnapshot?.result?.verdict === 'FAIL' && auditFreshness(b, latest) === 'fresh') add('audit_failed', latest);
  const last = history.at(-1);
  if (last?.sender === 'relay' && last.final) {
    const reason = last.terminal_code ?? last.reason;
    if (last.status === 'failed' || last.status === 'unknown') {
      items.set('relay_failed', { type: 'relay_failed', reason: clean(last.reason ?? reason ?? 'delivery_failed'), eventId: last.event_id,
        workspace: b.workspace, session: b.session, threadId: b.threadId, runId: b.runId ?? null });
    }
    if (reason === 'waiting_input' || reason === 'waiting_approval' || reason === 'desktop_trust') add(reason);
    const owner = relayKind(b.last_dispatcher?.client_kind) ?? b.active_wish_peer?.kind;
    if ((!owner || !last.kind || last.kind === owner) && !(last.kind === 'codex-desktop' && b.authRecoveredAt && b.authRecoveredAt >= last.ts) &&
        !(b.last_dispatcher?.dispatched_at && b.last_dispatcher.dispatched_at > last.ts) && reason && ['http_403', 'authentication', 'authentication_failed', 'agentapi_authentication', 'unauthorized', 'http_401'].includes(reason)) add('authentication');
  }
  return [...items.values()];
}

function antigravitySessions(b: Binding, history: RelayEntry[], peer: ActiveWishPeer | null) {
  type Session = { workspace: string; session: string; session_id: string; updated_at: string; active: boolean; desktop_visibility: DesktopVisibility };
  const sessions = new Map<string, Session>();
  const record = (id: string, ts: string, visibility: DesktopVisibility) => {
    const old = sessions.get(id);
    if (old && old.updated_at > ts) return;
    sessions.set(id, { workspace: b.workspace, session: b.session, session_id: id, updated_at: ts,
      active: peer?.kind === 'antigravity' && peer.session_id === id,
      desktop_visibility: visibility === 'unknown' ? old?.desktop_visibility ?? visibility : visibility });
  };
  const source = b.last_dispatcher;
  if (source?.client_kind === 'antigravity' && source.caller_session_id) record(source.caller_session_id, source.dispatched_at, 'unknown');
  for (const entry of history) if (entry.sender === 'peer' && entry.kind === 'antigravity') record(entry.session_id, entry.ts, entry.desktop_visibility);
  if (peer?.kind === 'antigravity') record(peer.session_id, peer.updated_at, peer.desktop_visibility);
  return [...sessions.values()].sort((a, z) => z.updated_at.localeCompare(a.updated_at));
}

export function workbenchBinding(wish: WishBridge, b: Binding, clean = credentialFilter(wish.rt.home), runs = threadRuns(wish)) {
  const relay = relayView(wish, b);
  const attention = attentionFor(wish, b, relay.history, clean);
  const { messages, tools } = recentEvents(wish, b, clean, runs.get(b.threadId) ?? []);
  const audit = b.audits.findLast(target => target.auditSnapshot?.result);
  const result = audit?.auditSnapshot?.result;
  const freshness = auditFreshness(b, audit);
  const dispatcher = b.last_dispatcher;
  const peer = relay.peer;
  const binding = {
    workspace: b.workspace, session: b.session, threadId: b.threadId, runId: b.runId ?? null,
    status: b.runId ? wish.runs.get(b.runId)?.status ?? 'unknown' : 'idle',
    binding_ready: b.bindingReady ?? b.receipts.length > 0,
    loop: { enabled: wish.loop.enabled, circuit_open: b.loop?.circuit_open ?? null, rework_count: reworkCount(b.loop), sentinel: sentinelState(b.loop),
      wake_count: b.loop?.wake_count ?? 0, wake_event_id: b.loop?.wakes?.at(-1)?.packet.event_id ?? null,
      audit_dispatch: b.loop?.audit_intent ? 'unknown' : null },
    release: b.release ? { state: b.release.state, turnId: b.release.turnId, manual: b.release.manual } : null,
    last_dispatcher: dispatcher ? { ...normalizeCallMetadata(dispatcher), dispatched_at: dispatcher.dispatched_at,
      ...(dispatcher.session_source && { session_source: dispatcher.session_source }), ...(dispatcher.deduplicated && { deduplicated: true }) } : null,
    active_wish_peer: peer ? { kind: peer.kind, session_id: peer.session_id, workspace: peer.workspace,
      updated_at: peer.updated_at, desktop_visibility: peer.desktop_visibility } : null, relayAvailable: relay.available,
    latestAudit: audit && result && freshness
      ? { threadId: audit.threadId, runId: audit.runId ?? null, status: freshness, verdict: result.verdict } : null,
    recentMessages: messages,
    handoff: b.handoffBoundary || b.priorArchiveId ? {
      scheduled: !!b.handoffBoundary?.scheduled,
      ...(b.handoffBoundary?.milestone !== undefined && { milestone: b.handoffBoundary.milestone }),
      ...(b.priorArchiveId && { priorArchiveId: b.priorArchiveId }),
    } : null,
  };
  return { binding, attention, tools, antigravitySessions: antigravitySessions(b, relay.history, relay.peer) };
}

export function wishWorkbench(wish: WishBridge) {
  const clean = credentialFilter(wish.rt.home);
  const runs = threadRuns(wish);
  const keys = new Set([...Object.keys(wish.bindings), ...Object.keys(wish.pendingNewSessions), ...Object.keys(wish.pendingBindings)]);
  const views = [...keys].map(key => {
    const intent = wish.pendingNewSessions[key];
    const pending = wish.pendingBindings[key];
    const target = intent ?? pending;
    const b = wish.bindings[key] ?? { workspace: target.workspace, session: target.session, threadId: '', receipts: [], audits: [], bindingReady: !!intent };
    const view = workbenchBinding(wish, b, clean, runs);
    const pendingSession = pending ? { threadId: pending.threadId, runId: pending.runId ?? null,
      status: pending.runId ? wish.runs.get(pending.runId)?.status ?? 'unknown' : 'idle' } : null;
    if (pending) view.attention.push(...attentionFor(wish, pending, [], clean));
    const retiredThreads = wish.retiredBindings.filter(entry => entry.binding_key
      ? entry.binding_key === key
      : entry.session === b.session && pathIdentity(entry.workspace) === pathIdentity(b.workspace))
      .map(entry => ({
        threadId: entry.threadId, retiredAt: entry.retiredAt,
        ...(entry.retirement_kind && { retirementKind: entry.retirement_kind }),
        ...(entry.replacement_reason && { replacementReason: clean(entry.replacement_reason) }),
      }));
    const pendingNewSession = intent ? {
      prepared: true as const,
      ...(intent.automaticHandoff !== undefined && { automaticHandoff: intent.automaticHandoff }),
      ...(intent.replacementReason && { replacementReason: clean(intent.replacementReason) }),
    } : null;
    return { ...view, binding: { ...view.binding, pendingSession, pendingNewSession, retiredThreads } };
  });
  return { bindings: views.map(view => view.binding), attention: [...views.flatMap(view => view.attention), ...wish.registrationBlocks()],
    antigravitySessions: views.flatMap(view => view.antigravitySessions) };
}
