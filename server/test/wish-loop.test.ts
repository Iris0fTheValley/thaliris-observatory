import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildWorld, rmrf } from './helpers.ts';
import { createApp } from '../src/http/server.ts';
import { RunManager } from '../src/runs/launcher.ts';
import { auditFreshness, auditSnapshot } from '../src/wish/audit-snapshot.ts';
import { WishBridge } from '../src/wish/bridge.ts';
import { inlineAndSpill, parseAssessment, WishEvaluator } from '../src/wish/evaluator.ts';
import type { Assessment, Evaluation, EvaluationInput, SentinelErrorCode, SentinelFailure } from '../src/wish/evaluator.ts';
import type { LoopState, SentinelState } from '../src/wish/loop.ts';
import { NativeClient, NativeError } from '../src/wish/native.ts';
import { defaultWishRules as wishRules } from '../src/wish/rules.ts';
import { wishTools } from '../src/wish/tools.ts';
import { trajectoryPacket } from '../src/wish/trajectory.ts';
import { resolveWebhookSecret } from '../src/wish/webhook-secret.ts';
import { WishWake, wishSessionKey } from '../src/wish/wake.ts';
import type { WakeConfig, WakePacket } from '../src/wish/wake.ts';
import type { RelayDriver, RelayKind, RelayPacket } from '../src/wish/relay.ts';
import { independentCodexRelay } from '../src/wish/relay-codex.ts';
import type { Overview } from '../../shared/api.ts';
import type { wishWorkbench } from '../src/wish/workbench.ts';

const contract = { goal: 'A single authorized milestone', acceptance: ['npm test'], autonomy: 'Continue within existing authority', context_pointers: ['server/src/x.ts:7'] };
const wishProtocolLeak = /\b(?:WISH_[A-Z_]+|WAKE_WISH|wish_[a-z_]+)\b|许愿|\bWish\b/i;
const acceptanceMarker = (scope: typeof contract, index: number, state: string) => 'WISH_ACCEPTANCE ' + JSON.stringify({
  contract_sha256: createHash('sha256').update(JSON.stringify([scope.goal, scope.acceptance, scope.autonomy])).digest('hex'), index, state,
});
const assessment = (action: Assessment['action']): Evaluation => ({ assessment: action === 'WAKE_WISH'
    ? { action, reason: 'A human decision is needed', category: 'ambiguity' }
    : { action, reason: 'Inspect current evidence' } });
const nextMilestone: Evaluation = { assessment: { action: 'WAKE_WISH', reason: 'Confirm the next milestone', category: 'next_milestone' } };
function sentinelFault(code: SentinelErrorCode, reason: string = code): SentinelFailure {
  if (code === 'keyless') return { unavailable: 'keyless', sentinel_error: true, code };
  if (code === 'packet_too_large') return { unavailable: 'packet_too_large', sentinel_error: true, code, error: reason, message: reason };
  return { unavailable: code === 'timeout' ? 'timeout' : 'failed', sentinel_error: true, code, reason };
}

async function until<T>(get: () => T | Promise<T>, condition: (value: T) => boolean, message: string): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await get();
    if (condition(value)) return value;
    await pause(15);
  }
  assert.fail(message);
}

class LoopNative extends NativeClient {
  calls: { method: string; params: any }[] = [];
  threads = new Map<string, any>();
  startFailure?: 'after-terminal' | 'unattributed';
  auditStartup?: () => void;
  readGate?: () => Promise<void>;
  resumeGate?: () => Promise<void>;
  startGate?: () => Promise<void>;
  steerGate?: () => Promise<void>;
  trustPending = false;
  unloaded = true;
  projectRoot = '';
  override async connect() {}
  override close() {}
  override async listDesktopProjects() {
    return this.trustPending ? [] : [{ id: 'desktop', nativeId: 'project', roots: [{ path: this.projectRoot }] }];
  }
  override async openDesktopProject<T>() { return undefined as T | undefined; }
  override async assertAuditConfig() { return { configured_mcp_servers_disabled: 0, foreign_depth: 1 }; }
  override async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (method === 'project/list') return { data: [{ id: 'project', roots: [{ path: this.projectRoot }] }], nextCursor: null };
    if (method === 'thread/start') {
      this.auditStartup?.();
      const thread = { id: `thread-${this.audit}-${this.threads.size}`, projectId: params.projectId, turns: [], status: { type: 'idle' } };
      this.threads.set(thread.id, thread);
      return { thread, sandbox: { type: this.audit ? 'readOnly' : 'workspaceWrite' }, approvalPolicy: this.audit ? 'never' : 'on-request' };
    }
    const thread = this.threads.get(params.threadId);
    if (method === 'thread/read') {
      await this.readGate?.();
      return { thread };
    }
    if (method === 'thread/resume') {
      await this.resumeGate?.();
      return { thread, sandbox: { type: this.audit ? 'readOnly' : 'workspaceWrite' }, approvalPolicy: this.audit ? 'never' : 'on-request' };
    }
    if (method === 'thread/unsubscribe') {
      if (this.unloaded) thread.status = { type: 'notLoaded' };
      return { status: this.unloaded ? 'notLoaded' : 'unsubscribed' };
    }
    if (method === 'turn/start') {
      const text = params.input[0].text;
      const id = `turn-${thread.turns.length}`;
      const turn = { id, status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text }] }] };
      if (this.startFailure === 'unattributed') {
        thread.turns.push({ id: 'unrelated', status: 'completed', items: [] });
        throw new NativeError('lost start result', true);
      }
      await this.startGate?.();
      thread.turns.push(turn);
      thread.status = { type: 'active', activeFlags: [] };
      this.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: this.startGate ? { ...turn, items: [] } : turn } });
      if (this.startFailure === 'after-terminal') this.complete(thread.id, id, 'Milestone completed.');
      if (this.startFailure === 'after-terminal') throw new NativeError('lost start result', true);
      return { turn };
    }
    if (method === 'turn/steer') {
      await this.steerGate?.();
      return { turnId: params.expectedTurnId };
    }
    return {};
  }
  event(threadId: string, turnId: string, method: string, params: object = {}) {
    this.emit('notification', { method, params: { threadId, turnId, ...params } });
  }
  complete(threadId: string, turnId: string, text?: string, status: 'completed' | 'failed' | 'interrupted' = 'completed') {
    const thread = this.threads.get(threadId);
    const turn = thread.turns.find((t: any) => t.id === turnId);
    turn.status = status;
    if (text) turn.items.push({ id: `final-${turn.id}`, type: 'agentMessage', phase: 'final_answer', text });
    thread.status = { type: 'idle' };
    this.event(threadId, turnId, 'turn/completed', { turn });
  }
}

function gitIn(root: string, ...argv: string[]) {
  return execFileSync('git', ['-C', root, '-c', 'core.autocrlf=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...argv], { encoding: 'utf8', windowsHide: true });
}

function world(initial: Evaluation = assessment('CONTINUE_SILENT'), git = false, route?: { config: WakeConfig; fetcher: typeof fetch },
  relay?: { config: WakeConfig; driver: (kind: RelayKind) => RelayDriver | undefined; codexClient?: () => NativeClient },
  memoryMaintenance?: NonNullable<ConstructorParameters<typeof WishBridge>[3]>['memoryMaintenance']) {
  const w = buildWorld();
  const workspace = path.join(w.root, 'project');
  fs.mkdirSync(workspace);
  w.rt.config.loop_enabled = true;
  w.rt.config.wish_loop = { batch_ms: 1000, stalled_tools: 4, cross_module_files: 2, wake: relay?.config ?? route?.config };
  const controller = new LoopNative(w.rt);
  const auditor = new LoopNative(w.rt, true);
  controller.projectRoot = workspace;
  if (git) {
    gitIn(workspace, 'init', '-q');
    fs.writeFileSync(path.join(workspace, 'base.txt'), 'baseline');
    fs.writeFileSync(path.join(workspace, 'repair.ts'), 'export const repair = false;\n');
    gitIn(workspace, 'add', 'base.txt', 'repair.ts');
    gitIn(workspace, 'commit', '-qm', 'baseline');
  }
  const inputs: EvaluationInput[] = [];
  const delivered: { packet: WakePacket; force: boolean }[] = [];
  const output = { next: async (_: EvaluationInput) => initial };
  const startBridge = () => {
    const runs = new RunManager(w.rt);
    return new WishBridge(w.rt, runs, { controller, auditor }, {
      evaluator: { evaluate: (input) => { inputs.push(structuredClone(input)); return output.next(input); } },
      relayDriver: relay?.driver,
      relayCodexClient: relay?.codexClient,
      memoryMaintenance,
      wake: relay ? undefined : route ? new WishWake(route.config, (packet) => runs.wishNotice(packet), route.fetcher, () => 'fixture-secret') : { deliver: async (packet, force = false) => {
        delivered.push({ packet, force });
        return { mode: 'notify_only', result: 'notified' };
      } },
    });
  };
  let bridge = startBridge();
  const a = { workspace };
  return { w, a, controller, auditor, inputs, delivered, output,
    get bridge() { return bridge; },
    restart() {
      bridge.close();
      controller.removeAllListeners();
      auditor.removeAllListeners();
      bridge = startBridge();
    },
    bindExisting: (args: { workspace: string; session?: string } = a, app = bridge) => {
      const id = 'desktop-' + (args.session ?? 'main');
      controller.threads.set(id, { id, projectId: 'project', cwd: workspace, status: { type: 'idle' }, turns: [] });
      return app.call('wish_bind', { ...args, thread_id: id });
    },
    bind: () => bridge.call('wish_bind', a),
    send: (goal = contract.goal) => bridge.call('wish_send', { ...a, ...contract, goal }),
    status: (audit = false) => bridge.call('wish_status', { ...a, audit, refresh: false }),
    cleanup: () => { bridge.close(); rmrf(w.root); },
  };
}

function emitPlan(controller: LoopNative, run: any, step: string) {
  controller.event(run.thread_id, run.turn_id, 'turn/plan/updated', { plan: [{ step, status: 'pending' }] });
}
function emitFriction(controller: LoopNative, run: any, reason: string) {
  for (let i = 0; i < 2; i++) controller.event(run.thread_id, run.turn_id, 'error', { error: { message: reason } });
}
function finish(controller: LoopNative, run: any, text = 'Milestone completed.') {
  controller.complete(run.thread_id, run.turn_id, text);
}
const localFailure = 'FAIL repair.ts:1 requires correction.\nREWORK_FINDINGS ' + JSON.stringify({ kind: 'code', spec_conflict: false, in_scope: true, findings: [{ file: 'repair.ts', line: 1, issue: 'A locally reproducible mismatch needs the smallest source correction.' }] });
const steerCalls = (n: LoopNative) => n.calls.filter((c) => c.method === 'turn/steer');

function seedLoopPressure(state: LoopState, turn: string, code = 'rework_limit') {
  state.circuit_open = code;
  state.circuit_detail = { code, summary: 'Earlier circuit', reason: 'Earlier pressure', triggered_at: new Date().toISOString(),
    wake_event_id: null, pointers: [] };
  state.wake_count = 2;
  state.rework_count = 3;
  state.failed_audits = 4;
  state.failed_steers = 1;
  state.sentinel = { status: 'sentinel_error', last_code: 'timeout', consecutive_errors: 2 };
  Object.assign(state.trajectory_rollup ??= {}, {
    acceptance: { state: 'audit_failed', evidence: 'old audit' },
    progress: ['Old progress'], failures: ['src/obsolete.ts:2'], steps: 9, compactions: 2, compaction_turns: [turn],
    file_counts: { 'src/obsolete.ts': { count: 3, turns: 1, last_turn: turn } },
    work_counts: { 'npm test': { count: 2, turns: 1, last_turn: turn } },
    milestone: { turn: 'older-turn', evidence: ['old evidence'], next_milestone: true },
  });
}

function assertPressureCleared(state: LoopState, progress?: string[]) {
  assert.equal(state.circuit_open, undefined);
  assert.equal(state.circuit_detail, undefined);
  assert.equal(state.wake_count, undefined);
  assert.equal(state.rework_count, undefined);
  assert.equal(state.failed_audits, undefined);
  assert.equal(state.failed_steers, undefined);
  assert.equal(state.sentinel, undefined);
  assert.deepEqual(state.trajectory_rollup?.progress, progress);
  for (const field of ['file_counts', 'work_counts', 'failures', 'steps', 'compactions', 'compaction_turns', 'milestone'] as const) {
    assert.equal(state.trajectory_rollup?.[field], undefined, field);
  }
}

test('loop filters ordinary and unchanged events, batches important native shapes, and claims the tuple across restart', async () => {
  const x = world();
  try {
    await x.bind();
    const run = await x.send();
    const event = (method: string, params: object) => x.controller.event(run.thread_id, run.turn_id, method, params);
    event('item/agentMessage/delta', { delta: 'unbounded stream should never enter DS' });
    event('turn/diff/updated', { diff: '' });
    for (let i = 0; i < 3; i++) event('item/completed', { item: { type: 'agentMessage', text: `status ${i}` } });
    await pause(30);
    assert.equal(x.inputs.length, 0);
    const diff = 'diff --git a/server/one b/server/one\n@@ old changed\ndiff --git a/docs/two b/docs/two\n@@ another change';
    emitPlan(x.controller, run, 'Confirm scope');
    event('turn/plan/updated', { plan: [{ step: 'Confirm scope', status: 'completed' }] });
    event('turn/diff/updated', { diff });
    event('turn/diff/updated', { diff });
    event('item/completed', { item: { type: 'subAgentActivity', id: 's1', kind: 'completed', agentThreadId: 'child' } });
    event('item/completed', { item: { type: 'commandExecution', id: 't1', command: 'npm test', status: 'failed', exitCode: 1, aggregatedOutput: 'Never spill command stdout' } });
    await until(() => x.inputs.length, (n) => n === 1, 'one batched checkpoint');
    assert.match(x.inputs[0].checkpoint, /scope.*Cross-module/);
    assert.deepEqual(x.inputs[0].messages, ['status 0', 'status 1', 'status 2']);
    assert.ok(!JSON.stringify(x.inputs[0]).includes('Never spill'));
    assert.equal(steerCalls(x.controller).length, 0);
    assert.match(fs.readFileSync(x.bridge.file, 'utf8'), /CONTINUE_SILENT/);
    x.restart();
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    emitPlan(x.controller, run, 'Confirm scope');
    event('turn/diff/updated', { diff });
    await pause(35);
    assert.equal(x.inputs.length, 1);
    event('item/completed', { item: { type: 'contextCompaction', id: 'c1' } });
    await until(() => x.inputs.length, (n) => n === 2, 'compaction checkpoint');
    assert.match(x.inputs[1].checkpoint, /compaction/i);
    event('error', { error: { message: 'repeatable failure' } });
    event('error', { error: { message: 'repeatable failure' } });
    await until(() => x.inputs.length, (n) => n === 3, 'repeated error checkpoint');
    for (let i = 0; i < 4; i++) event('item/completed', { item: { id: `quiet-${i}`, type: 'commandExecution', command: 'Get-Item', exitCode: 0 } });
    await until(() => x.inputs.length, (n) => n === 4, 'stalled tool checkpoint');
    assert.match(x.inputs[3].checkpoint, /without verifiable progress/);
  } finally { x.cleanup(); }
});

test('loop keeps explicit same-turn corrections and a rejected sentinel envelope cannot steer', async () => {
  const x = world();
  try {
    await x.bind();
    const run = await x.send();
    await assert.rejects(x.bridge.call('wish_release', x.a), /active or UNKNOWN/);
    assert.equal(x.controller.calls.filter((c) => c.method === 'turn/interrupt').length, 0);
    x.output.next = (input) => new WishEvaluator({}, async () => evaluatorReply({ action: 'STEER', reason: 'x', steer: 'Change course.' }), () => 'mock-key').evaluate(input);
    emitFriction(x.controller, run, 'Initial controller fault');
    await until(() => x.delivered[0], Boolean, 'invalid action handled locally');
    assert.equal(x.delivered[0].packet.type, 'loop_error');
    assert.equal(steerCalls(x.controller).length, 0);
    const corrected = await x.send('Explicit human correction');
    assert.equal(corrected.turn_id, run.turn_id);
    assert.equal(steerCalls(x.controller)[0].params.expectedTurnId, run.turn_id);
    assert.deepEqual(x.bridge.resetLoop(x.a), { circuit_open: false });
  } finally { x.cleanup(); }
});

test('loop allows three WAKE_WISH events, preserves handoff packets, and clears by explicit new session', async () => {
  const x = world(assessment('WAKE_WISH'));
  try {
    x.output.next = async () => ({ assessment: { action: 'WAKE_WISH', reason: 'Review Memento and decide', category: 'new_session', session_mode: 'new',
      memento: { attempted: ['Bounded milestone'], pitfalls: ['Compaction interrupted current context'], baseline_pointers: ['server/src/x.ts:7'] } } });
    await x.bind();
    const run = await x.send();
    for (let i = 1; i <= 4; i++) {
      if (i === 4) x.output.next = async () => ({ assessment: { action: 'WAKE_WISH', category: 'tradeoff',
        reason: 'Choose the remaining approach.\nBearer fixture-only-token' } });
      emitFriction(x.controller, run, 'Decision ' + i);
      await until(() => x.delivered.length, (n) => n === i, 'wake or circuit notice');
    }
    const packets = x.delivered.map(({ packet }) => packet);
    assert.deepEqual(packets.map((packet) => packet.type), ['WAKE_WISH', 'WAKE_WISH', 'WAKE_WISH', 'circuit_open']);
    assert.deepEqual(packets.map((packet) => packet.wake_count), [1, 2, 3, 3]);
    assert.equal(x.bridge.wakeRecord(packets[0].event_id)?.packet.turn_id, run.turn_id);
    assert.match(JSON.stringify(packets[0].ds_assessment), /"session_mode":"new".*"memento"/);
    const status = (await x.status()).loop;
    assert.equal(status.circuit_open, 'wake_limit');
    const detail = status.circuit_detail;
    assert.equal(detail.code, 'wake_limit');
    assert.equal(detail.reason, 'Choose the remaining approach. Bearer [redacted]');
    assert.equal(detail.wake_event_id, packets[3].event_id);
    assert.equal(detail.counters.wake_count, 3);
    assert.equal(detail.limits.max_wakes, 3);
    assert.deepEqual(detail.pointers, [`/api/runs/${run.evidence.run_id}/events`]);
    assert.equal(x.bridge.wakeRecord(detail.wake_event_id)?.packet.ds_assessment?.reason, detail.reason);
    assert.ok(Number.isFinite(Date.parse(detail.triggered_at)));
    assert.equal(x.controller.calls.filter((c) => c.method === 'thread/start').length, 1);
    assert.equal(packets[0].wish_session_key, packets[3].wish_session_key);
    assert.match(packets[0].wish_session_key, /^[a-f0-9]{64}$/);
    assert.ok(packets[3].memento_draft?.current_baseline.length);
    await x.bridge.call('wish_bind', { ...x.a, session_mode: 'new' });
    await x.send('Start a fresh milestone');
    const next = await x.status();
    assert.equal(next.loop.circuit_open, null);
    assert.equal(next.loop.wake_count, 0);
    assert.equal(next.archived_sessions[0].runs.at(-1).status, 'running');
  } finally { x.cleanup(); }
});

test('wake payloads and circuit records redact credentials across nested free text', async () => {
  const canonical = 'configured-canonical-loop-credential-0123456789abcdefgh';
  const url = 'https://example.test/status?session=private-query-value';
  const privateKey = '-----BEGIN PRIVATE KEY-----\nprivate-pem-payload\n-----END PRIVATE KEY-----';
  const reason = `Review the status. api_key="fixture-unknown-value"\n${url}\n${privateKey}\n${canonical}`;
  const decision: Evaluation = { assessment: { action: 'WAKE_WISH', category: 'new_session', session_mode: 'new', reason,
    memento: { attempted: [`Inspect ${url}`], pitfalls: [privateKey, canonical], baseline_pointers: ['src/keep.ts:7'] } } };
  const x = world(decision);
  const oldKey = process.env.DEEPSEEK_API_KEY;
  try {
    process.env.DEEPSEEK_API_KEY = canonical;
    x.w.rt.config.wish_loop!.max_wakes = 1;
    await x.bind();
    const run = await x.bridge.call('wish_send', { ...x.a, ...contract, context_pointers: [url, 'src/keep.ts:7'] });
    const event = (method: string, params: object) => x.controller.event(run.thread_id, run.turn_id, method, params);
    event('turn/plan/updated', { plan: [{ status: 'completed', step: `Check deployment ${privateKey}` }] });
    event('item/completed', { item: { type: 'agentMessage', id: 'private-message',
      text: 'Retain this observation. ' + 'X'.repeat(445) + ' ' + canonical } });
    const state = x.bridge.relayBinding(x.a).loop!.trajectory_rollup!;
    state.failures = [`src/keep.ts:7 ${privateKey}`];
    state.work_counts = { ['Retry ' + url]: { count: 4, turns: 1, last_turn: run.turn_id } };
    state.acceptance = { state: 'verification_failed', evidence: `Failed token=private-evidence-value` };
    emitFriction(x.controller, run, 'Initial assessment');
    const first = (await until(() => x.delivered[0], Boolean, 'first sanitized wake')).packet;
    emitFriction(x.controller, run, 'Second assessment');
    const second = (await until(() => x.delivered[1], Boolean, 'sanitized circuit wake')).packet;
    const detail = (await x.status()).loop.circuit_detail;
    const stored = (Object.values(JSON.parse(fs.readFileSync(x.bridge.file, 'utf8')).bindings)[0] as { loop: LoopState }).loop;
    for (const value of [first, second, detail, stored.wakes, stored.circuit_detail]) {
      assert.doesNotMatch(JSON.stringify(value), /fixture-unknown-value|private-query-value|private-pem-payload|configured-canonical-loop|private-evidence-value/);
    }
    assert.equal(first.type, 'WAKE_WISH');
    assert.equal(second.type, 'circuit_open');
    assert.equal(second.thread_id, run.thread_id);
    assert.equal(second.turn_id, run.turn_id);
    assert.equal(second.event_id, detail.wake_event_id);
    assert.equal(first.wish_session_key, second.wish_session_key);
    assert.equal(second.ds_assessment?.reason, detail.reason);
    assert.match(second.report!, /Review the status/);
    assert.match(first.last_3_messages.at(-1)!, /Retain this observation/);
    assert.match(first.last_3_messages.at(-1)!, /\[redacted\]/);
    assert.equal(first.trajectory_rollup?.acceptance.state, 'verification_failed');
    assert.deepEqual(first.trajectory_rollup?.progress, ['Stage advanced: Check deployment [redacted]']);
    assert.deepEqual(first.trajectory_rollup?.repeated_work, [{ work: 'Retry https://example.test/status?[redacted]', count: 4, turns: 1 }]);
    assert.deepEqual(first.memento_draft?.failed_paths, ['src/keep.ts:7 [redacted]']);
    assert.ok(first.context_pointers.includes('src/keep.ts:7'));
    assert.ok(first.context_pointers.includes(`/api/runs/${run.evidence.run_id}/events`));
    assert.equal(state.failures[0], `src/keep.ts:7 ${privateKey}`);
  } finally {
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = oldKey;
    x.cleanup();
  }
});

test('an in-flight route retains its first dispatcher while a new human send supersedes it', async () => {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const x = world(assessment('WAKE_WISH'), false, {
    config: { mode: 'last_dispatcher', targets: {
      dsh: { mode: 'webhook', url: 'http://127.0.0.1:8123/primary' },
      'gemini-cli': { mode: 'webhook', url: 'http://127.0.0.1:8123/fallback' },
    }, fallback_order: ['gemini-cli'] },
    fetcher: async (url, opts) => {
      assert.match(String(url), /\/primary$/);
      const packet = JSON.parse(String(opts?.body));
      assert.equal(packet.caller_session_id, 'desktop-dsh-session');
      assert.equal(packet.wake_target.session_mode, 'resume');
      started.resolve();
      return response.promise;
    },
  });
  try {
    await x.bind();
    const first = await x.bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'dsh', caller_session_id: 'desktop-dsh-session' });
    emitFriction(x.controller, first, 'One route in flight');
    await Promise.race([started.promise, pause(2500).then(() => assert.fail('primary route did not start'))]);
    const second = await x.bridge.call('wish_send', { ...x.a, ...contract, goal: 'Human sends current scope from another desktop' },
      { client_kind: 'claude-desktop' });
    assert.equal(second.last_dispatcher.client_kind, 'claude-desktop');
    assert.equal(second.last_dispatcher.caller_session_id, undefined);
    response.resolve(new Response(null, { status: 403 }));
    const binding = Object.values(x.bridge.bindings)[0];
    const record = await until(() => binding.loop?.wakes?.[0], (value) => value?.delivery?.result === 'notified', 'route stopped after source changed');
    assert.equal(binding.loop?.wakes?.length, 1);
    assert.equal(binding.loop?.wake_count, undefined);
    assert.deepEqual(record?.packet.last_dispatcher, first.last_dispatcher);
    assert.deepEqual(record?.delivery?.attempts?.map(({ client_kind, reason }) => [client_kind, reason]), [['dsh', 'http_403'], [undefined, 'routing_stopped']]);
    const saved = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8')).bindings[Object.keys(x.bridge.bindings)[0]];
    assert.equal(saved.last_dispatcher.client_kind, 'claude-desktop');
    assert.deepEqual(saved.loop.wakes[0], record);
  } finally { response.resolve(new Response(null, { status: 403 })); x.cleanup(); }
});

test('acknowledged milestones and steers renew the wake budget while rejected starts preserve it', async () => {
  const x = world(assessment('WAKE_WISH'));
  try {
    x.w.rt.config.wish_loop!.max_wakes = 1;
    await x.bind();
    let threadId: string | undefined;
    for (let milestone = 1; milestone <= 3; milestone++) {
      const run = await x.send('Milestone ' + milestone);
      threadId ??= run.thread_id;
      assert.equal(run.thread_id, threadId);
      assert.equal(run.loop.wake_count, 0);
      assert.equal(run.loop.circuit_open, null);
      const budgetPacket = (type: string) => x.delivered.find(({ packet }) =>
        packet.turn_id === run.turn_id && packet.type === type);
      emitFriction(x.controller, run, 'First failure ' + milestone);
      const wake = await until(() => budgetPacket('WAKE_WISH'), Boolean, 'fresh milestone has one wake');
      assert.equal(wake!.packet.wake_count, 1);
      const steer = await x.send('Correct the approach for milestone ' + milestone);
      assert.equal(steer.turn_id, run.turn_id);
      assert.equal(steer.loop.wake_count, 0);
      emitFriction(x.controller, steer, 'Repeated failure ' + milestone);
      await until(() => x.delivered.filter(({ packet }) => packet.turn_id === run.turn_id && packet.type === 'WAKE_WISH').length,
        (count) => count === 2, 'same turn has one fresh wake after steer');
      emitFriction(x.controller, steer, 'Additional failure ' + milestone);
      await until(() => budgetPacket('circuit_open'), Boolean, 'same milestone reaches its wake limit');
      const constrained = await x.status();
      assert.equal(constrained.loop.wake_count, 1);
      assert.equal(constrained.loop.circuit_open, 'wake_limit');
      assert.equal(constrained.loop.circuit_detail.limits.max_wakes, 1);
      finish(x.controller, run);
      const terminal = await until(() => x.delivered.find(({ packet }) => packet.turn_id === run.turn_id &&
        packet.type === 'WAKE_WISH' && packet.detail === 'completed'), Boolean, 'terminal notice is settled');
      assert.equal(terminal!.packet.wake_count, 1);
      if (milestone === 1) {
        const before = (await x.status()).loop.wake_count;
        x.controller.startGate = async () => { throw new NativeError('start rejected', false); };
        await assert.rejects(x.send('Rejected milestone'), /start rejected/);
        x.controller.startGate = undefined;
        assert.equal((await x.status()).loop.wake_count, before);
        assert.equal((await x.status()).loop.circuit_open, 'wake_limit');
      }
    }
    const binding = x.bridge.relayBinding(x.a);
    seedLoopPressure(binding.loop!, binding.turnId!);
    const before = binding.loop!.wake_count;
    x.controller.startFailure = 'unattributed';
    await assert.rejects(x.send('Milestone after a rework circuit'), /lost start result/);
    const unknown = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.loop.wake_count, before);
    const thread = x.controller.threads.get(binding.threadId);
    const prompt = x.controller.calls.findLast(({ method }) => method === 'turn/start')!.params.input[0].text;
    thread.turns.push({ id: 'reconciled-start', status: 'inProgress',
      items: [{ type: 'userMessage', content: [{ type: 'text', text: prompt }] }] });
    thread.status = { type: 'active', activeFlags: [] };
    const next = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(next.turn_id, 'reconciled-start');
    assert.equal(next.status, 'running');
    assert.equal(next.loop.wake_count, 0);
    assertPressureCleared(binding.loop!);
    assert.equal(x.controller.calls.filter(({ method }) => method === 'thread/start').length, 1);
  } finally { x.cleanup(); }
});

