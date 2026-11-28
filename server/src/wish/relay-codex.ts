import { NativeError, recoveryReason, unsubscribeNativeThread } from './native.ts';
import type { NativeClient } from './native.ts';
import { nativeRelayPrompt } from './relay-drivers.ts';
import type { RelayDriver, RelayOutcome } from './relay.ts';
import { identifyWorkspace, matchingWorkspace } from './workspace.ts';

export function publicNativeRelayMessage(item: any) {
  if (item?.type !== 'agentMessage' || typeof item.id !== 'string' || typeof item.text !== 'string' ||
      (item.phase != null && item.phase !== 'commentary' && item.phase !== 'final_answer')) return;
  return { id: item.id as string, type: 'agentMessage', text: item.text as string, ...(item.phase != null && { phase: item.phase }) };
}

export function publicNativeRelayEvent(message: any) {
  const { method, params: p } = message;
  if (!p || typeof p.threadId !== 'string') return;
  if (method === 'item/completed' && typeof p.turnId === 'string') {
    const item = publicNativeRelayMessage(p.item);
    if (item) return { method, params: { threadId: p.threadId, turnId: p.turnId, item } };
  }
  if ((method === 'turn/started' || method === 'turn/completed') && typeof p.turn?.id === 'string') {
    const items = Array.isArray(p.turn.items) ? p.turn.items.map(publicNativeRelayMessage).filter(Boolean) : undefined;
    return { method, params: { threadId: p.threadId, turn: { id: p.turn.id, status: p.turn.status, items } } };
  }
}

export function nativeRelayMessages() {
  const messages = new Map<string, string>();
  const add = (item: any) => {
    const message = publicNativeRelayMessage(item);
    if (message) messages.set(message.id, message.text);
  };
  return { add, result(items: unknown) {
    if (Array.isArray(items)) for (const item of items) add(item);
    return messages.size ? [...messages.values()].join('\n\n') : undefined;
  } };
}

function requiresHuman(status: any) {
  if (status?.activeFlags?.includes('waitingOnApproval')) return 'waiting_approval';
  if (status?.activeFlags?.includes('waitingOnUserInput')) return 'waiting_input';
}

async function verifyPeer(client: NativeClient, workspace: string, id: string) {
  const identity = identifyWorkspace(workspace);
  const { thread } = await client.request('thread/read', { threadId: id, includeTurns: true });
  if (thread?.id !== id || typeof thread.cwd !== 'string' || typeof thread.projectId !== 'string' ||
      !matchingWorkspace(identity, [thread.cwd])) throw new NativeError('Native peer workspace/project identity could not be confirmed');
  const project = (await client.listDesktopProjects()).find((row) => row.nativeId === thread.projectId && matchingWorkspace(identity, row.roots.map((root) => root.path)));
  if (!project) throw new NativeError('Native peer Desktop project identity could not be confirmed');
  if (!['idle', 'notLoaded', 'active'].includes(thread.status?.type)) throw new NativeError('Native peer status could not be confirmed');
  return { thread, project };
}

