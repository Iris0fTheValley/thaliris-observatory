import { DEFAULT_BACKEND_MODES, DEFAULT_BACKEND_PLUGINS } from '../../../shared/defaults.mjs';
import type { BackendPluginInfo, IdentityModelOptions, SessionFacets, WorkbenchCommandInput, WorkbenchCommandResult, WorkbenchStagedHandoff, WorkbenchTurnResult } from '../../../shared/api.ts';
import type { BackendDriver, Runtime } from '../config.ts';
import type { RunManager } from '../runs/launcher.ts';
import { type WishBridge, type WishContract } from '../wish/bridge.ts';
import { archiveHandoff, buildHandoff, continuityInstruction, credentialFilter, handoffDelay, handoffReason, handoffText, type HandoffMessage, type HandoffPacket, type HandoffReason } from '../wish/handoff.ts';
import { NativeClient, NativeRpcRejection } from '../wish/native.ts';
import { diagnosticText, relayErrorDetail } from '../wish/wake.ts';
import { pathIdentity } from '../wish/workspace.ts';
import { codexPlugin } from './codex.ts';
import { indexedMemory, loadAttachments, WorkbenchError, workbenchWorkspace } from './files.ts';
import { deepseekPlugin, relayPlugin, type PeerDriverOptions } from './peers.ts';
import { busySession, FirstTurnRejected, type BackendPlugin, type BackendSession, type BackendTurn,
  type BackendTurnReceipt, type OpenSessionOptions } from './types.ts';

type Definition = Omit<BackendPluginInfo, 'models' | 'defaultModel'> & { driver: BackendDriver; options?: PeerDriverOptions };
type RegisteredPlugin = BackendPlugin & { history?(session: BackendSession): readonly HandoffMessage[] | undefined };
type Registration = { definition: Definition; signature: string; plugin: RegisteredPlugin };
type Adapters = { relayDriver?: Parameters<typeof relayPlugin>[3]; native?: () => NativeClient; fetch?: typeof fetch };
type Slot = {
  registration: Registration;
  native?: BackendSession;
  contract?: WishContract;
  memoryAtStart?: string[];
  handoff?: HandoffPacket;
  staged?: { opts: OpenSessionOptions; reason: HandoffReason; packet?: HandoffPacket;
    firstTurnState?: WorkbenchStagedHandoff['firstTurnState']; candidate?: BackendSession;
    firstTurnError?: WorkbenchStagedHandoff['firstTurnError'];
    firstTurnOptions?: OpenSessionOptions };
  priorArchiveId?: string;
  options?: OpenSessionOptions;
  continuity?: BackendSession;
  attempted?: boolean;
};

export function pluginDefinitions(rt: Runtime): Definition[] {
  const defaults = DEFAULT_BACKEND_PLUGINS;
  const configured = rt.pluginSettings ? rt.pluginSettings() : rt.config.plugins;
  return [...new Set([...Object.keys(defaults), ...Object.keys(configured ?? {})])].flatMap(id => {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) return [];
    const entry = configured && Object.hasOwn(configured, id) ? configured[id] : undefined;
    if (entry === false || entry?.enabled === false) return [];
    const driver = entry?.driver ?? id;
    if (!Object.hasOwn(defaults, driver)) return [];
    const base = defaults[driver as BackendDriver];
    const capabilities = { ...base.capabilities };
    for (const key of Object.keys(capabilities) as Array<keyof typeof capabilities>) {
      if (entry?.capabilities?.[key] === false) capabilities[key] = false;
    }
    const modes = Array.isArray(entry?.modes) ? DEFAULT_BACKEND_MODES.filter(mode => entry.modes!.includes(mode)) : [...DEFAULT_BACKEND_MODES];
    if (!modes.length) return [];
    const options = entry?.options;
    const timeout = options?.timeout_ms;
    const contextWindow = options && typeof options === 'object' && 'context_window' in options ? options.context_window : undefined;
    return [{ id, driver: driver as BackendDriver, label: typeof entry?.label === 'string' && entry.label.trim() ? entry.label : base.label,
      enabled: true as const, modes, capabilities, options: options && {
        executable: typeof options.executable === 'string' && options.executable.trim() ? options.executable : undefined,
        endpoint: typeof options.endpoint === 'string' && options.endpoint.trim() ? options.endpoint : undefined,
        timeout_ms: typeof timeout === 'number' && Number.isInteger(timeout) && timeout > 0 && timeout <= 600_000 ? timeout : undefined,
        context_window: driver === 'deepseek' && typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow > 0
          ? contextWindow : undefined,
      } }];
  });
}

