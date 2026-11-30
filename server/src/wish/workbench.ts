import type { OverviewSystemStatus, RunInfo, RunStreamEvent, WishLoopPolicy, WorkbenchAttention, WorkbenchCircuitDetail, WorkbenchContinuityIndex } from '../../../shared/api.ts';
import { effectiveWishLoopPolicy, sentinelFaultTripsCircuit } from '../config.ts';
import type { WishBridge } from './bridge.ts';
import { relayKind } from './relay.ts';
import { normalizeCallMetadata } from './dispatcher.ts';
import { reworkCount, sentinelState } from './loop.ts';
import type { ActiveWishPeer, DesktopVisibility, RelayEntry } from './relay.ts';
import { contractKey, trajectoryPacket } from './trajectory.ts';
import { diagnosticPointer, diagnosticText } from './wake.ts';
import { pathIdentity } from './workspace.ts';
import { archivedHandoffLinks, credentialFilter, handoffPolicy, handoffReason } from './handoff.ts';

export { diagnosticText } from './wake.ts';

type Binding = WishBridge['bindings'][string];
type Audit = Binding['audits'][number];
type AttentionType = WorkbenchAttention['type'];
type Clean = (text: string) => string;
type ModelMessage = { runId: string; ts: string; text: string };
type ToolActivity = { ts: string; name: string; status: string };

const attentionSummaries: Record<AttentionType, string> = {
  circuit_open: 'Automatic loop paused',
  sentinel_error: 'Sentinel assessment failed',
  audit_failed: 'Current read-only audit failed',
  relay_failed: 'Wish relay delivery failed',
  stalled: 'Controller tools are completing without observed progress',
  waiting_input: 'Native turn is waiting for user input',
  waiting_approval: 'Native turn is waiting for user approval',
  authentication: 'Peer or native session requires authentication',
  desktop_trust: 'Desktop workspace requires trust',
};

export function workbenchRunError(wish: WishBridge, run: RunInfo | undefined, clean: Clean) {
  const runError = diagnosticText(run?.error, clean);
  if (!run || !runError) return { runError, runErrorAt: null };
  const timestamp = run.endedAt ?? wish.runs.backlog(run.id).findLast(e => e.kind === 'error' && e.text === run.error)?.ts;
  return { runError, runErrorAt: diagnosticText(timestamp, clean) };
}

function diagnosticPointers(value: unknown, clean: Clean) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.slice(0, 20).flatMap(pointer => diagnosticPointer(pointer, clean) ?? []))];
}

type Sentinel = OverviewSystemStatus['loop']['sentinel'];
export function workbenchSentinel(state: Binding['loop'], clean: Clean, policy: WishLoopPolicy): Sentinel {
  const { status, last_code, last_reason, last_at, consecutive_errors, last_action } = sentinelState(state);
  const consecutiveErrors = Number.isSafeInteger(consecutive_errors) && consecutive_errors >= 0 ? consecutive_errors : 0;
  return {
    status: ['healthy', 'sentinel_error', 'keyless'].includes(status) ? status : 'idle',
    last_code: diagnosticText(last_code, clean) ?? undefined,
    last_reason: diagnosticText(last_reason, clean) ?? undefined,
    last_at: diagnosticText(last_at, clean) ?? undefined,
    consecutive_errors: consecutiveErrors,
    last_action: diagnosticText(last_action, clean) ?? undefined,
    alerting: status === 'sentinel_error' && sentinelFaultTripsCircuit(policy, consecutiveErrors, last_code),
  };
}

function diagnosticCounts(values: Record<string, number> | undefined, fields: string[]) {
  if (!values) return;
  const counts: Record<string, number> = {};
  for (const field of fields) {
    const count = values[field];
    if (Number.isSafeInteger(count) && count >= 0) counts[field] = count;
  }
  if (Object.keys(counts).length) return counts;
}