test('same-contract steer and Workbench start clear milestone pressure and retain audit history', async () => {
  const x = world(assessment('WAKE_WISH'));
  try {
    x.w.rt.config.wish_loop!.cadence_steps = 4;
    await x.bind();
    const first = await x.send();
    const binding = x.bridge.relayBinding(x.a);
    for (let i = 0; i < 4; i++) x.controller.event(first.thread_id, first.turn_id, 'item/completed', {
      item: { id: 'explore-' + i, type: 'commandExecution', command: 'git status', status: 'completed', exitCode: 0 },
    });
    assert.equal(x.bridge.loop.isStalled(binding.loop, first.turn_id), true);
    await until(() => x.delivered[0], Boolean, 'initial stall observed');
    assert.match(x.inputs[0].checkpoint, /Progress cadence at 4 observed steps/);
    const patch = 'diff --git a/src/x.ts b/src/x.ts\n@@ change\n+milestone\n';
    const emitDiff = () => x.controller.event(first.thread_id, first.turn_id, 'turn/diff/updated', { diff: patch });
    emitDiff();
    seedLoopPressure(binding.loop!, first.turn_id);
    const beforeSteer = structuredClone(binding.loop!);
    const steer = await x.bridge.call('wish_send', { ...x.a, ...contract, context_pointers: ['src/x.ts:2'] });
    assert.equal(steer.turn_id, first.turn_id);
    assert.equal(steer.loop.circuit_open, null);
    assert.equal(steer.loop.circuit_detail, null);
    assert.equal(steer.loop.wake_count, 0);
    assert.equal(x.bridge.loop.isStalled(binding.loop, first.turn_id), false);
    for (const field of ['work_counts', 'progress', 'steps', 'milestone'] as const) {
      assert.equal(binding.loop?.trajectory_rollup?.[field], undefined, field);
    }
    for (const field of ['acceptance', 'acceptance_ledger', 'failures', 'file_counts', 'diff_file_digests',
      'diff_fingerprint', 'last_diff_digest', 'seen_events'] as const) {
      assert.deepEqual(binding.loop?.trajectory_rollup?.[field], beforeSteer.trajectory_rollup?.[field], field);
    }
    assert.deepEqual(binding.loop?.baseline, beforeSteer.baseline);
    assert.deepEqual(binding.loop?.checkpoints, beforeSteer.checkpoints);
    assert.deepEqual(binding.loop?.wakes, beforeSteer.wakes);
    emitDiff();
    assert.equal(binding.loop?.trajectory_rollup?.steps, undefined, 'same-turn diff replay does not advance the new cadence');
    x.output.next = async () => assessment('CONTINUE_SILENT');
    x.controller.event(first.thread_id, first.turn_id, 'turn/plan/updated', {
      plan: Array.from({ length: 4 }, (_, index) => ({ step: 'Fresh step ' + index, status: 'completed' })),
    });
    const fresh = await until(() => x.inputs[1], Boolean, 'same-turn cadence is rearmed');
    assert.match(fresh.checkpoint, /Progress cadence at 4 observed steps/);
    assert.deepEqual(fresh.trajectory_rollup?.progress, Array.from({ length: 4 }, (_, index) => 'Stage advanced: Fresh step ' + index));
    assert.deepEqual(fresh.trajectory_rollup?.repeated_work, []);
    x.output.next = async () => assessment('WAKE_WISH');
    const previousRun = first.evidence.run_id;
    finish(x.controller, first);
    await until(() => x.delivered.find(({ packet }) => packet.detail === 'completed'), Boolean, 'terminal wake before same-contract resume');
    seedLoopPressure(binding.loop!, first.turn_id);
    const pressure = structuredClone(binding.loop!);
    const resumed = await x.bridge.workbenchTurn({ ...x.a, session: 'main', contextPointers: ['src/x.ts:3'] }, { text: 'Continue the current milestone', images: [] });
    assert.notEqual(resumed.evidence.run_id, previousRun);
    assert.equal(resumed.loop.wake_count, 0);
    assert.equal(resumed.loop.circuit_open, null);
    assert.equal(resumed.loop.circuit_detail, null);
    assert.equal(resumed.loop.sentinel.status, 'idle');
    assert.equal(binding.loop?.trajectory_rollup?.compactions, undefined);
    assert.equal(binding.loop?.trajectory_rollup?.compaction_turns, undefined);
    assert.equal(binding.loop?.rework_count, pressure.rework_count);
    assert.equal(binding.loop?.failed_audits, pressure.failed_audits);
    for (const field of ['acceptance', 'acceptance_ledger', 'failures', 'file_counts'] as const) {
      assert.deepEqual(binding.loop?.trajectory_rollup?.[field], pressure.trajectory_rollup?.[field], field);
    }
    for (const field of ['work_counts', 'progress', 'steps', 'milestone'] as const) {
      assert.equal(binding.loop?.trajectory_rollup?.[field], undefined, field);
    }
    assert.deepEqual(binding.loop?.wakes, pressure.wakes);
    assert.equal(binding.loop?.baseline?.runId, resumed.evidence.run_id);
    assert.deepEqual(x.bridge.resetLoop(x.a), { circuit_open: false });
    assertPressureCleared(binding.loop!);
  } finally { x.cleanup(); }
});

test('next-milestone reports can be delivered at an exhausted intervention budget', async () => {
  const x = world(assessment('WAKE_WISH'));
  try {
    x.w.rt.config.wish_loop!.max_wakes = 1;
    await x.bind();
    const run = await x.send();
    emitFriction(x.controller, run, 'Human decision needed');
    await until(() => x.delivered[0], Boolean, 'intervention uses the budget');
    x.output.next = async () => nextMilestone;
    emitFriction(x.controller, run, 'Milestone report ready');
    const report = await until(() => x.delivered[1], Boolean, 'next milestone reported');
    assert.equal(report.packet.type, 'WAKE_WISH');
    assert.equal(report.packet.wake_count, 1);
    assert.equal((await x.status()).loop.circuit_open, null);
    x.output.next = async () => assessment('WAKE_WISH');
    emitFriction(x.controller, run, 'Another human decision needed');
    const circuit = await until(() => x.delivered[2], Boolean, 'next intervention opens the circuit');
    assert.equal(circuit.packet.type, 'circuit_open');
    assert.equal(circuit.packet.wake_count, 1);
  } finally { x.cleanup(); }
});

test('explicit relay skips the evaluator while a native WAKE resumes its peer and falls back once with Memento', async () => {
  const packets: RelayPacket[] = [];
  const message = '完整回复🌿\n'.repeat(4200);
  const x = world(assessment('WAKE_WISH'), false, undefined, { config: { mode: 'last_dispatcher', fallback_order: ['antigravity', 'antigravity'] },
    driver: (kind) => kind === 'claude-code' ? { async send(packet) {
      packets.push(packet);
      return packet.relay.sender === 'user' ? { status: 'completed', session_id: 'claude-session', result: message, desktop_visibility: 'unknown' } :
        { status: 'failed', reason: 'http_403', http_status: 403 };
    } } : kind === 'antigravity' ? { async send(packet) {
      packets.push(packet);
      return { status: 'completed', session_id: 'ag-conversation', result: 'Antigravity finished', desktop_visibility: 'openable' };
    } } : undefined,
  });
  try {
    await x.bindExisting();
    const delivered = await x.bridge.relaySend({ ...x.a, text: 'User asks the Wish peer', switch_to: 'claude-code' });
    assert.equal(delivered.status, 'completed');
    assert.equal(x.inputs.length, 0);
    assert.equal((await x.status()).loop.wake_count, 0);
    const run = await x.bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'claude-code', caller_session_id: 'claude-session' });
    emitFriction(x.controller, run, 'Wake the current Wish peer');
    await until(() => x.bridge.relayBinding(x.a).active_wish_peer?.session_id, (id) => id === 'ag-conversation', 'relay wake completion');
    assert.equal(packets.length, 4);
    assert.deepEqual(packets[1], packets[2]);
    assert.equal(packets[0].target_session_id, undefined);
    assert.equal(packets[1].target_session_id, 'claude-session');
    assert.equal(packets[1].event_id, packets[3].event_id);
    assert.equal(packets[1].wish_session_key, packets[3].wish_session_key);
    assert.equal(packets[3].target_session_id, undefined);
    assert.equal(packets[3].caller_session_id, undefined);
    assert.deepEqual(packets[3].fallback_from, { client_kind: 'claude-code', reason: 'http_403' });
    assert.ok(packets[3].memento_draft?.current_baseline.includes(contract.context_pointers[0]));
    assert.equal((await x.status()).loop.wake_count, 1);
    const binding = x.bridge.relayBinding(x.a);
    const entries = x.bridge.relay.history(binding);
    assert.deepEqual(entries.filter((entry) => entry.sender !== 'relay').map((entry) => entry.sender), ['user', 'peer', 'system', 'fallback', 'peer']);
    assert.equal(entries.find((entry) => entry.sender === 'peer')?.text, message);
    assert.equal(fs.readFileSync(x.bridge.file, 'utf8').includes(message), false);
    x.restart();
    assert.equal(x.bridge.relay.activePeer(x.bridge.relayBinding(x.a))?.session_id, 'ag-conversation');
  } finally { x.cleanup(); }
});

test('Codex user relay captures full native output and releases without self-evaluating', async () => {
  const x = world(assessment('WAKE_WISH'), false, undefined, { config: { mode: 'relay' }, driver: () => undefined });
  try {
    const bound = await x.bindExisting();
    const text = 'User text sent to the bound Codex';
    const sent = x.bridge.relaySend({ ...x.a, text, switch_to: 'codex-desktop' });
    const turn = await until(() => x.controller.threads.get(bound.thread_id)?.turns.at(-1), (t) => t?.status === 'inProgress', 'Codex relay begin');
    const { params } = x.controller.calls.findLast(({ method }) => method === 'turn/start')!;
    assert.deepEqual(params.input, [{ type: 'text', text, text_elements: [] }]);
    assert.doesNotMatch(JSON.stringify(params), wishProtocolLeak);
    const reply = 'Native complete text🪴\n'.repeat(3600);
    x.controller.event(bound.thread_id, turn.id, 'item/completed', { item: { id: 'phase-1', type: 'agentMessage', text: 'Progress retained' } });
    x.controller.complete(bound.thread_id, turn.id, reply);
    const outcome = await sent;
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.status === 'completed' && outcome.result, 'Progress retained\n\n' + reply);
    assert.equal(x.inputs.length, 0);
    assert.equal((await x.status()).loop.wake_count, 0);
    assert.ok(x.controller.calls.some(({ method, params }) => method === 'thread/unsubscribe' && params.threadId === bound.thread_id));
    const handoff = await x.bridge.relay.open(x.bridge.relayBinding(x.a));
    assert.equal(handoff.status, 'handoff');
    assert.equal(handoff.desktop_project_id, 'desktop');
  } finally { x.cleanup(); }
});

function codexInterruptWorld(independent: boolean) {
  const fallback: RelayPacket[] = [];
  const x = world(assessment('CONTINUE_SILENT'), false, undefined, {
    config: { mode: 'relay', fallback_order: ['antigravity'] },
    driver: (kind) => kind === 'antigravity' ? { async send(packet) {
      fallback.push(packet);
      return { status: 'completed', session_id: 'fixture-ag', result: 'Fallback result', desktop_visibility: 'unknown' };
    } } : undefined,
    codexClient: () => native,
  });
  const native = independent ? new LoopNative(x.w.rt) : x.controller;
  return { x, native, fallback, async bind() {
    const bound = await x.bindExisting();
    if (!independent) return bound.thread_id as string;
    const id = 'independent-wish-peer';
    native.projectRoot = x.a.workspace;
    native.threads.set(id, { id, cwd: x.a.workspace, projectId: 'project', status: { type: 'idle' }, turns: [] });
    x.bridge.relayBinding(x.a).active_wish_peer = { kind: 'codex-desktop', session_id: id, workspace: x.a.workspace,
      updated_at: new Date().toISOString(), desktop_visibility: 'openable' };
    return id;
  } };
}

for (const [name, independent] of [['bound Controller', false], ['independent Wish peer', true]] as const) {
  test(`Codex relay ${name} native interruption blocks fallback and releases the next explicit send`, async (t) => {
    const { x, native, fallback, bind } = codexInterruptWorld(independent);
    t.after(x.cleanup);
    const id = await bind();
    const send = (text: string) => x.bridge.relaySend({ ...x.a, text, switch_to: 'codex-desktop' });
    const pendingTurn = () => until(() => native.threads.get(id)?.turns.at(-1), (turn) => turn?.status === 'inProgress', 'Codex relay turn started');
    const unsubscribeCount = () => native.calls.filter(({ method, params }) => method === 'thread/unsubscribe' && params.threadId === id).length;
    const priorUnsubscribes = unsubscribeCount();
    const first = send('Start work before the human stops this turn');
    const turn = await pendingTurn();
    native.complete(id, turn.id, undefined, 'interrupted');
    const stopped = await first;
    assert.deepEqual(stopped, { status: 'blocked', reason: 'native_interrupted', kind: 'codex-desktop', event_id: stopped.event_id });
    assert.equal(fallback.length, 0);
    assert.equal(unsubscribeCount(), priorUnsubscribes + 1);
    assert.equal(native.calls.filter(({ method }) => method === 'turn/interrupt').length, 0);
    const transcript = x.bridge.relay.history(x.bridge.relayBinding(x.a)).filter((entry) => entry.event_id === stopped.event_id);
    assert.deepEqual(transcript.map((entry) => entry.sender), ['user', 'relay', 'relay', 'relay']);
    const final = transcript.at(-1);
    assert.ok(final?.sender === 'relay' && final.status === 'blocked' && final.reason === 'native_interrupted' && final.final);

    const next = send('Explicitly resume after the stop');
    const resumed = await pendingTurn();
    assert.notEqual(resumed.id, turn.id);
    native.complete(id, resumed.id, 'Handled the new request');
    const result = await next;
    assert.ok(result.status === 'completed' && result.session_id === id && result.result === 'Handled the new request');
    assert.equal(fallback.length, 0);
  });

  test(`Codex relay ${name} wait timeout reconciles the exact native turn and keeps unknown`, async (t) => {
    const { x, native, fallback, bind } = codexInterruptWorld(independent);
    const priorTimeout = process.env.WISH_RELAY_TIMEOUT_MS;
    process.env.WISH_RELAY_TIMEOUT_MS = '25';
    t.after(() => {
      if (priorTimeout === undefined) delete process.env.WISH_RELAY_TIMEOUT_MS;
      else process.env.WISH_RELAY_TIMEOUT_MS = priorTimeout;
      x.cleanup();
    });
    const id = await bind();
    const result = await x.bridge.relaySend({ ...x.a, text: 'Leave the native turn without terminal evidence', switch_to: 'codex-desktop' });
    assert.ok(result.status === 'unknown' && result.reason === 'timeout');
    assert.equal(fallback.length, 0);
    assert.ok(native.calls.some(({ method, params }) => method === 'thread/read' && params.includeTurns));
    assert.equal(native.threads.get(id).turns.at(-1).status, 'inProgress');
    assert.equal(native.calls.filter(({ method }) => method === 'turn/interrupt').length, 0);
    const transcript = x.bridge.relay.history(x.bridge.relayBinding(x.a));
    assert.ok(transcript.some((entry) => entry.event_id === result.event_id && entry.sender === 'relay' && entry.status === 'unknown' && entry.reason === 'timeout'));
  });
}

test('Codex relay preserves exact early messages and terminal past the unacknowledged diagnostic cap', async () => {
  const x = world(assessment('WAKE_WISH'), false, undefined, { config: { mode: 'relay' }, driver: () => undefined });
  try {
    const bound = await x.bindExisting();
    x.controller.startGate = async () => undefined;
    const request = x.controller.request.bind(x.controller);
    const reply = '原生完整早到回复 🌄\n'.repeat(4200);
    x.controller.request = async (method, params) => {
      const response = await request(method, params);
      if (method === 'turn/start') {
        const turn = response.turn;
        assert.ok(turn);
        for (let n = 0; n < 96; n++) x.controller.event(bound.thread_id, turn.id, 'item/started', { item: { id: `noise-${n}`, type: 'commandExecution' } });
        x.controller.event(bound.thread_id, turn.id, 'item/completed', { item: { id: 'early-public', type: 'agentMessage', text: reply } });
        turn.items = [];
        x.controller.complete(bound.thread_id, turn.id, 'Final');
      }
      return response;
    };
    const result = await x.bridge.relaySend({ ...x.a, text: 'Complete before ACK', switch_to: 'codex-desktop' });
    assert.equal(result.status, 'completed');
    assert.equal(result.status === 'completed' && result.result, reply + '\n\nFinal');
    assert.ok(x.controller.calls.some(({ method }) => method === 'thread/unsubscribe'));
  } finally { x.cleanup(); }
});

test('Codex handoff releases the bound Controller even with a distinct active Wish peer', async () => {
  const x = world(assessment('CONTINUE_SILENT'), false, undefined, { config: { mode: 'relay' }, driver: () => undefined });
  try {
    const bound = await x.bindExisting();
    const b = x.bridge.relayBinding(x.a);
    const id = 'independent-codex-wish-peer';
    const nativePeer = { id, status: { type: 'active' } };
    x.controller.threads.set(id, nativePeer);
    b.active_wish_peer = { kind: 'codex-desktop', session_id: id, workspace: x.a.workspace,
      updated_at: new Date().toISOString(), desktop_visibility: 'openable' };
    const released = await x.bridge.relay.open(b);
    assert.equal(released.status, 'handoff');
    assert.equal(released.controller_thread_id, bound.thread_id);
    assert.equal(released.wish_peer_thread_id, id);
    assert.equal(released.controller_release, 'released');
    assert.equal(released.peer.desktop_visibility, 'openable');
    assert.equal(x.controller.calls.some(({ method, params }) => method === 'thread/unsubscribe' && params.threadId === id), false);
    nativePeer.status = { type: 'idle' };
    await x.send();
    const held = await x.bridge.relay.open(b);
    assert.equal(held.status, 'blocked');
    assert.equal(held.controller_thread_id, bound.thread_id);
    assert.equal(held.wish_peer_thread_id, id);
  } finally { x.cleanup(); }
});

test('system Codex relay resumes only an independently verified Desktop Wish peer', async () => {
  const x = world();
  const peer = new LoopNative(x.w.rt);
  peer.projectRoot = x.a.workspace;
  peer.threads.set('wish-peer', { id: 'wish-peer', cwd: x.a.workspace, projectId: 'project', status: { type: 'idle' }, turns: [] });
  const driver = independentCodexRelay(() => peer, () => 3000, (id) => id === 'owned-controller');
  const packet: RelayPacket = { event_id: '4afaacf8-9d4d-4446-b617-3a18c6c0a8b5', type: 'WAKE_WISH', workspace: x.a.workspace, session: 'main',
    wish_session_key: wishSessionKey(x.a.workspace, 'main'), thread_id: 'owned-controller', turn_id: 'controller-turn', git_head: null,
    ds_assessment: { action: 'WAKE_WISH', category: 'next_milestone', reason: 'Use wish_status to inspect the report' },
    audit_verdict: 'PASS', last_3_messages: ['WISH_INTERNAL_REVIEW private context'], context_pointers: ['src/peer.ts:42'], rework_count: 0, wake_count: 1,
    relay: { sender: 'system', text: 'Look at the work from the Wish level' }, target_session_id: 'owned-controller',
    fallback_from: { client_kind: 'claude-code', reason: 'timeout', may_have_executed: true },
  };
  try {
    assert.deepEqual(await driver.send(packet, () => true), { status: 'failed', reason: 'independent_codex_peer_unconfirmed' });
    assert.equal(peer.calls.length, 0);
    const result = driver.send({ ...packet, target_session_id: 'wish-peer' }, () => true);
    const turn = await until<{ id: string } | undefined>(() => peer.threads.get('wish-peer').turns.at(-1), Boolean, 'independent Codex peer started');
    assert.ok(turn);
    const start = peer.calls.findLast(({ method }) => method === 'turn/start')!.params.input[0].text as string;
    assert.match(start, /Independent review passed\..*earlier attempt may have executed/);
    assert.deepEqual(JSON.parse(start.slice(start.lastIndexOf('\n') + 1)), {
      workspace: x.a.workspace, git_head: null, context_pointers: ['src/peer.ts:42'],
    });
    assert.doesNotMatch(start, wishProtocolLeak);
    peer.complete('wish-peer', turn.id, 'Independent Wish reply');
    assert.deepEqual(await result, { status: 'completed', session_id: 'wish-peer', result: 'Independent Wish reply', desktop_visibility: 'openable' });
    assert.ok(peer.calls.filter((call) => call.params.threadId !== undefined).every((call) => call.params.threadId === 'wish-peer'));
    assert.ok(peer.calls.some((call) => call.method === 'thread/unsubscribe'));
  } finally { x.cleanup(); }
});

test('explicit relay respects pending audit and native approval while the sentinel is disabled', async () => {
  let calls = 0;
  const x = world(assessment('CONTINUE_SILENT'), false, undefined, { config: { mode: 'relay' }, driver: () => ({ async send() {
    calls++;
    return { status: 'completed', session_id: 'ignored', result: 'unexpected', desktop_visibility: 'unknown' };
  } }) });
  try {
    const bound = await x.bindExisting();
    x.bridge.setLoopEnabled(false);
    const b = x.bridge.relayBinding(x.a);
    const audit = x.bridge.runs.beginNative(b.workspace, 'audit-in-progress', 'audit', 'read-only');
    b.audits.push({ threadId: 'audit-in-progress', runId: audit, receipts: [] });
    const relay = () => x.bridge.relaySend({ ...x.a, text: 'Do not interrupt human review', switch_to: 'dsh' });
    const quiet = await relay();
    assert.equal(quiet.status === 'blocked' && quiet.reason, 'workspace_audit_pending');
    x.bridge.runs.nativeEvent(audit, { kind: 'other' }, { status: 'exited' });
    await x.send();
    x.controller.emit('callback', { id: 87, method: 'item/commandExecution/requestApproval', params: { threadId: bound.thread_id } });
    const waiting = await relay();
    assert.equal(waiting.status === 'blocked' && waiting.reason, 'waiting_approval');
    assert.equal(calls, 0);
  } finally { x.cleanup(); }
});

test('Codex relay reads the exact terminal turn once when its notification lacks public text', async () => {
  const x = world(assessment('WAKE_WISH'), false, undefined, { config: { mode: 'relay' }, driver: () => undefined });
  try {
    const bound = await x.bindExisting();
    const native = x.controller;
    for (const text of ['Restore full text from exact native history', undefined]) {
      const sent = x.bridge.relaySend({ ...x.a, text: `Terminal projection ${text ?? 'unknown'}`, switch_to: 'codex-desktop' });
      const turn = await until(() => native.threads.get(bound.thread_id)?.turns.at(-1), (t) => t?.status === 'inProgress', 'Codex relay begin');
      const thread = native.threads.get(bound.thread_id);
      turn.status = 'completed';
      thread.status = { type: 'idle' };
      if (text) turn.items.push({ id: `public-${turn.id}`, type: 'agentMessage', phase: 'final_answer', text });
      const readBefore = native.calls.filter(({ method, params }) => method === 'thread/read' && params.includeTurns === true).length;
      native.event(bound.thread_id, turn.id, 'turn/completed', { turn: { id: turn.id, status: 'completed', items: [] } });
      const result = await sent;
      assert.equal(native.calls.filter(({ method, params }) => method === 'thread/read' && params.includeTurns === true).length, readBefore + 1);
      if (text) assert.equal(result.status === 'completed' && result.result, text);
      else assert.equal(result.status, 'unknown');
    }
  } finally { x.cleanup(); }
});

test('native relay capture exposes public messages in run SSE without private native fields', async () => {
  const x = world(assessment('CONTINUE_SILENT'), false, undefined, { config: { mode: 'relay' }, driver: () => undefined });
  x.bridge.close();
  x.controller.removeAllListeners();
  x.auditor.removeAllListeners();
  const app = createApp(x.w.rt, { token: 'fixture-token', passive: true, noProcesses: true,
    wishClients: { controller: x.controller, auditor: x.auditor } });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const port = await app.listen(0);
    const bound = await x.bindExisting(x.a, app.wish);
    const user = 'User request only in authenticated relay history';
    const sent = app.wish.relaySend({ ...x.a, text: user, switch_to: 'codex-desktop' });
    const turn = await until(() => x.controller.threads.get(bound.thread_id)?.turns.at(-1), (t) => t?.status === 'inProgress', 'relay native turn started');
    const b = app.wish.relayBinding(x.a);
    const events = `http://127.0.0.1:${port}/api/runs/${b.runId}/events`;
    reader = (await fetch(events)).body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /connected/);
    const privateItems = [
      { id: 'r1', type: 'reasoning', content: ['private-reasoning-marker'] },
      { id: 't1', type: 'mcpToolCall', arguments: { token: 'private-tool-params-marker' } },
      { id: 'h1', type: 'agentMessage', phase: 'analysis', text: 'private-analysis-marker' },
    ];
    for (const item of privateItems) x.controller.event(bound.thread_id, turn.id, 'item/completed', { item });
    turn.items.push(...privateItems);
    x.controller.complete(bound.thread_id, turn.id, 'Public final reply');
    const result = await sent;
    assert.equal(result.status === 'completed' && result.result, 'Public final reply');
    const decode = new TextDecoder();
    let stream = first;
    while (!stream.includes('Public final reply')) stream += decode.decode((await reader.read()).value, { stream: true });
    const log = fs.readFileSync(path.join(x.w.appHome, 'runs', b.runId!, 'events.jsonl'), 'utf8');
    const history = JSON.stringify(app.wish.relay.history(b));
    assert.doesNotMatch(stream + log + history, /private-(reasoning|tool-params|analysis)-marker/);
    assert.doesNotMatch(stream + log, /User request only in authenticated relay history/);
    assert.match(history, /User request only in authenticated relay history/);
    assert.match(log, /Public final reply/);
  } finally { await reader?.cancel(); await app.close(); x.cleanup(); }
});

test('system relay rechecks the hot switch and source before sending fallback, while explicit user relay needs no loop budget', async () => {
  for (const change of ['switch', 'source']) {
    const pending = Promise.withResolvers<void>();
    const finishPrimary = Promise.withResolvers<void>();
    const seen: RelayPacket[] = [];
    const x = world(assessment('WAKE_WISH'), false, undefined, { config: { mode: 'relay', fallback_order: ['antigravity'] }, driver: (kind) => ({
      async send(packet) {
        seen.push(packet);
        if (packet.relay.sender === 'system' && kind === 'dsh') {
          pending.resolve();
          await finishPrimary.promise;
          return { status: 'failed', reason: 'http_429' };
        }
        return { status: 'completed', session_id: 'new-peer', result: 'done', desktop_visibility: 'unknown' };
      },
    }) });
    try {
      await x.bind();
      const run = await x.bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'dsh', caller_session_id: 'original-dsh' });
      emitFriction(x.controller, run, 'Wait for the first target');
      await Promise.race([pending.promise, pause(2500).then(() => assert.fail('system relay did not start'))]);
      if (change === 'switch') x.bridge.setLoopEnabled(false);
      else await x.bridge.call('wish_send', { ...x.a, ...contract, goal: 'Different scope' }, { client_kind: 'antigravity', caller_session_id: 'new-source' });
      finishPrimary.resolve();
      const b = x.bridge.relayBinding(x.a);
      const record = await until(() => b.loop?.wakes?.[0], (wake) => wake?.delivery?.relay_status === 'blocked', 'fallback silenced by stale source');
      assert.equal(record?.packet.wake_count, 1);
      assert.equal(seen.length, 1);
      const user = await x.bridge.relaySend({ ...x.a, text: 'Human asks explicitly', switch_to: 'antigravity' });
      assert.equal(user.status, 'completed');
      assert.equal(seen.at(-1)?.relay.sender, 'user');
      assert.equal(b.loop?.wake_count ?? 0, change === 'switch' ? 1 : 0);
    } finally { finishPrimary.resolve(); x.cleanup(); }
  }
});

test('a lost steer ACK waits for exact same-turn native input and preserves a later caller handoff', async () => {
  const x = world(assessment('WAKE_WISH'));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await x.bind();
    const first = await x.bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'claude-desktop' });
    const correction = { ...x.a, ...contract, goal: 'Correct scope from another desktop' };
    const source = { client_kind: 'dsh', caller_session_id: 'desktop-session-b' };
    x.controller.steerGate = async () => { entered.resolve(); await release.promise; throw new NativeError('steer acknowledgement lost', true); };
    const attempt = x.bridge.call('wish_send', correction, source);
    await entered.promise;
    emitFriction(x.controller, first, 'Native events while steer is pending');
    const entry = Object.values(x.bridge.bindings)[0];
    assert.equal(entry.contract?.goal, contract.goal);
    assert.deepEqual(entry.last_dispatcher, first.last_dispatcher);
    assert.equal(entry.loop?.checkpoints, undefined);
    assert.equal(x.inputs.length, 0);
    release.resolve();
    await assert.rejects(attempt, /acknowledgement lost/);
    x.restart();
    const uncertain = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(uncertain.receipts[0].state, 'unknown');
    assert.deepEqual(uncertain.last_dispatcher, first.last_dispatcher);
    assert.equal((await x.bridge.call('wish_send', correction, source)).deduplicated, true);

    const input = steerCalls(x.controller)[0].params.input[0].text;
    const turn = x.controller.threads.get(first.thread_id).turns.find((item: any) => item.id === first.turn_id);
    turn.items.push({ type: 'userMessage', content: [{ type: 'text', text: input + ' unmatched' }] });
    assert.equal((await x.bridge.call('wish_status', { ...x.a, refresh: true })).receipts[0].state, 'unknown');
    const handoff = await x.bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'antigravity' });
    assert.equal(handoff.deduplicated, true);
    assert.equal(handoff.last_dispatcher.client_kind, 'antigravity');
    turn.items.push({ type: 'userMessage', content: [{ type: 'text', text: input }] });
    const recovered = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(recovered.receipts[0].state, 'acknowledged');
    assert.deepEqual(recovered.last_dispatcher, handoff.last_dispatcher);
    assert.equal(steerCalls(x.controller).length, 1);
    emitFriction(x.controller, first, 'Native events after the steer is confirmed');
    await until(() => x.delivered[0], Boolean, 'confirmed correction may wake');
    assert.equal(x.inputs[0].contract.goal, correction.goal);
  } finally { release.resolve(); x.cleanup(); }
});