/** A one-turn app-server transport for an independently identified higher-level Codex Wish peer. */
export function independentCodexRelay(makeClient: () => NativeClient, timeout: () => number, controllerOwned: (id: string) => boolean): RelayDriver {
  return {
    async send(packet, canSend) {
      const id = packet.target_session_id;
      if (!id || controllerOwned(id)) return { status: 'failed', reason: 'independent_codex_peer_unconfirmed' };
      const client = makeClient();
      let submitting = false;
      let accepted = false;
      try {
        await client.connect();
        const { thread, project } = await verifyPeer(client, packet.workspace, id);
        if (thread.status.type === 'active') return { status: 'blocked', reason: requiresHuman(thread.status) ?? 'codex_peer_active' };
        const resumed = await client.request('thread/resume', { threadId: id, cwd: packet.workspace, config: { thread_unload_delay_secs: 0 } });
        if (resumed.thread?.id !== id || resumed.thread.projectId !== project.nativeId || !['idle', 'notLoaded', 'active'].includes(resumed.thread.status?.type)) {
          return { status: 'failed', reason: 'codex_peer_resume_identity_unconfirmed' };
        }
        if (resumed.thread.status.type === 'active') return { status: 'blocked', reason: requiresHuman(resumed.thread.status) ?? 'codex_peer_active' };
        if (!canSend() || controllerOwned(id)) return { status: 'blocked', reason: 'source_no_longer_current' };

        const previous = new Set((resumed.thread.turns ?? thread.turns ?? []).map((turn: any) => turn.id));
        const byTurn = new Map<string, ReturnType<typeof nativeRelayMessages>>();
        const terminal = new Map<string, any>();
        let turnId: string | undefined;
        const observed = Promise.withResolvers<RelayOutcome>();
        const finish = async (turn: any) => {
          if (turn.status === 'interrupted') {
            observed.resolve({ status: 'blocked', reason: 'native_interrupted' });
            return;
          }
          try {
            await unsubscribeNativeThread(client, id);
            if (turn.status !== 'completed') { observed.resolve({ status: 'failed', reason: `codex_turn_${turn.status}` }); return; }
            let text = byTurn.get(turn.id)?.result(turn.items) ?? nativeRelayMessages().result(turn.items);
            if (text === undefined) {
              const read = await client.request('thread/read', { threadId: id, includeTurns: true });
              const exact = read.thread?.id === id && read.thread.turns?.find((nativeTurn: any) => nativeTurn.id === turn.id && nativeTurn.status === 'completed');
              text = nativeRelayMessages().result(exact?.items);
            }
            if (text === undefined) { observed.resolve({ status: 'unknown', reason: 'codex_public_result_unconfirmed' }); return; }
            observed.resolve({ status: 'completed', session_id: id, result: text, desktop_visibility: 'openable' });
          } catch { observed.resolve({ status: 'unknown', reason: 'codex_release_or_result_unconfirmed' }); }
        };
        const notification = (message: any) => {
          const p = message.params;
          if (p?.threadId !== id) return;
          const wait = requiresHuman(p.status);
          if (message.method === 'thread/status/changed' && wait) observed.resolve({ status: 'blocked', reason: wait });
          const tid = p.turnId ?? p.turn?.id;
          if (typeof tid !== 'string' || previous.has(tid) || turnId && tid !== turnId) return;
          if (message.method === 'item/completed' && p.item?.type === 'agentMessage') {
            const capture = byTurn.get(tid) ?? nativeRelayMessages();
            capture.add(p.item);
            byTurn.set(tid, capture);
          }
          if (message.method !== 'turn/completed' || !['completed', 'failed', 'interrupted'].includes(p.turn?.status) || terminal.has(tid)) return;
          terminal.set(tid, p.turn);
          if (tid === turnId) void finish(p.turn);
        };
        const callback = (message: any) => {
          if (message.params?.threadId !== id) return;
          observed.resolve({ status: 'blocked', reason: /approval|requestPermissions/i.test(message.method) ? 'waiting_approval' : 'waiting_input' });
        };
        const lost = () => observed.resolve({ status: 'unknown', reason: 'codex_transport_ended' });
        const deadline = timeout();
        const timer = setTimeout(() => observed.resolve({ status: 'unknown', reason: 'timeout' }), deadline);
        client.on('notification', notification);
        client.on('callback', callback);
        client.on('transportError', lost);
        try {
          submitting = true;
          const started = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: nativeRelayPrompt(packet), text_elements: [] }] }, deadline);
          accepted = true;
          turnId = started.turn?.id;
          if (!turnId || previous.has(turnId)) return { status: 'unknown', reason: 'codex_turn_identity_unconfirmed' };
          if (terminal.has(turnId)) void finish(terminal.get(turnId));
          const outcome = await observed.promise;
          if (outcome.status === 'unknown' && ['timeout', 'codex_transport_ended'].includes(outcome.reason)) {
            const read = await client.request('thread/read', { threadId: id, includeTurns: true }, deadline);
            const exact = read.thread?.id === id && read.thread.turns?.find((t: any) => t.id === turnId);
            if (exact?.status === 'completed') {
              const result = byTurn.get(turnId)?.result(exact.items) ?? nativeRelayMessages().result(exact.items);
              if (result !== undefined) return { status: 'completed', session_id: id, result, desktop_visibility: 'openable' };
            }
          }
          if (outcome.status === 'blocked' && outcome.reason === 'native_interrupted') {
            try { await unsubscribeNativeThread(client, id); }
            catch { /* The owned transport closes below. An uncertain release cannot undo this terminal. */ }
          }
          return outcome;
        } finally {
          clearTimeout(timer);
          client.off('notification', notification);
          client.off('callback', callback);
          client.off('transportError', lost);
        }
      } catch (error) {
        const reason = recoveryReason(error);
        if (accepted || submitting && !(error instanceof NativeError && !error.uncertain && reason)) {
          return { status: 'unknown', reason: 'codex_turn_outcome_unconfirmed' };
        }
        return { status: 'failed', reason: reason ?? (error instanceof NativeError && error.uncertain ? 'codex_peer_preflight_unconfirmed' : 'codex_peer_unavailable') };
      } finally { await client.closeAndWait(); }
    },
  };
}