const commandNames = ['new', 'handoff', 'compact', 'cancel_new'] as const;
const selector = /^[A-Za-z0-9][A-Za-z0-9._:\-[\]/]{0,119}$/;

function isDirectReplacement({ mode }: OpenSessionOptions, reason: HandoffReason) {
  return mode === 'direct' && (reason === 'new' || reason === 'handoff');
}

function inputText(value: unknown, name: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new WorkbenchError('Invalid ' + name);
  return value;
}

export class BackendRegistry {
  private readonly registrations = new Map<string, Registration>();
  private readonly sessions = new Map<string, Slot>();
  private readonly operations = new Set<string>();
  private readonly handoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly nativeClients = new Set<NativeClient>();
  private closed = false;
  private readonly rt: Runtime;
  private readonly wish: WishBridge;
  private readonly runs: RunManager;
  private readonly inventory: () => IdentityModelOptions;
  private readonly facets: () => SessionFacets;
  private readonly adapters: Adapters;

  constructor(rt: Runtime, wish: WishBridge, runs: RunManager, inventory: () => IdentityModelOptions,
    facets: () => SessionFacets, adapters: Adapters = {}) {
    this.rt = rt;
    this.wish = wish;
    this.runs = runs;
    this.inventory = inventory;
    this.facets = facets;
    this.adapters = adapters;
    this.runs.on('workbenchBoundary', this.resumeWishPeers);
  }

  list(): BackendPluginInfo[] {
    const discovered = this.inventory().providers;
    const localModels = this.facets().models;
    return pluginDefinitions(this.rt).map(({ options: _options, ...item }) => {
      const provider = discovered.find(model => model.id === item.driver);
      const observed = item.driver === 'deepseek' ? [] : localModels[item.driver];
      const models = [...(provider?.models ?? [])];
      for (const id of observed) {
        if (!models.some(model => model.id === id)) models.push({ id, efforts: [], defaultEffort: null });
      }
      return { ...item, models, defaultModel: provider?.defaultModel ?? models[0]?.id ?? null };
    });
  }

  stagedHandoffs(): WorkbenchStagedHandoff[] {
    const clean = credentialFilter(this.rt.home);
    return [...this.sessions.values()].flatMap(slot => {
      if (!slot.staged) return [];
      const { opts, reason, packet, firstTurnState, firstTurnError } = slot.staged;
      const { id, label } = slot.registration.definition;
      return [{ workspace: opts.workspace, session: opts.session, mode: opts.mode, pluginId: id, pluginLabel: label,
        sessionId: slot.native?.sessionId ?? null, archiveId: packet?.archive_id ?? null, reason,
        goal: packet ? clean(packet.goal) : null, remainingCount: packet?.remaining_or_unknown.length ?? 0,
        contextPointerCount: packet?.context_pointers.length ?? 0, firstTurnState, firstTurnError }];
    });
  }

  private registration(id: string): Registration {
    const definition = pluginDefinitions(this.rt).find(entry => entry.id === id);
    if (!definition) throw new WorkbenchError('Plugin is unavailable', 404);
    const signature = JSON.stringify(definition);
    const previous = this.registrations.get(id);
    if (previous?.signature === signature) return previous;
    const drivers: Record<BackendDriver, () => RegisteredPlugin> = {
      codex: () => codexPlugin(this.wish, this.runs, () => {
        const command = definition.options?.executable;
        const runtime = command ? { ...this.rt, config: { ...this.rt.config, codexCommand: [command] } } : this.rt;
        const client = this.adapters.native?.() ?? new NativeClient(runtime);
        this.nativeClients.add(client);
        client.on('notification', this.directBoundary);
        return client;
      }, definition.capabilities.nativeImage, client => {
        this.nativeClients.delete(client);
        client.off('notification', this.directBoundary);
        client.close();
      }, definition.options?.timeout_ms, definition.id),
      claude: () => relayPlugin(this.rt, 'claude-code', definition.options, this.adapters.relayDriver),
      antigravity: () => relayPlugin(this.rt, 'antigravity', definition.options, this.adapters.relayDriver),
      deepseek: () => deepseekPlugin(this.rt, definition.options, this.adapters.fetch),
    };
    const plugin = drivers[definition.driver]();
    if (!definition.capabilities.nativeCompact) delete plugin.compactSession;
    if (!definition.capabilities.nativeOpen) delete plugin.openNative;
    const record = { definition, signature, plugin };
    this.registrations.set(id, record);
    return record;
  }