test('native start, steer, rework and audit requests contain no Wish protocol metadata', async () => {
  const x = world(assessment('AUDIT'), true);
  try {
    await x.bind();
    const initial = await x.send();
    const start = x.controller.calls.findLast(({ method }) => method === 'turn/start')!.params.input[0].text;
    assert.deepEqual(JSON.parse(start), contract);
    const correction = { ...contract, goal: 'Bounded correction during the same turn' };
    await x.bridge.call('wish_send', { ...x.a, ...correction });
    const steer = steerCalls(x.controller).at(-1)!.params.input[0].text;
    assert.deepEqual(JSON.parse(steer), correction);
    finish(x.controller, initial);
    const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'independent audit starts');
    const auditPrompt = x.auditor.calls.findLast(({ method }) => method === 'turn/start')!.params.input[0].text;
    const auditThread = x.auditor.calls.findLast(({ method }) => method === 'thread/start')!.params;
    assert.equal(auditThread.sandbox, 'read-only');
    assert.equal(auditThread.approvalPolicy, 'never');
    assert.deepEqual(auditThread.dynamicTools.map((tool: { name: string }) => tool.name), ['readonly_inspect']);
    assert.match(auditPrompt, /REWORK_FINDINGS \{/);
    assert.deepEqual(JSON.parse(auditPrompt.slice(auditPrompt.indexOf('\n{') + 1)), correction);
    x.auditor.complete(audit.thread_id, audit.turn_id, localFailure);
    await until(x.status, (s) => s.status === 'running' && s.turn_id !== initial.turn_id, 'automatic rework starts');
    const rework = x.controller.calls.findLast(({ method }) => method === 'turn/start')!.params.input[0].text;
    const boundary = rework.indexOf('\n');
    assert.match(rework.slice(0, boundary), /新鲜独立审查提交了以下局部发现/);
    assert.deepEqual(JSON.parse(rework.slice(boundary + 1)), {
      contract: correction,
      audit_findings: { kind: 'code', findings: JSON.parse(localFailure.split('REWORK_FINDINGS ')[1]).findings },
    });
    for (const { method, params } of [...x.controller.calls, ...x.auditor.calls]) {
      if (['thread/start', 'turn/start', 'turn/steer'].includes(method)) assert.doesNotMatch(JSON.stringify(params), wishProtocolLeak);
    }
  } finally { x.cleanup(); }
});

for (const wakeBudgetExhausted of [false, true]) test(`loop rework is readonly-audited and bounded with wake budget ${wakeBudgetExhausted ? 'exhausted' : 'available'}`, async () => {
  const x = world(assessment('AUDIT'), true);
  try {
    x.w.rt.config.wish_loop!.max_rework = 2;
    x.w.rt.config.wish_loop!.max_wakes = 1;
    await x.bind();
    let main = await x.send();
    if (wakeBudgetExhausted) Object.values(x.bridge.bindings)[0].loop!.wake_count = 1;
    const originalThread = main.thread_id;
    for (let i = 1; i <= 3; i++) {
      finish(x.controller, main);
      const review = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running' &&
        x.auditor.calls.filter((c) => c.method === 'turn/start').length === i, 'independent audit turn');
      const start = x.auditor.calls.filter((c) => c.method === 'thread/start').at(-1)!;
      assert.equal(start.params.sandbox, 'read-only');
      assert.equal(start.params.approvalPolicy, 'never');
      assert.notEqual(review.thread_id, originalThread);
      x.auditor.event(review.thread_id, review.turn_id, 'item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: 'PASS maybe' } });
      x.auditor.event(review.thread_id, review.turn_id, 'item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text: localFailure } });
      x.auditor.complete(review.thread_id, review.turn_id);
      const collected = await until(() => x.status(true), (s) => s.audit_verdict === 'FAIL', 'terminal audit verdict');
      assert.equal(collected.stale_audit, false);
      if (i <= 2) {
        const previous = main;
        main = await until(x.status, (s) => s.status === 'running' && s.turn_id !== previous.turn_id, 'bounded rework');
        assert.equal(main.thread_id, originalThread);
        assert.match(x.controller.calls.findLast((c) => c.method === 'turn/start')!.params.input[0].text, /audit_findings[\s\S]*repair\.ts/);
        assert.equal(main.loop.rework_count, i);
        assert.equal(main.loop.wake_count, wakeBudgetExhausted ? 1 : 0);
      }
    }
    await until(x.status, (s) => s.loop.circuit_open === 'rework_limit', 'rework circuit');
    const notice = await until(() => x.delivered[0], Boolean, 'audit circuit notice');
    assert.equal(notice.packet.type, wakeBudgetExhausted ? 'circuit_open' : 'WAKE_WISH');
    assert.equal(notice.packet.wake_count, 1);
    assert.equal(notice.force, wakeBudgetExhausted);
    assert.deepEqual(notice.packet.memento_draft?.failed_paths, ['repair.ts:1']);
    const detail = (await x.status()).loop.circuit_detail;
    assert.equal(detail.reason, 'repair.ts:1 A locally reproducible mismatch needs the smallest source correction.');
    assert.equal(detail.wake_event_id, notice.packet.event_id);
    assert.equal(detail.counters.failed_audits, 3);
    assert.equal(detail.counters.rework_count, 2);
    assert.equal(detail.counters.wake_count, notice.packet.wake_count);
    assert.equal(detail.limits.max_rework, 2);
    assert.ok(detail.pointers.includes('repair.ts:1'));
    assert.match(notice.packet.report ?? '', /repair\.ts:1 A locally reproducible mismatch/);
    assert.equal(x.auditor.calls.filter((c) => c.method === 'thread/start').length, 3);
  } finally { x.cleanup(); }
});

test('loop keyless fallback audits successful terminal turns and routes abnormal events to local notifications', async () => {
  const x = world(sentinelFault('keyless'));
  try {
    await x.bind();
    const run = await x.send();
    x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item: { id: 'c', type: 'contextCompaction' } });
    await until(() => x.delivered[0], Boolean, 'abnormal local notification');
    assert.equal(x.delivered[0].packet.type, 'loop_error');
    assert.equal(x.delivered[0].packet.detail, 'sentinel_error:keyless');
    assert.equal((await x.status()).loop.sentinel.status, 'keyless');
    assert.equal(x.delivered[0].force, true);
    x.controller.unloaded = false;
    x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: 'diff --git a/a.ts b/a.ts\n+changed' });
    finish(x.controller, run);
    await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'keyless deterministic terminal audit');
    const state = await until(x.status, (s) => s.release?.state === 'unsubscribed', 'idle native unsubscribe');
    assert.equal(state.release.manual, false);
    x.controller.threads.get(run.thread_id).status = { type: 'notLoaded' };
    const priorResumes = x.controller.calls.filter(({ method }) => method === 'thread/resume').length;
    const refreshed = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(refreshed.release.state, 'released');
    const released = await x.bridge.call('wish_release', x.a);
    assert.equal(released.release.manual, true);
    assert.equal(x.controller.calls.filter(({ method }) => method === 'thread/resume').length, priorResumes);
  } finally { x.cleanup(); }
});

for (const [terminal, status] of [['failed', 'failed'], ['interrupted', 'stopped']] as const) {
  test('loop wakes on ' + terminal + ' with a Memento even in notify_only', async () => {
    const x = world(sentinelFault('timeout'), true);
    try {
      x.w.rt.config.wish_loop!.checkpoint_kinds = [];
      await x.bindExisting();
      const run = await x.send();
      const complete = () => x.controller.complete(run.thread_id, run.turn_id, 'Native diagnostic', terminal);
      complete(); complete();
      assert.equal((await x.status()).status, status);
      const { packet } = await until(() => x.delivered[0], Boolean, 'required abnormal wake');
      assert.equal(packet.type, 'WAKE_WISH');
      assert.equal(packet.wake_count, 0);
      assert.match(packet.ds_assessment!.reason, new RegExp(terminal + '.*Native diagnostic'));
      assert.ok(packet.memento_draft?.current_baseline.length);
      assert.equal(x.delivered.length, 1);
      assert.equal(x.auditor.calls.length, 0);
      assert.equal(x.inputs.length, 0);
    } finally { x.cleanup(); }
  });
}

for (const [result, change, reply, expected] of [
  [sentinelFault('timeout'), true, 'I fixed the issue. Would you like an overview?', 'AUDIT'],
  [sentinelFault('timeout'), false, 'The report is ready.', 'WAKE_WISH'],
  [sentinelFault('timeout'), true, 'Status report only: the current build is green.', 'AUDIT'],
  [sentinelFault('timeout'), true, 'Which option should we implement?', 'AUDIT'],
  [sentinelFault('unknown'), true, 'I repaired the parser.', 'AUDIT'],
  [sentinelFault('unknown'), false, 'The investigation is complete.', 'WAKE_WISH'],
  [sentinelFault('packet_too_large', 'exceeded budget'), true, 'Fixed.', 'AUDIT'],
  [assessment('CONTINUE_SILENT'), true, 'I repaired the parser.', 'AUDIT'],
  [assessment('CONTINUE_SILENT'), true, 'Status report only: the current build is green.', 'WAKE_WISH'],
  [assessment('CONTINUE_SILENT'), true, 'Which option should we implement?', 'WAKE_WISH'],
  [assessment('CONTINUE_SILENT'), false, 'Which option should we implement?', 'WAKE_WISH'],
  [nextMilestone, true, 'Ready to proceed?', 'PASS then WAKE_WISH'],
] as const) {
  const classification = 'unavailable' in result ? 'sentinel_error:' + result.code : result.assessment.action;
  test(`completed turn (${classification}, ${change ? 'with changes' : 'unchanged'}) routes "${reply}" to ${expected}`, async () => {
    const x = world(result, true);
    try {
      x.w.rt.config.wish_loop!.checkpoint_kinds = [];
      fs.appendFileSync(path.join(x.a.workspace, 'repair.ts'), '// dirty before dispatch');
      await x.bindExisting();
      const run = await x.send();
      if (change) x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: 'diff --git a/a.ts b/a.ts\n+changed' });
      const turn = x.controller.threads.get(run.thread_id).turns.at(-1);
      turn.items.push({ type: 'agentMessage', phase: 'final_answer', text: reply }, { type: 'agentMessage', text: 'Earlier commentary' });
      x.controller.complete(run.thread_id, run.turn_id);
      await until(() => x.inputs[0], Boolean, 'terminal checkpoint with disabled kinds');
      assert.equal(x.inputs[0].messages.at(-1), reply);
      if (expected !== 'WAKE_WISH') {
        const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'readonly audit');
        assert.notEqual(audit.thread_id, run.thread_id);
        assert.equal(x.auditor.calls.find(({ method }) => method === 'thread/start')?.params.sandbox, 'read-only');
        assert.equal(x.auditor.calls.find(({ method }) => method === 'thread/start')?.params.approvalPolicy, 'never');
        assert.equal(x.auditor.calls.find(({ method }) => method === 'turn/start')?.params.threadId, audit.thread_id);
        assert.equal(x.delivered.length, 0);
        if (expected === 'AUDIT') return;
        x.auditor.complete(audit.thread_id, audit.turn_id, 'PASS');
      } else {
        assert.equal(x.auditor.calls.length, 0);
      }
      const { packet } = await until(() => x.delivered[0], Boolean, 'completion wake');
      assert.equal(packet.type, 'WAKE_WISH');
      assert.equal(packet.detail, 'completed');
      if ('unavailable' in result) {
        assert.ok(packet.ds_assessment?.reason.startsWith('sentinel_error (' + result.code + '): '));
      } else {
        assert.doesNotMatch(packet.ds_assessment?.reason ?? '', /sentinel_error/);
      }
      assert.equal(packet.audit_verdict, expected === 'PASS then WAKE_WISH' ? 'PASS' : null);
      assert.equal(packet.last_3_messages.at(-1), reply);
    } finally { x.cleanup(); }
  });
}

test('native context rollover starts clean and keeps the older pressure on its retired binding', async () => {
  const x = world(sentinelFault('incomplete_stop'));
  try {
    x.w.rt.config.handoff_enabled = true;
    x.w.rt.config.handoff_context_ratio = 0.75;
    await x.bindExisting();
    const run = await x.send();
    finish(x.controller, run);
    await until(() => x.delivered[0], Boolean, 'source terminal checkpoint reported its Sentinel fault');
    const previous = await x.status();
    assert.equal(previous.loop.sentinel.last_code, 'incomplete_stop');
    assert.equal(previous.loop.sentinel.consecutive_errors, 1);
    const source = x.bridge.relayBinding(x.a);
    seedLoopPressure(source.loop!, run.turn_id);
    source.loop!.sentinel = previous.loop.sentinel;
    x.controller.event(run.thread_id, run.turn_id, 'thread/tokenUsage/updated', {
      tokenUsage: { last: { totalTokens: 80 }, modelContextWindow: 100 },
    });
    const fresh = await until(() => x.status(), state => state.thread_id !== run.thread_id && state.status === 'running', 'native continuity turn');
    const start = x.controller.calls.find(call => call.method === 'turn/start' && call.params.threadId === fresh.thread_id);
    assert.equal(JSON.parse(start!.params.input[0].text).continuity.prior.session_id, run.thread_id);
    assert.deepEqual(fresh.loop.sentinel, { status: 'idle', consecutive_errors: 0 });
    const retired = x.bridge.retiredBindings.find(binding => binding.threadId === run.thread_id);
    assert.deepEqual(retired?.loop?.sentinel, previous.loop.sentinel);
    assert.equal(retired?.loop?.circuit_detail?.reason, 'Earlier pressure');
    assert.deepEqual(retired?.loop?.trajectory_rollup?.failures, ['src/obsolete.ts:2']);
    const current = x.bridge.relayBinding(x.a).loop!;
    assertPressureCleared(current);
    assert.equal(current.trajectory_rollup, undefined);
    assert.deepEqual(current.baseline, retired?.loop?.baseline);

    x.output.next = async () => sentinelFault('connection_failed');
    finish(x.controller, fresh);
    const followup = await x.send('Verify the next authorized criterion');
    assert.equal(followup.thread_id, fresh.thread_id);
    finish(x.controller, followup);
    const observed = await until(() => x.status(), state => state.loop.sentinel.last_code === 'connection_failed', 'fresh Sentinel observation');
    assert.equal(observed.loop.sentinel.consecutive_errors, 1);
  } finally { x.cleanup(); }
});

test('nonterminal sentinel errors preserve the outcome and alert on a streak or first packet overflow', async () => {
  const x = world(sentinelFault('connection_failed'));
  try {
    x.w.rt.config.wish_loop!.cadence_steps = 1;
    await x.bind();
    const run = await x.send();
    const inspect = async (step: number, result: Evaluation, outcome: string) => {
      x.output.next = async () => result;
      x.controller.event(run.thread_id, run.turn_id, 'turn/plan/updated', { plan: [{ step: 'stage ' + step, status: 'completed' }] });
      await until(() => Object.values(Object.values(x.bridge.bindings)[0].loop?.checkpoints ?? {}).filter(checkpoint => checkpoint.state === 'done'),
        done => done.length === step, 'nonterminal checkpoint finished');
      const checkpoints = Object.values(Object.values(x.bridge.bindings)[0].loop!.checkpoints!);
      assert.deepEqual(checkpoints.at(-1), { state: 'done', result: outcome });
      return (await x.status()).loop.sentinel;
    };
    const first = await inspect(1, sentinelFault('connection_failed'), 'sentinel_error:connection_failed');
    assert.deepEqual(first, { status: 'sentinel_error', last_code: 'connection_failed', last_reason: 'connection_failed',
      last_at: first.last_at, consecutive_errors: 1 });
    assert.equal(new Date(first.last_at!).toISOString(), first.last_at);
    assert.equal(x.delivered.length, 0);
    assert.equal((await inspect(2, sentinelFault('http_5xx'), 'sentinel_error:http_5xx')).consecutive_errors, 2);
    assert.deepEqual(x.delivered.map(({ packet, force }) => [packet.type, packet.detail, force]), [['loop_error', 'sentinel_error:http_5xx', true]]);
    const healthy = await inspect(3, assessment('CONTINUE_SILENT'), 'CONTINUE_SILENT');
    assert.deepEqual(healthy, { status: 'healthy', consecutive_errors: 0, last_at: healthy.last_at, last_action: 'CONTINUE_SILENT' });
    assert.equal(x.delivered.length, 1);
    assert.equal((await inspect(4, sentinelFault('invalid_json'), 'sentinel_error:invalid_json')).consecutive_errors, 1);
    assert.equal(x.delivered.length, 1);
    await inspect(5, assessment('CONTINUE_SILENT'), 'CONTINUE_SILENT');
    const overflow = await inspect(6, sentinelFault('packet_too_large', 'Fixture packet budget exceeded'), 'sentinel_error:packet_too_large');
    assert.equal(overflow.consecutive_errors, 1);
    assert.equal(overflow.last_reason, 'Fixture packet budget exceeded');
    assert.deepEqual(x.delivered.map(({ packet }) => [packet.type, packet.detail]),
      [['loop_error', 'sentinel_error:http_5xx'], ['loop_error', 'sentinel_error:packet_too_large']]);

    x.w.rt.config.wish_loop!.sentinel_error_threshold = 3;
    x.w.rt.config.wish_loop!.sentinel_immediate_codes = ['invalid_json'];
    await inspect(7, assessment('CONTINUE_SILENT'), 'CONTINUE_SILENT');
    await inspect(8, sentinelFault('packet_too_large'), 'sentinel_error:packet_too_large');
    await inspect(9, sentinelFault('connection_failed'), 'sentinel_error:connection_failed');
    assert.equal(x.delivered.length, 2);
    await inspect(10, sentinelFault('http_5xx'), 'sentinel_error:http_5xx');
    assert.equal(x.delivered[2].packet.detail, 'sentinel_error:http_5xx');
    await inspect(11, assessment('CONTINUE_SILENT'), 'CONTINUE_SILENT');
    await inspect(12, sentinelFault('invalid_json'), 'sentinel_error:invalid_json');
    assert.equal(x.delivered[3].packet.detail, 'sentinel_error:invalid_json');
  } finally { x.cleanup(); }
});

test('terminal reply falls back to last native agent message or streamed signals, and cleared turn diffs stay clear', async () => {
  for (const source of ['native', 'stream']) {
    const x = world(sentinelFault('keyless'));
    try {
      await x.bindExisting();
      const run = await x.send();
      const text = 'Ordinary reply from ' + source;
      const item = { type: 'agentMessage', text };
      if (source === 'native') {
        x.controller.threads.get(run.thread_id).turns.at(-1).items.push({ ...item, text: 'Earlier reply' }, item);
      } else {
        x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item });
      }
      for (const diff of ['', 'diff --git a/a.ts b/a.ts\n+changed', '']) {
        x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff });
      }
      x.controller.complete(run.thread_id, run.turn_id);
      const wake = await until(() => x.delivered[0], Boolean, 'keyless report wake');
      assert.equal(wake.packet.last_3_messages.at(-1), text);
      assert.equal(x.inputs[0].messages.at(-1), text);
      assert.equal(wake.packet.type, 'WAKE_WISH');
      assert.equal(x.auditor.calls.length, 0);
    } finally { x.cleanup(); }
  }
});

test('loop hot disable and approval, input and auth callbacks discard late automatic actions', async () => {
  const x = world(assessment('WAKE_WISH'));
  try {
    await x.bind();
    const run = await x.send();
    let resolve!: (decision: Evaluation) => void;
    x.output.next = () => new Promise((done) => { resolve = done; });
    emitFriction(x.controller, run, 'Evaluation then toggle');
    await until(() => x.inputs.length, (n) => n === 1, 'evaluation entered');
    x.bridge.loop.setEnabled(false);
    resolve(sentinelFault('timeout'));
    x.bridge.loop.setEnabled(true);
    emitFriction(x.controller, run, 'Evaluation then approval callback');
    await until(() => x.inputs.length, (n) => n === 2, 'second evaluation entered');
    assert.deepEqual((await x.status()).loop.sentinel, { status: 'idle', consecutive_errors: 0 });
    x.controller.emit('callback', { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: run.thread_id } });
    resolve(assessment('AUDIT'));
    await until(() => x.delivered[0], Boolean, 'approval notification');
    assert.equal(x.delivered[0].packet.type, 'waiting_approval');
    assert.equal(x.delivered[0].force, true);
    x.controller.event(run.thread_id, run.turn_id, 'serverRequest/resolved', { requestId: 7 });
    x.controller.emit('callback', { id: 8, method: 'item/tool/requestUserInput', params: { threadId: run.thread_id } });
    await until(() => x.delivered.some(({ packet }) => packet.type === 'waiting_input'), Boolean, 'input notification');
    x.controller.emit('callback', { id: 9, method: 'account/chatgptAuthTokens/refresh', params: { secret: 'never forward' } });
    await until(() => x.delivered.some(({ packet }) => packet.type === 'authentication'), Boolean, 'authentication notification');
    assert.ok(!JSON.stringify(x.delivered).includes('never forward'));
    assert.equal(x.auditor.calls.length, 0);
    assert.equal(steerCalls(x.controller).length, 0);
  } finally { x.cleanup(); }
});

test('reset fences pending sentinel failures and queued checkpoints before current evaluation', async () => {
  const x = world();
  try {
    x.w.rt.config.wish_loop!.cadence_steps = 1;
    await x.bind();
    const run = await x.send();
    let resolve!: (decision: Evaluation) => void;
    x.output.next = () => new Promise(done => { resolve = done; });
    emitFriction(x.controller, run, 'pending before reset');
    await until(() => x.inputs.length, count => count === 1, 'first evaluation running');
    emitFriction(x.controller, run, 'queued before reset');
    x.bridge.resetLoop(x.a);
    resolve(sentinelFault('timeout'));
    x.controller.event(run.thread_id, run.turn_id, 'turn/plan/updated', { plan: [{ step: 'after reset', status: 'completed' }] });
    await until(() => x.inputs.length, count => count === 2, 'second evaluation running');
    assert.match(x.inputs[1].checkpoint, /^milestone: Progress cadence/);
    assert.deepEqual((await x.status()).loop.sentinel, { status: 'idle', consecutive_errors: 0 });
    assert.equal(x.delivered.length, 0);
    resolve(assessment('CONTINUE_SILENT'));
    await until(async () => (await x.status()).loop.sentinel, sentinel => sentinel.status === 'healthy', 'current evaluation persisted');
  } finally { x.cleanup(); }
});

test('loop fences old results and idle release after session rotation; Desktop trust requires a human', async () => {
  const x = world();
  try {
    x.controller.trustPending = true;
    await assert.rejects(x.bind(), /Complete any folder confirmation/);
    assert.equal(x.controller.calls.filter(({ method }) => method === 'thread/start').length, 0);
    assert.match(fs.readFileSync(x.bridge.file, 'utf8'), /desktop_trust/);
    x.controller.trustPending = false;
    await x.bind();
    const run = await x.send();
    let resolve!: (decision: Evaluation) => void;
    x.output.next = () => new Promise((done) => { resolve = done; });
    emitFriction(x.controller, run, 'Old generation pending');
    await until(() => x.inputs.length, (n) => n === 1, 'old evaluation entered');
    const next = await x.bridge.call('wish_bind', { ...x.a, session_mode: 'new' });
    const newRun = await x.send();
    resolve(assessment('WAKE_WISH'));
    x.controller.complete(run.thread_id, run.turn_id);
    await until(() => x.controller.calls.some(({ method, params }) => method === 'thread/unsubscribe' && params.threadId === run.thread_id), Boolean, 'old terminal releases only old subscription');
    const current = await x.status();
    assert.equal(next.thread_id, run.thread_id);
    assert.equal(current.thread_id, newRun.thread_id);
    assert.notEqual(current.thread_id, run.thread_id);
    assert.equal(current.turn_id, newRun.turn_id);
    assert.equal(current.status, 'running');
    assert.equal(x.delivered.length, 0);
  } finally { x.cleanup(); }
});

test('loop terminal observation wins over lost RPC acknowledgement; unrelated history stays UNKNOWN', async () => {
  const x = world();
  try {
    await x.bindExisting();
    x.controller.startFailure = 'unattributed';
    await assert.rejects(x.send('unconfirmed goal'), /lost start/);
    const unknown = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(unknown.status, 'unknown');
    assert.equal(x.inputs.length, 0);
    x.controller.startFailure = undefined;
    await x.bridge.call('wish_bind', { ...x.a, session_mode: 'new' });
    x.controller.startFailure = 'after-terminal';
    await x.send('terminal proof goal');
    const exited = await x.status();
    assert.equal(exited.status, 'exited');
    assert.equal(exited.receipts[0].state, 'acknowledged');
    await until(() => x.inputs[0], Boolean, 'attributed terminal checkpoint');
    assert.equal(x.inputs[0].checkpoint, 'outcome: Controller turn completed.');
  } finally { x.cleanup(); }
});

test('loop ignores unrelated started and completed events while the real dispatch ACK is pending', async () => {
  const x = world();
  let acknowledge = () => {};
  try {
    const bound = await x.bindExisting();
    let entered = false;
    x.controller.startGate = () => new Promise((resolve) => { entered = true; acknowledge = resolve; });
    const send = x.send();
    await until(() => entered, Boolean, 'native start RPC is pending');
    const turn = { id: 'unregistered-old-turn', status: 'inProgress', items: [] };
    x.controller.event(bound.thread_id, turn.id, 'turn/started', { turn });
    x.controller.event(bound.thread_id, turn.id, 'turn/completed', { turn: { ...turn, status: 'completed' } });
    assert.equal((await x.status()).status, 'starting');
    assert.equal((await x.status()).receipts[0].turnId, undefined);
    assert.equal(x.inputs.length, 0);
    acknowledge();
    const run = await send;
    assert.notEqual(run.turn_id, turn.id);
    assert.equal(run.status, 'running');
    await pause(30);
    assert.equal(x.inputs.length, 0);
  } finally { acknowledge(); x.cleanup(); }
});

for (const confirmation of ['RPC acknowledgement', 'matching terminal input']) {
  test('first real task replays early evidence on ' + confirmation, async () => {
    const x = world(sentinelFault('unknown'));
    try {
      await x.bind();
      x.controller.startGate = async () => undefined;
      const request = x.controller.request.bind(x.controller);
      const reply = 'I repaired the parser. Would you like details?';
      let evaluatedBeforeResponse = false;
      x.controller.request = async (method, args) => {
        const result = await request(method, args);
        if (method === 'turn/start') {
          const id = result.turn!.id;
          for (let n = 0; n < 80; n++) {
            x.controller.event(args.threadId, id, 'item/started', { item: { id: 'early-' + n, type: 'commandExecution' } });
          }
          x.controller.event(args.threadId, 'unrelated', 'turn/completed', { turn: { id: 'unrelated', status: 'failed', items: [] } });
          x.controller.event(args.threadId, id, 'turn/diff/updated', { diff: 'diff --git a/parser.ts b/parser.ts\n+repair' });
          x.controller.event(args.threadId, id, 'item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: reply } });
          if (confirmation === 'RPC acknowledgement') result.turn!.items = [];
          x.controller.complete(args.threadId, id);
          if (confirmation === 'matching terminal input') {
            await until(() => x.inputs[0], Boolean, 'matching input confirms before RPC');
          }
          evaluatedBeforeResponse = x.inputs.length > 0;
        }
        return result;
      };
      const run = await x.send();
      assert.equal(evaluatedBeforeResponse, confirmation === 'matching terminal input');
      assert.equal(run.status, 'exited');
      assert.equal(run.receipts[0].turnId, run.turn_id);
      await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'early diff requires an independent audit');
      assert.equal(x.inputs.length, 1);
      assert.equal(x.inputs[0].messages.at(-1), reply);
      assert.match(x.inputs[0].diff, /parser\.ts/);
      assert.equal(x.delivered.length, 0);
      assert.equal(x.auditor.calls.filter((call) => call.method === 'turn/start').length, 1);
    } finally { x.cleanup(); }
  });
}

test('loop reattaches exactly identified active Controller and audit turns on cold start without another request', async () => {
  const x = world(assessment('AUDIT'));
  try {
    await x.bind();
    const run = await x.send();
    const review = await x.bridge.call('wish_audit', { ...x.a, ...contract });
    const beforeController = x.controller.calls.filter(({ method }) => method === 'turn/start').length;
    const beforeAudit = x.auditor.calls.filter(({ method }) => method === 'turn/start').length;
    x.restart();
    const refresh = async () => Promise.all([x.status(), x.status(true)]);
    await until(refresh, (states) => states.every((s) => s.status === 'running'), 'autonomous read and exact resubscription');
    assert.ok(x.controller.calls.some(({ method, params }) => method === 'thread/read' && params.threadId === run.thread_id));
    assert.ok(x.auditor.calls.some(({ method, params }) => method === 'thread/read' && params.threadId === review.thread_id));
    assert.equal(x.controller.calls.filter(({ method }) => method === 'turn/start').length, beforeController);
    assert.equal(x.auditor.calls.filter(({ method }) => method === 'turn/start').length, beforeAudit);
  } finally { x.cleanup(); }
});

test('loop detects modified untracked bytes and changed clean HEAD; failed capture remains UNKNOWN', async () => {
  const x = world(assessment('AUDIT'), true);
  try {
    await x.bind();
    const main = await x.send();
    const file = path.join(x.a.workspace, 'untracked.ts');
    fs.writeFileSync(file, 'first');
    finish(x.controller, main);
    const review = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'audit captured baseline');
    fs.writeFileSync(file, 'other');
    x.auditor.complete(review.thread_id, review.turn_id, 'FAIL outdated diff');
    await until(() => x.delivered.some(({ packet }) => packet.type === 'stale_audit'), Boolean, 'stale audit notification');
    assert.equal((await x.status(true)).stale_audit, true);
    assert.equal((await x.status()).loop.rework_count, 0);
    assert.equal(steerCalls(x.controller).length, 0);
    fs.unlinkSync(file);
    const before = await auditSnapshot(x.a.workspace);
    gitIn(x.a.workspace, 'commit', '--allow-empty', '-qm', 'new head same tree');
    const after = await auditSnapshot(x.a.workspace);
    assert.equal(auditFreshness(before, after), 'stale');
    assert.equal(auditFreshness(before, await auditSnapshot(x.w.root)), 'unknown');
  } finally { x.cleanup(); }
});

test('loop rechecks audit fingerprint after waiting for the binding operation', async () => {
  const x = world(assessment('AUDIT'), true);
  let unlock = () => {};
  try {
    await x.bind();
    const main = await x.send();
    finish(x.controller, main);
    const review = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'audit running');
    let reading = false;
    x.controller.readGate = () => new Promise((resolve) => { reading = true; unlock = resolve; });
    const holding = x.bridge.call('wish_status', { ...x.a, refresh: true });
    await until(() => reading, Boolean, 'existing status owns the binding temporarily');
    x.auditor.complete(review.thread_id, review.turn_id, localFailure + '\n' + acceptanceMarker(contract, 0, 'failed'));
    await until(() => fs.readFileSync(x.bridge.file, 'utf8'), (data) => data.includes('audit_failed'), 'initial audit revalidation before waiting');
    fs.appendFileSync(path.join(x.a.workspace, 'base.txt'), 'changed while action waited');
    unlock();
    await holding;
    await until(() => x.status(true), (s) => s.stale_audit === true, 'late stale evidence recorded');
    assert.equal(steerCalls(x.controller).length, 0);
    const notice = await until(() => x.delivered.find(({ packet }) => packet.type === 'stale_audit'), Boolean, 'late stale wake');
    assert.deepEqual(notice!.packet.trajectory_rollup?.acceptance.items.map(({ state }) => state), ['unknown']);
  } finally { unlock(); x.cleanup(); }
});

