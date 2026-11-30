import type { RunStreamEvent } from '../../../shared/api.ts';
import type { RunManager } from '../runs/launcher.ts';
import type { WishBridge } from '../wish/bridge.ts';
import { compactionComplete, contextUsage, noteHandoffCompletion, scheduleHandoff, type CompactBoundary } from '../wish/handoff.ts';
import { NativeError, NativeRpcRejection, unsubscribeNativeThread, type NativeClient } from '../wish/native.ts';
import { matchingWorkspace } from '../wish/workspace.ts';
import { attachmentText, busySession, FirstTurnRejected, type BackendPlugin, type BackendSession, type BackendTurn, type OpenSessionOptions } from './types.ts';

type DirectSession = BackendSession & { threadId: string; turnId?: string; early: any[]; client: NativeClient; compacting?: CompactBoundary };

export function codexPlugin(wish: WishBridge, runs: RunManager, native: () => NativeClient, nativeImage: boolean,
    dispose: (client: NativeClient) => void, timeout?: number, pluginId?: string): BackendPlugin {
  const direct = new WeakMap<BackendSession, DirectSession>();
  const listeners = new WeakMap<BackendSession, Set<(event: RunStreamEvent) => void>>();
  const watching = new WeakMap<BackendSession, { id: string; stop(): void }>();
  const watch = (session: BackendSession, id: string) => {
    if (watching.get(session)?.id === id) return;
    watching.get(session)?.stop();
    const eventKey = 'event:' + id;
    const broadcast = (event: RunStreamEvent) => {
      for (const listener of listeners.get(session) ?? []) listener(event);
      if (event.run && !busySession(event.run.status)) watching.get(session)?.stop();
    };
    const stop = () => { runs.off(eventKey, broadcast); };
    watching.set(session, { id, stop });
    if (busySession(runs.get(id)?.status)) runs.on(eventKey, broadcast);
    for (const event of runs.backlog(id)) broadcast(event);
  };
  const observe = (session: DirectSession, event: any) => {
    const p = event.params ?? {};
    if ((p.threadId ?? p.thread?.id) !== session.threadId) return;
    if (session.compacting) {
      if (compactionComplete(session.compacting, event)) {
        delete session.compacting;
        session.status = 'exited';
        session.boundary = session.boundary?.completedAt ? { completedAt: session.boundary.completedAt } : undefined;
      }
      return;
    }
    if (event.method === 'thread/tokenUsage/updated' && session.status === 'exited' && p.turnId === session.turnId) {
      const usage = contextUsage(p.tokenUsage);
      if (usage.contextWindow && session.boundary) {
        Object.assign(session.boundary, usage, { contextTurnId: session.turnId });
        scheduleHandoff(wish.rt, session.boundary);
      }
      return;
    }
    if (!session.runId || !busySession(session.status) || session.status === 'compacting') return;
    const turnId = p.turnId ?? p.turn?.id;
    if (!session.turnId) {
      if (session.early.length < 128 || event.method === 'turn/completed') session.early.push(event);
      return;
    }
    if (turnId !== session.turnId) return;
    const item = p.item;
    const text = event.method === 'item/completed' && item?.type === 'agentMessage' && typeof item.text === 'string' ? item.text : undefined;
    if (event.method === 'thread/tokenUsage/updated') {
      const usage = contextUsage(p.tokenUsage);
      if (usage.contextWindow) Object.assign(session.boundary ??= {}, usage, { contextTurnId: turnId });
    }
    if (event.method === 'turn/completed') {
      const status = p.turn?.status;
      if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') return;
      session.status = status === 'completed' ? 'exited' : status === 'failed' ? 'failed' : 'stopped';
      if (status === 'completed') noteHandoffCompletion(wish.rt, session.boundary ??= {}, turnId, Date.now());
      const final = Array.isArray(p.turn.items) ? p.turn.items.findLast((value: any) => value?.type === 'agentMessage' && typeof value.text === 'string')?.text : undefined;
      runs.nativeEvent(session.runId, { kind: 'result', text: final, raw: event }, {
        status: session.status as 'exited' | 'failed' | 'stopped', endedAt: new Date().toISOString(), ...(final && { lastText: final.slice(0, 4000) }),
      });
      return;
    }
    runs.nativeEvent(session.runId, { kind: text ? 'assistant' : 'other', text, raw: event },
      text ? { lastText: text.slice(0, 4000) } : {});
  };

  return {
    async openSession(opts) {
      if (opts.mode === 'wish') return { ...opts, sessionId: null, status: 'idle' };
      const client = native();
      try {
        await client.connect();
        const result = await client.request('thread/start', { cwd: opts.workspace, ...(opts.model && { model: opts.model }) }, timeout);
        const threadId = result.thread?.id;
        if (typeof threadId !== 'string' || !threadId || result.thread?.turns?.length) throw new NativeError('Direct native session identity is invalid', true);
        const session: DirectSession = { ...opts, threadId, client, sessionId: threadId, status: 'idle', early: [] };
        direct.set(session, session);
        client.on('notification', event => observe(session, event));
        client.on('callback', ({ method, params }) => {
          if (params?.threadId !== threadId || !session.runId || !busySession(session.status) || /auth|token/i.test(method)) return;
          const status = /approval|requestPermissions/i.test(method) ? 'waiting_approval' : 'waiting_input';
          session.status = status;
          runs.nativeEvent(session.runId, { kind: 'other', text: 'Native callback requires user input' }, { status });
        });
        client.on('transportError', () => {
          if (!busySession(session.status)) return;
          session.status = 'unknown';
          if (session.runId) runs.nativeEvent(session.runId, { kind: 'error', text: 'Direct native transport ended' }, { status: 'unknown' });
        });
        return session;
      } catch (error) {
        dispose(client);
        throw error;
      }
    },
    async sendTurn(session, turn: BackendTurn) {
      const images = nativeImage ? turn.attachments.filter(file => file.isImage) : [];
      const files = nativeImage ? turn.attachments.filter(file => !file.isImage) : turn.attachments;
      const text = attachmentText(turn.text, files);
      if (session.mode === 'wish') {
        const result = await wish.workbenchTurn({ workspace: session.workspace, session: session.session, contextPointers: turn.contextPointers },
          { text, model: turn.model, reasoningEffort: turn.reasoningEffort, images, pluginId });
        if (result.pending_session?.thread_id) {
          return { session: session.session, sessionId: result.pending_session.thread_id, status: result.pending_session.status };
        }
        Object.assign(session, { sessionId: result.thread_id || null, runId: result.evidence?.run_id, status: result.status });
        if (session.runId) watch(session, session.runId);
        return { session: session.session, sessionId: session.sessionId, runId: session.runId, turnId: result.turn_id, status: result.status, result: result.delta ?? undefined };
      }
      const state = direct.get(session);
      if (!state || busySession(state.status)) throw new Error('Direct session has an active or unresolved turn');
      const prompt = turn.contextPointers.length ? text + '\n\nContext pointers:\n' + turn.contextPointers.join('\n') : text;
      const id = runs.beginNative(session.workspace, state.threadId, prompt, 'direct');
      state.runId = id;
      state.turnId = undefined;
      state.early = [];
      state.status = 'starting';
      watch(session, id);
      const late = turn.onLateFirstTurn;
      const acknowledge = (turnId: string) => {
        state.turnId = turnId;
        if (state.status === 'starting' || late && state.status === 'unknown') {
          state.status = 'running';
          runs.nativeEvent(id, { kind: 'init' }, { status: 'running' });
        }
        for (const event of state.early.splice(0)) observe(state, event);
        return { session: session.session, sessionId: session.sessionId, runId: id, turnId, status: state.status };
      };
      const fail = (status: 'failed' | 'unknown') => {
        state.status = status;
        runs.nativeEvent(id, { kind: 'error', text: 'Direct native dispatch ' + status }, { status });
      };
      try {
        const result = await state.client.request('turn/start', { threadId: state.threadId,
          ...(turn.model && { model: turn.model }), ...(turn.reasoningEffort && { effort: turn.reasoningEffort }),
          input: [{ type: 'text', text: prompt, text_elements: [] }, ...images.map(image => ({ type: 'localImage', path: image.absolutePath }))],
        }, timeout, late && ((result, rejection) => {
          if (rejection) {
            fail('failed');
            late(new FirstTurnRejected(rejection.message, rejection.recovery));
          } else if (typeof result?.turn?.id === 'string' && result.turn.id) {
            late(acknowledge(result.turn.id));
          }
        }));
        if (typeof result?.turn?.id !== 'string' || !result.turn.id) throw new NativeError('Native turn acknowledgement is UNKNOWN', true);
        return acknowledge(result.turn.id);
      } catch (error) {
        if (late && error instanceof NativeRpcRejection) {
          fail('failed');
          throw new FirstTurnRejected(error.message, error.recovery);
        }
        fail(!late && error instanceof NativeError && !error.uncertain ? 'failed' : 'unknown');
        throw error;
      }
    },
    streamEvents(session, onEvent) {
      const set = listeners.get(session) ?? new Set();
      listeners.set(session, set);
      set.add(onEvent);
      if (session.runId) for (const event of runs.backlog(session.runId)) onEvent(event);
      return () => { set.delete(onEvent); };
    },
    async closeSession(session, releaseOwnedTransport) {
      const state = direct.get(session);
      if (!state) { watching.get(session)?.stop(); return; }
      if (busySession(state.status)) throw new Error('Direct session has an active or unresolved turn');
      try { await unsubscribeNativeThread(state.client, state.threadId); }
      catch (error) { if (!releaseOwnedTransport) throw error; }
      dispose(state.client);
      watching.get(session)?.stop();
      direct.delete(session);
    },
    async compactSession(session) {
      if (session.mode === 'wish') { await wish.workbenchCommand(session, 'compact', true); return; }
      const state = direct.get(session);
      if (!state || busySession(state.status)) throw new Error('Direct session is not at a safe compaction boundary');
      state.status = 'compacting';
      state.compacting = {};
      try { await state.client.request('thread/compact/start', { threadId: state.threadId }, timeout); }
      catch (error) {
        if (error instanceof NativeError && !error.uncertain) {
          delete state.compacting;
          state.status = 'exited';
        } else state.status = 'unknown';
        throw error;
      }
    },
    async openNative(session) {
      if (session.mode === 'wish') {
        const binding = wish.relayBinding(session);
        if (wish.relay.activePeer(binding)?.kind === 'codex-desktop') return wish.relay.open(binding);
      }
      const client = direct.get(session)?.client ?? wish.controller;
      return client.openDesktopProject(session.workspace, projects => projects.find(project =>
        matchingWorkspace({ cwd: session.workspace }, project.roots.map(root => root.path))));
    },
  };
}