  private selection(input: unknown, command = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WorkbenchError('Expected a workbench request');
    const body = input as Record<string, unknown>;
    const workspace = workbenchWorkspace(body.workspace);
    const session = body.session === undefined ? 'main' : inputText(body.session, 'session', 200);
    if (/[\x00-\x1f\x7f]/.test(session)) throw new WorkbenchError('Invalid session');
    const keyFor = (mode: string) => JSON.stringify([mode, pathIdentity(workspace), session]);
    const lastMode = this.sessions.has(keyFor('wish')) || !this.sessions.has(keyFor('direct')) ? 'wish' : 'direct';
    const mode = body.mode ?? (command ? lastMode : undefined);
    if (mode !== 'wish' && mode !== 'direct') throw new WorkbenchError('Mode must be wish or direct');
    const key = keyFor(mode);
    const prior = this.sessions.get(key);
    const creatingWish = command && mode === 'wish' && body.command === 'new' && body.createOnly === true;
    const id = body.pluginId ?? (command ? prior?.registration.definition.id ?? pluginDefinitions(this.rt)
      .find(p => p.modes.includes(mode) && (!creatingWish || p.driver === 'codex'))?.id : undefined);
    if (typeof id !== 'string') throw new WorkbenchError(creatingWish ? 'No Codex plugin supports Wish mode' : 'Expected a plugin ID');
    const registration = this.registration(id);
    if (!registration.definition.modes.includes(mode)) throw new WorkbenchError('Plugin does not support this mode');
    const model = body.model;
    const reasoningEffort = body.reasoningEffort ?? body.effort;
    for (const value of [model, reasoningEffort]) {
      if (value !== undefined && (typeof value !== 'string' || !selector.test(value))) throw new WorkbenchError('Invalid model or reasoning effort');
    }
    const opts: OpenSessionOptions = { workspace, session, mode, model: model as string | undefined, reasoningEffort: reasoningEffort as string | undefined };
    return { body, opts, registration, key, prior };
  }

  private async only<T>(key: string, action: () => Promise<T>) {
    if (this.operations.has(key)) throw new WorkbenchError('Session operation is in progress', 409);
    this.operations.add(key);
    try { return await action(); }
    finally {
      this.operations.delete(key);
      this.scheduleHandoff(key);
    }
  }

  private wishController(opts: OpenSessionOptions, registration: Registration) {
    return opts.mode === 'wish' && registration.definition.driver === 'codex';
  }

  private readonly directBoundary = (event: { method?: string; params?: { threadId?: string; thread?: { id?: string } } }) => {
    if (!['turn/completed', 'thread/tokenUsage/updated', 'thread/compacted'].includes(event.method ?? '')) return;
    const threadId = event.params?.threadId ?? event.params?.thread?.id;
    if (!threadId) return;
    // Direct Codex updates its session boundary during the same native notification.
    queueMicrotask(() => {
      for (const [key, slot] of this.sessions) {
        if (slot.native?.mode === 'direct' && slot.native.sessionId === threadId) this.scheduleHandoff(key);
      }
    });
  };

  private readonly resumeWishPeers = () => {
    for (const [key, slot] of this.sessions) {
      if (slot.native?.mode === 'wish') this.scheduleHandoff(key);
    }
  };

  private handoffSource(key: string) {
    const slot = this.sessions.get(key);
    const s = slot?.native;
    if (this.closed || !slot || !s || !slot.options || !slot.contract || slot.staged || slot.attempted || slot.continuity === s ||
        !['completed', 'exited'].includes(s.status) || this.operations.has(key) || this.wishController(s, slot.registration)) return;
    if (s.mode === 'wish' && !this.wish.workbenchPeerReady(s)) return;
    return { slot, s, opts: slot.options };
  }