test('audit snapshot stays in the assigned Git worktree without invoking a configured monitor', async () => {
  const x = world(assessment('CONTINUE_SILENT'), true);
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    const foreign = path.join(x.w.root, 'foreign');
    fs.mkdirSync(foreign);
    gitIn(foreign, 'init', '-q');
    gitIn(foreign, 'commit', '--allow-empty', '-qm', 'foreign commit');
    const before = await auditSnapshot(x.a.workspace);
    const monitor = path.join(x.w.root, 'monitor.sh');
    const marker = x.w.root.replaceAll('\\', '/') + '/monitor-invoked';
    fs.writeFileSync(monitor, `#!/bin/sh\nprintf 'called' > '${marker}'\nprintf '0\\0'\n`, { mode: 0o755 });
    gitIn(x.a.workspace, 'config', 'core.fsmonitor', monitor.replaceAll('\\', '/'));
    Object.assign(process.env, { GIT_DIR: path.join(foreign, '.git'), GIT_WORK_TREE: foreign, GIT_INDEX_FILE: path.join(foreign, '.git', 'index'),
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: foreign });
    const recovered = await auditSnapshot(x.a.workspace);
    assert.equal(auditFreshness(before, recovered), 'fresh');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
    x.cleanup();
  }
});

test('loop persists ambiguous automatic audit startup and suppresses replay after restart', async () => {
  const x = world(assessment('AUDIT'));
  try {
    await x.bind();
    const run = await x.send();
    x.auditor.auditStartup = () => {
      assert.match(fs.readFileSync(x.bridge.file, 'utf8'), /"audit_intent"[\s\S]*"state": "sending"/);
      throw new NativeError('audit thread startup response lost', true);
    };
    finish(x.controller, run);
    await until(x.status, (s) => s.loop.audit_dispatch === 'unknown', 'persisted UNKNOWN intent');
    x.restart();
    x.auditor.auditStartup = undefined;
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    finish(x.controller, run);
    await pause(35);
    assert.equal(x.inputs.length, 1);
    assert.equal((await x.status()).loop.audit_dispatch, 'unknown');
    assert.equal(x.auditor.calls.filter(({ method }) => method === 'thread/start').length, 1);
    assert.equal(x.auditor.calls.filter(({ method }) => method === 'turn/start').length, 0);
  } finally { x.cleanup(); }
});

test('automatic audit startup failure wakes the last dispatcher once in both routed modes', async () => {
  for (const mode of ['last_dispatcher', 'relay'] as const) {
    const sent: RelayPacket[] = [];
    const x = world(assessment('AUDIT'), false, undefined, { config: { mode }, driver: kind => kind === 'dsh' ? {
      async send(packet) {
        sent.push(packet);
        return { status: 'completed', session_id: 'audit-dispatcher', result: 'Received', desktop_visibility: 'unknown' };
      },
    } : undefined });
    try {
      await x.bind();
      const run = await x.bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'dsh', caller_session_id: 'audit-dispatcher' });
      x.auditor.startGate = async () => { throw new NativeError('audit executable exited'); };
      finish(x.controller, run);
      const binding = x.bridge.relayBinding(x.a);
      const wake = await until(() => binding.loop?.wakes?.[0], record => record?.delivery?.result === 'delivered', 'audit failure delivered');
      finish(x.controller, run);
      assert.equal(wake!.packet.type, 'WAKE_WISH');
      assert.equal(wake!.packet.detail, 'audit_start_failed');
      assert.equal(wake!.packet.ds_assessment?.action === 'WAKE_WISH' && wake!.packet.ds_assessment.category, 'ineffective_correction');
      assert.equal(wake!.packet.turn_id, run.turn_id);
      assert.equal(sent[0].target_session_id, 'audit-dispatcher');
      assert.equal(sent.length, 1);
      assert.equal(binding.loop!.wakes!.length, 1);
      assert.equal((await x.status(true)).status, 'failed');
    } finally { x.cleanup(); }
  }
});

test('audit startup authentication and desktop trust failures remain local human blocks', async () => {
  for (const [message, type] of [['authentication required', 'authentication'], ['workspace trust missing', 'desktop_trust']]) {
    const x = world(assessment('AUDIT'));
    try {
      await x.bind();
      const run = await x.send();
      x.auditor.auditStartup = () => { throw new NativeError(message); };
      finish(x.controller, run);
      const wake = await until(() => x.delivered[0], Boolean, 'human block');
      assert.equal(wake.packet.type, type);
      assert.equal(wake.force, true);
      assert.equal(x.delivered.length, 1);
    } finally { x.cleanup(); }
  }
});

test('idle wait watchdog uses current-turn active subagents, ignores interaction, and deduplicates the wake', async () => {
  const x = world();
  x.w.rt.config.wish_loop!.idle_wait_softlock_ms = 20;
  try {
    await x.bind();
    const run = await x.send();
    const event = (method: string, item: object) => x.controller.event(run.thread_id, run.turn_id, method, { item });
    const work = (agentThreadId: string, kind: string) => event('item/completed', { type: 'subAgentActivity', agentThreadId, kind });
    const wait = (id: string, receiverThreadIds = ['stopped']) => event('item/started', { type: 'collabAgentToolCall', tool: 'wait', id, receiverThreadIds });
    const outcomes = ['completed', 'failed', 'interrupted', 'stopped'];
    for (const outcome of outcomes) work(outcome, 'started');
    for (const outcome of outcomes.slice(0, 3)) work(outcome, outcome);
    wait('active-child');
    await pause(70);
    assert.equal(x.delivered.length, 0);
    work('stopped', 'stopped');
    work('already-finished', 'interacted');
    wait('completed-before-other');
    wait('empty');
    wait('empty');
    event('item/completed', { type: 'collabAgentToolCall', tool: 'wait', id: 'completed-before-other', status: 'completed' });
    const notice = await until(() => x.delivered[0], Boolean, 'empty wait watchdog wake');
    assert.equal(notice.packet.type, 'WAKE_WISH');
    assert.equal(notice.packet.detail, 'idle_wait_softlock');
    assert.equal(notice.packet.ds_assessment?.action === 'WAKE_WISH' && notice.packet.ds_assessment.category, 'ineffective_correction');
    assert.equal(notice.packet.turn_id, run.turn_id);
    wait('second-empty');
    await pause(70);
    assert.equal(x.delivered.length, 1);
  } finally { x.cleanup(); }
});

test('idle wait watchdog clears on progress and binding lifecycle changes, and accepts zero to disable', async (t) => {
  for (const change of ['wait completion', 'new agent', 'turn completion', 'disabled', 'reset', 'close', 'zero']) {
    await t.test(change, async () => {
      const x = world({ assessment: { action: 'AUDIT', reason: 'Review after completion' } });
      x.w.rt.config.wish_loop!.idle_wait_softlock_ms = change === 'zero' ? 0 : 20;
      try {
        await x.bind();
        const run = await x.send();
        const event = (method: string, item: object) => x.controller.event(run.thread_id, run.turn_id, method, { item });
        event('item/completed', { type: 'subAgentActivity', agentThreadId: 'finished', kind: 'completed' });
        const wait = { type: 'collabAgentToolCall', tool: 'wait', id: 'idle', receiverThreadIds: ['finished'] };
        event('item/started', wait);
        if (change === 'wait completion') {
          event('item/completed', { ...wait, status: 'completed' });
          event('item/started', wait);
        }
        if (change === 'new agent') event('item/started', { type: 'subAgentActivity', kind: 'started', agentThreadId: 'new' });
        if (change === 'turn completion') finish(x.controller, run);
        if (change === 'disabled') x.bridge.setLoopEnabled(false);
        if (change === 'reset') x.bridge.loop.reset(x.bridge.relayBinding(x.a).loop!);
        if (change === 'close') await x.bridge.close();
        await pause(70);
        assert.equal(x.delivered.some(({ packet }) => packet.detail === 'idle_wait_softlock'), false);
      } finally { x.cleanup(); }
    });
  }
});

test('idle wait watchdog preserves current spawns and treats missing child history as unknown', async () => {
  const x = world(assessment('CONTINUE_SILENT'));
  x.w.rt.config.wish_loop!.idle_wait_softlock_ms = 20;
  try {
    await x.bind();
    const first = await x.send();
    const event = (run: any, method: string, item: object) => x.controller.event(run.thread_id, run.turn_id, method, { item });
    const wait = (run: any, id: string, receiverThreadIds?: string[]) =>
      event(run, 'item/started', { type: 'collabAgentToolCall', tool: 'wait', id, receiverThreadIds });
    event(first, 'item/completed', { type: 'subAgentActivity', agentThreadId: 'finished', kind: 'completed' });
    for (const tool of ['spawnAgent', 'spawn', 'spawn_agent']) {
      const spawn = { type: 'collabAgentToolCall', tool, id: 'call-' + tool };
      event(first, 'item/started', spawn);
      wait(first, 'pending-' + tool, ['finished']);
      await pause(70);
      assert.equal(x.delivered.length, 0);
      event(first, 'item/completed', { ...spawn, status: 'completed', receiverThreadIds: [tool] });
      wait(first, 'launched-' + tool, ['finished']);
      await pause(70);
      assert.equal(x.delivered.length, 0);
      if (tool !== 'spawn_agent') event(first, 'item/completed', { type: 'subAgentActivity', agentThreadId: tool, kind: 'completed' });
    }
    wait(first, 'missing-targets');
    await pause(70);
    assert.equal(x.delivered.length, 0);
    finish(x.controller, first);
    await until(() => x.delivered[0], Boolean, 'terminal report settles');
    const second = await x.bridge.workbenchTurn({ ...x.a, session: 'main', contextPointers: [] }, { text: 'Follow up', images: [] });
    wait(second, 'cross-turn-child', ['spawn_agent']);
    await pause(70);
    assert.equal(x.delivered.length, 1);
    event(second, 'item/completed', { type: 'subAgentActivity', agentThreadId: 'finished', kind: 'completed' });
    x.controller.emit('transportError', 'Native connection dropped');
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    wait(second, 'reconnected-unknown-child', ['finished']);
    await pause(70);
    assert.equal(x.delivered.some(({ packet }) => packet.detail === 'idle_wait_softlock'), false);
    event(second, 'item/completed', { type: 'subAgentActivity', agentThreadId: 'finished', kind: 'completed' });
    x.restart();
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    wait(second, 'reattached-unknown-child', ['finished']);
    await pause(70);
    assert.equal(x.delivered.some(({ packet }) => packet.detail === 'idle_wait_softlock'), false);
  } finally { x.cleanup(); }
});

test('native human callbacks block both routine and mandatory sentinel audit turn start', async () => {
  for (const result of [assessment('AUDIT'), sentinelFault('timeout')]) {
    const x = world(result);
    try {
      await x.bind();
      const run = await x.send();
      if ('unavailable' in result) {
        Object.values(x.bridge.bindings)[0].loop!.circuit_open = 'rework_limit';
        x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: 'diff --git a/repair.ts b/repair.ts\n+changed' });
      }
      x.auditor.auditStartup = () => {
        x.controller.emit('callback', { id: 21, method: 'item/tool/requestUserInput', params: { threadId: run.thread_id } });
      };
      finish(x.controller, run);
      await until(() => x.delivered[0], Boolean, 'local user input notification');
      assert.equal(x.delivered[0].packet.type, 'waiting_input');
      assert.equal(x.delivered[0].force, true);
      assert.equal(x.auditor.calls.filter(({ method }) => method === 'thread/start').length, 1);
      assert.equal(x.auditor.calls.filter(({ method }) => method === 'turn/start').length, 0);
    } finally { x.cleanup(); }
  }
});

test('evaluator accepts only strict action JSON and UTF-8 bounded excerpts, with keyless, timeout and failed fallback', async () => {
  const huge = '中🙂"\n\\'.repeat(20_000);
  const goal = '不越红线🙂'.repeat(150);
  const acceptance = ['完整验收🙂'.repeat(180), 'npm test'];
  const input: EvaluationInput = { contract: { ...contract, goal, acceptance, context_pointers: [huge] },
    checkpoint: huge, messages: ['older whole conversation', huge, huge, huge], diff: huge, tests: huge, pointers: ['/api/runs/r/events', huge] };
  const packet = inlineAndSpill(input);
  assert.ok(Buffer.byteLength(packet, 'utf8') <= 24576);
  const parsed = JSON.parse(packet);
  assert.deepEqual([parsed.goal, parsed.acceptance], [goal, acceptance]);
  assert.deepEqual(parsed.trajectory_rollup.acceptance.items.map(({ state }: { state: string }) => state), ['unknown', 'unknown']);
  assert.deepEqual(parsed.last_3_messages, []);
  assert.equal(parsed.diff, '');
  assert.deepEqual(parsed.context_pointers, ['/api/runs/r/events']);
  assert.throws(() => inlineAndSpill({ ...input, contract: { ...input.contract, goal: huge } }), /exceeds 24576/);
  for (const action of ['CONTINUE_SILENT', 'AUDIT', 'WAKE_WISH'] as const) {
    const expected = (assessment(action) as { assessment: Assessment }).assessment;
    assert.deepEqual(parseAssessment(JSON.stringify(expected)), expected);
  }
  for (const bad of [
    '[]',
    '{"action":"AUDIT","reason":" "}',
    '{"action":"WAKE_WISH","category":"random","reason":"x"}',
    '{"action":"WAKE_WISH","category":"new_session","reason":"missing Memento"}',
    '{"action":"WAKE_WISH","category":"new_session","reason":"x","memento":{"attempted":[" "],"pitfalls":[],"baseline_pointers":[]}}',
    '{"action":"STEER","reason":"x","steer":"One. Two. Three. Four."}',
  ]) assert.throws(() => parseAssessment(bad));
  let fetched = 0;
  const evaluator = new WishEvaluator({}, async (endpoint, request) => {
    fetched++;
    assert.equal(endpoint, 'https://api.deepseek.com/chat/completions');
    const body = JSON.parse(String(request?.body));
    assert.ok(Buffer.byteLength(String(request?.body), 'utf8') <= 24576);
    assert.equal(JSON.parse(body.messages[1].content).goal, goal);
    assert.deepEqual(JSON.parse(body.messages[1].content).acceptance, acceptance);
    assert.deepEqual(JSON.parse(body.messages[1].content).trajectory_rollup.acceptance, parsed.trajectory_rollup.acceptance);
    assert.equal(body.messages.length, 2);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"action":"AUDIT","reason":"verify"}' } }] });
  }, () => 'mock-key');
  assert.deepEqual(await evaluator.evaluate(input), { assessment: { action: 'AUDIT', reason: 'verify' } });
  assert.equal(fetched, 1);
  assert.deepEqual(await evaluator.evaluate({ ...input, contract: { ...input.contract, goal: huge } }),
    sentinelFault('packet_too_large', 'DS packet exceeds 24576 UTF-8 bytes with full goal, acceptance and required checkpoint context'));
  assert.equal(fetched, 1);
  assert.deepEqual(await new WishEvaluator({}, async () => assert.fail('keyless must not fetch'), () => undefined).evaluate(input), sentinelFault('keyless'));
  const timeout = new WishEvaluator({ ds_timeout_ms: 5 }, async () => {
    await pause(25);
    return new Response('{}');
  }, () => 'mock-key');
  assert.deepEqual(await timeout.evaluate(input), sentinelFault('timeout'));
  assert.deepEqual(await new WishEvaluator({}, async () => new Response('', { status: 503 }), () => 'mock-key').evaluate(input),
    { ...sentinelFault('http_5xx'), message: 'HTTP 503' });
  assert.deepEqual(await new WishEvaluator({}, async () => Response.json({ choices: [{ finish_reason: 'length' }] }), () => 'mock-key').evaluate(input), sentinelFault('incomplete_stop'));
});

const evaluatorInput: EvaluationInput = { contract, checkpoint: 'Milestone aligned', messages: [], diff: '', tests: '', pointers: [] };

test('DS HTTP byte cap preserves the complete acceptance ledger at 64 criteria', async () => {
  const goal = 'x'.repeat(10500);
  const acceptance = Array.from({ length: 64 }, (_, index) => `Criterion ${index}: ${'x'.repeat(80)}`);
  const payload = { ...evaluatorInput, terminal: true, contract: { ...contract, goal, acceptance }, messages: ['context'.repeat(9000), 'Final reply'], diff: 'diff'.repeat(8000) };
  const evaluator = new WishEvaluator({}, async (_endpoint, request) => {
    const body = String(request?.body);
    assert.ok(Buffer.byteLength(body) <= 24576);
    const packet = JSON.parse(JSON.parse(body).messages[1].content);
    assert.equal(packet.goal, goal);
    assert.equal(packet.last_3_messages.at(-1), 'Final reply');
    assert.deepEqual(packet.acceptance, acceptance);
    const items = packet.trajectory_rollup.acceptance.items as { id: string; state: string }[];
    assert.equal(items.length, acceptance.length);
    assert.equal(new Set(items.map(({ id }) => id)).size, acceptance.length);
    assert.ok(items.every(({ state }) => state === 'unknown'));
    return evaluatorReply({ action: 'CONTINUE_SILENT', reason: 'Complete ledger received' });
  }, () => 'mock-key');
  assert.deepEqual(await evaluator.evaluate(payload), { assessment: { action: 'CONTINUE_SILENT', reason: 'Complete ledger received' } });
});
const evaluatorReply = (assessment: object) => Response.json({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(assessment) } }],
});
const evaluatorSentinel = { action: 'CONTINUE_SILENT', reason: 'Progress is on track.' };

test('DS evaluator applies the 15000 ms default, 60000 ms limit and brief reasoning prompt', async t => {
  const makeTimeout = AbortSignal.timeout;
  const timeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => makeTimeout(ms));
  const evaluator = new WishEvaluator({ ds_timeout_ms: 60000 }, async (_endpoint, init) => {
    assert.equal(init?.signal, timeout.mock.calls.at(-1)?.result);
    const { messages } = JSON.parse(String(init?.body));
    assert.ok(messages[0].content.split('\n').includes('Keep internal reasoning brief and output only the single compact JSON object.'));
    return evaluatorReply(evaluatorSentinel);
  }, () => 'mock-key');
  assert.deepEqual(await evaluator.evaluate(evaluatorInput), { assessment: evaluatorSentinel });
  evaluator.updateConfig({});
  assert.deepEqual(await evaluator.evaluate(evaluatorInput), { assessment: evaluatorSentinel });
  evaluator.updateConfig({ ds_timeout_ms: 60001 });
  assert.deepEqual(await evaluator.evaluate(evaluatorInput), { assessment: evaluatorSentinel });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[60000], [15000], [15000]]);
});

function incompleteReply(finishReason: string, content?: unknown) {
  return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
}

test('DS incomplete recovery uses one shared signal and one eligible fallback', async () => {
  for (const [effort, tokens, finishReason, content, fallbackTokens] of [
    ['low', 120, 'stop', '\n\t ', 384],
    ['medium', 2048, 'content_filter', JSON.stringify(evaluatorSentinel), 2048],
    ['high', 800, 'stop', null, 800],
    ['disabled', 384, 'length', undefined, 1024],
    ['disabled', 600, 'length', undefined, 1200],
    ['disabled', 1800, 'length', undefined, 2048],
    ['disabled', 2048, 'length', undefined, undefined],
    ['disabled', 384, 'stop', '', undefined],
    ['disabled', 384, 'stop', 1, undefined],
    ['disabled', 384, 'content_filter', '', undefined],
  ] as const) {
    const calls: RequestInit[] = [];
    const evaluator = new WishEvaluator({ ds_reasoning_effort: effort, ds_max_tokens: tokens }, async (_endpoint, init) => {
      calls.push(init!);
      return calls.length === 1 ? incompleteReply(finishReason, content) : evaluatorReply(evaluatorSentinel);
    }, () => 'mock-key');
    const result = await evaluator.evaluate(evaluatorInput);
    const [original, fallback] = calls.map(call => JSON.parse(String(call.body)));
    assert.equal(original.max_tokens, tokens);
    if (effort === 'disabled') assert.deepEqual(original.thinking, { type: 'disabled' });
    else assert.equal(original.reasoning_effort, effort);
    if (fallbackTokens === undefined) {
      assert.equal(calls.length, 1);
      assert.deepEqual(result, sentinelFault('incomplete_stop'));
    } else {
      assert.equal(calls.length, 2);
      assert.equal(calls[0].signal, calls[1].signal);
      assert.equal(fallback.max_tokens, fallbackTokens);
      assert.deepEqual(fallback.thinking, { type: 'disabled' });
      assert.equal('reasoning_effort' in fallback, false);
      assert.deepEqual(fallback.messages, original.messages);
      assert.deepEqual(result, { assessment: evaluatorSentinel });
    }
  }
});

test('DS incomplete fallback preserves response classification and the byte cap', async () => {
  const input = { ...evaluatorInput, messages: ['x'.repeat(5000)] };
  let maxPacketBytes = 0;
  const measure = new WishEvaluator({ ds_max_tokens: 999 }, async (_endpoint, init) => {
    maxPacketBytes = Buffer.byteLength(String(init?.body));
    return evaluatorReply(evaluatorSentinel);
  }, () => 'mock-key');
  assert.deepEqual(await measure.evaluate(input), { assessment: evaluatorSentinel });
  for (const [response, expected] of [
    [() => incompleteReply('length'), sentinelFault('incomplete_stop')],
    [() => new Response('Diagnostic fixture', { status: 403 }), { ...sentinelFault('http_403'), message: 'HTTP 403' }],
  ] as const) {
    const bodies: string[] = [];
    const evaluator = new WishEvaluator({ ds_max_tokens: 999, max_packet_bytes: maxPacketBytes }, async (_endpoint, init) => {
      bodies.push(String(init?.body));
      return bodies.length === 1 ? incompleteReply('length') : response();
    }, () => 'mock-key');
    assert.deepEqual(await evaluator.evaluate(input), expected);
    assert.equal(bodies.length, 2);
    assert.equal(Buffer.byteLength(bodies[0]), maxPacketBytes);
    assert.ok(bodies.every(body => Buffer.byteLength(body) <= maxPacketBytes));
    const [original, fallback] = bodies.map(body => JSON.parse(body));
    const [originalPacket, fallbackPacket] = [original, fallback].map(body => JSON.parse(body.messages[1].content));
    assert.deepEqual(fallbackPacket.acceptance, originalPacket.acceptance);
    assert.equal(fallbackPacket.goal, originalPacket.goal);
    assert.equal(fallback.max_tokens, 1998);
  }
});

test('DS retries a dropped connection or HTTP 429 once across request variants and respects abort during backoff', async () => {
  const httpFailure = (status: number, code: SentinelErrorCode) => ({ ...sentinelFault(code), message: `HTTP ${status}` });
  for (const [responses, expected] of [
    [[429, 200], { assessment: evaluatorSentinel }],
    [['connection', 200], { assessment: evaluatorSentinel }],
    [['connection', 429], httpFailure(429, 'http_429')],
    [[429, 'format', 'length', 'connection'], { ...sentinelFault('connection_failed'), message: 'fetch failed: ECONNRESET' }],
    [[429, 'format', 'length', 'format'], { ...sentinelFault('invalid_json'), message: 'Expected a JSON response envelope' }],
    [[429, 503, 200], { assessment: evaluatorSentinel }],
    [[503, 200], { assessment: evaluatorSentinel }],
    [[503, 502], httpFailure(502, 'http_5xx')],
    [[503, 'format', 'length', 502], httpFailure(502, 'http_5xx')],
    [[503, 'format', 'length', 'format'], { ...sentinelFault('invalid_json'), message: 'Expected a JSON response envelope' }],
  ] as const) {
    const signals: (AbortSignal | null | undefined)[] = [];
    const times: number[] = [];
    let canceled = 0;
    const evaluator = new WishEvaluator({}, async (_endpoint, init) => {
      const response = responses[signals.length];
      signals.push(init?.signal);
      times.push(performance.now());
      if (response === 200) return evaluatorReply(evaluatorSentinel);
      if (response === 'format') return new Response('[]');
      if (response === 'length') return incompleteReply('length');
      if (response === 'connection') throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      assert.ok(response, 'no requests past the retry ceilings');
      return new Response(new ReadableStream({ cancel() { canceled++; } }), { status: response });
    }, () => 'mock-key');
    const result = await evaluator.evaluate(evaluatorInput);
    assert.deepEqual(result, expected);
    assert.equal(signals.length, responses.length);
    assert.ok(signals.every(signal => signal === signals[0]));
    if (responses.length > 1) assert.ok(times[1] - times[0] >= 150);
    assert.equal(canceled, responses.filter(response => response === 429 || response === 503 || response === 502).length);
  }

  for (const status of [429, 503]) {
    const signals: (AbortSignal | null | undefined)[] = [];
    let canceled = false;
    const evaluator = new WishEvaluator({ ds_timeout_ms: 50 }, async (_endpoint, init) => {
      signals.push(init?.signal);
      return new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    }, () => 'mock-key');
    assert.deepEqual(await evaluator.evaluate(evaluatorInput), sentinelFault('timeout'));
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, true);
    assert.equal(canceled, true);
  }
});

test('DS provider base preserves its HTTPS path and refuses ambiguous or local authorities', async () => {
  const cases = [
    [undefined, 'https://api.deepseek.com/chat/completions'],
    ['https://api.commandcode.ai/provider/v1', 'https://api.commandcode.ai/provider/v1/chat/completions'],
    ['https://api.commandcode.ai/provider/v1///', 'https://api.commandcode.ai/provider/v1/chat/completions'],
    ['HTTPS://Example.COM:443/custom/v2/', 'https://example.com/custom/v2/chat/completions'],
  ] as const;
  for (const [ds_base_url, expected] of cases) {
    let calls = 0;
    const evaluator = new WishEvaluator({ ds_base_url }, async (endpoint, request) => {
      calls++;
      assert.equal(endpoint, expected);
      assert.equal(request?.redirect, 'error');
      assert.equal(new Headers(request?.headers).get('authorization'), 'Bearer provider-fixture-key');
      return evaluatorReply(evaluatorSentinel);
    }, () => 'provider-fixture-key');
    assert.deepEqual(await evaluator.evaluate(evaluatorInput), { assessment: evaluatorSentinel });
    assert.equal(calls, 1);
  }
  for (const ds_base_url of [
    '', 'api.commandcode.ai', 'http://api.commandcode.ai', 'https:///api.commandcode.ai',
    'https://fixture:secret@api.commandcode.ai', 'https://@api.commandcode.ai',
    'https://api.commandcode.ai/?fixture=secret', 'https://api.commandcode.ai/#fixture-secret',
    'https://api.commandcode.ai/?', 'https://api.commandcode.ai/#', 'https://api.commandcode.ai\\@evil.example.com',
    'https:// api.commandcode.ai', 'https://examp_le.com', 'https://api.commandcode.ai:444',
    'https://localhost', 'https://api.localhost', 'https://api.localdomain', 'https://api.internal', 'https://127.0.0.1',
    'https://home.arpa', 'https://api.home.arpa/provider/v1',
    'https://2130706433', 'https://0x7f.0.0.1', 'https://[::1]', 'https://api.commandcode.ai/%0A',
  ]) {
    let called = false;
    const evaluator = new WishEvaluator({ ds_base_url }, async () => {
      called = true;
      return evaluatorReply(evaluatorSentinel);
    }, () => 'provider-fixture-key');
    assert.deepEqual(await evaluator.evaluate(evaluatorInput), sentinelFault('invalid_config'));
    assert.equal(called, false);
  }
});

test('DS reasoning effort sends mutually exclusive flags and bounded completion budgets', async () => {
  const cases = [
    [undefined, undefined, 384], ['disabled', undefined, 384], ['low', undefined, 2048],
    ['medium', undefined, 2048], ['high', undefined, 2048],
    ['medium', 1, 1], ['high', 8192, 8192], ['disabled', 650, 650],
    ['disabled', 0, 384], ['medium', 8193, 2048], ['medium', 1.5, 2048], ['medium', Infinity, 2048],
  ] as const;
  for (const [ds_reasoning_effort, ds_max_tokens, expected] of cases) {
    const evaluator = new WishEvaluator({ ds_reasoning_effort, ds_max_tokens, ds_model: 'fixture/model' }, async (_endpoint, request) => {
      const body = JSON.parse(String(request?.body));
      assert.equal(body.model, 'fixture/model');
      assert.equal(body.max_tokens, expected);
      if (ds_reasoning_effort === undefined || ds_reasoning_effort === 'disabled') {
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert.ok(!Object.hasOwn(body, 'reasoning_effort'));
      } else {
        assert.equal(body.reasoning_effort, ds_reasoning_effort);
        assert.ok(!Object.hasOwn(body, 'thinking'));
      }
      return evaluatorReply(evaluatorSentinel);
    }, () => 'reasoning-fixture-key');
    assert.deepEqual(await evaluator.evaluate(evaluatorInput), { assessment: evaluatorSentinel });
  }
  for (const effort of [null, '', 'MEDIUM', 'minimal', 'xhigh', 1]) {
    let called = false;
    const evaluator = new WishEvaluator(JSON.parse(JSON.stringify({ ds_reasoning_effort: effort })), async () => {
      called = true;
      return evaluatorReply(evaluatorSentinel);
    }, () => 'reasoning-fixture-key');
    assert.deepEqual(await evaluator.evaluate(evaluatorInput), sentinelFault('invalid_config'));
    assert.equal(called, false);
  }
});