function legacyCircuit(policy: WishLoopPolicy, state: NonNullable<Binding['loop']>, code: string): WorkbenchCircuitDetail {
  const record = state.wakes?.findLast(({ packet }) => packet.detail === code &&
    (packet.type === 'circuit_open' || code === 'rework_limit' && packet.type === 'WAKE_WISH'));
  const packet = record?.packet;
  const commonCause = packet?.memento_draft?.common_cause;
  const compaction = code === 'multi_turn_compaction' || code === 'repeated_compaction';
  const rollup = state.trajectory_rollup;
  return {
    code, summary: commonCause ?? attentionSummaries.circuit_open,
    reason: packet?.ds_assessment?.reason ?? commonCause ?? code,
    triggered_at: record?.ts ?? packet?.ts ?? record?.delivery?.attempts?.[0]?.started_at ?? '',
    wake_event_id: packet?.event_id ?? null, pointers: packet?.context_pointers ?? [],
    counters: { wake_count: state.wake_count ?? packet?.wake_count ?? 0, rework_count: reworkCount(state), failed_audits: state.failed_audits ?? 0,
      ...(compaction && { compactions: rollup?.compactions ?? 0, compaction_turns: rollup?.compaction_turns?.length ?? 0 }) },
    limits: { max_wakes: policy.max_wakes, max_rework: policy.max_rework },
  };
}

export function workbenchCircuit(policy: WishLoopPolicy, state: Binding['loop'], clean: Clean) {
  const reason = diagnosticText(state?.circuit_open, clean);
  const detail = state?.circuit_detail ?? (state?.circuit_open && legacyCircuit(policy, state, state.circuit_open));
  if (!reason || !detail) return { reason, detail: null };
  const code = diagnosticText(detail.code, clean) ?? reason;
  let limits = diagnosticCounts(detail.limits, ['max_wakes', 'max_rework', 'compactions']);
  if ((code === 'multi_turn_compaction' || code === 'repeated_compaction') && limits?.compactions === undefined) {
    limits = { ...limits, compactions: policy.compaction_limit };
  }
  const circuitDetail: WorkbenchCircuitDetail = {
    code,
    summary: diagnosticText(detail.summary, clean) ?? attentionSummaries.circuit_open,
    reason: diagnosticText(detail.reason, clean) ?? reason,
    triggered_at: diagnosticText(detail.triggered_at, clean) ?? '',
    wake_event_id: diagnosticText(detail.wake_event_id, clean),
    pointers: diagnosticPointers(detail.pointers, clean),
    counters: diagnosticCounts(detail.counters, ['wake_count', 'rework_count', 'failed_audits', 'compactions', 'compaction_turns']),
    limits,
  };
  return { reason, detail: circuitDetail };
}

function currentRelayEntry(b: Binding, entry: RelayEntry | undefined) {
  if (entry?.sender !== 'relay' || !entry.final) return;
  if (entry.source_sequence !== undefined && (b.dispatcher_sequence ?? 0) > entry.source_sequence ||
      b.last_dispatcher && b.last_dispatcher.dispatched_at > entry.ts) return;
  return entry;
}