  private scheduleHandoff(key: string) {
    clearTimeout(this.handoffTimers.get(key));
    this.handoffTimers.delete(key);
    const source = this.handoffSource(key);
    if (!source) return;
    const delay = handoffDelay(this.rt, source.s.boundary);
    if (delay === undefined) return;
    this.handoffTimers.set(key, setTimeout(() => {
      this.handoffTimers.delete(key);
      const current = this.handoffSource(key);
      if (!current || current.s !== source.s) return;
      const reason = handoffReason(this.rt, current.s.boundary);
      if (!reason) { this.scheduleHandoff(key); return; }
      const { slot, s, opts } = current;
      void this.only(key, async () => {
        slot.attempted = true;
        const inject = async () => {
          const packet = await this.prepareHandoff(slot, reason);
          if (!packet || this.closed) return;
          await this.rotate(slot, packet);
          const fresh = await slot.registration.plugin.openSession(opts);
          if (this.closed) return;
          slot.native = slot.continuity = fresh;
          slot.memoryAtStart = [...indexedMemory(opts.workspace).keys()].sort();
          const receipt = await slot.registration.plugin.sendTurn(fresh, {
            ...opts, text: continuityInstruction + '\n\n' + handoffText(packet), attachments: [], contextPointers: [],
          });
          this.acceptHandoff(slot, receipt);
        };
        if (s.mode === 'wish') await this.wish.workbenchPeer(s, inject);
        else await inject();
      }).catch(() => {
        if (!this.closed) this.runs.emit('workbenchHandoffError', s.workspace, s.session);
      });
    }, Math.min(delay, 2_147_483_647)).unref());
  }

  private acceptHandoff(slot: Slot, receipt: WorkbenchTurnResult) {
    if (!['failed', 'blocked', 'unknown'].includes(receipt.status) && slot.handoff) {
      slot.priorArchiveId = slot.handoff.archive_id;
      slot.handoff = undefined;
    }
  }

  private async prepareHandoff(slot: Slot, reason: HandoffReason): Promise<HandoffPacket | undefined> {
    const s = slot.native;
    if (!s) return slot.handoff;
    if (busySession(s.status)) throw new WorkbenchError('Session has an active or unresolved turn', 409);
    let packet: HandoffPacket | undefined;
    if (s.sessionId && slot.contract) {
      const messages = slot.registration.plugin.history?.(s);
      packet = await buildHandoff(this.rt, { workspace: s.workspace, session: s.session, sessionId: s.sessionId,
        runId: s.runId, contract: slot.contract, memoryAtStart: slot.memoryAtStart, priorArchiveId: slot.priorArchiveId, messages }, reason);
      if (this.closed || busySession(s.status)) throw new WorkbenchError('Session changed during handoff preparation', 409);
      archiveHandoff(this.rt, packet, messages);
    }
    return packet;
  }

  private async rotate(slot: Slot, packet: HandoffPacket | undefined) {
    if (slot.native) await slot.registration.plugin.closeSession(slot.native);
    slot.native = undefined;
    slot.handoff = packet;
    slot.staged = undefined;
  }

  private noteTurn(slot: Slot, { text, contextPointers }: Pick<BackendTurn, 'text' | 'contextPointers'>) {
    slot.contract ??= { goal: text, autonomy: 'Continue within the existing human authorization.', acceptance: ['Address the user request. Preserve and identify unresolved work.'], context_pointers: contextPointers };
    slot.contract = { ...slot.contract, context_pointers: [...new Set([...slot.contract.context_pointers, ...contextPointers])] };
  }