test('Wish bridge uses its runtime home for a read-only key fallback and prefers the environment', async (t) => {
  const w = buildWorld();
  const envKey = process.env.DEEPSEEK_API_KEY;
  const filename = path.join(w.rt.home, 'wish-secrets.json');
  const lookups: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, request?: RequestInit) => {
    lookups.push(new Headers(request?.headers).get('authorization'));
    return evaluatorReply(evaluatorSentinel);
  });
  const bridge = new WishBridge(w.rt, new RunManager(w.rt), { controller: new LoopNative(w.rt), auditor: new LoopNative(w.rt, true) });
  const evaluate = () => bridge.loop.evaluator.evaluate(evaluatorInput);
  try {
    delete process.env.DEEPSEEK_API_KEY;
    assert.deepEqual(await evaluate(), sentinelFault('keyless'));
    fs.mkdirSync(filename);
    assert.deepEqual(await evaluate(), sentinelFault('keyless'));
    fs.rmdirSync(filename);
    for (const invalid of ['{"deepseek_api_key":"malformed-fixture', '{"deepseek_api_key":42}', '{"deepseek_api_key":"invalid key"}']) {
      fs.writeFileSync(filename, invalid);
      assert.deepEqual(await evaluate(), sentinelFault('keyless'));
      assert.equal(fs.readFileSync(filename, 'utf8'), invalid);
    }
    const secret = '\uFEFF{"deepseek_api_key":"  file-fixture-key  "}';
    fs.writeFileSync(filename, secret);
    assert.deepEqual(await evaluate(), { assessment: evaluatorSentinel });
    process.env.DEEPSEEK_API_KEY = '  env-fixture-key  ';
    assert.deepEqual(await evaluate(), { assessment: evaluatorSentinel });
    process.env.DEEPSEEK_API_KEY = '  ';
    assert.deepEqual(await evaluate(), { assessment: evaluatorSentinel });
    process.env.DEEPSEEK_API_KEY = 'invalid env key';
    assert.deepEqual(await evaluate(), sentinelFault('keyless'));
    assert.deepEqual(lookups, ['Bearer file-fixture-key', 'Bearer env-fixture-key', 'Bearer file-fixture-key']);
    assert.equal(fs.readFileSync(filename, 'utf8'), secret);
  } finally {
    if (envKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = envKey;
    bridge.close();
    rmrf(w.root);
  }
});

test('DS classifies response failures with sanitized metadata and compatible legacy fields', async () => {
  const key = 'redaction-fixture-key';
  const failures: [typeof fetch, SentinelFailure, number?][] = [
    [async () => { throw new Error(`Provider rejected ${key}`, { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) }); },
      { ...sentinelFault('connection_failed'), message: 'Provider rejected [redacted]: ECONNRESET: socket closed' }, 2],
    [async () => { throw new Error('x'.repeat(600), { cause: { code: 'EHOSTUNREACH', message: 'apiKey="other-test-credential"' } }); },
      { ...sentinelFault('connection_failed'), message: `${'x'.repeat(180)}: EHOSTUNREACH: apiKey=[redacted]` }, 2],
    [async () => { throw new DOMException(key, 'AbortError'); }, { ...sentinelFault('connection_failed'), message: '[redacted]' }, 2],
    [async () => new Response(key, { status: 401, statusText: `Rejected Bearer ${key}`, headers: { 'x-provider-debug': key } }),
      { ...sentinelFault('http_401'), message: 'HTTP 401 Rejected Bearer [redacted]' }],
    [async () => new Response(key, { status: 403, statusText: 'Forbidden' }), { ...sentinelFault('http_403'), message: 'HTTP 403 Forbidden' }],
    [async () => new Response(key, { status: 400, statusText: 'Bad Request' }), { ...sentinelFault('http_4xx'), message: 'HTTP 400 Bad Request' }],
    [async () => new Response(key, { status: 302 }), { ...sentinelFault('unknown', 'http_3xx'), message: 'HTTP 302' }],
    [async () => new Response(key), { ...sentinelFault('invalid_json'), message: 'Unexpected token' }, 2],
    [async () => evaluatorReply({ action: 'CONTINUE_SILENT', reason: `Echoed ${key}` }), sentinelFault('credential_leak', 'invalid_json')],
    [async () => evaluatorReply({ action: 'STEER', reason: 'Correction', steer: `${key}.` }),
      { ...sentinelFault('invalid_json'), message: 'Unsupported DS action' }, 2],
    [async () => evaluatorReply({ action: 'WAKE_WISH', reason: 'New session', category: 'new_session', session_mode: 'new',
      memento: { attempted: [], pitfalls: [key], baseline_pointers: [] } }), sentinelFault('credential_leak', 'invalid_json')],
  ];
  for (const [fetcher, expected, attempts = 1] of failures) {
    let calls = 0;
    const result = await new WishEvaluator({}, (...args) => { calls++; return fetcher(...args); }, () => key).evaluate(evaluatorInput);
    assert.deepEqual(result, expected);
    assert.equal(calls, attempts);
    assert.equal(JSON.stringify(result).includes(key), false);
  }
  const failedKeyLookup = new WishEvaluator({}, async () => assert.fail('failed key lookup must not fetch'), () => { throw new Error(key); });
  assert.deepEqual(await failedKeyLookup.evaluate(evaluatorInput), sentinelFault('invalid_config'));
});

test('DS distinguishes real HTTP connection drops and blocked redirects from its own fetch timeout', async () => {
  let redirects = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/drop') {
      res.destroy();
    } else if (req.url === '/body-drop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{');
      setTimeout(() => res.destroy(), 30).unref();
    } else if (req.url === '/redirect') {
      redirects++;
      res.writeHead(302, { Location: '/drop' }).end();
    }
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    for (const [route, expected] of [
      ['drop', sentinelFault('connection_failed')],
      ['body-drop', sentinelFault('connection_failed', 'invalid_json')],
      ['redirect', sentinelFault('unknown', 'http_3xx')],
      ['stall', sentinelFault('timeout')],
    ] as const) {
      let signal: AbortSignal | null | undefined;
      const evaluator = new WishEvaluator({ ds_timeout_ms: route === 'stall' ? 150 : 5000 }, (_provider, init): Promise<Response> => {
        signal = init?.signal;
        return fetch(`http://127.0.0.1:${address.port}/${route}`, init);
      }, () => 'fixture-key');
      const result = await evaluator.evaluate(evaluatorInput);
      assert.ok('unavailable' in result);
      const { message, ...failure } = result;
      assert.deepEqual(failure, expected, route);
      if (route === 'stall') assert.equal(message, undefined);
      else if (route === 'redirect') assert.equal(message, 'fetch failed: unexpected redirect');
      else assert.match(message ?? '', /(?:UND_ERR_SOCKET|ECONNRESET)/, route);
      assert.equal(signal?.aborted, route === 'stall');
    }
    assert.equal(redirects, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('wake adapters notify by default, sign loopback webhook, reject redirects and audit command argv, exit and timeout', async () => {
  const notices: WakePacket[] = [];
  const notify = (packet: WakePacket) => { notices.push(packet); };
  const packet: WakePacket = { event_id: 'event', type: 'WAKE_WISH', workspace: '/project', session: 'main', wish_session_key: wishSessionKey('/project', 'main'), thread_id: 'thread', turn_id: 'turn',
    git_head: null, ds_assessment: null, audit_verdict: null, last_3_messages: [], context_pointers: [], rework_count: 0, wake_count: 1 };
  assert.deepEqual(await new WishWake(undefined, notify).deliver(packet), { mode: 'notify_only', result: 'notified' });
  const webhook = new WishWake({ mode: 'webhook', url: 'http://127.0.0.1:1234/callback' }, notify, async (url, opts) => {
    assert.equal(String(url), 'http://127.0.0.1:1234/callback');
    const body = JSON.stringify(packet);
    assert.equal(opts?.body, body);
    assert.equal(opts?.method, 'POST');
    assert.equal(opts?.redirect, 'error');
    assert.equal(new Headers(opts?.headers).get('X-Wish-Signature'), 'sha256=' + createHmac('sha256', 'mock-secret').update(body).digest('hex'));
    return new Response(null, { status: 204 });
  }, () => 'mock-secret');
  assert.deepEqual(await webhook.deliver(packet), { mode: 'webhook', result: 'delivered' });
  assert.deepEqual(await webhook.deliver({ ...packet, type: 'waiting_input' }), { mode: 'notify_only', result: 'notified' });
  const forbidden = new WishWake({ mode: 'webhook', url: 'https://example.invalid/test' }, notify, async () => assert.fail('non-loopback must not fetch'), () => 'mock-secret');
  assert.deepEqual(await forbidden.deliver(packet), { mode: 'webhook', result: 'failed' });
  const redirect = new WishWake({ mode: 'webhook', url: 'http://127.0.0.1:1234/redirect', events: ['audit_pass'] }, notify,
    async (_url, opts) => { assert.equal(opts?.redirect, 'error'); return Response.redirect('http://192.0.2.1/elsewhere'); }, () => 'mock-secret');
  assert.deepEqual(await redirect.deliver({ ...packet, type: 'audit_pass' }), { mode: 'notify_only', result: 'notified' });
  assert.deepEqual(await redirect.deliver(packet), { mode: 'webhook', result: 'failed' });
  const auditPacket: WakePacket = { ...packet, type: 'audit_pass', audit_verdict: 'PASS', report: 'Independent audit PASS',
    last_dispatcher: { client_kind: 'dsh', caller_session_id: 'prior-dispatcher', dispatched_at: new Date().toISOString() } };
  const dispatcher = new WishWake({ mode: 'last_dispatcher', targets: { dsh: { mode: 'webhook', url: 'http://127.0.0.1:1234/dispatch' } } },
    notify, async (_url, opts) => {
      const routed = JSON.parse(String(opts?.body));
      assert.equal(routed.type, 'audit_pass');
      assert.equal(routed.caller_session_id, 'prior-dispatcher');
      assert.equal(routed.report, auditPacket.report);
      return new Response(null, { status: 204 });
    }, () => 'mock-secret');
  assert.equal((await dispatcher.deliver(auditPacket)).result, 'delivered');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-command-'));
  try {
    const output = path.join(dir, 'packet.json');
    const fixture = path.join(dir, 'fixture.cjs');
    fs.writeFileSync(fixture, "const fs = require('node:fs'); const [file, literal, wait] = process.argv.slice(2); const data = fs.readFileSync(0, 'utf8'); setTimeout(() => { fs.writeFileSync(file, JSON.stringify({ literal, packet: JSON.parse(data) })); process.exit(7); }, Number(wait));");
    const command = new WishWake({ mode: 'command', argv: [process.execPath, fixture, output, 'literal; && echo bad', '0'] }, notify);
    assert.deepEqual(await command.deliver(packet), { mode: 'command', result: 'failed', exit_code: 7 });
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), { literal: 'literal; && echo bad', packet });
    fs.unlinkSync(output);
    const timeout = new WishWake({ mode: 'command', argv: [process.execPath, fixture, output, 'literal', '350'], timeout_ms: 40 }, notify);
    assert.deepEqual(await timeout.deliver(packet), { mode: 'command', result: 'timeout' });
    await pause(420);
    assert.equal(fs.existsSync(output), false);
  } finally { rmrf(dir); }
  assert.ok(notices.length >= 6);
});

test('HTTP authenticates loop switches, reset and continuation packages', async () => {
  const w = buildWorld();
  const x = createApp(w.rt, { token: 'fixture-token' });
  try {
    const port = await x.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'X-Observatory-Token': 'fixture-token', 'Content-Type': 'application/json' };
    const call = (route: string, payload?: object) => fetch(base + route, { headers, ...(payload && { method: 'POST', body: JSON.stringify(payload) }) });
    assert.equal((await fetch(base + '/api/wish/loop')).status, 401);
    assert.deepEqual(await (await call('/api/wish/loop')).json(), { loop_enabled: false });
    assert.equal((await call('/api/wish/loop', { loop_enabled: 1 })).status, 400);
    assert.deepEqual(await (await call('/api/wish/loop', { loop_enabled: true })).json(), { loop_enabled: true });
    assert.equal((await call('/api/wish/loop/reset', { workspace: w.root })).status, 400);
    const state = { circuit_open: 'fixture' };
    const key = 'fixture';
    x.wish.bindings[key] = { workspace: w.root, session: 'main', threadId: 'thread', audits: [], receipts: [], loop: state };
    assert.deepEqual(await (await call('/api/wish/loop/reset', { workspace: w.root, confirm: true })).json(), { circuit_open: false });
    assert.equal((await fetch(base + '/api/wish/notifications')).status, 401);
    const notification = await call('/api/wish/notifications');
    assert.match(String(notification.headers.get('content-type')), /event-stream/);
    const notificationReader = notification.body!.getReader();
    assert.match(Buffer.from((await notificationReader.read()).value!).toString(), /connected/);
    x.wish.loop.blocking({ bindingKey: key, wishSessionKey: wishSessionKey(w.root, 'main'), workspace: w.root, session: 'main', threadId: 'thread', turnId: '',
      runId: '', contract, state }, 'waiting_input');
    const record = await until(() => x.wish.bindings[key].loop?.wakes?.[0], Boolean, 'persisted resume packet');
    const nativeNotice = Buffer.from((await notificationReader.read()).value!).toString();
    assert.match(nativeNotice, new RegExp(record!.packet.event_id));
    assert.doesNotMatch(nativeNotice, /last_3_messages|context_pointers/);
    await notificationReader.cancel();
    const route = '/api/wish/wakes/' + record!.packet.event_id;
    assert.equal((await fetch(base + route)).status, 401);
    const pack = await (await call(route)).json() as { packet: WakePacket };
    assert.equal(pack.packet.type, 'waiting_input');
    assert.equal(pack.packet.workspace, w.root);
    assert.deepEqual(await (await call('/api/wish/loop', { loop_enabled: false })).json(), { loop_enabled: false });
  } finally { await x.close(); rmrf(w.root); }
});

test('wish_status and HTTP workbench expose sentinel telemetry across bridge restart and reset', async () => {
  const w = buildWorld({ loop_enabled: false, wish_loop: { ds_base_url: 'http://invalid-provider.test', wake: { mode: 'notify_only' } } });
  const controller = new LoopNative(w.rt);
  controller.projectRoot = w.workspace;
  const threadId = 'desktop-main';
  controller.threads.set(threadId, { id: threadId, projectId: 'project', cwd: w.workspace, status: { type: 'idle' }, turns: [] });
  const open = () => createApp(w.rt, { token: 'fixture-token', passive: true, noProcesses: true,
    wishClients: { controller, auditor: new LoopNative(w.rt, true) } });
  let app = open();
  const args = { workspace: w.workspace };
  let base: string;
  const api = async <T>(route: string, payload?: object): Promise<T> => {
    const response = await fetch(base + route, {
      headers: { 'X-Observatory-Token': 'fixture-token', 'Content-Type': 'application/json' },
      ...(payload && { method: 'POST', body: JSON.stringify(payload) }),
    });
    assert.equal(response.status, 200, route);
    return await response.json() as T;
  };
  const call = <T>(name: string, fields: object = {}) => api<T>('/api/wish/call', { name, arguments: { ...args, ...fields } });
  type LoopView = { loop: { sentinel: SentinelState } };
  const status = async () => (await call<LoopView>('wish_status', { refresh: false })).loop.sentinel;
  const workbench = async () => (await api<{ bindings: LoopView[] }>('/api/wish/workbench')).bindings[0].loop.sentinel;
  const persisted = () => {
    const data = JSON.parse(fs.readFileSync(app.wish.file, 'utf8'));
    return (Object.values(data.bindings)[0] as { loop?: { sentinel?: unknown } }).loop?.sentinel;
  };
  const idle = { status: 'idle', consecutive_errors: 0 };
  try {
    base = 'http://127.0.0.1:' + await app.listen(0);
    await call('wish_bind', { thread_id: threadId });
    assert.deepEqual(await status(), idle);
    assert.deepEqual(await workbench(), { ...idle, alerting: false });
    await api('/api/wish/loop', { loop_enabled: true });
    const run = await call('wish_send', contract);
    const before = Date.now();
    finish(controller, run, 'Read-only status update.');
    const fault = await until(status, sentinel => sentinel.status === 'sentinel_error', 'wish_status includes evaluator error');
    assert.deepEqual(fault, { status: 'sentinel_error', last_code: 'invalid_config', last_reason: 'invalid_config',
      last_at: fault.last_at, consecutive_errors: 1 });
    assert.ok(fault.last_at && Date.parse(fault.last_at) >= before);
    assert.deepEqual(await workbench(), { ...fault, alerting: false });
    assert.deepEqual(persisted(), fault);

    await app.close();
    controller.removeAllListeners();
    app = open();
    base = 'http://127.0.0.1:' + await app.listen(0);
    assert.deepEqual(await status(), fault);
    assert.deepEqual(await workbench(), { ...fault, alerting: false });
    await api('/api/wish/loop/reset', { ...args, confirm: true });
    assert.deepEqual(await status(), idle);
    assert.deepEqual(await workbench(), { ...idle, alerting: false });
    assert.equal(persisted(), undefined);
  } finally { await app.close(); rmrf(w.root); }
});

test('real Sentinel responses preserve redacted failure telemetry and long wake-limit diagnostics', async () => {
  const w = buildWorld({ loop_enabled: true, wish_loop: { ds_reason_max_bytes: 600, max_wakes: 1, wake: { mode: 'notify_only' } } });
  const controller = new LoopNative(w.rt);
  controller.projectRoot = w.workspace;
  const app = createApp(w.rt, { token: 'fixture-token', passive: true, noProcesses: true,
    wishClients: { controller, auditor: new LoopNative(w.rt, true) } });
  const key = 'fixture/provider+key=';
  const webhookSecret = 'fixture-webhook-resume-secret';
  const failureFlag = 'dry~run';
  const failureCode = 'fixture-provider-callback-code';
  const reasonFlag = 'dry~run&keep!';
  const reasonState = 'fixture-decision-callback-state';
  const priorWebhookSecret = process.env.WISH_WAKE_WEBHOOK_SECRET;
  const prefix = 'Choose which authorized approach should continue. '.repeat(14);
  const tail = 'Keep the final branch decision.';
  const rawReason = `relay/callback?${reasonFlag}&state=${reasonState} ?code=${failureCode} 回调?flag&code=${reasonState} /#code=${failureCode} #code=${reasonState} ${prefix}${webhookSecret} ${tail} ${'x'.repeat(3000)}`;
  const reason = `relay/callback?[redacted] ?[redacted] 回调?[redacted] /#[redacted] #[redacted] ${prefix}[redacted] ${tail} ${'x'.repeat(3000)}`.slice(0, 3000);
  const packets: string[] = [];
  const evaluator = new WishEvaluator(w.rt.config.wish_loop, async (_endpoint, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + key);
    packets.push(String(init?.body));
    if (packets.length === 1) return new Response('private provider body', {
      status: 401, statusText: `Rejected callback?${failureFlag}&code=${failureCode} Bearer ${key} ${encodeURIComponent(key)}`,
    });
    return evaluatorReply({ action: 'WAKE_WISH', category: 'tradeoff', reason: rawReason });
  }, () => key, w.rt.home);
  app.wish.loop.evaluator.evaluate = evaluator.evaluate.bind(evaluator);
  process.env.WISH_WAKE_WEBHOOK_SECRET = webhookSecret;
  try {
    const base = 'http://127.0.0.1:' + await app.listen(0);
    const api = async <T>(route: string, payload?: object): Promise<T> => {
      const response = await fetch(base + route, { headers: { 'X-Observatory-Token': 'fixture-token', 'Content-Type': 'application/json' },
        ...(payload && { method: 'POST', body: JSON.stringify(payload) }) });
      assert.equal(response.status, 200, route);
      return await response.json() as T;
    };
    const call = <T>(name: string, args: object = {}) => api<T>('/api/wish/call', { name, arguments: { workspace: w.workspace, ...args } });
    const workbench = () => api<ReturnType<typeof wishWorkbench>>('/api/wish/workbench');
    const stored = () => (Object.values(JSON.parse(fs.readFileSync(app.wish.file, 'utf8')).bindings)[0] as { loop: LoopState }).loop;
    const wake = (id: string) => api<{ packet: WakePacket }>(`/api/wish/wakes/${id}`);
    await call('wish_bind');
    const run = await call<{ thread_id: string; turn_id: string }>('wish_send', contract);
    emitFriction(controller, run, 'Provider failure');
    const failure = await until(workbench, value => value.bindings[0].loop.sentinel.status === 'sentinel_error', 'provider failure reported');
    const failureOverview = await api<Overview>('/api/overview');
    const failureReason = 'HTTP 401 Rejected callback?[redacted] Bearer [redacted] [redacted]';
    assert.equal(failure.bindings[0].loop.sentinel.last_reason, failureReason);
    assert.equal(failureOverview.system!.loop.sentinel.last_reason, failureReason);
    assert.equal((await call<{ loop: { sentinel: SentinelState } }>('wish_status', { refresh: false })).loop.sentinel.last_reason, failureReason);
    assert.equal(stored().sentinel?.last_reason, failureReason);
    const failureWake = await until(() => stored().wakes?.find(item => item.packet.type === 'loop_error'), Boolean, 'provider failure wake saved');
    assert.equal(failureWake!.packet.detail, 'sentinel_error:http_401');

    emitFriction(controller, run, 'First human decision');
    const intervention = await until(() => stored().wakes?.find(item => item.packet.type === 'WAKE_WISH'), Boolean, 'first Sentinel wake saved');
    assert.equal((await wake(intervention!.packet.event_id)).packet.ds_assessment?.reason, Buffer.from(reason).subarray(0, 600).toString('utf8'));
    emitFriction(controller, run, 'Second human decision');
    const opened = await until(workbench, value => !!value.bindings[0].loop.circuit_detail, 'wake limit triggered');
    const detail = opened.bindings[0].loop.circuit_detail!;
    const overview = await api<Overview>('/api/overview');
    const record = await wake(detail.wake_event_id!);
    assert.ok(reason.indexOf(tail) > 600);
    assert.equal(detail.code, 'wake_limit');
    assert.equal(detail.reason, reason);
    assert.equal(detail.counters?.wake_count, 1);
    assert.equal(overview.system!.loop.bindings[0].circuitDetail?.reason, reason);
    assert.equal(opened.attention.find(item => item.type === 'circuit_open')?.detail, reason);
    assert.equal(stored().circuit_detail?.reason, reason);
    assert.equal(record.packet.ds_assessment?.reason, reason);
    assert.ok(record.packet.report?.includes(tail));
    assert.equal(packets.length, 3);
    assert.ok(packets.every(packet => !packet.includes(tail)));
    const exposed = JSON.stringify([failure, failureOverview, failureWake, opened, overview, stored(), record]);
    for (const secret of [key, encodeURIComponent(key), webhookSecret, failureFlag, failureCode, reasonFlag, reasonState, 'private provider body']) {
      assert.ok(!exposed.includes(secret));
    }
  } finally {
    if (priorWebhookSecret === undefined) delete process.env.WISH_WAKE_WEBHOOK_SECRET;
    else process.env.WISH_WAKE_WEBHOOK_SECRET = priorWebhookSecret;
    await app.close();
    rmrf(w.root);
  }
});

test('an actual audit circuit preserves long redacted reasons in Workbench, Overview and wake records', async () => {
  const w = buildWorld({ loop_enabled: true, wish_loop: { ds_base_url: 'http://invalid-provider.test',
    ds_reason_max_bytes: 600, max_rework: 0, wake: { mode: 'notify_only' } } });
  const workspace = path.join(w.root, 'project');
  fs.mkdirSync(workspace);
  gitIn(workspace, 'init', '-q');
  fs.writeFileSync(path.join(workspace, 'repair.ts'), 'export const first = false;\nexport const second = false;\n');
  gitIn(workspace, 'add', 'repair.ts');
  gitIn(workspace, 'commit', '-qm', 'baseline');
  const controller = new LoopNative(w.rt);
  const auditor = new LoopNative(w.rt, true);
  controller.projectRoot = workspace;
  const app = createApp(w.rt, { token: 'fixture-token', passive: true, noProcesses: true, wishClients: { controller, auditor } });
  try {
    const base = 'http://127.0.0.1:' + await app.listen(0);
    const api = async <T>(route: string, payload?: object): Promise<T> => {
      const response = await fetch(base + route, { headers: { 'X-Observatory-Token': 'fixture-token', 'Content-Type': 'application/json' },
        ...(payload && { method: 'POST', body: JSON.stringify(payload) }) });
      assert.equal(response.status, 200, route);
      return await response.json() as T;
    };
    const call = <T>(name: string, args: object = {}) => api<T>('/api/wish/call', { name, arguments: { workspace, ...args } });
    await call('wish_bind');
    const run = await call<{ thread_id: string; turn_id: string }>('wish_send', contract);
    controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: 'diff --git a/repair.ts b/repair.ts\n+changed' });
    finish(controller, run);
    const review = await until(() => call<{ status: string; thread_id: string; turn_id: string }>('wish_status', { audit: true, refresh: false })
      .catch(() => null), status => status?.status === 'running', 'independent audit starts');
    const secret = 'fixture-relative-callback-code';
    const first = 'The first mode needs a local correction. '.repeat(10).trim();
    const tail = 'Retain this final finding.';
    const second = 'The second mode needs a local correction. '.repeat(8) + '/callback?code=' + secret + ' ' + tail;
    auditor.complete(review!.thread_id, review!.turn_id, 'FAIL repair.ts:1 and repair.ts:2\nREWORK_FINDINGS ' +
      JSON.stringify({ kind: 'code', spec_conflict: false, in_scope: true,
        findings: [{ file: 'repair.ts', line: 1, issue: first }, { file: 'repair.ts', line: 2, issue: second }] }));
    const workbench = await until(() => api<ReturnType<typeof wishWorkbench>>('/api/wish/workbench'),
      value => !!value.bindings[0].loop.circuit_detail, 'Workbench circuit is projected');
    const detail = workbench.bindings[0].loop.circuit_detail!;
    const overview = await api<Overview>('/api/overview');
    const stored = (Object.values(JSON.parse(fs.readFileSync(app.wish.file, 'utf8')).bindings)[0] as { loop: LoopState }).loop;
    const wake = await api<{ packet: WakePacket }>(`/api/wish/wakes/${detail.wake_event_id}`);
    const reason = `repair.ts:1 ${first} | repair.ts:2 ${second.replace('code=' + secret, '[redacted]')}`;
    assert.ok(reason.indexOf(tail) > 600);
    assert.equal(detail.code, 'rework_limit');
    assert.equal(detail.reason, reason);
    assert.equal(overview.system!.loop.bindings[0].circuitDetail?.reason, reason);
    const attention = workbench.attention.find(item => item.type === 'circuit_open');
    assert.equal(attention?.detail, reason);
    assert.equal(attention?.eventId, detail.wake_event_id);
    assert.equal(stored.circuit_detail?.reason, reason);
    assert.equal(wake.packet.ds_assessment?.reason, reason);
    assert.ok(wake.packet.report?.includes(tail));
    assert.ok(!JSON.stringify([stored.circuit_detail, stored.wakes, workbench.attention, wake]).includes(secret));
  } finally { await app.close(); rmrf(w.root); }
});

test('last-dispatcher failure persists attempts and replays notification to Electron until acknowledged', async () => {
  const w = buildWorld({ loop_enabled: true, wish_loop: { wake: { mode: 'last_dispatcher',
    targets: { dsh: { mode: 'webhook', url: 'http://192.0.2.1/wish' } }, fallback_order: ['dsh'] } } });
  const routes: string[] = [];
  const open = () => createApp(w.rt, { token: 'fixture-token', passive: true, noProcesses: true,
    relayDriver: kind => ({
      async send() {
        routes.push(kind);
        return { status: 'failed', http_status: 503, reason: 'key_delivery_unknown', blocking_event_id: 'older-event' };
      },
      async unlock(request) { assert.equal(request.blocking_event_id, 'older-event'); routes.push('unlock'); return { cleared: true }; },
    }),
  });
  let x = open();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let quitElectron: (() => void) | undefined;
  try {
    const port = await x.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'X-Observatory-Token': 'fixture-token' };
    const notification = await fetch(`${base}/api/wish/notifications`, { headers });
    reader = notification.body!.getReader();
    assert.match(Buffer.from((await reader.read()).value!).toString(), /connected/);
    const runId = x.runs.beginNative(w.workspace, 'controller-thread', 'authorized milestone', 'controller');
    x.runs.nativeEvent(runId, { kind: 'init' }, { status: 'running' });
    const state = {};
    const bindingKey = 'known-binding';
    const frame = { bindingKey, wishSessionKey: wishSessionKey(w.workspace, 'main'), workspace: w.workspace, session: 'main',
      threadId: 'controller-thread', turnId: 'turn', runId, contract, state };
    x.wish.bindings[bindingKey] = { workspace: frame.workspace, session: frame.session, threadId: frame.threadId, turnId: frame.turnId,
      runId, contract, loop: state, audits: [], receipts: [], last_dispatcher: { client_kind: 'antigravity', dispatched_at: new Date().toISOString() } };
    x.wish.loop.evaluator.evaluate = async () => assessment('WAKE_WISH');
    for (let i = 0; i < 2; i++) x.wish.loop.ingest(frame, { method: 'error', params: { error: { message: 'needs intervention' } } });
    const notice = await Promise.race([reader.read(), pause(2500).then(() => assert.fail('Electron subscription had no notice'))]);
    const noticeJson = /data: (.+)/.exec(Buffer.from(notice.value!).toString())?.[1];
    assert.ok(noticeJson);
    const { event_id, type, desktop_ack_required } = JSON.parse(noticeJson);
    assert.equal(type, 'WAKE_WISH');
    assert.equal(desktop_ack_required, true);
    const record = await (await fetch(`${base}/api/wish/wakes/${event_id}`, { headers })).json() as ReturnType<WishBridge['wakeRecord']>;
    assert.equal(record?.packet.wake_count, 1);
    assert.ok(record?.packet.memento_draft);
    assert.equal(record?.delivery?.mode, 'relay');
    assert.equal(record?.delivery?.result, 'failed');
    assert.equal(record?.delivery?.relay_status, 'failed');
    assert.deepEqual(routes, ['antigravity', 'unlock', 'antigravity']);
    const view = await (await fetch(base + '/api/wish/workbench', { headers })).json() as { attention: any[] };
    assert.ok(view.attention.some(a => a.type === 'relay_failed' && a.eventId === event_id && a.reason === 'key_delivery_unknown'));
    assert.deepEqual(record?.delivery?.attempts?.map(({ mode, reason }) => [mode, reason]), [
      ['webhook', 'key_delivery_unknown'], ['notify_only', 'key_delivery_unknown'],
    ]);
    const saved = JSON.parse(fs.readFileSync(x.wish.file, 'utf8')).bindings[bindingKey].loop;
    assert.equal(saved.wakes.length, 1);
    assert.deepEqual(saved.wakes[0], record);
    await reader.cancel();
    reader = undefined;
    await x.close();

    x = open();
    const reopenedPort = await x.listen(0);
    let shows = 0;
    let ackAttempts = 0;
    const fakeApp = { isQuitting: false, whenReady: () => ({ then: () => {} }), on: (name: string, handler: () => void) => {
      if (name === 'before-quit') quitElectron = handler;
    } };
    const electron = { app: fakeApp, Notification: class {
      static isSupported() { return true; }
      once() {}
      show() { shows++; }
    } };
    const main = new URL('../../electron/main.cjs', import.meta.url);
    const require = createRequire(main);
    const source = fs.readFileSync(main, 'utf8');
    const adapter = runInNewContext(source + '\n({ start: watchWishNotifications, disconnect: () => notificationRequest.destroy() })', {
      require: (name: string) => name === 'electron' ? electron : require(name),
      process: { env: { OBSERVATORY_HOME: w.appHome, OBSERVATORY_PORT: String(reopenedPort) } }, URL, AbortSignal, setTimeout, clearTimeout,
      fetch: async (...args: Parameters<typeof fetch>) => {
        assert.ok(shows > 0, 'Electron must invoke show before acknowledging');
        if (++ackAttempts === 1) return new Response(null, { status: 503 });
        return fetch(...args);
      },
    }) as { start(): void; disconnect(): void };
    adapter.start();
    await until(() => ackAttempts, (count) => count === 1, 'offline wake replay reached Electron');
    assert.equal(x.wish.wakeRecord(event_id)?.desktop_ack_at, undefined);
    adapter.disconnect();
    let ack;
    for (let i = 0; i < 7 && !ack; i++) {
      await pause(500);
      ack = x.wish.wakeRecord(event_id)?.desktop_ack_at;
    }
    assert.ok(ack, 'reconnected Electron acknowledges the persisted event');
    assert.equal(shows, 1);
    assert.equal(ackAttempts, 2);
    assert.deepEqual(x.wish.pendingDesktopNotices(), []);
    const persisted = JSON.parse(fs.readFileSync(x.wish.file, 'utf8')).bindings[bindingKey].loop;
    assert.equal(persisted.wakes[0].desktop_ack_at, ack);
    assert.equal((await fetch(`http://127.0.0.1:${reopenedPort}/api/wish/notifications/ack`, { method: 'POST', body: JSON.stringify({ event_id }) })).status, 401);
  } finally { quitElectron?.(); await reader?.cancel(); await x.close(); rmrf(w.root); }
});