export function relayFailure(b: Binding, latest: RelayEntry | undefined, clean: Clean) {
  const wake = b.loop?.wakes?.findLast(record => record.delivery?.mode === 'relay');
  const fallback = wake?.delivery?.attempts?.find(a => a.mode === 'notify_only' && a.reason === 'relay_outcome_unknown');
  if (wake && fallback && (!latest || (latest.event_id === wake.packet.event_id
    ? latest.sender !== 'peer' && (latest.sender !== 'relay' || !latest.final) : latest.ts < fallback.started_at)) &&
    (!b.last_dispatcher || b.last_dispatcher.dispatched_at <= (wake.packet.last_dispatcher?.dispatched_at ?? fallback.started_at))) {
    const code = 'relay_outcome_unknown';
    return { code, reason: code, detail: diagnosticText(fallback.detail, clean) ?? code,
      summary: 'Wish relay delivery outcome unknown', ts: diagnosticText(fallback.started_at, clean),
      eventId: diagnosticText(wake.packet.event_id, clean) ?? undefined, pointers: diagnosticPointers(wake.packet.context_pointers, clean) };
  }
  const entry = currentRelayEntry(b, latest);
  if (!entry || (entry.status !== 'failed' && entry.status !== 'unknown')) return;
  const code = diagnosticText(entry.terminal_code, clean) ?? diagnosticText(entry.reason, clean) ?? 'delivery_failed';
  const reason = diagnosticText(entry.reason, clean) ?? code;
  return {
    code,
    reason,
    detail: diagnosticText(entry.detail, clean) ?? reason,
    summary: entry.status === 'unknown' ? 'Wish relay delivery outcome unknown' : attentionSummaries.relay_failed,
    ts: diagnosticText(entry.ts, clean),
    eventId: diagnosticText(entry.event_id, clean) ?? undefined,
    pointers: diagnosticPointers([entry.blocking_event_id], clean),
  };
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
  if (!b.threadId) return { available: false, history: [], peer: null };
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

function latestAudit(b: Binding) {
  const audit = b.audits.findLast(target => target.auditSnapshot?.result);
  const result = audit?.auditSnapshot?.result;
  const status = auditFreshness(b, audit);
  return audit && result && status ? { threadId: audit.threadId, runId: audit.runId ?? null, status, verdict: result.verdict } : null;
}

function contractSummary(b: Binding, clean: (text: string) => string) {
  if (!b.contract) return null;
  const { goal, acceptance, context_pointers } = b.contract;
  const items = trajectoryPacket(b.loop?.trajectory_rollup ?? {}, b.contract).acceptance.items;
  const acceptanceVerified = items.filter(item => item.state === 'verified').length;
  const acceptanceFailed = items.filter(item => item.state === 'failed').length;
  return { goal: clean(goal), acceptanceTotal: acceptance.length, acceptanceVerified, acceptanceFailed,
    acceptanceUnknown: acceptance.length - acceptanceVerified - acceptanceFailed, contextPointers: context_pointers.map(clean) };
}

function attentionFor(wish: WishBridge, b: Binding, history: RelayEntry[], clean: Clean, policy: WishLoopPolicy, stalledToolAt?: string) {
  const circuit = workbenchCircuit(policy, b.loop, clean);
  const sentinel = workbenchSentinel(b.loop, clean, policy);
  const items = new Map<string, WorkbenchAttention>();
  type Diagnostics = Omit<WorkbenchAttention, 'type' | 'workspace' | 'session' | 'threadId' | 'runId'>;
  const add = (type: AttentionType, diagnostics: Diagnostics, target: Audit = b) => {
    items.set(JSON.stringify([type, target.threadId]), {
      type, workspace: b.workspace, session: b.session, threadId: target.threadId, runId: target.runId ?? null,
      code: type, summary: attentionSummaries[type], detail: null, pointers: [], ts: null, ...diagnostics,
    });
  };
  for (const t of [b, ...b.audits]) {
    const status = t.runId && wish.runs.get(t.runId)?.status;
    if (t.runId && (status === 'waiting_input' || status === 'waiting_approval')) {
      const callback = wish.runs.backlog(t.runId).findLast(e =>
        e.text?.startsWith('Client callback requires user response:') || e.text === 'Native callback requires user input');
      add(status, { detail: diagnosticText(callback?.text, clean), ts: diagnosticText(callback?.ts, clean) }, t);
    }
  }
  if (circuit.reason) {
    const detail = circuit.detail;
    add('circuit_open', { code: detail?.code ?? circuit.reason, summary: detail?.summary ?? attentionSummaries.circuit_open,
      detail: detail?.reason ?? circuit.reason, pointers: detail?.pointers ?? [], ts: detail?.triggered_at || null,
      eventId: detail?.wake_event_id ?? undefined });
  }
  if (sentinel.alerting) {
    add('sentinel_error', { code: sentinel.last_code ?? 'sentinel_error', detail: sentinel.last_reason ?? null,
      ts: sentinel.last_at ?? null, pointers: diagnosticPointers(b.contract?.context_pointers, clean) });
  }
  const human = b.humanBlock;
  const latestSuccess = history.findLast(entry => entry.sender === 'peer' && !entry.superseded);
  const recovered = human?.created_at && [b.last_dispatcher?.dispatched_at, b.authRecoveredAt, latestSuccess?.ts]
    .some(stamp => stamp && stamp > human.created_at!);
  if (human && human.turnId === b.turnId && (human.type !== 'authentication' || !recovered)) {
    const packet = b.loop?.wakes?.findLast(({ packet }) => packet.type === human.type && packet.turn_id === (b.turnId ?? null))?.packet;
    add(human.type, { detail: diagnosticText(packet?.detail, clean),
      pointers: diagnosticPointers(packet?.context_pointers, clean), ts: diagnosticText(human.created_at, clean),
      eventId: diagnosticText(packet?.event_id, clean) ?? undefined });
  }
  const stall = wish.loop.enabled && b.runId && wish.runs.get(b.runId)?.status === 'running' ?
    wish.loop.stallObservation(b.loop, b.turnId) : undefined;
  if (stall) {
    add('stalled', { detail: `${stall.completedTools} completed tools without observed progress. Configured threshold ${stall.limit}.`,
      ts: diagnosticText(stalledToolAt, clean), pointers: diagnosticPointers(b.contract?.context_pointers, clean) });
  }
  const latest = b.audits.at(-1);
  if (latest?.auditSnapshot?.result?.verdict === 'FAIL' && auditFreshness(b, latest) === 'fresh') {
    const run = latest.runId ? wish.runs.get(latest.runId) : undefined;
    add('audit_failed', { detail: diagnosticText(run?.lastText, clean) ?? 'The audit recorded a FAIL verdict for this controller turn.',
      ts: diagnosticText(run?.endedAt, clean), pointers: diagnosticPointers(b.contract?.context_pointers, clean) }, latest);
  }
  const failure = relayFailure(b, history.at(-1), clean);
  if (failure) add('relay_failed', failure);
  const last = currentRelayEntry(b, history.at(-1));
  if (last) {
    const reason = last.terminal_code ?? last.reason;
    const diagnostic = { code: diagnosticText(reason, clean) ?? 'delivery_blocked', detail: diagnosticText(last.detail ?? last.reason, clean),
      ts: diagnosticText(last.ts, clean), eventId: diagnosticText(last.event_id, clean) ?? undefined,
      pointers: diagnosticPointers([last.blocking_event_id], clean) };
    if (reason === 'waiting_input' || reason === 'waiting_approval' || reason === 'desktop_trust') add(reason, diagnostic);
    const owner = relayKind(b.last_dispatcher?.client_kind) ?? b.active_wish_peer?.kind;
    if ((!owner || !last.kind || last.kind === owner) && !(last.kind === 'codex-desktop' && b.authRecoveredAt && b.authRecoveredAt >= last.ts) &&
        reason && ['http_403', 'authentication', 'authentication_failed', 'agentapi_authentication', 'unauthorized', 'http_401'].includes(reason)) add('authentication', diagnostic);
  }
  return { attention: [...items.values()], circuit, sentinel };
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

export function workbenchBinding(wish: WishBridge, b: Binding, clean = credentialFilter(wish.rt.home), runs = threadRuns(wish),
  policy = effectiveWishLoopPolicy(wish.rt.config.wish_loop)) {
  const relay = relayView(wish, b);
  const { messages, tools } = recentEvents(wish, b, clean, runs.get(b.threadId) ?? []);
  const { attention, circuit, sentinel } = attentionFor(wish, b, relay.history, clean, policy, tools.at(-1)?.ts);
  const run = b.runId ? wish.runs.get(b.runId) : undefined;
  const dispatcher = b.last_dispatcher;
  const peer = relay.peer;
  const boundary = b.handoffBoundary;
  const binding = {
    workspace: b.workspace, session: b.session, threadId: b.threadId, runId: b.runId ?? null,
    status: b.runId ? run?.status ?? 'unknown' : 'idle', ...workbenchRunError(wish, run, clean),
    binding_ready: b.bindingReady ?? b.receipts.length > 0,
    loop: { enabled: wish.loop.enabled, circuit_open: circuit.reason, circuit_detail: circuit.detail,
      rework_count: reworkCount(b.loop), sentinel,
      wake_count: b.loop?.wake_count ?? 0, wake_event_id: diagnosticText(b.loop?.wakes?.at(-1)?.packet.event_id, clean),
      audit_dispatch: b.loop?.audit_intent ? 'unknown' : null },
    release: b.release ? { state: b.release.state, turnId: b.release.turnId, manual: b.release.manual } : null,
    last_dispatcher: dispatcher ? { ...normalizeCallMetadata(dispatcher), dispatched_at: dispatcher.dispatched_at,
      ...(dispatcher.session_source && { session_source: dispatcher.session_source }), ...(dispatcher.deduplicated && { deduplicated: true }) } : null,
    active_wish_peer: peer ? { kind: peer.kind, session_id: peer.session_id, workspace: peer.workspace,
      updated_at: peer.updated_at, desktop_visibility: peer.desktop_visibility } : null, relayAvailable: relay.available,
    latestAudit: latestAudit(b),
    recentMessages: messages,
    contract: contractSummary(b, clean),
    handoff: boundary || b.priorArchiveId || b.compacting || b.memoryAtStart ? {
      scheduled: !!boundary?.scheduled, reason: boundary?.scheduled ?? handoffReason(wish.rt, boundary) ?? null,
      milestone: boundary?.milestone ?? false, priorArchiveId: b.priorArchiveId ?? null,
      contextTokens: boundary?.contextTokens ?? null, contextWindow: boundary?.contextWindow ?? null, completedAt: boundary?.completedAt ?? null,
      compacting: !!b.compacting, memoryAtStart: b.memoryAtStart?.map(clean) ?? null,
    } : null,
  };
  return { binding, attention, tools, antigravitySessions: antigravitySessions(b, relay.history, relay.peer) };
}

export function wishWorkbench(wish: WishBridge) {
  const clean = credentialFilter(wish.rt.home);
  const runs = threadRuns(wish);
  const loopPolicy = effectiveWishLoopPolicy(wish.rt.config.wish_loop);
  type RetiredBinding = WishBridge['retiredBindings'][number];
  type ArchiveLink = ReturnType<typeof archivedHandoffLinks> extends Generator<infer Link> ? Link : never;
  let archiveLinks: Map<string, ArchiveLink[]> | undefined;
  const archiveFor = (entry: RetiredBinding, successorIds: Set<string>) => {
    if (entry.handoffArchiveId !== undefined) return entry.handoffArchiveId ? { id: entry.handoffArchiveId, reason: null } : null;
    if (entry.retirement_kind !== 'new-session') return null;
    if (!archiveLinks) {
      archiveLinks = new Map();
      for (const link of archivedHandoffLinks(wish.rt)) {
        const links = archiveLinks.get(link.prior.session_id) ?? [];
        links.push(link);
        archiveLinks.set(link.prior.session_id, links);
      }
    }
    const matching = (archiveLinks.get(entry.threadId) ?? []).filter(({ prior }) =>
      prior.session === entry.session && pathIdentity(prior.workspace) === pathIdentity(entry.workspace) &&
      (!entry.runId || !prior.run_id || entry.runId === prior.run_id) &&
      (!entry.priorArchiveId || prior.archive_id === entry.priorArchiveId));
    const linked = matching.filter(({ id }) => successorIds.has(id));
    // Several archives can survive cancelled preparations for the same thread.
    return linked.length === 1 ? linked[0] : matching.length === 1 ? matching[0] : null;
  };
  const keys = new Set([...Object.keys(wish.bindings), ...Object.keys(wish.pendingNewSessions), ...Object.keys(wish.pendingBindings)]);
  const views = [...keys].map(key => {
    const intent = wish.pendingNewSessions[key];
    const pending = wish.pendingBindings[key];
    const target = intent ?? pending;
    const b = wish.bindings[key] ?? { workspace: target.workspace, session: target.session, threadId: '', receipts: [], audits: [], bindingReady: !!intent };
    const view = workbenchBinding(wish, b, clean, runs, loopPolicy);
    const pendingSession = pending ? { threadId: pending.threadId, runId: pending.runId ?? null,
      status: pending.runId ? wish.runs.get(pending.runId)?.status ?? 'unknown' : 'idle' } : null;
    if (pending) view.attention.push(...attentionFor(wish, pending, [], clean, loopPolicy).attention);
    const retired = wish.retiredBindings.filter(entry => entry.binding_key
      ? entry.binding_key === key
      : entry.session === b.session && pathIdentity(entry.workspace) === pathIdentity(b.workspace));
    const successorIds = new Set([b, ...retired].flatMap(entry => entry.priorArchiveId ? [entry.priorArchiveId] : []));
    const retiredThreads = retired.map(entry => {
      const audit = latestAudit(entry);
      const archive = archiveFor(entry, successorIds);
      const reason = entry.replacement_reason ?? archive?.reason;
      return { threadId: entry.threadId, retiredAt: entry.retiredAt, retirementKind: entry.retirement_kind ?? 'failed-empty' as const,
        replacementReason: reason ? clean(reason) : null, runId: entry.runId ?? null,
        priorArchiveId: entry.priorArchiveId ?? null, handoffArchiveId: archive?.id ?? null,
        goal: entry.contract ? clean(entry.contract.goal) : null,
        latestAudit: audit ? { runId: audit.runId, verdict: audit.verdict, status: audit.status } : null };
    });
    const packet = intent?.handoff;
    const pendingNewSession = intent ? {
      prepared: true as const, automaticHandoff: intent.automaticHandoff ?? false,
      pluginId: intent.pluginId ?? null,
      firstTurnFailure: intent.firstTurnFailure ? { ...intent.firstTurnFailure, reason: clean(intent.firstTurnFailure.reason) } : null,
      replacementReason: intent.replacementReason ? clean(intent.replacementReason) : null,
      archiveId: packet?.archive_id ?? null, reason: packet?.reason ?? null, goal: packet ? clean(packet.goal) : null,
      remainingCount: packet?.remaining_or_unknown.length ?? 0, contextPointerCount: packet?.context_pointers.length ?? 0,
      newMemoryCount: packet?.memento.new_memory_entries?.length ?? 0,
    } : null;
    return { ...view, binding: { ...view.binding, pendingSession, pendingNewSession, retiredThreads } };
  });
  const continuity: WorkbenchContinuityIndex = { handoffPolicy: handoffPolicy(wish.rt),
    retiredThreadIds: [...new Set(wish.retiredBindings.map(entry => entry.threadId))] };
  const registration = wish.registrationBlocks().map(({ type, workspace, session }): WorkbenchAttention => ({
    type, workspace, session, threadId: null, runId: null,
    code: type, summary: attentionSummaries[type], detail: null, pointers: [], ts: null,
  }));
  return { ...continuity, loopPolicy, bindings: views.map(view => view.binding), attention: [...views.flatMap(view => view.attention), ...registration],
    antigravitySessions: views.flatMap(view => view.antigravitySessions) };
}