  private async sendStagedDirect(key: string, slot: Slot, stage: NonNullable<Slot['staged']>, turn: BackendTurn): Promise<WorkbenchTurnResult> {
    const { packet } = stage;
    const opts = stage.firstTurnOptions ??= { ...stage.opts, model: turn.model, reasoningEffort: turn.reasoningEffort };
    const { definition, plugin } = slot.registration;
    const outcome = (state: 'rejected' | 'unknown'): WorkbenchTurnResult => ({
      session: opts.session, sessionId: slot.native?.sessionId ?? null,
      status: state === 'rejected' ? 'failed' : 'unknown', firstTurnState: state,
    });
    const failed = (state: 'rejected' | 'unknown', code: string, fallback: string,
        cause?: unknown, runId = stage.candidate?.runId): WorkbenchTurnResult => {
      const clean = credentialFilter(this.rt.home);
      const detail = cause instanceof Error ? relayErrorDetail(cause, clean) : diagnosticText(cause, clean);
      stage.firstTurnError = { code: diagnosticText(code, clean) ?? 'first_turn_error',
        ...(cause instanceof NativeRpcRejection && cause.recovery && { nativeCategory: cause.recovery }),
        detail: detail ?? fallback, ts: new Date().toISOString(), runId };
      stage.firstTurnState = state;
      if (state === 'rejected') stage.firstTurnOptions = undefined;
      return outcome(state);
    };
    if (stage.firstTurnState === 'unknown') return outcome('unknown');
    let candidate: BackendSession;
    try { candidate = await plugin.openSession(opts); }
    catch (error) {
      return error instanceof NativeRpcRejection
        ? failed('rejected', 'thread_start_rejected', 'The native backend explicitly rejected opening the replacement thread.', error)
        : failed('unknown', 'thread_start_unconfirmed', 'The backend could not confirm opening the replacement thread.', error);
    }
    stage.candidate = candidate;
    if (candidate.sessionId && candidate.sessionId === slot.native?.sessionId) {
      return failed('unknown', 'replacement_thread_identity_conflict', 'The backend returned the current thread ID for the replacement thread.');
    }
    const memoryAtStart = [...indexedMemory(opts.workspace).keys()].sort();
    const reject = async (cause: FirstTurnRejected) => {
      const runId = candidate.runId;
      await plugin.closeSession(candidate, true);
      stage.candidate = undefined;
      const backend = definition.driver === 'codex' ? 'The native backend' : 'The peer backend';
      return failed('rejected', cause.code, backend + ' explicitly rejected the new thread’s first turn before acknowledgement.', cause.message, runId);
    };
    const accept = async (receipt: WorkbenchTurnResult): Promise<WorkbenchTurnResult> => {
      const previous = slot.native;
      slot.native = candidate;
      slot.staged = undefined;
      slot.memoryAtStart = memoryAtStart;
      slot.options = opts;
      slot.continuity = undefined;
      slot.attempted = false;
      slot.priorArchiveId = packet?.archive_id ?? slot.priorArchiveId;
      slot.handoff = undefined;
      this.noteTurn(slot, turn);
      if (previous) await plugin.closeSession(previous, true);
      return { ...receipt, firstTurnState: 'acknowledged' };
    };
    let receipt: BackendTurnReceipt;
    try {
      receipt = await plugin.sendTurn(candidate, {
        ...turn, ...opts,
        text: packet ? handoffText(packet) + '\n\nUser request:\n' + turn.text : turn.text,
        onLateFirstTurn: outcome => {
          if (this.closed || slot.staged !== stage || stage.candidate !== candidate || stage.firstTurnState !== 'unknown') return;
          void (outcome instanceof FirstTurnRejected ? reject(outcome) : accept(outcome)).then(() => this.scheduleHandoff(key)).catch(() => {
            this.runs.emit('workbenchHandoffError', opts.workspace, opts.session);
          });
        },
      });
    } catch (error) {
      return error instanceof FirstTurnRejected ? reject(error)
        : failed('unknown', 'first_turn_transport_unconfirmed', 'The first turn could not be confirmed after the backend call failed.', error);
    }
    const acknowledged = receipt.sessionId && receipt.sessionId !== slot.native?.sessionId && (definition.driver === 'codex'
      ? receipt.turnId : ['completed', 'accepted'].includes(receipt.status));
    if (acknowledged) return accept(receipt);
    const failure = receipt.firstTurnFailure;
    if (['failed', 'blocked', 'stopped'].includes(receipt.status)) {
      return failed('unknown', failure?.code ?? 'first_turn_run_' + receipt.status,
        'The replacement run reported ' + receipt.status + ' before confirming the first turn.', failure?.detail ?? receipt.result, receipt.runId);
    }
    return failed('unknown', failure?.code ?? 'first_turn_unconfirmed', 'The backend did not confirm a first turn on a distinct replacement thread.',
      failure?.detail ?? (receipt.status === 'unknown' ? receipt.result : undefined), receipt.runId);
  }