test('rules and docs share the short contract; isolated rules-only preserves adjacent bytes and is idempotent on disk', () => {
  assert.ok(wishRules.trimEnd().split('\n').length <= 14);
  assert.match(wishRules, /Autonomy & Stop Conditions（含用户在既定范围内采用可逆假设的授权）与 Evidence Required/);
  assert.match(wishRules, /Memento.*已试策略.*踩坑.*基线指针.*session_mode=new/);
  assert.match(wishRules, /视觉锚点.*截图/);
  assert.match(wishRules, /3–5.*最多两个选项.*一个里程碑/);
  assert.match(wishRules, /审美、布局、交互与架构品味.*当前许愿层.*视觉锚点.*布局和交互约束与验收/);
  assert.match(wishRules, /对外文案、文档正文与 UI 文字按 Gemini → Claude → GPT\/Codex.*不可用或失败.*逐次如实记录原因.*禁止静默越级/);
  assert.match(wishRules, /定稿文本随 goal 或 context_pointers.*原样集成.*禁止改写或即兴补写/);
  assert.match(wishRules, /工程、算法与详规前端交 Codex Controller.*代码审查用独立只读 wish_audit.*原生浏览器按真实交互路径走查并留截图/);
  assert.equal(wishTools.length, 8);
  assert.ok(wishTools.some((tool) => tool.name === 'wish_release'));
  const doc = new URL('../../docs/wish-workflow.md', import.meta.url);
  const workflow = fs.readFileSync(doc, 'utf8').replaceAll('\r\n', '\n');
  assert.ok(workflow.includes(`<!-- thaliris-wish:begin -->\n${wishRules}<!-- thaliris-wish:end -->`));
  assert.ok(wishRules.split('\n').includes("wish_send 任务包统一采用 6 段纯工程结构（Goal / Scope & Non-Goals / Context Pointers 精确到 file:line / 可机检 Acceptance Criteria / 原生工程 Evidence Required / Autonomy & Stop Conditions），不写自然语言小作文，不夹带许愿层内部术语；goal 承载 Goal 与 Scope & Non-Goals（含红线），context_pointers 精确到 file:line，acceptance 列出可机检验收条件与命令，autonomy 承载 Autonomy & Stop Conditions（含用户在既定范围内采用可逆假设的授权）与 Evidence Required。"));
  assert.ok(workflow.split('\n').includes("2. `wish_send` 提交 `goal`、`context_pointers`、`acceptance`、`autonomy`，任务包统一采用 6 段纯工程结构（Goal / Scope & Non-Goals / Context Pointers 精确到 `file:line` / 可机检 Acceptance Criteria / 原生工程 Evidence Required / Autonomy & Stop Conditions），不夹带许愿层内部术语。运行中的纠偏用原生 `turn/steer`。每次由人或许愿层发起新的非自动 `wish_send` 里程碑时自动重置当前绑定的 `wake_count` 预算；在 `last_dispatcher` / `relay` 闭环模式下，独立只读 `wish_audit` 返回 `PASS` 同样自动路由唤醒最后派单方以推进下一里程碑。成功派单后立即答复用户，或只短暂确认一次 `wish_status` 后答复；同一用户回合禁止循环查看状态或用 `wait_ms` 盯盘。Controller 在后台自主推进，用户下次询问或收到闭环唤醒后再收取进展和证据。"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-rules-'));
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home, OBSERVATORY_HOME: path.join(home, 'observatory') };
    const prefix = '\uFEFF# User instructions  \r\n';
    const suffix = '\r\n Adjacent bytes　\r\n';
    const existing = [path.join(home, '.claude', 'CLAUDE.md'), path.join(home, '.gemini', 'config', 'GEMINI.md')];
    const canonicalGemini = path.join(home, '.gemini', 'GEMINI.md');
    for (const file of existing) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, prefix + '<!-- thaliris-wish:begin -->\r\nlegacy\r\n<!-- thaliris-wish:end -->' + suffix);
    }
    const run = () => execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/setup-wish.mjs', import.meta.url)), '--rules-only'], { env, encoding: 'utf8', windowsHide: true });
    assert.match(run(), /Merged/);
    const snapshot = () => fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => [path.join(entry.parentPath, entry.name), fs.readFileSync(path.join(entry.parentPath, entry.name), 'base64')]);
    const first = snapshot();
    for (const file of existing) {
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.startsWith(prefix) && text.endsWith(suffix));
    }
    assert.equal(fs.readFileSync(canonicalGemini, 'utf8'), `<!-- thaliris-wish:begin -->\n${wishRules}<!-- thaliris-wish:end -->\n`);
    assert.doesNotMatch(run(), /Merged/);
    assert.deepEqual(snapshot(), first);
  } finally { rmrf(home); }
});

test('milestone cadence, cross-turn file hotspots and event replay survive legacy binding load and restart', async () => {
  const x = world(undefined, true);
  try {
    x.w.rt.config.wish_loop!.cadence_steps = 2;
    x.w.rt.config.wish_loop!.checkpoint_kinds = [];
    await x.bindExisting();
    const store = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const b: any = Object.values(store.bindings)[0];
    b.loop = { failed_steers: 1, old_unknown_field: { untouched: true } };
    fs.writeFileSync(x.bridge.file, JSON.stringify({ ...store, future_property: 'keep' }));
    x.restart();
    for (let turn = 1; turn <= 3; turn++) {
      if (turn === 3) x.w.rt.config.wish_loop!.checkpoint_kinds = ['milestone'];
      const run = await x.bridge.call('wish_send', { ...x.a, ...contract, context_pointers: [`src/one.ts:${turn}`] });
      const emit = (method: string, params: object) => x.controller.event(run.thread_id, run.turn_id, method, params);
      const diff = 'diff --git a/src/one.ts b/src/one.ts\n@@ clean change ' + turn;
      emit('turn/diff/updated', { diff });
      emit('turn/diff/updated', { diff });
      const tool = { item: { type: 'commandExecution', id: 'test-' + turn, command: 'npm test', status: 'completed', exitCode: 0 } };
      emit('item/completed', tool);
      emit('item/completed', tool);
      if (turn === 2) {
        x.restart();
        await x.bridge.call('wish_status', { ...x.a, refresh: true });
        emit('item/completed', tool);
      }
      assert.equal(x.bridge.relayBinding(x.a).loop?.trajectory_rollup?.steps, 2);
      if (turn === 3) {
        x.output.next = async () => ({ assessment: { action: 'WAKE_WISH', category: 'ineffective_correction',
          reason: 'src/one.ts changed across three turns.' } });
        await until(() => x.delivered.find(({ packet }) => packet.ds_assessment?.reason.includes('changed across')), Boolean, 'file hotspot wakes after cadence');
      } else {
        assert.equal(x.inputs.filter((input) => !input.terminal).length, 0);
      }
      x.controller.complete(run.thread_id, run.turn_id, 'What remains in scope?');
    }
    const cadence = x.inputs.filter((input) => !input.terminal);
    assert.equal(cadence.length, 1);
    assert.deepEqual(cadence[0].trajectory_rollup?.file_hotspots, [{ file: 'src/one.ts', count: 3, turns: 3 }]);
    assert.deepEqual(cadence[0].trajectory_rollup?.repeated_work, []);
    assert.equal(cadence[0].trajectory_rollup?.acceptance.state, 'verification_passed');
    const updated = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    assert.equal(updated.future_property, 'keep');
    assert.deepEqual(Object.values(updated.bindings).map((entry: any) => [entry.loop.failed_steers, entry.loop.old_unknown_field]), [[undefined, { untouched: true }]]);
  } finally { x.cleanup(); }
});

test('native command exits update only unique criteria and preserve duplicate identity across DS, wake and restart', async () => {
  const x = world(undefined, true);
  try {
    const original = { ...contract, acceptance: ['npm test', 'Publish the sample', 'npm run check', 'npm run check'] };
    await x.bindExisting();
    const readBinding = () => Object.values(JSON.parse(fs.readFileSync(x.bridge.file, 'utf8')).bindings)[0] as any;
    const legacy = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const entry: any = Object.values(legacy.bindings)[0];
    entry.contract = original;
    entry.loop = { trajectory_rollup: { acceptance: { state: 'verification_passed', evidence: 'Existing test' } } };
    fs.writeFileSync(x.bridge.file, JSON.stringify(legacy));
    x.restart();
    const run = await x.bridge.call('wish_send', { ...x.a, ...original });
    const ledger = readBinding().loop.trajectory_rollup.acceptance_ledger;
    assert.deepEqual(ledger.items.map(({ state }: { state: string }) => state), Array(4).fill('unknown'));
    assert.equal(readBinding().loop.trajectory_rollup.acceptance.evidence, 'Existing test');
    const command = (id: string, text: string, exitCode: number | null) => x.controller.event(run.thread_id, run.turn_id, 'item/completed', {
      item: { type: 'commandExecution', id, command: text, status: 'completed', exitCode },
    });
    const states = () => readBinding().loop.trajectory_rollup.acceptance_ledger.items.map(({ state }: { state: string }) => state);
    command('missing-exit-code', 'npm test', null);
    command('ambiguous-failure', 'npm run check', 1);
    assert.deepEqual(states(), Array(4).fill('unknown'));
    command('failed', 'npm test', 1);
    assert.deepEqual(states(), ['failed', 'unknown', 'unknown', 'unknown']);
    command('green', 'npm test', 0);
    assert.deepEqual(states(), ['in_progress', 'unknown', 'unknown', 'unknown']);
    x.output.next = async () => ({ assessment: { action: 'WAKE_WISH', reason: 'Compare remaining criteria', category: 'new_session',
      session_mode: 'new', memento: { attempted: [], pitfalls: [], baseline_pointers: [] } } });
    emitFriction(x.controller, run, 'first round');
    const wake = await until(() => x.delivered[0], Boolean, 'acceptance comparison wake');
    const input = x.inputs[0];
    const rollup = input.trajectory_rollup!.acceptance;
    assert.deepEqual(rollup.items.map(({ state }) => state), ['in_progress', 'unknown', 'unknown', 'unknown']);
    assert.equal(rollup.state, 'verification_passed');
    assert.deepEqual(rollup.evidence_pointers, [`/api/runs/${run.evidence.run_id}/events`]);
    assert.deepEqual(rollup.items.map(({ evidence }) => evidence), [0, undefined, undefined, undefined]);
    assert.deepEqual(wake.packet.trajectory_rollup, input.trajectory_rollup);
    assert.ok(wake.packet.memento_draft?.current_baseline.includes('#/trajectory_rollup/acceptance'));
    const packed = JSON.parse(inlineAndSpill(input));
    assert.deepEqual(packed.acceptance, original.acceptance);
    assert.deepEqual(packed.trajectory_rollup.acceptance, rollup);
    assert.ok(!JSON.stringify(packed.trajectory_rollup).includes(original.acceptance[2]));

    x.restart();
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    x.controller.complete(run.thread_id, run.turn_id, 'Work continues.');
    const amended = { ...original, acceptance: ['npm run check', 'Check the new sample', 'npm test', 'npm run check', 'Publish the sample'] };
    const next = await x.bridge.call('wish_send', { ...x.a, ...amended });
    x.output.next = async () => assessment('CONTINUE_SILENT');
    emitFriction(x.controller, next, 'next round');
    const replacement = (await until(() => x.inputs.find((input) => input.contract.acceptance[0] === 'npm run check'), Boolean, 'reordered acceptance comparison'))!.trajectory_rollup!.acceptance;
    assert.notEqual(replacement.contract_sha256, rollup.contract_sha256);
    assert.deepEqual(replacement.items.filter((_, index) => index !== 1), [rollup.items[2], rollup.items[0], rollup.items[3], rollup.items[1]]);
    assert.equal(replacement.items[1].state, 'unknown');
    assert.notEqual(replacement.items[1].id, replacement.items[0].id);
    assert.notEqual(replacement.items[0].id, replacement.items[3].id);
    assert.deepEqual(replacement.evidence_pointers, rollup.evidence_pointers);
  } finally { x.cleanup(); }
});

test('literal Controller reporting markers cannot update the acceptance ledger, progress or milestone', async () => {
  const x = world(sentinelFault('keyless'), true);
  try {
    await x.bind();
    const scoped = { ...contract, acceptance: ['npm test', 'Check the published sample'] };
    const run = await x.bridge.call('wish_send', { ...x.a, ...scoped });
    const commentary = acceptanceMarker(scoped, 0, 'reported');
    x.controller.event(run.thread_id, run.turn_id, 'item/completed', {
      item: { type: 'agentMessage', phase: 'commentary', id: 'claim', text: commentary },
    });
    const reply = acceptanceMarker(scoped, 1, 'in_progress') + '\nWISH_MILESTONE_COMPLETE ' + JSON.stringify({
      summary: 'Uncorroborated delivery', evidence: ['unverified.log'], critical: true, next_milestone: true,
    });
    finish(x.controller, run, reply);
    const result = await until(() => x.delivered[0], Boolean, 'completed turn wakes without native changes');
    const rollup = Object.values(x.bridge.bindings)[0].loop!.trajectory_rollup!;
    assert.equal(rollup.milestone, undefined);
    assert.deepEqual(rollup.progress, ['Controller turn completed.']);
    assert.equal(x.inputs[0].checkpoint, 'outcome: Controller turn completed.');
    assert.deepEqual(x.inputs[0].messages.slice(-2), [commentary, reply]);
    const acceptance = result.packet.trajectory_rollup!.acceptance;
    assert.equal(acceptance.state, 'in_progress');
    assert.deepEqual(acceptance.items.map(({ state }) => state), ['unknown', 'unknown']);
    assert.deepEqual(acceptance.evidence_pointers, []);
    assert.ok(!result.packet.context_pointers.includes('unverified.log'));
    assert.equal(x.auditor.calls.length, 0);
  } finally { x.cleanup(); }
});

test('legacy milestone_reported state remains readable and is omitted from new evaluator and wake views', async () => {
  const x = world(sentinelFault('keyless'));
  try {
    await x.bindExisting();
    const persisted = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const entry: any = Object.values(persisted.bindings)[0];
    const acceptance = { state: 'milestone_reported', evidence: 'historic Controller reply' };
    entry.contract = contract;
    entry.loop = { trajectory_rollup: { acceptance } };
    fs.writeFileSync(x.bridge.file, JSON.stringify(persisted));
    x.restart();
    const run = await x.send();
    finish(x.controller, run, 'Finished the assigned work.');
    const result = await until(() => x.delivered[0], Boolean, 'terminal wake');
    assert.deepEqual(Object.values(x.bridge.bindings)[0].loop!.trajectory_rollup!.acceptance, acceptance);
    for (const packet of [x.inputs[0], result.packet]) {
      assert.equal(packet.trajectory_rollup!.acceptance.state, 'in_progress');
      assert.equal(packet.trajectory_rollup!.acceptance.evidence, undefined);
    }
  } finally { x.cleanup(); }
});

test('one cross-module scope survives a same-turn explicit correction and changing diff', async () => {
  const x = world();
  try {
    await x.bind();
    const run = await x.send();
    const diff = 'diff --git a/src/one.ts b/src/one.ts\n@@ current one\ndiff --git a/test/two.ts b/test/two.ts\n@@ current two';
    x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff });
    const corrected = await x.send('Review updated contract');
    assert.equal(corrected.turn_id, run.turn_id);
    x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: diff + ' more work' });
    await until(() => x.inputs[0], Boolean, 'queued scope follows explicit update');
    assert.match(x.inputs[0].checkpoint, /Cross-module/);
    assert.equal(x.inputs[0].contract.goal, 'Review updated contract');
    x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: diff + ' third edit' });
    await pause(1050);
    assert.equal(x.inputs.length, 1);
  } finally { x.cleanup(); }
});

test('paired compaction events count once and distinct turns produce a structured Memento', async () => {
  const x = world(sentinelFault('keyless'), true);
  try {
    await x.bind();
    const first = await x.send();
    x.controller.emit('notification', { method: 'thread/compacted', params: { threadId: first.thread_id } });
    x.controller.event(first.thread_id, first.turn_id, 'item/completed', { item: { type: 'contextCompaction', id: 'one' } });
    x.controller.event(first.thread_id, first.turn_id, 'item/completed', { item: { type: 'commandExecution', id: 'step', command: 'Get-Item', exitCode: 0 } });
    x.controller.emit('notification', { method: 'thread/compacted', params: { threadId: first.thread_id } });
    await until(() => x.delivered[0], Boolean, 'first compaction reports promptly');
    assert.equal(x.delivered[0].packet.type, 'loop_error');
    assert.equal((await x.status()).loop.circuit_open, null);
    x.output.next = async () => assessment('AUDIT');
    x.controller.complete(first.thread_id, first.turn_id, 'The milestone is ready for review.');
    const review = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'independent compaction review');
    x.auditor.complete(review.thread_id, review.turn_id, localFailure);
    const second = await until(x.status, (s) => s?.status === 'running' && s.turn_id !== first.turn_id, 'automatic rework retains compaction evidence');
    x.controller.event(second.thread_id, second.turn_id, 'item/completed', { item: { type: 'contextCompaction', id: 'two' } });
    const notice = await until(() => x.delivered.find(({ packet }) => packet.type === 'circuit_open')!, Boolean, 'second compaction produces Memento');
    assert.equal(notice.packet.type, 'circuit_open');
    assert.match(notice.packet.memento_draft!.common_cause, /multiple turns/);
    assert.ok(notice.packet.memento_draft!.current_baseline.some((pointer) => pointer.startsWith('git:')));
    const detail = (await x.status()).loop.circuit_detail;
    assert.equal(detail.reason, '2 native context compactions observed across 2 turns.');
    assert.equal(detail.wake_event_id, notice.packet.event_id);
    assert.equal(detail.counters.compaction_turns, 2);
    assert.equal(detail.limits.compactions, 2);
  } finally { x.cleanup(); }
});

test('workspace audit gate spans another binding dispatch preflight and silences work through collection', async () => {
  const x = world(assessment('AUDIT'), true);
  let allowResume = () => {};
  try {
    const other = { ...x.a, session: 'other' };
    await x.bindExisting();
    await x.bindExisting(other);
    await x.bridge.call('wish_release', other);
    let entered = false;
    x.controller.resumeGate = () => new Promise<void>((resolve) => { entered = true; allowResume = resolve; });
    const sending = x.bridge.call('wish_send', { ...other, ...contract });
    await until(() => entered, Boolean, 'cross-binding preflight is pending');
    await assert.rejects(x.bridge.call('wish_audit', { ...x.a, ...contract }), /Controller dispatch is still active/);
    allowResume();
    const started = await sending;
    x.controller.resumeGate = undefined;
    const review = await x.bridge.call('wish_audit', { ...x.a, ...contract });
    const prepared = await x.bridge.call('wish_bind', { ...other, session_mode: 'new' });
    assert.equal(prepared.pending_session.status, 'awaiting_first_send');
    emitFriction(x.controller, started, 'event while workspace audit is active');
    await assert.rejects(x.bridge.call('wish_send', { ...other, ...contract, goal: 'New dispatch during review' }), /workspace audit is still active/);
    assert.ok((await x.bridge.call('wish_interrupt', other)).interrupt_requested);
    x.controller.complete(started.thread_id, started.turn_id);
    x.auditor.complete(review.thread_id, review.turn_id, 'PASS');
    await until(() => x.status(true), (s) => s.audit_verdict === 'PASS', 'workspace audit collected');
    // The other binding also owns a real terminal. Its deferred AUDIT now runs
    // as soon as the explicit workspace review is collected.
    const otherAudit = () => x.bridge.call('wish_status', { ...other, audit: true, refresh: false });
    const deferred = await until(() => otherAudit().catch(() => null), (s) => s?.status === 'running', 'deferred terminal audit');
    x.auditor.complete(deferred.thread_id, deferred.turn_id, 'PASS');
    await until(otherAudit, (s) => s.audit_verdict === 'PASS', 'deferred audit collected');
    assert.ok(x.inputs.length > 0 && x.inputs.every((input) => input.terminal));
    const later = await x.bridge.call('wish_send', { ...other, ...contract, goal: 'New dispatch after review' });
    assert.equal(later.status, 'running');
  } finally { allowResume(); x.cleanup(); }
});

test('automatic cold audit waits for other owned work ending in a decision request', async () => {
  const x = world(assessment('AUDIT'), true);
  try {
    const other = { ...x.a, session: 'other' };
    await x.bind();
    await x.bridge.call('wish_bind', other);
    const a = await x.send();
    const b = await x.bridge.call('wish_send', { ...other, ...contract });
    finish(x.controller, a);
    await until(() => x.inputs[0], Boolean, 'completion observed');
    assert.equal(x.auditor.calls.length, 0);
    emitFriction(x.controller, b, 'audit suggestion during unrelated work');
    finish(x.controller, b, 'Milestone completed. I need your confirmation before proceeding.');
    const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'deferred audit starts when other writer exits');
    assert.equal(audit.controller_thread_id, a.thread_id);
    assert.equal(x.auditor.calls.filter((entry) => entry.method === 'turn/start').length, 1);
    await until(() => x.inputs.find(input => input.terminal && input.messages.at(-1)?.includes('need your confirmation')),
      Boolean, 'other Controller terminal decision request reached its evaluator');
  } finally { x.cleanup(); }
});

test('legacy internal review markers never replace independent audit, even when the old setting is enabled', async () => {
  for (const variant of ['routine', 'stale', 'unattributed', 'writable', 'wrong-role', 'critical', 'cross-module', 'sentinel-error']) {
    const x = world(variant === 'sentinel-error' ? sentinelFault('http_5xx') : assessment('AUDIT'), true);
    try {
      x.w.rt.config.wish_loop!.skip_cold_audit_on_internal_review = true;
      await x.bind();
      const scoped = { ...contract, goal: variant === 'critical' ? 'Critical permissions migration' : contract.goal };
      const run = await x.bridge.call('wish_send', { ...x.a, ...scoped });
      if (variant === 'sentinel-error') {
        Object.values(x.bridge.bindings)[0].loop!.circuit_open = 'rework_limit';
        fs.appendFileSync(path.join(x.a.workspace, 'repair.ts'), '// changed during the turn\n');
      }
      if (variant === 'cross-module') {
        x.w.rt.config.wish_loop!.cross_module_files = 5;
        x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: 'diff --git a/a/x b/a/x\ndiff --git a/b/y b/b/y' });
      }
      const snapshot = await auditSnapshot(x.a.workspace);
      const child = 'independent-child';
      const role = variant === 'wrong-role' ? 'default' : 'thaliris-reviewer';
      x.controller.threads.set(child, {
        id: child, agentRole: role, cwd: x.a.workspace,
        source: { subAgent: { thread_spawn: { parent_thread_id: run.thread_id, agent_role: role, depth: 1 } } },
      });
      x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item: { id: 'spawn', type: 'collabAgentToolCall',
        tool: 'spawnAgent', status: 'completed', senderThreadId: run.thread_id, receiverThreadIds: [child] } });
      x.controller.emit('notification', { method: 'thread/settings/updated', params: { threadId: child, threadSettings: {
        cwd: x.a.workspace, sandboxPolicy: { type: variant === 'writable' ? 'workspaceWrite' : 'readOnly' }, approvalPolicy: 'never',
      } } });
      const report = 'WISH_INTERNAL_REVIEW ' + JSON.stringify({
        ...snapshot, agent_id: child, role: 'thaliris-reviewer', readonly: true, verdict: 'PASS', evidence: 'repair.ts:1',
        contract_sha256: createHash('sha256').update(JSON.stringify([scoped.goal, scoped.acceptance])).digest('hex'),
      });
      const item = variant === 'unattributed' ? { id: 'e', type: 'agentMessage', text: report, phase: 'commentary' } :
        { id: 'e', type: 'collabAgentToolCall', status: 'completed', tool: 'wait', receiverThreadIds: [child],
          agentsStates: { [child]: { status: 'completed', message: report } } };
      x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item });
      if (variant === 'stale') fs.appendFileSync(path.join(x.a.workspace, 'repair.ts'), 'change');
      finish(x.controller, run, variant === 'sentinel-error' ? 'Which option should we implement?' : undefined);
      const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'cold audit remains required: ' + variant);
      assert.notEqual(audit.thread_id, run.thread_id);
      assert.equal(x.auditor.calls.find(({ method }) => method === 'thread/start')?.params.sandbox, 'read-only');
      assert.equal(x.controller.calls.some(({ method, params }) => method === 'thread/read' && params.threadId === child), false);
      assert.equal(x.delivered.length, 0);
      const rollup = Object.values(x.bridge.bindings)[0].loop!.trajectory_rollup!;
      assert.ok(rollup.acceptance_ledger!.items.every(({ state }) => state !== 'verified'));
      if (variant === 'cross-module') assert.doesNotMatch(x.inputs[0].checkpoint, /scope/);
      if (variant === 'sentinel-error') {
        assert.equal(x.inputs[0].diff, 'Native changes observed in this turn.');
        assert.equal((await x.status()).loop.circuit_open, 'rework_limit');
      }
    } finally { x.cleanup(); }
  }
});

test('fresh audit PASS verifies criteria and routes visual or sentinel next-milestone decisions', async () => {
  for (const variant of ['engineering', 'visual', 'next']) {
    const x = world(variant === 'next' ? nextMilestone : assessment('AUDIT'), true);
    try {
      x.w.rt.config.wish_loop!.wake = { mode: 'webhook', url: 'http://127.0.0.1:1/wish', events: ['audit_pass'] };
      await x.bind();
      const scoped = { ...contract, acceptance: [variant === 'visual' ? 'Verify visual acceptance against the screenshot' : 'npm test', 'Check the published sample'] };
      const run = await x.bridge.call('wish_send', { ...x.a, ...scoped });
      if (variant === 'next') x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff: 'diff --git a/repair.ts b/repair.ts' });
      finish(x.controller, run, 'Bounded work complete.');
      const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'independent audit');
      assert.deepEqual(Object.values(x.bridge.bindings)[0].loop!.trajectory_rollup!.milestone, variant === 'next' ? {
        turn: run.turn_id, evidence: [], next_milestone: true,
      } : undefined);
      x.auditor.complete(audit.thread_id, audit.turn_id, 'PASS');
      const result = await until(() => x.delivered[0], Boolean, 'routed PASS');
      assert.equal(result.packet.type, variant === 'engineering' ? 'audit_pass' : 'WAKE_WISH');
      assert.equal(result.packet.wake_count, 0);
      assert.equal(result.force, variant === 'engineering');
      if (variant === 'engineering') assert.equal(result.packet.report, undefined);
      assert.ok(result.packet.context_pointers.some((pointer) => pointer.includes(audit.evidence.run_id)));
      const acceptance = result.packet.trajectory_rollup!.acceptance;
      assert.deepEqual(acceptance.items.map(({ state, evidence }) => [state, evidence]), [['verified', 0], ['verified', 0]]);
      assert.deepEqual(acceptance.evidence_pointers, [`/api/runs/${audit.evidence.run_id}/events`]);
      if (variant === 'engineering') {
        const same = await x.bridge.call('wish_send', { ...x.a, ...scoped });
        x.controller.event(same.thread_id, same.turn_id, 'item/completed', {
          item: { type: 'commandExecution', id: 'green-after-pass', command: 'npm test', status: 'completed', exitCode: 0 },
        });
        const persisted = Object.values(x.bridge.bindings)[0].loop!.trajectory_rollup!.acceptance_ledger!.items[0];
        assert.deepEqual(persisted, { id: acceptance.items[0].id, state: 'verified', evidence: acceptance.evidence_pointers[0] });
        const next = await x.bridge.call('wish_send', { ...x.a, ...scoped, goal: 'A different goal and boundary' });
        emitFriction(x.controller, next, 'different goal');
        const revised = (await until(() => x.inputs[1], Boolean, 'new goal starts unverified')).trajectory_rollup!.acceptance;
        assert.equal(revised.state, 'in_progress');
        assert.deepEqual(revised.items, acceptance.items.map(({ id }) => ({ id, state: 'unknown' })));
        assert.deepEqual(revised.evidence_pointers, []);
      }
    } finally { x.cleanup(); }
  }
});

test('a fresh independent PASS clears an open circuit and records only fresh progress', async () => {
  const x = world(assessment('AUDIT'), true);
  try {
    await x.bind();
    const run = await x.send();
    finish(x.controller, run);
    const audit = await until(() => x.status(true).catch(() => null), (state) => state?.status === 'running', 'independent audit');
    const state = x.bridge.relayBinding(x.a).loop!;
    seedLoopPressure(state, run.turn_id);
    x.auditor.complete(audit.thread_id, audit.turn_id, 'PASS');
    const result = await until(() => x.delivered[0], Boolean, 'fresh audit PASS wakes after clearing prior pressure');
    assert.equal(result.packet.type, 'audit_pass');
    assert.deepEqual(result.packet.trajectory_rollup?.progress, ['Independent audit PASS.']);
    assertPressureCleared(state, ['Independent audit PASS.']);
    assert.deepEqual(state.trajectory_rollup?.acceptance, { state: 'audit_passed', evidence: `/api/runs/${audit.evidence.run_id}/events` });
  } finally { x.cleanup(); }
});

test('fresh independent audit PASS delivers the report and native evidence to the last dispatcher in both closed-loop modes', async () => {
  for (const mode of ['last_dispatcher', 'relay'] as const) {
    const sent: RelayPacket[] = [];
    const x = world(assessment('AUDIT'), true, undefined, { config: { mode }, driver: (kind) => kind === 'claude-code' ? {
      async send(packet) {
        sent.push(packet);
        return { status: 'completed', session_id: 'engineering-dispatcher', result: 'Reviewing verified evidence.', desktop_visibility: 'unknown' };
      },
    } : undefined });
    try {
      await x.bind();
      const run = await x.bridge.call('wish_send', { ...x.a, ...contract },
        { client_kind: 'claude-code', caller_session_id: 'engineering-dispatcher' });
      finish(x.controller, run);
      const audit = await until(() => x.status(true).catch(() => null), (status) => status?.status === 'running', 'independent audit');
      x.auditor.complete(audit.thread_id, audit.turn_id, 'PASS');
      const binding = x.bridge.relayBinding(x.a);
      const wake = await until(() => binding.loop?.wakes?.[0], (record) => record?.delivery?.result === 'delivered', 'audit PASS delivered');
      assert.equal(sent.length, 1);
      const [packet] = sent;
      assert.equal(packet.type, 'audit_pass');
      assert.equal(packet.audit_verdict, 'PASS');
      assert.equal(packet.turn_id, run.turn_id);
      assert.equal(packet.target_session_id, 'engineering-dispatcher');
      assert.deepEqual(packet.wake_target, { client_kind: 'claude-code', session_mode: 'resume' });
      assert.equal(packet.relay.sender, 'system');
      assert.equal(packet.relay.text, packet.report);
      assert.match(packet.relay.text, /Independent audit PASS; ready to verify or advance\./);
      for (const pointer of [`/api/runs/${audit.evidence.run_id}/events`, `/api/runs/${run.evidence.run_id}/events`, ...contract.context_pointers]) {
        assert.ok(packet.context_pointers.includes(pointer));
        assert.ok(packet.relay.text.includes(pointer));
      }
      assert.deepEqual(wake?.packet.last_dispatcher, run.last_dispatcher);
      assert.equal(wake?.packet.wake_count, 0);
    } finally { x.cleanup(); }
  }
});

test('audit_pass relay fallback emits one local notification and requires no reconnect replay', async () => {
  const x = world(assessment('AUDIT'), true, undefined, { config: { mode: 'relay' }, driver: () => ({
    async send() { return { status: 'failed', reason: 'http_429', http_status: 429 }; },
  }) });
  try {
    const notices: Pick<WakePacket, 'event_id' | 'type'>[] = [];
    x.bridge.runs.on('wishNotice', notice => { notices.push(notice); });
    await x.bind();
    const run = await x.bridge.call('wish_send', { ...x.a, ...contract },
      { client_kind: 'claude-code', caller_session_id: 'unavailable-dispatcher' });
    finish(x.controller, run);
    const audit = await until(() => x.status(true).catch(() => null), (status) => status?.status === 'running', 'independent audit');
    x.auditor.complete(audit.thread_id, audit.turn_id, 'PASS');
    await until(() => notices[0], Boolean, 'local audit PASS fallback notification');
    assert.equal(notices.length, 1);
    const [notice] = notices;
    assert.equal(notice.type, 'audit_pass');
    assert.equal(x.bridge.wakeRecord(notice.event_id)?.delivery?.attempts?.at(-1)?.result, 'notified');
    assert.deepEqual(x.bridge.pendingDesktopNotices(), []);
    x.restart();
    assert.equal(x.bridge.wakeRecord(notice.event_id)?.packet.type, 'audit_pass');
    assert.deepEqual(x.bridge.pendingDesktopNotices(), []);
  } finally { x.cleanup(); }
});

for (const verdict of ['PASS', 'FAIL'] as const) {
  test('memory maintenance follows a recorded fresh ' + verdict + ' without delaying the audit outcome', async () => {
    let calls = 0;
    let enter!: () => void;
    let completeRequest!: (response: Response) => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const pending = new Promise<Response>(resolve => { completeRequest = resolve; });
    let baseline: string | null | undefined;
    const x = world(assessment('AUDIT'), true, undefined, undefined, {
      getKey: () => 'fixture-api-key',
      gitDiffStat: async (_, revision) => {
        baseline = revision;
        return 'app.ts | 16 ++++++++++++++++\n 1 file changed, 16 insertions(+)';
      },
      fetcher: async () => { calls++; enter(); return pending; },
    });
    const proposedPath = '.agent-memory/audit-lesson.md';
    try {
      await x.bind();
      const run = await x.send();
      const binding = Object.values(x.bridge.bindings)[0];
      fs.appendFileSync(path.join(x.a.workspace, 'repair.ts'), '// Scope of the approved revision\n');
      finish(x.controller, run, 'Implemented and verified the workspace revision.');
      const audit = await until(() => x.status(true).catch(() => null), status => status?.status === 'running', 'independent audit');
      const notice = verdict === 'PASS' ? once(x.bridge.runs, 'memoryUpdated', { signal: AbortSignal.timeout(15_000) }) : undefined;
      void notice?.catch(() => {});
      x.auditor.complete(audit.thread_id, audit.turn_id, verdict);
      const outcome = await until(() => x.delivered.find(({ packet }) => packet.audit_verdict === verdict), Boolean, 'audit outcome delivery');
      assert.equal(outcome?.packet.audit_verdict, verdict);
      assert.equal(binding.loop?.trajectory_rollup?.acceptance?.state, verdict === 'PASS' ? 'audit_passed' : 'audit_failed');
      assert.equal(fs.existsSync(path.join(x.a.workspace, proposedPath)), false);
      if (verdict === 'FAIL') {
        assert.equal(calls, 0);
        assert.equal(baseline, undefined);
        return;
      }
      await entered;
      assert.equal(calls, 1);
      assert.equal(baseline, binding.loop?.baseline?.snapshot.git_head);
      const content = '# Stable integration lesson\n';
      completeRequest(Response.json({ choices: [{ message: { content: JSON.stringify({
        should_write: true, action: 'create', relative_path: proposedPath, content,
        index_entry: '- [Stable integration lesson](audit-lesson.md)', title: 'Stable integration lesson',
      }) } }] }));
      const [update] = await notice!;
      assert.equal(update.relativePath, proposedPath);
      assert.equal(update.action, 'created');
      assert.equal(fs.readFileSync(path.join(x.a.workspace, proposedPath), 'utf8'), content);
      assert.match(fs.readFileSync(path.join(x.a.workspace, '.agent-memory', 'INDEX.md'), 'utf8'), /audit-lesson\.md/);
    } finally {
      completeRequest(new Response(null, { status: 503 }));
      x.cleanup();
    }
  });
}

test('fresh audit FAIL records file positions without changing ledger items from reporting markers', async () => {
  for (const [kind, spec_conflict, in_scope, file, line] of [
    ['code', true, true, 'repair.ts', 1], ['test', false, false, 'repair.ts', 1], ['code', false, true, '../repair.ts', 1],
    ['code', false, true, 'repair.ts', 99], ['direction', false, true, 'repair.ts', 1],
  ] as const) {
    const x = world(assessment('AUDIT'), true);
    try {
      await x.bind();
      const scoped = { ...contract, acceptance: ['npm test', 'Check the published sample'] };
      const run = await x.bridge.call('wish_send', { ...x.a, ...scoped });
      finish(x.controller, run);
      const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'independent audit');
      x.auditor.complete(audit.thread_id, audit.turn_id, 'FAIL repair.ts:1\nREWORK_FINDINGS ' + JSON.stringify({
        kind, spec_conflict, in_scope, findings: [{ file, line, issue: 'Out of scope or unsupported decision.' }],
      }) + (kind === 'test' ? '\n' + acceptanceMarker(scoped, 1, 'failed') : ''));
      const result = await until(() => x.delivered[0], Boolean, 'FAIL escalates');
      assert.equal(result.packet.type, 'WAKE_WISH');
      assert.equal(result.packet.audit_verdict, 'FAIL');
      const acceptance = result.packet.trajectory_rollup!.acceptance;
      assert.equal(acceptance.state, 'audit_failed');
      assert.deepEqual(acceptance.items.map(({ state }) => state), ['unknown', 'unknown']);
      assert.deepEqual(acceptance.evidence_pointers, []);
      assert.ok(result.packet.memento_draft?.failed_paths.includes('repair.ts:1'));
      assert.equal((await x.status()).loop.rework_count, 0);
      assert.equal(x.controller.calls.filter((entry) => entry.method === 'turn/start').length, 1);
    } finally { x.cleanup(); }
  }
});

test('fresh audit FAIL keeps file positions when audit outcome delivery is disabled', async () => {
  const x = world(assessment('AUDIT'), true);
  try {
    x.w.rt.config.wish_loop!.checkpoint_kinds = [];
    await x.bind();
    const run = await x.send();
    finish(x.controller, run);
    const audit = await until(() => x.status(true).catch(() => null), (s) => s?.status === 'running', 'independent audit');
    x.auditor.complete(audit.thread_id, audit.turn_id, localFailure);
    const rollup = await until(() => Object.values(x.bridge.bindings)[0].loop!.trajectory_rollup!,
      ({ failures }) => !!failures?.length, 'fresh FAIL records failure paths');
    assert.equal(rollup.acceptance?.state, 'audit_failed');
    assert.deepEqual(rollup.failures, ['repair.ts:1']);
    assert.equal(x.delivered.length, 0);
    assert.equal(x.controller.calls.filter(({ method }) => method === 'turn/start').length, 1);
  } finally { x.cleanup(); }
});

test('legacy subdirectory and canonical root compute one wake key while distinct sessions differ', async () => {
  const x = world(assessment('WAKE_WISH'), true);
  try {
    const subdir = path.join(x.a.workspace, 'sub');
    fs.mkdirSync(subdir);
    await x.bind();
    const run = await x.send();
    emitFriction(x.controller, run, 'canonical workspace');
    const first = await until(() => x.delivered[0], Boolean, 'first key');
    const store = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const [originalKey, binding]: [string, any] = Object.entries(store.bindings)[0];
    delete store.bindings[originalKey];
    binding.workspace = subdir;
    delete binding.loop.wakes[0].packet.wish_session_key;
    store.bindings['old-different-binding-id'] = binding;
    fs.writeFileSync(x.bridge.file, JSON.stringify(store));
    x.restart();
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    emitFriction(x.controller, run, 'legacy workspace');
    const second = await until(() => x.delivered[1], Boolean, 'same normalized key');
    assert.equal(x.bridge.wakeRecord(first.packet.event_id)?.packet.wish_session_key, first.packet.wish_session_key);
    assert.equal(second.packet.wish_session_key, first.packet.wish_session_key);
    const other = { ...x.a, session: 'other' };
    await x.bridge.call('wish_bind', other);
    const separate = await x.bridge.call('wish_send', { ...other, ...contract });
    emitFriction(x.controller, separate, 'separate session');
    const third = await until(() => x.delivered[2], Boolean, 'isolated key');
    assert.notEqual(third.packet.wish_session_key, first.packet.wish_session_key);
  } finally { x.cleanup(); }
});

test('hotspots require multiple turns or high repetition in one turn', () => {
  const count = (occurrences: number, turns = 1) => ({ count: occurrences, turns, last_turn: 'current-turn' });
  const packet = trajectoryPacket({
    file_counts: { 'normal.ts': count(4), 'repeated.ts': count(5), 'cross-turn.ts': count(2, 2) },
    work_counts: { 'npm test': count(3), 'npm run check': count(4), 'pytest': count(2, 2) },
  }, contract);
  assert.deepEqual(packet.file_hotspots, [{ file: 'cross-turn.ts', count: 2, turns: 2 }, { file: 'repeated.ts', count: 5, turns: 1 }]);
  assert.deepEqual(packet.repeated_work, [{ work: 'pytest', count: 2, turns: 2 }, { work: 'npm run check', count: 4, turns: 1 }]);
});

test('cumulative diff revisions count files only when their own patch changes', async () => {
  const x = world();
  try {
    x.w.rt.config.wish_loop!.cadence_steps = 3;
    await x.bind();
    const run = await x.send();
    const patch = (name: string, change = 'one') => 'diff --git a/src/' + name + ' b/src/' + name + '\n@@ changes\n+' + change + '\n';
    const emit = (diff: string) => x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff });
    for (const diff of [patch('a.ts'), patch('a.ts') + patch('b.ts'), patch('a.ts'), patch('a.ts') + patch('b.ts') + patch('c.ts')]) emit(diff);
    await until(() => x.inputs[0], Boolean, 'third effective step reaches cadence');
    assert.deepEqual(x.inputs[0].trajectory_rollup?.file_hotspots, []);
    emit(patch('a.ts', 'two') + patch('b.ts') + patch('c.ts'));
    emit(patch('a.ts', 'three') + patch('b.ts') + patch('c.ts'));
    x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item: { id: 'green', type: 'commandExecution', command: 'npm test', exitCode: 0 } });
    assert.equal(x.inputs.length, 1);
    await until(() => x.inputs[1], Boolean, 'sixth effective step reaches cadence');
    assert.deepEqual(x.inputs[1].trajectory_rollup?.file_hotspots, []);
    emit(patch('a.ts', 'four') + patch('b.ts') + patch('c.ts'));
    emit(patch('a.ts', 'five') + patch('b.ts') + patch('c.ts'));
    emitFriction(x.controller, run, 'Retained high-count hotspot');
    await until(() => x.inputs[2], Boolean, 'fifth file revision reaches the hotspot threshold');
    assert.deepEqual(x.inputs[2].trajectory_rollup?.file_hotspots, [{ file: 'src/a.ts', count: 5, turns: 1 }]);
  } finally { x.cleanup(); }
});

test('a legacy cumulative diff resets same-turn work repetition on the first edit beyond the saved patches', async () => {
  const x = world();
  try {
    x.w.rt.config.wish_loop!.checkpoint_kinds = ['friction'];
    x.w.rt.config.wish_loop!.stalled_tools = 10000;
    await x.bind();
    const run = await x.send();
    const emit = (diff: string) => x.controller.event(run.thread_id, run.turn_id, 'turn/diff/updated', { diff });
    const patch = (filename: string, content: string) => `diff --git a/src/${filename} b/src/${filename}\n@@ changes\n+${content}\n`;
    const unchanged = Array.from({ length: 130 }, (_, index) => patch(`file-${index}.ts`, 'unchanged'));
    const initial = unchanged.join('') + patch('tail.ts', 'first edit');
    emit(initial);
    const command = (i: number) => {
      x.controller.event(run.thread_id, run.turn_id, 'item/completed', {
        item: { type: 'commandExecution', id: `same-test-${i}`, command: 'npm test', status: 'completed', exitCode: 0 },
      });
    };
    for (let i = 0; i < 4; i++) command(i);
    const legacy = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const legacyRollup = (Object.values(legacy.bindings)[0] as { loop: LoopState }).loop.trajectory_rollup!;
    const originalFingerprint = legacyRollup.diff_fingerprint;
    delete legacyRollup.diff_fingerprint;
    fs.writeFileSync(x.bridge.file, JSON.stringify(legacy));
    x.restart();
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    const rollup = x.bridge.relayBinding(x.a).loop!.trajectory_rollup!;
    assert.equal(rollup.diff_fingerprint, undefined);
    emitFriction(x.controller, run, 'Work repeats before the first new diff');
    const before = await until(() => x.inputs[0], Boolean, 'cumulative repeat reaches the evaluator');
    assert.deepEqual(before.trajectory_rollup?.repeated_work, [{ work: 'npm test', turns: 1, count: 4 }]);
    assert.equal(Object.keys(rollup.diff_file_digests!).length, 128);
    assert.ok(!Object.hasOwn(rollup.diff_file_digests!, 'src/tail.ts'));
    const changed = unchanged.join('') + patch('tail.ts', 'second edit');
    emit(changed);
    emitFriction(x.controller, run, 'Only an unsampled patch section changed');
    const after = await until(() => x.inputs[1], Boolean, 'substantive tail edit reaches the evaluator');
    assert.deepEqual(after.trajectory_rollup?.repeated_work, []);
    assert.equal(rollup.work_counts?.['npm test'].count, 4);
    assert.notEqual(rollup.diff_fingerprint, originalFingerprint);
    const stored = (Object.values(JSON.parse(fs.readFileSync(x.bridge.file, 'utf8')).bindings)[0] as { loop: LoopState }).loop;
    assert.equal(Object.keys(stored.trajectory_rollup!.diff_file_digests!).length, 128);
    const migrated = stored.trajectory_rollup!.diff_fingerprint!;
    assert.match(migrated, /^[a-f0-9]{64}$/);
    for (let i = 4; i < 8; i++) command(i);
    const priorSteps = rollup.steps;
    delete rollup.diff_fingerprint;
    emit(changed);
    assert.equal(rollup.diff_fingerprint, migrated, 'an identical legacy replay backfills the fingerprint');
    assert.equal(rollup.steps, priorSteps, 'an identical replay does not advance cadence');
    emit([unchanged[1], unchanged[0], ...unchanged.slice(2)].join('') + patch('tail.ts', 'second edit'));
    assert.equal(rollup.diff_fingerprint, migrated);
    assert.equal(rollup.work_counts?.['npm test'].since_edit, 4, 'reordering patch sections preserves the work count');
  } finally { x.cleanup(); }
});

test('a completed native edit resets tool stall and starts a fresh test comparison', async () => {
  const x = world();
  try {
    x.w.rt.config.wish_loop!.stalled_tools = 2;
    x.w.rt.config.wish_loop!.checkpoint_kinds = ['friction'];
    await x.bind();
    const run = await x.send();
    const binding = x.bridge.relayBinding(x.a);
    const item = (value: object) => x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item: value });
    const command = (id: string, command = 'npm test', exitCode = 0) => item({
      type: 'commandExecution', id, command, status: 'completed', exitCode,
    });
    const edit = (id: string, status = 'completed') => item({ type: 'fileChange', id, status, changes: [{ path: 'src/a.ts' }] });
    command('explore-1', 'git status');
    command('explore-2', 'git status');
    assert.equal(x.bridge.loop.isStalled(binding.loop, run.turn_id), true);
    await until(() => x.inputs[0], Boolean, 'initial tools are stalled');
    edit('rejected-edit', 'failed');
    assert.equal(x.bridge.loop.isStalled(binding.loop, run.turn_id), true);
    edit('effective-edit');
    assert.equal(x.bridge.loop.isStalled(binding.loop, run.turn_id), false);
    command('first-green');
    command('repeated-green');
    edit('next-edit');
    command('tdd-green');
    command('other-green', 'npm run check');
    command('same-command-one');
    assert.equal(x.bridge.loop.isStalled(binding.loop, run.turn_id), false);
    command('same-command-two');
    assert.equal(x.bridge.loop.isStalled(binding.loop, run.turn_id), true);
    command('same-command-three');
    await until(() => x.inputs[1], Boolean, 'same commands between edits are stalled');
    assert.deepEqual(x.inputs[1].trajectory_rollup?.repeated_work, [{ work: 'npm test', turns: 1, count: 4 }]);
  } finally { x.cleanup(); }
});

test('edit-test-fix cycles reset same-turn work repetition and automatic rework retains cross-turn counts', async () => {
  const x = world(undefined, true);
  try {
    x.w.rt.config.wish_loop!.checkpoint_kinds = ['friction', 'outcome'];
    await x.bind();
    const first = await x.send();
    const command = (run: typeof first, id: string) => x.controller.event(run.thread_id, run.turn_id, 'item/completed', {
      item: { type: 'commandExecution', id, command: 'npm test', status: 'completed', exitCode: 0 },
    });
    const diff = (revision: number) => x.controller.event(first.thread_id, first.turn_id, 'turn/diff/updated', {
      diff: `diff --git a/a.ts b/a.ts\n@@ changes\n+revision ${revision}\n`,
    });
    for (let i = 0; i < 5; i++) {
      if (i % 2 === 0) diff(i);
      else x.controller.event(first.thread_id, first.turn_id, 'item/completed', {
        item: { type: 'fileChange', id: `edit-${i}`, status: 'completed', changes: [{ path: 'a.ts' }] },
      });
      command(first, `test-${i}`);
    }
    emitFriction(x.controller, first, 'Review completed edit-test cycles');
    const observed = await until(() => x.inputs[0], Boolean, 'edit-test cycles reach the evaluator');
    assert.deepEqual(observed.trajectory_rollup?.repeated_work, []);
    x.output.next = async () => assessment('AUDIT');
    finish(x.controller, first);
    const audit = await until(() => x.status(true).catch(() => null), (status) => status?.status === 'running', 'completed turn is audited');
    x.auditor.complete(audit.thread_id, audit.turn_id, localFailure);
    const second = await until(x.status, (status) => status.status === 'running' && status.turn_id !== first.turn_id, 'automatic rework keeps the milestone');
    x.output.next = async () => assessment('CONTINUE_SILENT');
    command(second, 'test-next-turn');
    emitFriction(x.controller, second, 'Review work across both turns');
    const later = await until(() => x.inputs.filter(({ terminal }) => !terminal)[1], Boolean, 'next turn reaches the evaluator');
    assert.deepEqual(later.trajectory_rollup?.repeated_work, [{ work: 'npm test', turns: 2, count: 6 }]);
  } finally { x.cleanup(); }
});

test('an explicit same-turn steer clears compaction pressure and preserves the active worktree baseline', async () => {
  const x = world(sentinelFault('keyless'), true);
  try {
    await x.bind();
    const run = await x.send();
    const loop = x.bridge.relayBinding(x.a).loop!;
    const baseline = structuredClone(loop.baseline);
    assert.ok(baseline?.snapshot.git_head);
    fs.writeFileSync(path.join(x.a.workspace, 'base.txt'), 'changed after the initial baseline');
    const itemSignal = (id: string) => x.controller.event(run.thread_id, run.turn_id, 'item/completed', {
      item: { type: 'contextCompaction', id },
    });
    itemSignal('first');
    await until(() => x.delivered[0], Boolean, 'first compaction emits a loop notice');
    itemSignal('second');
    const circuit = (await until(() => x.delivered[1], Boolean, 'second compaction opens the circuit')).packet;
    assert.equal(circuit.detail, 'repeated_compaction');
    assert.equal(loop.trajectory_rollup?.compaction_alias?.id, 'second');
    const steer = await x.bridge.call('wish_send', { ...x.a, ...contract, context_pointers: ['src/updated.ts:2'] });
    assert.equal(steer.turn_id, run.turn_id);
    assert.equal(steer.evidence.run_id, run.evidence.run_id);
    assert.equal(steer.loop.circuit_open, null);
    assert.equal(steer.loop.circuit_detail, null);
    assert.equal(steer.loop.wake_count, 0);
    assert.equal(loop.trajectory_rollup?.compactions, undefined);
    assert.equal(loop.trajectory_rollup?.compaction_turns, undefined);
    assert.equal(loop.trajectory_rollup?.compaction_alias, undefined);
    assert.deepEqual(loop.baseline, baseline);
    itemSignal('second');
    assert.equal(loop.trajectory_rollup?.compactions, undefined);
    itemSignal('third');
    const notice = (await until(() => x.delivered[2], Boolean, 'post-steer compaction reaches its checkpoint')).packet;
    assert.equal(notice.type, 'loop_error');
    assert.equal(loop.trajectory_rollup?.compactions, 1);
    assert.equal((await x.status()).loop.circuit_open, null);
    itemSignal('fourth');
    const reopened = (await until(() => x.delivered[3], Boolean, 'next compaction opens a new circuit')).packet;
    assert.equal(reopened.detail, 'repeated_compaction');
    assert.notEqual(reopened.event_id, circuit.event_id);
  } finally { x.cleanup(); }
});

test('two distinct native compaction item IDs in one turn escalate even with anonymous peers', async () => {
  const x = world(sentinelFault('keyless'));
  try {
    await x.bind();
    const run = await x.send();
    const threadSignal = () => x.controller.event(run.thread_id, run.turn_id, 'thread/compacted');
    const itemSignal = (id: string) => x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item: { type: 'contextCompaction', id } });
    itemSignal('first');
    threadSignal();
    await until(() => x.delivered[0], Boolean, 'first activity not circuit');
    itemSignal('first');
    assert.equal((await x.status()).loop.circuit_open, null);
    itemSignal('second');
    threadSignal();
    const notice = await until(() => x.delivered[1], Boolean, 'second actual compaction escalates');
    assert.equal(notice.packet.detail, 'repeated_compaction');
  } finally { x.cleanup(); }
});

test('the configured compaction limit controls escalation and its reported limit', async () => {
  const x = world(sentinelFault('keyless'));
  try {
    x.w.rt.config.wish_loop!.compaction_limit = 3;
    await x.bind();
    const run = await x.send();
    for (let count = 1; count <= 3; count++) {
      x.controller.event(run.thread_id, run.turn_id, 'item/completed', { item: { type: 'contextCompaction', id: `compaction-${count}` } });
      const { packet } = await until(() => x.delivered[count - 1], Boolean, `compaction ${count} produces a notice`);
      const detail = (await x.status()).loop.circuit_detail;
      if (count < 3) {
        assert.equal(packet.type, 'loop_error');
        assert.equal(detail, null);
      } else {
        assert.equal(packet.type, 'circuit_open');
        assert.equal(detail.code, 'repeated_compaction');
        assert.equal(detail.counters.compactions, 3);
        assert.equal(detail.counters.compaction_turns, 1);
        assert.equal(detail.limits.compactions, 3);
      }
    }
  } finally { x.cleanup(); }
});

test('pending human input cannot become a cold audit through terminal replay or restart', async () => {
  const x = world(assessment('AUDIT'));
  try {
    await x.bind();
    const run = await x.send();
    x.controller.emit('callback', { id: 33, method: 'item/tool/requestUserInput', params: { threadId: run.thread_id, turnId: run.turn_id } });
    await until(x.status, (status) => status.status === 'waiting_input', 'prior human decision requirement');
    finish(x.controller, run);
    finish(x.controller, run);
    x.restart();
    await x.bridge.call('wish_status', { ...x.a, refresh: true });
    finish(x.controller, run);
    await pause(70);
    assert.equal(x.inputs.length, 0);
    assert.equal(x.auditor.calls.length, 0);
  } finally { x.cleanup(); }
});

test('bounded rework excludes a sibling dispatch while native resume is pending', async () => {
  const x = world(assessment('AUDIT'), true);
  let release = () => {};
  try {
    await x.bind();
    const other = { ...x.a, session: 'other' };
    await x.bridge.call('wish_bind', other);
    const run = await x.send();
    finish(x.controller, run);
    const audit = await until(() => x.status(true).catch(() => null), (status) => status?.status === 'running', 'independent audit running');
    await until(x.status, (status) => !!status.release, 'controller auto-release before rework');
    let resuming = false;
    x.controller.resumeGate = () => new Promise<void>((resolve) => { resuming = true; release = resolve; });
    x.auditor.complete(audit.thread_id, audit.turn_id, localFailure);
    await until(() => resuming, Boolean, 'rework landed in async native resume');
    await assert.rejects(x.bridge.call('wish_send', { ...other, ...contract }), /bounded workspace rework dispatch is still active/);
    release();
    x.controller.resumeGate = undefined;
    const repaired = await until(x.status, (status) => status.status === 'running' && status.turn_id !== run.turn_id, 'same Controller receives rework');
    assert.equal(repaired.thread_id, run.thread_id);
    const explicit = await x.bridge.call('wish_send', { ...other, ...contract });
    assert.equal(explicit.status, 'running');
  } finally { release(); x.cleanup(); }
});

test('turn/steer preserves the original worktree baseline without diff notifications', async () => {
  const x = world(sentinelFault('unknown'), true);
  try {
    await x.bind();
    const run = await x.send();
    fs.appendFileSync(path.join(x.a.workspace, 'repair.ts'), '// revised\\n');
    await x.send('Check the same change');
    finish(x.controller, run, 'Implemented the correction.');
    await until(() => x.auditor.calls.some(c => c.method === 'turn/start'), Boolean, 'worktree evidence triggers audit');
    assert.match(x.inputs.at(-1)!.diff, /changes observed/i);
  } finally { x.cleanup(); }
});