  async turn(input: unknown): Promise<WorkbenchTurnResult> {
    const { body, opts, registration, key, prior } = this.selection(input);
    const text = inputText(body.text, 'text', 20_000);
    const attachments = loadAttachments(this.rt, body.attachments);
    const pointers = body.contextPointers ?? [];
    if (!Array.isArray(pointers) || pointers.length > 50) throw new WorkbenchError('Invalid context pointers');
    const contextPointers = pointers.map(value => inputText(value, 'context pointer', 4096));
    return this.only(key, async () => {
      const slot = prior ?? { registration };
      if (slot.staged && isDirectReplacement(opts, slot.staged.reason)) {
        if (slot.registration.signature !== registration.signature) {
          throw new WorkbenchError('Use the backend that prepared the new thread', 409);
        }
        return this.sendStagedDirect(key, slot, slot.staged, { ...opts, text, attachments, contextPointers });
      }
      const controller = this.wishController(opts, registration);
      if (slot.registration.signature !== registration.signature) {
        if (this.wishController(opts, slot.registration)) {
          slot.handoff = await this.wish.workbenchHandoff(opts);
          slot.native = undefined;
        } else {
          await this.rotate(slot, await this.prepareHandoff(slot, 'backend_changed'));
        }
        slot.registration = registration;
      }
      this.sessions.set(key, slot);
      const send = async () => {
        if (slot.staged) await this.rotate(slot, slot.staged.packet);
        if (!slot.native) {
          slot.native = await registration.plugin.openSession(opts);
          slot.memoryAtStart = [...indexedMemory(opts.workspace).keys()].sort();
        }
        this.noteTurn(slot, { text, contextPointers });
        const turn = { ...opts, text: slot.handoff ? handoffText(slot.handoff) + '\n\nUser request:\n' + text : text, attachments, contextPointers };
        return registration.plugin.sendTurn(slot.native, turn);
      };
      const receipt = opts.mode === 'wish' && !controller ? await this.wish.workbenchPeer(opts, send) : await send();
      if (!['failed', 'blocked', 'unknown'].includes(receipt.status)) {
        slot.options = opts;
        slot.continuity = undefined;
        slot.attempted = false;
        this.acceptHandoff(slot, receipt);
      }
      return receipt;
    });
  }

  async command(input: unknown): Promise<WorkbenchCommandResult> {
    const { body, opts, registration, key, prior } = this.selection(input, true);
    const command = body.command as WorkbenchCommandInput['command'];
    if (!commandNames.includes(command)) throw new WorkbenchError('Unknown workbench command');
    if (body.createOnly !== undefined && (command !== 'new' || typeof body.createOnly !== 'boolean')) {
      throw new WorkbenchError('createOnly is only available for a new session');
    }
    return this.only(key, async () => {
      if (body.createOnly && prior) throw new WorkbenchError('A workbench session with this name already exists', 409);
      const controller = this.wishController(opts, registration);
      if (body.createOnly && opts.mode === 'wish' && !controller) throw new WorkbenchError('Creating a Wish workflow requires a Codex plugin');
      if (opts.mode === 'direct' && prior?.staged?.firstTurnState === 'unknown') {
        throw new WorkbenchError('New thread delivery is unknown; wait for native confirmation', 409);
      }
      if (command === 'cancel_new') {
        if (controller) {
          const cancelled = await this.wish.cancelPendingNewSession(opts, registration.definition.id);
          if (prior?.registration.definition.id === registration.definition.id) prior.handoff = undefined;
          return cancelled;
        }
        if (prior && prior.registration.definition.id !== registration.definition.id) {
          throw new WorkbenchError('A different plugin owns this session', 409);
        }
        if (prior?.staged) {
          prior.attempted = true;
          const stagedDirectReplacement = isDirectReplacement(opts, prior.staged.reason);
          prior.staged = undefined;
          if (!stagedDirectReplacement) prior.handoff = undefined;
        }
        return { session: opts.session, sessionId: prior?.native?.sessionId ?? null,
          archiveId: null, outcome: 'cancelled' };
      }
      if (controller) return this.wish.workbenchCommand(opts, command, !!registration.plugin.compactSession, body.createOnly === true, registration.definition.id);
      if (!prior || prior.registration.definition.id !== registration.definition.id) {
        if (command !== 'new') throw new WorkbenchError('No session for the selected plugin', 404);
        if (prior) throw new WorkbenchError('A different plugin owns this session', 409);
        this.sessions.set(key, { registration, staged: { opts, reason: command } });
        return { session: opts.session, sessionId: null, archiveId: null, outcome: 'prepared' };
      }
      if (!prior.staged && command === 'compact' && prior.native && prior.registration.plugin.compactSession) {
        await prior.registration.plugin.compactSession(prior.native);
        return { session: opts.session, sessionId: prior.native.sessionId, archiveId: null, outcome: 'compacting' };
      }
      const packet = prior.staged ? prior.staged.packet : await this.prepareHandoff(prior, command);
      prior.staged ??= { opts, reason: command, packet };
      return { session: opts.session, sessionId: null, archiveId: packet?.archive_id ?? null, outcome: 'prepared' };
    });
  }

  close() {
    this.closed = true;
    this.runs.off('workbenchBoundary', this.resumeWishPeers);
    for (const timer of this.handoffTimers.values()) clearTimeout(timer);
    this.handoffTimers.clear();
    for (const client of this.nativeClients) {
      client.off('notification', this.directBoundary);
      client.close();
    }
    this.nativeClients.clear();
  }
}