test('evaluator extracts balanced JSON and emits only canonical configured action fields', () => {
  const valid = { action: 'AUDIT', reason: 'Verify {"paths"}' };
  assert.deepEqual(parseAssessment(['Output {note}', '```json', JSON.stringify({ ...valid, annotation: null, padding: 'x'.repeat(5000) }), '```', 'Done.'].join('\n')), valid);
  assert.deepEqual(parseAssessment('More: {"action":"AUDIT","action":"CONTINUE_SILENT","reason":"verify"}'), {
    action: 'CONTINUE_SILENT', reason: 'verify',
  });
  assert.deepEqual(parseAssessment(JSON.stringify({ action: 'WAKE_WISH', reason: '🚲你你好', category: 'new_session', session_mode: null,
    memento: { attempted: ['你你你', 'omit'], pitfalls: ['🚲🚲', 'omit'], baseline_pointers: ['app.ts:55', 'omit'], extra: null } }),
  { ds_reason_max_bytes: 7, ds_memento_item_max_bytes: 5, ds_memento_max_items: 1 }), {
    action: 'WAKE_WISH', reason: '🚲你', category: 'new_session', session_mode: 'new',
    memento: { attempted: ['你'], pitfalls: ['🚲'], baseline_pointers: ['app.t'] },
  });
});

test('DS format recovery reuses one abort budget and obeys the configured retry ceiling', async () => {
  const key = 'retry-fixture-secret';
  for (const retries of [0, 1, 2]) {
    const signals: (AbortSignal | null | undefined)[] = [];
    const evaluator = new WishEvaluator({ ds_format_retries: retries, ds_reason_max_bytes: 6 }, async (_endpoint, init) => {
      signals.push(init?.signal);
      return signals.length === 1 ? new Response('{"choices":') : evaluatorReply({ action: 'AUDIT', reason: 'Verify changes' });
    }, () => key);
    const result = await evaluator.evaluate(evaluatorInput);
    if (retries === 0) assert.deepEqual(result, { ...sentinelFault('invalid_json'), message: 'Unexpected end of JSON input' });
    else assert.deepEqual(result, { assessment: { action: 'AUDIT', reason: 'Verify' } });
    assert.equal(signals.length, retries ? 2 : 1);
    assert.ok(signals.every(signal => signal === signals[0]));
  }
  const signals: (AbortSignal | null | undefined)[] = [];
  const timesOut = new WishEvaluator({ ds_timeout_ms: 100 }, async (_endpoint, init) => {
    signals.push(init?.signal);
    if (signals.length === 1) return evaluatorReply({ action: 'AUDIT', reason: null });
    await pause(140);
    return evaluatorReply({ action: 'AUDIT', reason: 'Late' });
  }, () => key);
  assert.deepEqual(await timesOut.evaluate(evaluatorInput), sentinelFault('timeout'));
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  assert.equal(signals[0]?.aborted, true);

  let fetches = 0;
  const leaks = new WishEvaluator({ ds_reason_max_bytes: 4 }, async () => {
    fetches++;
    return evaluatorReply({ action: 'AUDIT', reason: '哈'.repeat(100) + key });
  }, () => key);
  assert.deepEqual(await leaks.evaluate(evaluatorInput), sentinelFault('credential_leak', 'invalid_json'));
  assert.equal(fetches, 1);
});

test('confirmed native rejection reconnects and resumes once, persistent 403 remains a human block', async () => {
  for (const persistent of [false, true]) {
    const x = world();
    try {
      await x.bindExisting();
      const b = x.bridge.relayBinding(x.a);
      const call = x.controller.request.bind(x.controller);
      let attempts = 0, reconnects = 0;
      x.controller.reconnect = async () => { reconnects++; };
      x.controller.request = async (method, params) => {
        if (method === 'turn/start' && (++attempts === 1 || persistent)) throw new NativeError(persistent ? 'http_403' : 'authentication_failed');
        return call(method, params);
      };
      if (persistent) {
        await assert.rejects(x.send(), /403/);
        assert.equal(b.humanBlock?.type, 'authentication');
      } else {
        b.humanBlock = { type: 'authentication', turnId: b.turnId };
        assert.equal((await x.send()).status, 'running');
        assert.equal(b.humanBlock, undefined);
      }
      assert.equal(attempts, 2);
      assert.equal(reconnects, 1);
    } finally { x.cleanup(); }
  }
});

test('isolated HTTP wish lifecycle checks durable Sidecar receipts and reconciles recovery, fallback and unknown receipts', async t => {
  const w = buildWorld({ loop_enabled: true, wish_loop: { wake: { mode: 'last_dispatcher', fallback_order: ['dsh'] } } });
  const keys = ['HOME', 'USERPROFILE', 'OBSERVATORY_HOME', 'WISH_WAKE_WEBHOOK_SECRET', 'WISH_RELAY_ANTIGRAVITY_URL', 'WISH_RELAY_DSH_URL', 'WISH_RELAY_TIMEOUT_MS'];
  const previous = new Map(keys.map(k => [k, process.env[k]]));
  const controller = new LoopNative(w.rt);
  controller.projectRoot = w.workspace;
  const caller = randomUUID(), secret = randomUUID(), token = randomUUID();
  const file = path.join(w.appHome, 'wish-secrets.json');
  const setSecret = (value: string) => fs.writeFileSync(file, JSON.stringify({ wish_wake_webhook_secret: value }));
  const wire: { id: string; status: number; method: string }[] = [];
  const receipts: { stage: string; id: string; statuses: number[]; result: string }[] = [];
  const fallbackIds: string[] = [];
  const receiverHome = path.join(w.root, 'sidecar-config');
  fs.mkdirSync(receiverHome);
  const receiverKey = (key: string) => fs.writeFileSync(path.join(receiverHome, 'wish-secrets.json'), JSON.stringify({ wish_wake_webhook_secret: key }));
  let rotate = false;
  let ag: http.Server | undefined, fallback: http.Server | undefined, app: ReturnType<typeof createApp> | undefined;
  const listen = async (server: http.Server, port = 0) => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return (server.address() as { port: number }).port;
  };
  const close = async (server?: http.Server) => {
    if (server?.listening) await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  };
  try {
    process.env.HOME = process.env.USERPROFILE = w.root;
    process.env.OBSERVATORY_HOME = w.appHome;
    delete process.env.WISH_WAKE_WEBHOOK_SECRET;
    process.env.WISH_RELAY_TIMEOUT_MS = '5000';
    setSecret(secret); receiverKey(secret);
    const profile = path.join(w.root, '.gemini/antigravity');
    const transcript = path.join(profile, 'brain', caller, '.system_generated/logs');
    fs.mkdirSync(transcript, { recursive: true });
    fs.mkdirSync(path.join(profile, 'presence'), { recursive: true });
    fs.mkdirSync(path.join(profile, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'presence', caller + '.lock'), '');
    fs.writeFileSync(path.join(profile, 'annotations', caller + '.pbtxt'), 'last_user_view_time:{seconds:123}');
    fs.writeFileSync(path.join(transcript, 'transcript.jsonl'), [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT' },
      { type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), tool_calls: [{ name: 'call_mcp_tool', args: {
        ServerName: '"codex"', ToolName: '"wish_bind"', Arguments: JSON.stringify({ workspace: w.workspace }),
      } }] },
    ].map(row => JSON.stringify(row)).join('\n'));
    const modeFile = path.join(w.root, 'agent-mode'), callFile = path.join(w.root, 'agent-calls');
    const agent = path.join(w.root, 'agentapi-fixture.mjs');
    fs.writeFileSync(modeFile, 'ok');
    fs.writeFileSync(agent, [
      "import fs from 'node:fs';",
      "const [modeFile,callFile,command,id]=process.argv.slice(2);",
      "fs.appendFileSync(callFile,command+'\\n');",
      "const mode=fs.readFileSync(modeFile,'utf8');",
      "if(mode==='quota'){console.error('quota exhausted');process.exit(1);}",
      "if(mode==='timeout')await new Promise(r=>setTimeout(r,10000));",
      "console.log(JSON.stringify({status:'completed',id,result:'fixture completed the full turn',desktopVisibility:'openable'}));",
    ].join('\n'));
    const moduleUrl = new URL('../../scripts/antigravity-wish-sidecar.mjs', import.meta.url).href;
    const { createWishSidecar, createAgentApiDriver } = await import(moduleUrl);
    const sidecar = (): http.Server => {
      const server = createWishSidecar({ secret: () => resolveWebhookSecret(receiverHome), workspace: w.workspace, dataDir: path.join(w.root, 'sidecar-data'),
        driver: createAgentApiDriver({ executable: process.execPath, argvPrefix: [agent, modeFile, callFile], timeoutMs: 900,
          interpretResult: (stdout: string) => JSON.parse(stdout) }) });
      server.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
        res.once('finish', () => {
          wire.push({ id: String(req.headers['x-wish-event-id']), status: res.statusCode, method: req.method ?? '' });
          if (rotate && res.statusCode === 401) { rotate = false; receiverKey(secret); }
        });
      });
      return server;
    };
    ag = sidecar();
    const agPort = await listen(ag);
    process.env.WISH_RELAY_ANTIGRAVITY_URL = 'http://127.0.0.1:' + agPort + '/wish';
    fallback = http.createServer(async (req, res) => {
      const bytes: Buffer[] = [];
      for await (const chunk of req) bytes.push(chunk);
      const body = Buffer.concat(bytes);
      const key = JSON.parse(fs.readFileSync(file, 'utf8')).wish_wake_webhook_secret;
      if (req.headers['x-wish-signature'] !== 'sha256=' + createHmac('sha256', key).update(body).digest('hex')) { res.writeHead(401).end(); return; }
      const packet = JSON.parse(body.toString());
      fallbackIds.push(packet.event_id);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        status: 'completed', event_id: packet.event_id, session_id: 'backup-session', result: 'backup finished', desktop_visibility: 'unknown',
      }));
    });
    process.env.WISH_RELAY_DSH_URL = 'http://127.0.0.1:' + await listen(fallback) + '/wish';
    app = createApp(w.rt, { token, passive: true, noProcesses: true, wishClients: { controller, auditor: new LoopNative(w.rt, true) } });
    const base = 'http://127.0.0.1:' + await app.listen(0);
    let evaluated = 0;
    const evaluator = new WishEvaluator({}, async () => {
      evaluated++;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ action: 'WAKE_WISH', category: 'ambiguity', reason: 'Review this fixture milestone' }) } }] });
    }, () => 'synthetic-sentinel-key');
    app.wish.loop.evaluator.evaluate = input => evaluator.evaluate(input);
    const api = async (route: string, body?: unknown) => {
      const r = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: {
        'Content-Type': 'application/json', 'X-Observatory-Token': token,
      }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { code: r.status, data: await r.json() as any };
    };
    const a = { workspace: w.workspace, session: 'm1' };
    const call = async (name: string, args: object) => {
      const res = await api('/api/wish/call', { name, arguments: { ...a, ...args }, call_metadata: { client_kind: 'antigravity' } });
      assert.equal(res.code, 200, JSON.stringify(res.data)); return res.data;
    };
    await call('wish_bind', { session_mode: 'new' });
    assert.equal(controller.calls.filter(c => c.method === 'turn/start').length, 0);
    const run = await call('wish_send', contract);
    assert.equal(run.last_dispatcher.caller_session_id, caller);
    assert.equal(run.last_dispatcher.session_source, 'index');
    assert.equal(controller.calls.filter(c => c.method === 'turn/start').length, 1);
    finish(controller, run, 'Please confirm this milestone.');
    const historyUrl = '/api/wish/relay/history?' + new URLSearchParams(a);
    const read = async () => {
      const r = await api(historyUrl); assert.equal(r.code, 200); return r.data;
    };
    const history = await until(read, h => h.active_wish_peer?.session_id === caller, 'real WAKE received a complete Sidecar reply');
    assert.equal(evaluated, 1);
    assert.equal(history.history.at(-1).text, 'fixture completed the full turn');
    const firstId = history.history.at(-1).event_id;
    assert.deepEqual(wire, [{ id: firstId, status: 200, method: 'POST' }]);
    const binding = app.wish.relayBinding(a);
    assert.ok(binding.relay_transcript);
    const persisted = JSON.parse(fs.readFileSync(app.wish.file, 'utf8'));
    assert.ok(Object.values(persisted.bindings).some((b: any) => b.active_wish_peer?.session_id === caller));
    assert.ok(fs.readFileSync(path.join(w.appHome, binding.relay_transcript), 'utf8').includes(firstId));
    receipts.push({ stage: 'terminal_wake', id: firstId, statuses: [200], result: 'completed' });

    const send = async (stage: string, expected: number[], fallbackReason?: string, code = 200) => {
      const { code: actual, data } = await api('/api/wish/relay/send', { ...a, text: stage });
      assert.equal(actual, code);
      const statuses = wire.filter(e => e.id === data.event_id).map(e => e.status);
      assert.deepEqual(statuses, expected);
      const entries = (await read()).history.filter((e: any) => e.event_id === data.event_id);
      assert.equal(entries.find((e: any) => e.sender === 'fallback')?.fallback_reason, fallbackReason);
      assert.equal(fallbackIds.includes(data.event_id), !!fallbackReason);
      receipts.push({ stage, id: data.event_id, statuses, result: data.status });
      return entries;
    };
    rotate = true; receiverKey(randomUUID());
    await send('signature_refresh', [401, 200]);
    await close(ag);
    ag = sidecar();
    const restarted = Promise.withResolvers<void>();
    const restore = (_binding: unknown, entry: { reason?: string }) => {
      if (entry.reason === 'webhook_connection_failed') {
        app!.runs.off('wishRelay', restore);
        listen(ag!, agPort).then(() => restarted.resolve(), restarted.reject);
      }
    };
    app.runs.on('wishRelay', restore);
    const connection = await send('connection_recovery', [200]);
    await restarted.promise;
    assert.ok(connection.some((e: any) => e.reason === 'webhook_connection_failed'));
    fs.writeFileSync(modeFile, 'quota');
    await send('quota', [502], 'quota_exhausted');
    fs.writeFileSync(modeFile, 'ok');
    setSecret(randomUUID());
    await send('persistent_denial', [401, 401], 'hard_failure_after_recovery');
    setSecret(secret);
    await send('restored_primary', [200]);
    const view = await api('/api/wish/workbench');
    assert.equal(view.code, 200);
    assert.equal(view.data.bindings[0].active_wish_peer.session_id, caller);
    assert.equal(view.data.attention.some((e: any) => e.type === 'authentication'), false);
    assert.ok(!JSON.stringify(view).includes(secret));
    fs.writeFileSync(modeFile, 'timeout');
    const before = fs.readFileSync(callFile, 'utf8').split('\n').length;
    await send('cached_unknown', [504, 504], undefined, 503);
    assert.deepEqual(wire.slice(-2).map(r => r.method), ['POST', 'GET']);
    assert.equal(fs.readFileSync(callFile, 'utf8').split('\n').length, before + 1);
    t.diagnostic(JSON.stringify({ observatory_port: new URL(base).port, sidecar_port: agPort, caller_session_id: caller,
      thread_id: run.thread_id, turn_id: run.turn_id, ready_turns: 0, evaluator_calls: evaluated, stale_authentication: false, receipts }));
  } finally {
    await app?.close(); await close(ag); await close(fallback);
    for (const [k,v] of previous) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmrf(w.root);
  }
});

test('isolated HTTP wish lifecycle through installer CLI, real configuration updates and managed restart', async t => {
  const w = buildWorld({ loop_enabled: true, wish_loop: { max_wakes: 5, wake: { mode: 'last_dispatcher', fallback_order: ['dsh'] } } });
  const origin = process.cwd();
  const env = new Map(['HOME','USERPROFILE','LOCALAPPDATA','OBSERVATORY_HOME','WISH_WAKE_WEBHOOK_SECRET','WISH_RELAY_ANTIGRAVITY_URL',
    'WISH_RELAY_DSH_URL','WISH_SIDECAR_PORT','WISH_SIDECAR_AGENTAPI_EXE','WISH_RELAY_TIMEOUT_MS','PATH'].map(k => [k,process.env[k]]));
  const caller = randomUUID(), token = randomUUID(), initial = randomUUID();
  const controller = new LoopNative(w.rt);
  controller.projectRoot = w.workspace;
  const install = fileURLToPath(new URL('../../scripts/setup-antigravity-sidecar.mjs', import.meta.url));
  const stopScript = fileURLToPath(new URL('../../scripts/antigravity-wish-stop.mjs', import.meta.url));
  let app: ReturnType<typeof createApp> | undefined;
  let initialSidecar: ChildProcess | undefined;
  let rotate: 'never' | 'once' | 'always' = 'never';
  const servers: http.Server[] = [];
  const listen = async (server: http.Server) => {
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    return (server.address() as { port: number }).port;
  };
  const close = (s: http.Server) => new Promise<void>((resolve, reject) => s.close(e => e ? reject(e) : resolve()));
  const stopOwned = async (p?: ChildProcess) => {
    if (!p || p.exitCode !== null || p.signalCode) return;
    const stopped = once(p, 'close'); p.kill(); await stopped;
  };
  const stages: { stage: string; thread: string; turn: string; event: string; primary_http: number[]; sqlite_http: number | null;
    fallback_http: number[]; fallback_reason: string | null; peer: string; stale_authentication: boolean }[] = [];
  try {
    process.chdir(w.workspace);
    Object.assign(process.env, { HOME: w.root, USERPROFILE: w.root, LOCALAPPDATA: path.join(w.root, 'local'), OBSERVATORY_HOME: w.appHome });
    for (const key of ['WISH_WAKE_WEBHOOK_SECRET','WISH_RELAY_ANTIGRAVITY_URL','WISH_RELAY_DSH_URL','WISH_SIDECAR_AGENTAPI_EXE','WISH_RELAY_TIMEOUT_MS']) delete process.env[key];
    const profile = path.join(w.root, '.gemini/antigravity');
    const transcript = path.join(profile, 'brain', caller, '.system_generated/logs/transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.mkdirSync(path.join(profile, 'presence'), { recursive: true });
    fs.mkdirSync(path.join(profile, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'presence', caller + '.lock'), '');
    fs.writeFileSync(path.join(profile, 'annotations', caller + '.pbtxt'), 'title:"fixture" last_user_view_time:{seconds:1}');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', workspace: w.workspace, created_at: new Date().toISOString() }) + '\n');
    const modeFile = path.join(w.root, 'native-mode');
    fs.writeFileSync(modeFile, 'ok');
    const fixture = path.join(w.workspace, 'agentapi');
    fs.writeFileSync(fixture, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs'), cp = require('node:child_process');",
      "const [command,id,prompt] = process.argv.slice(2);",
      "if (command !== 'send-message' || id !== " + JSON.stringify(caller) + ") process.exit(2);",
      "if (fs.readFileSync(" + JSON.stringify(modeFile) + ",'utf8') === 'quota') { console.error('quota exhausted'); process.exit(1); }",
      "const transcript = " + JSON.stringify(transcript) + ";",
      "fs.appendFileSync(transcript, [{source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:prompt},{source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',content:'complete CLI fixture response'}].map(x=>JSON.stringify(x)).join('\\n')+'\\n');",
      "const proof = cp.spawnSync(" + JSON.stringify(process.execPath) + ",[" + JSON.stringify(stopScript) + ",process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR],{input:JSON.stringify({conversationId:id,lastUserInput:prompt,transcriptPath:transcript,terminationReason:'model_stop',fullyIdle:true,executionNum:1})});",
      "process.exit(proof.status ?? 1);",
    ].join('\n'), { mode: 0o700 });
    if (process.platform === 'win32') {
      const exe = path.join(process.env.LOCALAPPDATA!, 'Programs/Antigravity/resources/bin/language_server.exe');
      fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.copyFileSync(process.execPath, exe);
    } else process.env.PATH = w.workspace + path.delimiter + process.env.PATH;
    const reservation = http.createServer();
    const sidecarPort = await listen(reservation); await close(reservation);
    process.env.WISH_SIDECAR_PORT = String(sidecarPort);
    const installed = JSON.parse(execFileSync(process.execPath, [install, '--apply', '--workspace', w.workspace], { encoding: 'utf8', windowsHide: true }));
    const manifest = JSON.parse(fs.readFileSync(installed.file, 'utf8'));
    assert.equal(manifest.env.WISH_SIDECAR_SECRETS_HOME, w.appHome);
    assert.equal(manifest.env.WISH_SIDECAR_MANIFEST, installed.file);
    assert.equal(manifest.env.WISH_WAKE_WEBHOOK_SECRET, undefined);
    const dataDir = path.join(profile, 'sidecar_data/thaliris-wish-relay/data');
    app = createApp(w.rt, { token, passive: true, noProcesses: true, wishClients: { controller, auditor: new LoopNative(w.rt, true) } });
    const base = 'http://127.0.0.1:' + await app.listen(0);
    const api = async (route: string, method = 'GET', body?: unknown) => {
      const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', 'X-Observatory-Token': token },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const json = await res.json(); assert.equal(res.status, 200, JSON.stringify(json)); return json as any;
    };
    const configure = (fields: Record<string, string>) => api('/api/config/section/wakeRelay', 'PUT', fields);
    const direct = 'http://127.0.0.1:' + sidecarPort;
    const statuses: { id: string; code: number }[] = [];
    // Transparent loopback test peer inserts a real config write *after signing* and forwards the exact request.
    // The installed Sidecar receives and verifies every byte and generates every HTTP status recorded here.
    const proxyPort = await listen(http.createServer(async (req, res) => {
      try {
        const parts = []; for await (const data of req) parts.push(data);
        if (rotate !== 'never') { if (rotate === 'once') rotate = 'never'; await configure({ webhookSecret: randomUUID() }); }
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k,v]) => v !== undefined && ['x-wish-signature','x-wish-event-id','content-type','x-wish-payload-sha256'].includes(k))) as Record<string,string>;
        const result = await fetch(direct + req.url, { method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(parts) : undefined });
        statuses.push({ id: headers['x-wish-event-id'], code: result.status });
        res.writeHead(result.status, { 'Content-Type':'application/json' }).end(await result.text());
      } catch { res.writeHead(500).end('{}'); }
    }));
    const proxy = 'http://127.0.0.1:' + proxyPort + '/wish';
    const fallbackResponses: { packet: RelayPacket; code: number }[] = [];
    const fallbackPort = await listen(http.createServer(async (req,res) => {
      const bytes = []; for await (const data of req) bytes.push(data);
      const body = Buffer.concat(bytes), packet = JSON.parse(body.toString());
      const secret = resolveWebhookSecret(w.appHome)!;
      if (req.headers['x-wish-signature'] !== 'sha256=' + createHmac('sha256',secret).update(body).digest('hex')) { res.writeHead(401).end(); return; }
      if (req.headers['x-wish-event-id'] !== packet.event_id) { res.writeHead(400).end(); return; }
      res.once('finish', () => fallbackResponses.push({ packet, code: res.statusCode }));
      res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({ event_id:packet.event_id, status:'completed',
        session_id:'dsh-fallback', desktop_visibility:'unknown', result:'backup complete' }));
    }));
    await configure({ webhookSecret: initial, antigravity_url: proxy, dsh_url: 'http://127.0.0.1:' + fallbackPort + '/wish' });
    initialSidecar = spawn(manifest.command, manifest.args, { env: { ...process.env, ...manifest.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir },
      cwd: w.workspace, shell: false, stdio: 'ignore', windowsHide: true });
    await until(async () => { try { return (await fetch(direct + '/health')).status; } catch { return 0; } }, n => n === 200, 'installed manifest CLI health');
    const evaluations: EvaluationInput[] = [];
    const ds = new WishEvaluator({}, async () => {
      return Response.json({ choices:[{ finish_reason:'stop', message:{ content: JSON.stringify({action:'WAKE_WISH',category:'ambiguity',reason:'confirm result'}) } }] });
    }, () => 'fake-provider-key');
    app.wish.loop.evaluator.evaluate = input => { evaluations.push(input); return ds.evaluate(input); };
    const args = { workspace:w.workspace, session:'cli' };
    const call = (name:string, fields:object) => api('/api/wish/call','POST',{ name, arguments:{...args,...fields},call_metadata:{client_kind:'antigravity'} });
    const history = () => api('/api/wish/relay/history?' + new URLSearchParams(args));
    await call('wish_bind',{session_mode:'new'});
    assert.equal(controller.calls.filter(c=>c.method==='turn/start').length,0);
    const bridge = app.wish;
    const wake = async (stage: string, primaryHttp: number[], fallbackReason?: string) => {
      const run = await call('wish_send', { ...contract, goal: stage });
      assert.equal(run.last_dispatcher.session_source, 'index');
      assert.equal(run.last_dispatcher.caller_session_id, caller);
      assert.equal(controller.calls.filter(c => c.method === 'turn/start').length, stages.length + 1);
      assert.ok(!stages.some(s => s.thread === run.thread_id && s.turn === run.turn_id));
      assert.equal(evaluations.length, stages.length);
      finish(controller, run, 'Please confirm ' + stage);

      const isTurnReply = (entry: { sender: string; event_id: string }) => {
        if (entry.sender !== 'peer') return false;
        const wake = bridge.wakeRecord(entry.event_id);
        return wake?.packet.thread_id === run.thread_id && wake?.packet.turn_id === run.turn_id && wake?.delivery?.relay_status === (fallbackReason ? 'completed' : 'accepted');
      };
      const receipt = await until(history, h => h.history.some(isTurnReply), stage + ' terminal WAKE reply');
      const replies = receipt.history.filter(isTurnReply);
      assert.equal(replies.length, 1);
      const [reply] = replies;
      const id = reply.event_id;
      const record = bridge.wakeRecord(id)!;
      assert.equal(evaluations.length, stages.length + 1);
      assert.equal(evaluations.at(-1)?.terminal, true);
      assert.equal(evaluations.at(-1)?.contract.goal, stage);
      assert.equal(record.packet.type, 'WAKE_WISH');
      assert.equal(record.packet.ds_assessment?.action, 'WAKE_WISH');
      assert.equal(record.delivery?.relay_status, fallbackReason ? 'completed' : 'accepted');
      assert.ok(!stages.some(s => s.event === id));
      const events = receipt.history.filter((e: any) => e.event_id === id);
      assert.deepEqual(events.filter((e: any) => e.sender !== 'relay').map((e: any) => e.sender),
        fallbackReason ? ['system', 'fallback', 'peer'] : ['system', 'peer']);
      assert.equal(events.find((e: any) => e.sender === 'fallback')?.fallback_reason, fallbackReason);
      const backups = fallbackResponses.filter(r => r.packet.event_id === id);
      assert.deepEqual(backups.map(({ packet, code }) => [packet.relay.sender, packet.thread_id, packet.turn_id, code]),
        fallbackReason ? [['system', run.thread_id, run.turn_id, 200]] : []);
      const active = { kind: fallbackReason ? 'dsh' : 'antigravity', session: fallbackReason ? 'dsh-fallback' : caller };
      assert.equal(reply.text, fallbackReason ? 'backup complete' : '已送达');

      const saved = JSON.parse(fs.readFileSync(bridge.file, 'utf8'));
      const binding = Object.values(saved.bindings).find((b: any) => b.threadId === run.thread_id) as any;
      assert.deepEqual(binding.loop.wakes.find((w: { packet: WakePacket }) => w.packet.event_id === id), JSON.parse(JSON.stringify(record)));
      const persisted = fs.readFileSync(path.join(w.appHome, binding.relay_transcript), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(persisted.filter(e => e.event_id === id), events);
      const view = await api('/api/wish/workbench');
      for (const peer of [receipt.active_wish_peer, binding.active_wish_peer, view.bindings[0].active_wish_peer]) {
        assert.deepEqual([peer.kind, peer.session_id], [active.kind, active.session]);
      }
      const staleAuth = view.attention.some((e: any) => e.type === 'authentication');
      assert.equal(staleAuth, false);
      const db = new DatabaseSync(path.join(dataDir, 'wish-relay.sqlite'), { readOnly: true });
      try {
        const stored = db.prepare('SELECT http_status, response FROM events WHERE id=?').get(id);
        // A rejected signature cannot reserve an event. Managed restart bypasses the proxy, so read its durable response.
        const sqliteHttp = stored ? Number(stored.http_status) : null;
        assert.equal(sqliteHttp, primaryHttp.at(-1) === 401 ? null : primaryHttp.at(-1));
        if (stored) {
          const response = JSON.parse(String(stored.response));
          assert.equal(response.event_id, id);
          if (sqliteHttp === 202) assert.equal(response.conversation_id, caller);
        }
        const codes = stage === 'managed_restart' ? [sqliteHttp!] : statuses.filter(s => s.id === id).map(s => s.code);
        assert.deepEqual(codes, primaryHttp);
        stages.push({ stage, thread: run.thread_id, turn: run.turn_id, event: id, primary_http: codes, sqlite_http: sqliteHttp,
          fallback_http: backups.map(r => r.code), fallback_reason: fallbackReason ?? null, peer: active.session, stale_authentication: staleAuth });
      } finally { db.close(); }
      return events;
    };
    await wake('terminal_wake', [202]);
    rotate = 'once';
    await wake('rotate_via_config_center', [401, 202]);
    fs.writeFileSync(modeFile, 'quota');
    await wake('quota', [502], 'quota_exhausted');
    fs.writeFileSync(modeFile, 'ok');
    rotate = 'always';
    await wake('persistent_denial', [401, 401], 'hard_failure_after_recovery');
    rotate = 'never';
    await stopOwned(initialSidecar);
    await assert.rejects(fetch(direct + '/health'));
    await configure({antigravity_url:direct+'/wish'});
    const events = await wake('managed_restart', [202]);
    assert.ok(events.some((e:any)=>e.reason==='webhook_connection_failed'));
    assert.equal((await fetch(direct+'/health')).status,200);
    t.diagnostic(JSON.stringify({transport:'installed-sidecar-cli',observatory_port:new URL(base).port,sidecar_port:sidecarPort,
      caller_session_id:caller,ready_turns:0,evaluator_calls:evaluations.length,verified_delivery_acknowledgment:true,managed_restart: true,stages}));
  } finally {
    await app?.close(); await stopOwned(initialSidecar);
    for (const s of servers) if (s.listening) await close(s);
    process.chdir(origin);
    for (const [k,v] of env) if (v===undefined) delete process.env[k]; else process.env[k]=v;
    await fs.promises.rm(w.root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  }
});
