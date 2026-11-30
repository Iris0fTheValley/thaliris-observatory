import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildWorld, rmrf } from './helpers.ts';
import { NativeClient, NativeError, auditMcpOverride } from '../src/wish/native.ts';
import { latestAntigravitySession } from '../src/wish/antigravity-session.ts';
import { CliAuditClient } from '../src/wish/cli-auditor.ts';
import { WishBridge, contractOf, guidanceIntegrity } from '../src/wish/bridge.ts';
import { RunManager } from '../src/runs/launcher.ts';
import { wishTools } from '../src/wish/tools.ts';
import { defaultWishRules as wishRules } from '../src/wish/rules.ts';
import { inspectionTool, inspectWorkspace } from '../src/wish/inspect.ts';
import { identifyWorkspace, mergeObservatoryWorkspace } from '../src/wish/workspace.ts';
import type { DesktopProject } from '../src/wish/desktop.ts';

class FakeNative extends NativeClient {
  calls: { method: string; params: any }[] = [];
  replies: { id: string | number; result: any }[] = [];
  threads = new Map<string, any>();
  projects = new Map<string, { id: string; roots: { path: string }[] }>();
  failure?: Error;
  turnFailure?: Error;
  turnResponse?: (params: any) => Promise<any>;
  effectiveMcp: Record<string, { enabled: boolean }> = {};
  override async connect() {}
  override close() {}
  override async listDesktopProjects() {
    return [...this.projects.values()].map((project) => ({ ...project, id: `desktop-${project.id}`, nativeId: project.id }));
  }
  override async openDesktopProject<T>(cwd: string, match: (projects: DesktopProject[]) => T | undefined) {
    await this.request('project/create', { roots: [{ path: cwd }], idempotencyKey: cwd });
    return match(await this.listDesktopProjects());
  }
  override reply(id: string | number, result: unknown) { this.replies.push({ id, result }); }
  override async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (method === 'project/list') return { data: [...this.projects.values()], nextCursor: null };
    if (method === 'project/create') {
      const prior = this.projects.get(params.idempotencyKey);
      if (prior) return { project: prior };
      const project = { id: `project-${this.projects.size}`, roots: params.roots };
      this.projects.set(params.idempotencyKey, project);
      return { project };
    }
    if (this.failure) throw this.failure;
    if (method === 'config/read') return { config: {
      mcp_servers: this.effectiveMcp,
      features: { apps: false, plugins: false, skill_mcp_dependency_install: false, agent_message_board_mcp: false, multi_agent: false, multi_agent_v2: { enabled: false } },
      shell_environment_policy: { set: { AGENT_BRIDGE_DEPTH: '1' } },
    } };
    const policy = { sandbox: { type: this.audit ? 'readOnly' : 'dangerFullAccess' }, approvalPolicy: this.audit ? 'never' : 'on-request' };
    if (method === 'thread/start') {
      const thread = { id: `thread-${this.audit}-${this.threads.size}`, projectId: params.projectId, turns: [] }; this.threads.set(thread.id, thread); return { thread, ...policy };
    }
    const thread = this.threads.get(params.threadId);
    if (method === 'thread/resume' || method === 'thread/read') { if (!thread) throw new Error('not found'); return { thread, ...policy }; }
    if (method === 'thread/turns/list') return { data: thread?.pagedTurns ?? [] };
    if (method === 'turn/start') {
      if (this.turnResponse) return this.turnResponse(params);
      if (this.turnFailure) throw this.turnFailure;
      const turn = { id: `turn-${thread.turns.length}`, status: 'inProgress', items: [{ type: 'userMessage', content: params.input }] };
      thread.turns.push(turn);
      return { turn };
    }
    if (method === 'turn/steer') return { turnId: params.expectedTurnId };
    return {};
  }
}
const contract = { goal: 'Implement real target; preserve unknown bytes', context_pointers: ['src/x.ts:target'], acceptance: ['node --test'], autonomy: 'Continue through all acceptance' };
function world(adapters?: ConstructorParameters<typeof WishBridge>[3]) {
  const w = buildWorld(); const runs = new RunManager(w.rt);
  const controller = new FakeNative(w.rt); const auditor = new FakeNative(w.rt, true);
  const bridge = new WishBridge(w.rt, runs, { controller, auditor }, adapters);
  return { w, runs, controller, auditor, bridge, a: { workspace: w.root }, cleanup: () => { bridge.close(); rmrf(w.root); } };
}

test('wish status and interrupt preserve unknown audit locks until persisted PID absence is confirmed', async () => {
  for (const [name, hasTurn] of [['wish_status', true], ['wish_interrupt', false]] as const) {
    const x = world();
    let ephemeral: WishBridge | undefined;
    try {
      await x.bridge.call('wish_bind', x.a);
      await x.bridge.call('wish_send', { ...x.a, ...contract });
      if (!hasTurn) x.auditor.turnFailure = new NativeError('transport start receipt lost', true);
      const audit = x.bridge.call('wish_audit', { ...x.a, ...contract });
      if (hasTurn) {
        const review = await audit;
        x.runs.nativeEvent(review.evidence.run_id, { kind: 'error', text: 'transport lost' }, { status: 'unknown' });
      } else await assert.rejects(audit, /start receipt lost/);
      const args = { ...x.a, audit: true };
      assert.equal((await x.bridge.call('wish_status', { ...args, refresh: false })).status, 'unknown');
      if (!hasTurn) assert.equal((await x.bridge.call('wish_interrupt', args)).status, 'unknown');
      await x.bridge.close();
      x.w.rt.config.loop_enabled = hasTurn;
      const storeFile = path.join(x.w.rt.home, 'wish-bindings.json');
      const state = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      const target = Object.values<any>(state.bindings)[0].audits[0];
      const fixturePid = 34567;
      let probeCode: string | undefined;
      const probes: number[] = [];
      const reopen = () => new WishBridge(x.w.rt, new RunManager(x.w.rt), {
        controller: x.controller, auditor: new CliAuditClient(x.w.rt, pid => {
          probes.push(pid);
          if (probeCode) throw Object.assign(new Error('fixture process probe'), { code: probeCode });
        }),
      });
      const nextSend = { ...x.a, ...contract, goal: 'Advance the Controller' };
      for (const pid of [undefined, -fixturePid]) {
        target.auditPid = pid;
        fs.writeFileSync(storeFile, JSON.stringify(state));
        ephemeral = reopen();
        assert.equal((await ephemeral.call(name, args)).status, 'unknown');
        await assert.rejects(ephemeral.call('wish_send', nextSend), /audit is still active\/UNKNOWN/);
        await ephemeral.close();
      }
      assert.deepEqual(probes, []);
      target.auditPid = fixturePid;
      fs.writeFileSync(storeFile, JSON.stringify(state));
      ephemeral = reopen();
      for (const code of [undefined, 'EPERM', 'EIO']) {
        probeCode = code;
        const pending = await ephemeral.call(name, args);
        assert.equal(pending.status, 'unknown');
        assert.equal(pending.interrupt_requested, undefined);
        await assert.rejects(ephemeral.call('wish_send', nextSend), /audit is still active\/UNKNOWN/);
      }
      probeCode = 'ESRCH';
      const reconciled = await ephemeral.call(name, args);
      assert.equal(reconciled.status, 'failed');
      assert.equal(reconciled.interrupt_requested, undefined);
      assert.match(reconciled.risks.join(' '), /process exit confirmed/);
      assert.deepEqual(probes, Array(4).fill(fixturePid));
      const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      assert.equal(Object.values<any>(saved.bindings)[0].audits[0].auditPid, undefined);
      assert.equal((await ephemeral.call('wish_status', { ...args, refresh: false })).status, 'failed');
      assert.equal((await ephemeral.call('wish_interrupt', args)).status, 'failed');
      const next = await ephemeral.call('wish_send', nextSend);
      assert.ok(next.turn_id);
    } finally { await ephemeral?.close(); x.cleanup(); }
  }
});

test('a prepared CLI audit thread without a spawned process supplies no exit evidence', async () => {
  const x = world();
  const auditor = new CliAuditClient(x.w.rt, () => assert.fail('No PID should be probed'));
  auditor.assertAuditConfig = async () => ({ configured_mcp_servers_disabled: 0, foreign_depth: 1 });
  let bridge: WishBridge | undefined;
  try {
    await x.bridge.call('wish_bind', x.a);
    await x.bridge.call('wish_send', { ...x.a, ...contract });
    await x.bridge.close();
    x.w.rt.config.loop_enabled = true;
    bridge = new WishBridge(x.w.rt, x.runs, { controller: x.controller, auditor });
    const { thread } = await auditor.request('thread/start', { cwd: x.a.workspace, sandbox: 'read-only', approvalPolicy: 'never' });
    const runId = x.runs.beginNative(x.a.workspace, thread.id, 'Fixture audit', 'read-only');
    x.runs.nativeEvent(runId, { kind: 'error', text: 'Dispatch uncertain' }, { status: 'unknown' });
    Object.values(bridge.bindings)[0].audits.push({ threadId: thread.id, runId, receipts: [] });
    for (const name of ['wish_status', 'wish_interrupt']) {
      assert.equal((await bridge.call(name, { ...x.a, audit: true })).status, 'unknown');
    }
    await assert.rejects(bridge.call('wish_send', { ...x.a, ...contract, goal: 'Advance with an unresolved audit' }), /audit is still active\/UNKNOWN/);
  } finally { await bridge?.close(); x.cleanup(); }
});

test('wish: acknowledged same-contract handoff changes caller without a native redispatch', async () => {
  const x = world();
  let reopened: WishBridge | undefined;
  try {
    const a = { client_kind: 'claude-code', client_name: 'Claude Code', caller_session_id: 'claude-session', caller_cwd: x.w.root };
    const b = { client_kind: 'dsh', client_name: 'DSH', caller_session_id: 'dsh-session', caller_cwd: x.w.workspace };
    assert.equal((await x.bridge.call('wish_bind', x.a, a)).last_dispatcher, undefined);
    const first = await x.bridge.call('wish_send', { ...x.a, ...contract }, a);
    assert.deepEqual(first.last_dispatcher, { ...a, dispatched_at: first.last_dispatcher.dispatched_at, session_source: 'caller' });
    const nativeDispatches = () => x.controller.calls.filter(({ method }) => method === 'turn/start' || method === 'turn/steer').length;
    const beforeReplay = nativeDispatches();
    const replayed = await x.bridge.call('wish_send', { ...x.a, ...contract }, b);
    assert.equal(replayed.deduplicated, true);
    assert.deepEqual(replayed.last_dispatcher, { ...b, dispatched_at: replayed.last_dispatcher.dispatched_at, session_source: 'caller', deduplicated: true });
    assert.equal(nativeDispatches(), beforeReplay);
    assert.deepEqual((await x.bridge.call('wish_send', { ...x.a, ...contract }, b)).last_dispatcher, replayed.last_dispatcher);
    const next = { ...x.a, ...contract, goal: 'A second authorized send' };
    x.controller.failure = new NativeError('native rejected the send');
    await assert.rejects(x.bridge.call('wish_send', next, a), /native rejected/);
    assert.deepEqual((await x.bridge.call('wish_status', { ...x.a, refresh: false })).last_dispatcher, replayed.last_dispatcher);
    x.controller.failure = undefined;
    const second = await x.bridge.call('wish_send', next, b);
    assert.equal(second.turn_id, first.turn_id);
    assert.deepEqual(second.last_dispatcher, { ...b, dispatched_at: second.last_dispatcher.dispatched_at, session_source: 'caller' });
    assert.ok(Number.isFinite(Date.parse(second.last_dispatcher.dispatched_at)));
    reopened = new WishBridge(x.w.rt, x.runs, { controller: x.controller, auditor: x.auditor });
    assert.deepEqual((await reopened.call('wish_status', { ...x.a, refresh: false })).last_dispatcher, second.last_dispatcher);
  } finally { reopened?.close(); x.cleanup(); }
});

test('wish context prep enriches native dispatch after caller-contract deduplication', async () => {
  let calls = 0;
  const extra = '.agent-memory/extra.md';
  const pinned = '.agent-memory/pinned.md';
  const x = world({ contextPrep: {
    getKey: () => 'fixture-api-key',
    fetcher: async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ memory_paths: [pinned, extra, extra], identity_items: [] }) } }] });
    },
  } });
  try {
    fs.mkdirSync(path.join(x.a.workspace, '.agent-memory'));
    fs.writeFileSync(path.join(x.a.workspace, '.agent-memory', 'INDEX.md'), '- [Extra](extra.md)\n');
    for (const file of [extra, pinned]) fs.writeFileSync(path.join(x.a.workspace, file), 'Memory\n');
    const callerContract = { ...contract, context_pointers: [...contract.context_pointers, pinned] };
    await x.bridge.call('wish_bind', x.a);
    await x.bridge.call('wish_send', { ...x.a, ...callerContract });
    assert.equal(calls, 1);
    const native = x.controller.calls.find(({ method }) => method === 'turn/start')!;
    assert.deepEqual(JSON.parse(native.params.input[0].text), { ...callerContract, context_pointers: [...callerContract.context_pointers, extra] });
    const binding = Object.values(x.bridge.bindings)[0];
    assert.deepEqual(binding.contract, callerContract);
    assert.equal(binding.receipts.find(r => r.kind === 'start')?.fingerprint, crypto.createHash('sha256')
      .update(JSON.stringify({ name: 'wish_send', contract: contractOf(callerContract) })).digest('hex'));
    assert.equal((await x.bridge.call('wish_send', { ...x.a, ...callerContract })).deduplicated, true);
    assert.equal(calls, 1);
    await x.bridge.call('wish_audit', { ...x.a, ...callerContract });
    assert.equal(calls, 1);
  } finally { x.cleanup(); }
});

test('wish: one persisted Controller across clients; resume failure preserves original binding', async () => {
  const x = world();
  try {
    const prepared = await x.bridge.call('wish_bind', x.a);
    assert.equal(prepared.binding_ready, true);
    assert.equal(prepared.pending_session.status, 'awaiting_first_send');
    assert.equal(prepared.thread_id, null);
    assert.equal(x.controller.threads.size, 0);
    const b = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const next = new WishBridge(x.w.rt, x.runs, { controller: x.controller, auditor: x.auditor });
    assert.equal((await next.call('wish_bind', x.a)).thread_id, b.thread_id);
    x.controller.failure = new Error('resume unavailable'); next.attached.clear();
    const before = fs.readFileSync(next.file, 'utf8');
    await assert.rejects(next.call('wish_bind', x.a), /unavailable/);
    assert.equal(fs.readFileSync(next.file, 'utf8'), before);
    assert.equal(x.controller.calls.filter((c) => c.method === 'thread/start').length, 1);
  } finally { x.cleanup(); }
});
test('wish: real-path and Git-subdirectory aliases select the same legacy binding', async () => {
  const x = world();
  try {
    execFileSync('git', ['init', '-q', x.w.workspace]);
    const child = fs.mkdtempSync(path.join(x.w.workspace, 'wish-child-'));
    const alias = path.join(x.w.root, 'workspace-junction');
    fs.symlinkSync(child, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await x.bridge.call('wish_bind', { workspace: child });
    const b = await x.bridge.call('wish_send', { workspace: x.w.workspace, ...contract });
    const saved = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const originalKey = Object.keys(saved.bindings)[0];
    const legacyKey = crypto.createHash('sha256').update(`${process.platform === 'win32' ? child.toLowerCase() : child}\nmain`).digest('hex');
    saved.bindings[legacyKey] = saved.bindings[originalKey]; delete saved.bindings[originalKey];
    fs.writeFileSync(x.bridge.file, JSON.stringify(saved));
    const resumed = new WishBridge(x.w.rt, x.runs, { controller: x.controller, auditor: x.auditor });
    assert.equal((await resumed.call('wish_bind', { workspace: x.w.workspace, session_mode: 'resume' })).thread_id, b.thread_id);
    assert.equal((await resumed.call('wish_bind', { workspace: alias })).thread_id, b.thread_id);
    assert.equal(x.controller.calls.filter((c) => c.method === 'thread/start').length, 1);
  } finally { x.cleanup(); }
});
test('wish: workspace registration preserves unknown Observatory config bytes and reuses a Git subdirectory', () => {
  const x = world();
  try {
    execFileSync('git', ['init', '-q', x.w.workspace]);
    const child = fs.mkdtempSync(path.join(x.w.workspace, 'wish-child-'));
    const prefix = '\uFEFF{\r\n  "unknown" : { "newer-client" : [ 2,  1 ] },\r\n  "thalirisWorkspaces" : [';
    const suffix = '],\r\n  "other" : "值  "\r\n}\r\n';
    const config = x.w.rt.configPath;
    fs.writeFileSync(config, prefix + suffix);
    const root = identifyWorkspace(x.w.workspace);
    const merged = mergeObservatoryWorkspace(x.w.rt, root, root.cwd);
    assert.equal(merged.registration, 'registered');
    assert.deepEqual(fs.readFileSync(merged.backup!), Buffer.from(prefix + suffix));
    const text = fs.readFileSync(config, 'utf8');
    assert.equal(text, prefix + JSON.stringify(root.cwd) + suffix);
    const matched = mergeObservatoryWorkspace(x.w.rt, identifyWorkspace(child), child);
    assert.equal(matched.registration, 'existing');
    assert.equal(matched.workspace, root.cwd);
    assert.equal(fs.readFileSync(config, 'utf8'), text);
    assert.ok(x.w.rt.config.thalirisWorkspaces.includes(root.cwd));
    fs.writeFileSync(config, '{"thalirisWorkspaces":[],"thalirisWorkspaces":[]}');
    assert.throws(() => mergeObservatoryWorkspace(x.w.rt, root, root.cwd), /Unsupported/);
    assert.equal(fs.readFileSync(config, 'utf8'), '{"thalirisWorkspaces":[],"thalirisWorkspaces":[]}');
  } finally { x.cleanup(); }
});
test('wish: binds a Desktop project from a Git child and registers unmatched current paths in both registries', async () => {
  const x = world();
  try {
    execFileSync('git', ['init', '-q', x.w.workspace]);
    const child = fs.mkdtempSync(path.join(x.w.workspace, 'wish-child-'));
    const root = identifyWorkspace(x.w.workspace).cwd;
    x.controller.projects.set('existing', { id: 'already-on-desktop', roots: [{ path: root }] });
    const fromChild = await x.bridge.call('wish_bind', { workspace: child });
    assert.equal(fromChild.workspace_registration.desktop.registration, 'existing');
    assert.equal(fromChild.workspace_registration.desktop.project_id, 'already-on-desktop');
    assert.equal(x.controller.threads.size, 0);
    const first = await x.bridge.call('wish_send', { workspace: root, ...contract });
    assert.deepEqual(x.controller.calls.find((call) => call.method === 'thread/start')?.params, { cwd: root, projectId: 'already-on-desktop' });
    assert.equal((await x.bridge.call('wish_bind', { workspace: root })).thread_id, first.thread_id);
    assert.equal(x.controller.calls.filter((call) => call.method === 'project/create').length, 0);
    const extra = identifyWorkspace(fs.mkdtempSync(path.join(x.w.root, 'extra-'))).cwd;
    const [one, two] = await Promise.all([
      x.bridge.call('wish_bind', { workspace: extra, session: 'one' }),
      x.bridge.call('wish_bind', { workspace: extra, session: 'two' }),
    ]);
    assert.equal(one.workspace_registration.desktop.registration, 'registered');
    assert.equal(one.workspace_registration.observatory.registration, 'registered');
    assert.equal(one.workspace_registration.desktop.project_id, two.workspace_registration.desktop.project_id);
    const created = x.controller.calls.filter((call) => call.method === 'project/create');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].params.roots, [{ path: extra }]);
    assert.equal((await x.controller.listProjects()).filter((project) => project.roots[0]?.path === extra).length, 1);
    assert.ok(JSON.parse(fs.readFileSync(x.w.rt.configPath, 'utf8')).thalirisWorkspaces.includes(extra));
  } finally { x.cleanup(); }
});
test('wish: new archives the complete task and review, keeping old active turns observable and interruptible', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const work = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const review = await x.bridge.call('wish_audit', { ...x.a, ...contract });
    const page = await x.bridge.call('wish_events', x.a);
    const startIndex = x.controller.calls.length;
    const stored = () => JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const prior = stored().bindings;
    const prepared = await x.bridge.call('wish_bind', { ...x.a, session_mode: 'new' });
    assert.equal(prepared.thread_id, work.thread_id);
    assert.equal(prepared.pending_session.status, 'awaiting_first_send');
    assert.deepEqual(stored().bindings, prior);
    assert.deepEqual(prepared.archived_sessions, []);
    assert.deepEqual(x.controller.calls.slice(startIndex).map((c) => c.method), ['project/list']);
    // The very same contract belongs to a new dispatch after an explicit switch.
    const newWork = await x.bridge.call('wish_send', { ...x.a, ...contract });
    assert.notEqual(newWork.thread_id, work.thread_id);
    assert.notEqual(newWork.evidence.run_id, work.evidence.run_id);
    assert.deepEqual(x.controller.calls.slice(startIndex).map((c) => c.method), ['project/list', 'thread/start', 'turn/start']);
    assert.deepEqual(JSON.parse(x.controller.calls.at(-1)!.params.input[0].text), contract);
    const next = await x.bridge.call('wish_status', { ...x.a, refresh: false });
    assert.equal(next.thread_id, newWork.thread_id);
    assert.equal(next.pending_session, undefined);
    const archived = next.archived_sessions[0];
    assert.equal(archived.thread_id, work.thread_id);
    assert.equal(archived.reason, 'new-session');
    assert.deepEqual(archived.runs.map((r: any) => r.observatory_path), [work, review].map((r) => r.evidence.observatory_path));
    const disk = stored().retiredBindings[0];
    assert.equal(disk.eventCursor, page.next_cursor);
    assert.equal(disk.receipts[0].runId, work.evidence.run_id);
    assert.equal(disk.audits[0].receipts[0].runId, review.evidence.run_id);

    const runs = new RunManager(x.w.rt);
    const controller = new FakeNative(x.w.rt);
    const auditor = new FakeNative(x.w.rt, true);
    controller.threads = x.controller.threads; auditor.threads = x.auditor.threads;
    const recovered = new WishBridge(x.w.rt, runs, { controller, auditor });
    const afterRestart = await recovered.call('wish_status', x.a);
    assert.equal(afterRestart.thread_id, next.thread_id);
    assert.equal(runs.get(work.evidence.run_id)?.status, 'running');
    assert.equal(runs.get(review.evidence.run_id)?.status, 'running');
    await runs.stop(work.evidence.run_id);
    await runs.stop(review.evidence.run_id);
    assert.deepEqual(controller.calls.at(-1), { method: 'turn/interrupt', params: { threadId: work.thread_id, turnId: work.turn_id } });
    assert.deepEqual(auditor.calls.at(-1), { method: 'turn/interrupt', params: { threadId: review.thread_id, turnId: review.turn_id } });
    controller.emit('notification', { method: 'turn/completed', params: { threadId: work.thread_id, turn: { id: work.turn_id, status: 'interrupted' } } });
    assert.equal(runs.get(work.evidence.run_id)?.status, 'stopped');
    assert.equal(runs.get(newWork.evidence.run_id)?.status, 'running');
  } finally { x.cleanup(); }
});
test('wish: rejected thread or first real turn retains the old binding until a successful retry', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const work = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const stored = () => JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const before = stored().bindings;
    await x.bridge.call('wish_bind', { ...x.a, session_mode: 'new' });
    x.controller.failure = new NativeError('native start rejected');
    await assert.rejects(x.bridge.call('wish_send', { ...x.a, ...contract }), /start rejected/);
    assert.deepEqual(stored().bindings, before);
    assert.deepEqual(stored().retiredBindings, []);
    x.controller.failure = undefined;
    x.controller.turnFailure = new NativeError('turn rejected');
    await assert.rejects(x.bridge.call('wish_send', { ...x.a, ...contract }), /turn rejected/);
    assert.deepEqual(stored().bindings, before);
    assert.deepEqual(stored().pendingBindings, {});
    const failed = stored().retiredBindings[0];
    assert.notEqual(failed.threadId, work.thread_id);
    assert.equal(failed.retirement_kind, 'failed-new-session');
    assert.match(failed.replacement_reason, /rejected .*first turn/i);
    assert.equal((await x.bridge.call('wish_status', { ...x.a, refresh: false })).thread_id, work.thread_id);
    x.controller.turnFailure = undefined;
    assert.notEqual((await x.bridge.call('wish_send', { ...x.a, ...contract })).thread_id, work.thread_id);
    assert.deepEqual(stored().retiredBindings.map((binding: any) => [binding.threadId, binding.retirement_kind]),
      [[failed.threadId, 'failed-new-session'], [work.thread_id, 'new-session']]);
  } finally { x.cleanup(); }
});
test('wish: UNKNOWN first turn survives restart, ignores unrelated history and promotes exact native evidence once', async () => {
  const x = world();
  let reopened: WishBridge | undefined;
  try {
    await x.bridge.call('wish_bind', x.a);
    const first = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const stored = () => JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    const before = stored().bindings;
    await x.bridge.call('wish_bind', { ...x.a, session_mode: 'new' });
    x.bridge.close();
    x.controller.removeAllListeners(); x.auditor.removeAllListeners();
    reopened = new WishBridge(x.w.rt, new RunManager(x.w.rt), { controller: x.controller, auditor: x.auditor });
    x.controller.turnFailure = new NativeError('turn response lost', true);
    const task = { ...x.a, ...contract, goal: 'New independent task' };
    await assert.rejects(reopened.call('wish_send', task), /lost/);
    assert.deepEqual(stored().bindings, before);
    assert.deepEqual(stored().retiredBindings, []);
    const state = await reopened.call('wish_status', { ...x.a, refresh: false });
    assert.equal(state.thread_id, first.thread_id);
    assert.equal(state.pending_session.status, 'unknown');
    assert.equal((await reopened.call('wish_send', task)).deduplicated, true);
    await assert.rejects(reopened.call('wish_send', { ...task, goal: 'another task' }), /unresolved/);
    const thread = x.controller.threads.get(state.pending_session.thread_id);
    thread.turns.push({ id: 'unmatched', status: 'completed', items: [] });
    reopened.close();
    x.controller.removeAllListeners(); x.auditor.removeAllListeners();
    reopened = new WishBridge(x.w.rt, new RunManager(x.w.rt), { controller: x.controller, auditor: x.auditor });
    assert.equal((await reopened.call('wish_status', x.a)).thread_id, first.thread_id);
    assert.equal((await reopened.call('wish_status', x.a)).pending_session.status, 'unknown');
    const runId = state.pending_session.observatory_path.split('/').at(-1);
    thread.turns.push({ id: 'recovered', status: 'inProgress', items: [{ type: 'userMessage', content: [{ text: reopened.runs.get(runId)?.prompt }] }] });
    const recovered = await reopened.call('wish_status', x.a);
    assert.equal(recovered.binding_ready, true);
    assert.equal(recovered.thread_id, state.pending_session.thread_id);
    assert.equal(recovered.pending_session, undefined);
    assert.equal(recovered.archived_sessions[0].thread_id, first.thread_id);
    assert.equal((await reopened.call('wish_send', task)).deduplicated, true);
    assert.equal(stored().retiredBindings.length, 1);
    assert.deepEqual(stored().pendingNewSessions, {});
  } finally { reopened?.close(); x.cleanup(); }
});
test('wish: in-flight first dispatch is exclusive and malformed acknowledgement needs matching native evidence', async () => {
  const x = world();
  const entered = Promise.withResolvers<any>();
  const response = Promise.withResolvers<any>();
  try {
    await x.bridge.call('wish_bind', x.a);
    x.controller.turnResponse = async (params) => { entered.resolve(params); return response.promise; };
    const task = { ...x.a, ...contract };
    const sending = x.bridge.call('wish_send', task);
    const native = await entered.promise;
    const stored = () => JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    assert.deepEqual(stored().bindings, {});
    assert.equal(Object.values(stored().pendingBindings).length, 1);
    await assert.rejects(x.bridge.call('wish_send', task), /in progress/);
    response.resolve({ turn: { id: '  ' } });
    await assert.rejects(sending, /acknowledgement/);
    assert.deepEqual(stored().bindings, {});
    const event = (id: string, content: any[]) => x.controller.emit('notification', {
      method: 'turn/started', params: { threadId: native.threadId, turn: { id, items: [{ type: 'userMessage', content }] } },
    });
    event('unrelated', [...native.input, { type: 'text', text: 'other task' }]);
    assert.deepEqual(stored().bindings, {});
    event('real-turn', native.input);
    const current = await x.bridge.call('wish_status', { ...x.a, refresh: false });
    assert.equal(current.thread_id, native.threadId);
    assert.equal(current.turn_id, 'real-turn');
    assert.equal(current.status, 'running');
    assert.equal(current.pending_session, undefined);
    assert.equal((await x.bridge.call('wish_send', task)).deduplicated, true);
    assert.equal(x.controller.calls.filter(({ method }) => method === 'turn/start').length, 1);
  } finally { response.resolve({}); x.cleanup(); }
});

test('wish: callback resolution before stale native flags clear leaves the terminal receipt unblocked', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const run = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const params = { threadId: run.thread_id, turnId: run.turn_id };
    const event = (method: string, fields: any) => x.controller.emit('notification', { method, params: { ...params, ...fields } });
    event('thread/status/changed', { status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
    x.controller.emit('callback', { id: 77, method: 'item/commandExecution/requestApproval', params });
    event('serverRequest/resolved', { requestId: 77 });
    event('turn/completed', { turn: { id: run.turn_id, status: 'completed' } });
    const state = await x.bridge.call('wish_status', { ...x.a, refresh: false });
    assert.equal(state.receipts[0].waitingForHuman, false);
    assert.equal(state.status, 'exited');
  } finally { x.cleanup(); }
});
test('wish: identical retries deduplicated; corrections steer original native turn; interrupt ACK is nonterminal', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const first = await x.bridge.call('wish_send', { ...x.a, ...contract });
    assert.equal((await x.bridge.call('wish_send', { ...x.a, ...contract })).deduplicated, true);
    const corrected = await x.bridge.call('wish_send', { ...x.a, ...contract, goal: 'Correct the same target' });
    assert.equal(corrected.thread_id, first.thread_id);
    assert.equal(x.controller.calls.at(-1)?.method, 'turn/steer');
    const stopped = await x.bridge.call('wish_interrupt', x.a);
    assert.equal(stopped.interrupt_requested, true); assert.equal(stopped.status, 'running');
    x.controller.emit('notification', { method: 'turn/completed', params: { threadId: first.thread_id, turn: { id: first.turn_id, status: 'interrupted' } } });
    assert.equal((await x.bridge.call('wish_status', { ...x.a, refresh: false })).status, 'stopped');
  } finally { x.cleanup(); }
});
test('wish: ambiguous RPC result retained UNKNOWN and cannot duplicate dispatch', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    x.controller.turnFailure = new NativeError('response lost', true);
    await assert.rejects(x.bridge.call('wish_send', { ...x.a, ...contract }), /lost/);
    const retry = await x.bridge.call('wish_send', { ...x.a, ...contract });
    assert.equal(retry.deduplicated, true); assert.equal(retry.status, 'unknown');
    assert.equal(x.controller.calls.filter((c) => c.method === 'turn/start').length, 1);
    assert.equal(JSON.parse(fs.readFileSync(x.bridge.file, 'utf8')).version, 1);
  } finally { x.cleanup(); }
});
test('wish: fresh readonly audit without resume/fork/history, linked evidence in existing Observatory run', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const main = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const audit = await x.bridge.call('wish_audit', { ...x.a, ...contract });
    assert.notEqual(audit.thread_id, main.thread_id);
    assert.equal(audit.controller_thread_id, main.thread_id);
    assert.deepEqual(x.auditor.calls[0], { method: 'config/read', params: { cwd: x.w.root, includeLayers: false } });
    assert.deepEqual(x.auditor.calls[1], { method: 'thread/start', params: { cwd: x.w.root, sandbox: 'read-only', approvalPolicy: 'never', dynamicTools: [inspectionTool] } });
    assert.ok(!x.auditor.calls.some((c) => /resume|fork/.test(c.method)));
    const input = x.auditor.calls[2].params.input[0].text;
    assert.ok(input.includes('PASS / FAIL')); assert.ok(!input.includes('main_thread_chat_history'));
    x.auditor.emit('notification', { method: 'item/completed', params: { threadId: audit.thread_id, item: { type: 'agentMessage', text: 'FAIL src/x.ts:2 missing evidence' } } });
    const status = await x.bridge.call('wish_status', { ...x.a, audit: true, refresh: false });
    assert.match(status.delta, /FAIL/);
    assert.ok(x.runs.backlog(status.evidence.run_id).length > 0);
    assert.ok(fs.existsSync(path.join(x.runs.dir, status.evidence.run_id, 'events.jsonl')));
  } finally { x.cleanup(); }
});
test('wish: client callbacks surface waiting state, never completed; global auth params redacted', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a); const run = await x.bridge.call('wish_send', { ...x.a, ...contract });
    x.controller.emit('callback', { id: 8, method: 'item/commandExecution/requestApproval', params: { threadId: run.thread_id, command: 'write x' } });
    const state = await x.bridge.call('wish_status', { ...x.a, refresh: false });
    assert.equal(state.status, 'waiting_approval'); assert.equal(state.pending_callbacks.length, 1);
    await assert.rejects(x.bridge.call('wish_send', { ...x.a, ...contract, goal: 'while blocked' }), /pending/);
    x.controller.emit('callback', { id: 9, method: 'account/chatgptAuthTokens/refresh', params: { secret: 'never return' } });
    const global = await x.bridge.call('wish_status', { ...x.a, refresh: false });
    assert.ok(!JSON.stringify(global).includes('never return'));
    assert.equal(global.pending_callbacks.length, 2);
  } finally { x.cleanup(); }
});
test('wish: frontend status has a caller and audit scoped semantic cooldown and no event waits', async t => {
  const x = world();
  t.after(x.cleanup);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const config = x.w.rt.config.wish_loop!;
  config.status_cooldown_ms = 60;
  const frontend = { client_kind: 'claude-code', client_name: 'Claude Code', caller_session_id: 'a', caller_cwd: x.w.root };
  const lookup = { ...x.a, refresh: false, wait_ms: 250 };
  await x.bridge.call('wish_bind', x.a);
  const controller = await x.bridge.call('wish_send', { ...x.a, ...contract }, frontend);
  const event = 'event:' + controller.evidence.run_id;
  const status = x.bridge.call('wish_status', lookup, frontend);
  assert.equal(x.runs.listenerCount(event), 0);
  assert.equal((await status).status, 'running');

  const binding = Object.values(x.bridge.bindings)[0];
  binding.last_dispatcher!.dispatched_at = '2026-01-01T00:00:00Z';
  x.runs.nativeEvent(controller.evidence.run_id, { kind: 'other', text: 'Transport observation' });
  now += 13;
  assert.deepEqual(await x.bridge.call('wish_status', lookup, { ...frontend, client_name: ' Claude Code ' }), {
    status: 'UNCHANGED', unchanged: true, workspace: controller.workspace, session: 'main', thread_id: controller.thread_id,
    controller_status: 'running', cooldown_remaining_ms: 47,
    message: 'UNCHANGED: 状态自上次查询以来无变化，请立即结束本回合，等待后台自动唤醒或用户下一次询问，勿继续轮询 wish_status。',
  });
  assert.equal((await x.bridge.call('wish_status', lookup, { ...frontend, caller_session_id: 'b' })).status, 'running');
  assert.equal((await x.bridge.call('wish_status', lookup, { ...frontend, client_kind: 'antigravity' })).status, 'running');
  await x.bridge.call('wish_bind', { ...x.a, session: 'second' });
  assert.equal((await x.bridge.call('wish_status', { ...lookup, session: 'second' }, frontend)).status, 'idle');

  const cli = x.bridge.call('wish_status', lookup, { client_kind: 'codex-cli' });
  assert.equal(x.runs.listenerCount(event), 1);
  x.runs.nativeEvent(controller.evidence.run_id, { kind: 'result', text: 'Observed result' });
  assert.equal((await cli).status, 'running');
  const audit = await x.bridge.call('wish_audit', { ...x.a, ...contract });
  const onAudit = { ...lookup, audit: true };
  assert.equal((await x.bridge.call('wish_status', onAudit, frontend)).thread_id, audit.thread_id);
  assert.equal((await x.bridge.call('wish_status', onAudit, frontend)).status, 'UNCHANGED');
  x.auditor.emit('notification', { method: 'turn/completed', params: { threadId: audit.thread_id,
    turn: { id: audit.turn_id, status: 'completed' } } });
  assert.equal((await x.bridge.call('wish_status', onAudit, frontend)).status, 'exited');
  const audit2 = await x.bridge.call('wish_audit', { ...x.a, ...contract, goal: 'An independent check' });
  assert.notEqual(audit2.thread_id, audit.thread_id);
  assert.equal((await x.bridge.call('wish_status', onAudit, frontend)).status, 'running');
  assert.equal((await x.bridge.call('wish_status', lookup, frontend)).status, 'running'); // Audit links changed.
  x.controller.emit('notification', { method: 'turn/completed', params: { threadId: controller.thread_id,
    turn: { id: controller.turn_id, status: 'completed' } } });
  assert.equal((await x.bridge.call('wish_status', lookup, frontend)).status, 'exited');
  assert.equal((await x.bridge.call('wish_status', lookup, frontend)).status, 'UNCHANGED');
  now += 60;
  assert.equal((await x.bridge.call('wish_status', lookup, frontend)).status, 'exited');

  config.frontend_wish_clients = ['gemini-cli'];
  assert.equal((await x.bridge.call('wish_status', lookup, frontend)).status, 'exited');
  const gemini = { client_kind: 'gemini-cli' };
  assert.equal((await x.bridge.call('wish_status', lookup, gemini)).status, 'exited');
  assert.equal((await x.bridge.call('wish_status', lookup, gemini)).status, 'UNCHANGED');
});

test('wish: large contracts preserve context and acceptance while required values remain validated', () => {
  const expanded = {
    goal: 'g'.repeat(20_001), autonomy: 'a'.repeat(20_001),
    context_pointers: Array.from({ length: 80 }, (_, index) => `src/file.ts:${index + 1}`),
    acceptance: Array.from({ length: 80 }, (_, index) => `criterion ${index + 1}`),
  };
  assert.deepEqual(contractOf(expanded), expanded);
  assert.throws(() => contractOf({ ...expanded, goal: ' ' }), /nonempty string/);
  assert.throws(() => contractOf({ ...expanded, acceptance: [] }), /acceptance criteria/);
  assert.throws(() => contractOf({ ...expanded, context_pointers: [null] }), /nonempty string/);
});

test('wish: compact MCP contract exposes four fields and dishonest-completion safeguards', () => {
  const send = wishTools.find((t) => t.name === 'wish_send')!;
  assert.deepEqual(send.inputSchema.required, ['workspace', 'goal', 'context_pointers', 'acceptance', 'autonomy']);
  const bind = wishTools.find((t) => t.name === 'wish_bind')!;
  assert.deepEqual(bind.inputSchema.required, ['workspace']);
  assert.deepEqual((bind.inputSchema.properties as any).session_mode.enum, ['resume', 'new']);
  assert.equal((bind.inputSchema.properties as any).session_mode.default, 'resume');
  assert.match((bind.inputSchema.properties as any).session_mode.description, /separate goal.*follow-up and correction/);
  assert.match(send.description, /one short status confirmation/);
  const wait = (wishTools.find((t) => t.name === 'wish_status')!.inputSchema.properties as any).wait_ms;
  assert.deepEqual([wait.type, wait.minimum, wait.maximum], ['integer', 0, 25000]);
  assert.match(wait.description, /CLI and lower-level executors/);
  assert.match(wait.description, /Ignored for configured frontends/);
  assert.match(wishRules, /不直接修改业务代码/);
  assert.match(wishRules, /不要轻信口头完成/);
  assert.match(wishRules, /证据不足判 FAIL/);
  assert.match(wishRules, /禁止循环调用 wish_status 或用 wait_ms 盯盘/);
  assert.match(wishTools.find((t) => t.name === 'wish_audit')!.description, /evidence insufficiency is FAIL/i);
  assert.match(wishTools.find((t) => t.name === 'wish_audit')!.description, /READONLY/);
});
test('wish: six engineering sections preserve the eight published MCP signatures', () => {
  const signatures = JSON.parse(JSON.stringify(wishTools, (key, value) => key === 'description' ? undefined : value));
  const str = { type: 'string' };
  const boolean = { type: 'boolean' };
  const strings = { type: 'array', items: str };
  const contract = { goal: str, context_pointers: strings, acceptance: { ...strings, minItems: 1 }, autonomy: str };
  const contractRequired = ['workspace', 'goal', 'context_pointers', 'acceptance', 'autonomy'];
  const signature = (name: string, properties: object = {}, required = ['workspace']) => ({
    name, inputSchema: { type: 'object', properties: { workspace: str, session: str, ...properties }, required, additionalProperties: false },
  });
  assert.deepEqual(signatures, [
    signature('wish_bind', { session_mode: { type: 'string', enum: ['resume', 'new'], default: 'resume' }, thread_id: str,
      replace_failed_empty_thread_id: str, replacement_reason: str }),
    signature('wish_send', contract, contractRequired),
    signature('wish_status', { audit: boolean, refresh: boolean, wait_ms: { type: 'integer', minimum: 0, maximum: 25000 } }),
    signature('wish_events', { audit: boolean, after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }),
    signature('wish_interrupt', { audit: boolean }),
    signature('wish_audit', contract, contractRequired),
    signature('wish_reply', { audit: boolean, callback_key: str, response: { type: 'object', additionalProperties: true } },
      ['workspace', 'callback_key', 'response']),
    signature('wish_release'),
  ]);
  const headings = ['Goal', 'Scope & Non-Goals', 'Context Pointers', 'Acceptance Criteria', 'Evidence Required', 'Autonomy & Stop Conditions'];
  for (const name of ['wish_send', 'wish_audit']) {
    const tool = wishTools.find((tool) => tool.name === name)!;
    for (const heading of headings) assert.ok(tool.description.includes(heading));
    const properties = tool.inputSchema.properties as unknown as Record<string, { description: string }>;
    assert.match(properties.goal.description, /Goal and Scope & Non-Goals/);
    assert.match(properties.context_pointers.description, /Context Pointers.*file:line/);
    assert.match(properties.acceptance.description, /Machine-checkable Acceptance Criteria.*exact validation commands/);
    assert.match(properties.autonomy.description, /Autonomy & Stop Conditions.*reversible assumptions.*Evidence Required.*native engineering/);
    assert.doesNotMatch([tool.description, ...Object.values(properties).map(({ description }) => description)].join(' '), /\bWISH_[A-Z_]+\b/);
  }
});

test('wish: setup replaces one shared rule block and preserves adjacent bytes', async () => {
  const { configureWishRules } = await import(new URL('../../scripts/setup-wish.mjs', import.meta.url).href);
  const begin = '<!-- thaliris-wish:begin -->';
  const end = '<!-- thaliris-wish:end -->';
  const pre = '\uFEFF# Existing rules  \r\n';
  const post = '\r\n\r\nRetain trailing whitespace \r\n';
  const text = configureWishRules(`${pre}${begin}\r\nold\r\n${end}${post}`, 'fixture');
  assert.ok(text.startsWith(pre + begin));
  assert.ok(text.endsWith(end + post));
  assert.match(text, /同一用户回合禁止循环调用 wish_status/);
  assert.match(text, /不直接修改业务代码/);
  assert.match(text, /不要轻信口头完成/);
  assert.match(text, /证据不足判 FAIL/);
  assert.equal(configureWishRules(text, 'fixture'), text);
  assert.throws(() => configureWishRules(`${text}\r\n${begin}`, 'fixture'), /Ambiguous/);
});
test('wish: event cursor persists automatically; historical terminal event cannot close a newer turn', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const first = await x.bridge.call('wish_send', { ...x.a, ...contract });
    x.controller.threads.get(first.thread_id).turns.at(-1).status = 'completed';
    x.controller.emit('notification', { method: 'turn/completed', params: { threadId: first.thread_id, turn: { id: first.turn_id, status: 'completed' } } });
    const next = await x.bridge.call('wish_send', { ...x.a, ...contract, goal: 'A separate next turn' });
    assert.notEqual(next.turn_id, first.turn_id);
    x.controller.emit('notification', { method: 'turn/completed', params: { threadId: first.thread_id, turn: { id: first.turn_id, status: 'completed' } } });
    assert.equal((await x.bridge.call('wish_status', { ...x.a, refresh: false })).status, 'running');
    const page = await x.bridge.call('wish_events', x.a);
    assert.ok(page.events.length > 0);
    const again = await x.bridge.call('wish_events', x.a);
    assert.equal(again.events.length, 0); assert.equal(again.next_cursor, page.next_cursor);
  } finally { x.cleanup(); }
});
test('wish: another audit cannot hide a still-running audit', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    await x.bridge.call('wish_send', { ...x.a, ...contract });
    await x.bridge.call('wish_audit', { ...x.a, ...contract });
    await assert.rejects(x.bridge.call('wish_audit', { ...x.a, ...contract, goal: 'A second simultaneous audit' }), /still active/);
    assert.equal(x.auditor.calls.filter((c) => c.method === 'thread/start').length, 1);
  } finally { x.cleanup(); }
});
test('wish: native audit reader reads external evidence and rejects credentials and mutations', async () => {
  const x = world();
  try {
    const file = path.join(x.w.root, 'review.txt'); fs.writeFileSync(file, 'alpha\nbeta\n');
    const result = await inspectWorkspace(x.w.root, { operation: 'read', path: file });
    assert.match(result.text!, /1: alpha\n2: beta/);
    await assert.rejects(inspectWorkspace(x.w.root, { operation: 'read', path: '.' }), /bounded text evidence/);
    fs.writeFileSync(path.join(x.w.root, 'auth.json'), 'private');
    await assert.rejects(inspectWorkspace(x.w.root, { operation: 'read', path: 'auth.json' }), /outside/);
    await assert.rejects(inspectWorkspace(x.w.root, { operation: 'task_start' }), /Unsupported/);
    const outside = path.join(x.w.root, 'external-evidence');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'result.md'), 'verified');
    fs.symlinkSync(outside, path.join(x.w.workspace, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
    const listing = await inspectWorkspace(x.w.workspace, { operation: 'list', path: 'outside-link' });
    assert.deepEqual(listing.entries?.map((entry) => entry.name), ['result.md']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'alpha\nbeta\n');
  } finally { x.cleanup(); }
});
test('wish: a preceding completed turn cannot resolve a lost new dispatch acknowledgement', async () => {
  const x = world();
  try {
    const thread = { id: 'prior-thread', turns: [{ id: 'prior-turn', status: 'completed', items: [] }] };
    x.controller.threads.set(thread.id, thread);
    const bound = await x.bridge.call('wish_bind', { ...x.a, thread_id: thread.id });
    x.controller.turnFailure = new NativeError('lost new dispatch', true);
    await assert.rejects(x.bridge.call('wish_send', { ...x.a, ...contract }), /lost/);
    x.controller.failure = undefined;
    const status = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(status.status, 'unknown'); assert.equal(status.thread_id, bound.thread_id);
    const retry = await x.bridge.call('wish_send', { ...x.a, ...contract });
    assert.equal(retry.deduplicated, true);
  } finally { x.cleanup(); }
});
test('wish: bootstrap digest covers resident body, excluding transport frame; truncation/tamper fail', () => {
  const body = '## Controller\n完整正文\n'; const bytes = Buffer.byteLength(body);
  const digest = crypto.createHash('sha256').update(body).digest('hex');
  const frame = `<!-- THALIRIS CONTROLLER GUIDANCE BEGIN -->\n${body}\n<!-- THALIRIS CONTROLLER GUIDANCE END sha256=${digest} utf8_bytes=${bytes} -->\n`;
  assert.equal(guidanceIntegrity(frame, digest, bytes).integrity, true);
  assert.equal(guidanceIntegrity(frame.slice(0, -30), digest, bytes).integrity, false);
  assert.equal(guidanceIntegrity(frame.replace('完整', '改变'), digest, bytes).integrity, false);
});

test('wish: audit MCP uses literal TOML keys and refuses an enabled effective server', async () => {
  assert.equal(
    auditMcpOverride(['writer', 'writer.with.dot', 'writer space', 'a"b', '__proto__', '许愿.检查'].map((name) => ({ name }))),
    'mcp_servers={"writer"={enabled=false},"writer.with.dot"={enabled=false},"writer space"={enabled=false},"a\\"b"={enabled=false},"__proto__"={enabled=false},"许愿.检查"={enabled=false}}',
  );
  assert.throws(() => auditMcpOverride([{ name: 42 }]), /inventory/);
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    await x.bridge.call('wish_send', { ...x.a, ...contract });
    x.auditor.effectiveMcp = { 'writer.with.dot': { enabled: true } };
    await assert.rejects(x.bridge.call('wish_audit', { ...x.a, ...contract }), /read-only tool isolation/);
    assert.deepEqual(x.auditor.calls.map((call) => call.method), ['config/read']);
  } finally { x.cleanup(); }
});

test('wish: install and discover a stable free MCP name without altering unknown bytes', async () => {
  const script = new URL('../../scripts/setup-wish.mjs', import.meta.url);
  const { configureWishServer, readWishServer } = await import(script.href);
  const server = { command: process.execPath, args: [fileURLToPath(new URL('../src/wish/mcp.ts', import.meta.url))], env: { OBSERVATORY_HOME: 'fixture' } };
  const codex = '"codex":  {"command":"my server","args":["other-codex-mcp.mjs"],"wide":98765432101234567890}';
  const fallback = `"thaliris-wish": {"command":"other-cli","args":${JSON.stringify(server.args)},"raw":"\\u4e2d"}`;
  const source = `\uFEFF{"mcpServers":{${codex}, ${fallback}}, "unrelated":  1e+15}\r\n`;
  const configured = configureWishServer(source, server);
  assert.equal(configured.name, 'thaliris-wish-2');
  assert.ok(configured.text.includes(`${codex}, ${fallback}`));
  assert.ok(configured.text.endsWith('}, "unrelated":  1e+15}\r\n'));
  assert.ok(configured.text.startsWith('\uFEFF'));
  assert.deepEqual(configureWishServer(configured.text, server), configured);
  assert.equal(configureWishServer('{"mcpServers":null}', server).name, 'codex');
  const x = world();
  try {
    const file = path.join(x.w.root, 'client.json');
    fs.writeFileSync(file, configured.text);
    assert.deepEqual(readWishServer(file), { name: configured.name, config: server });
    const legacyFile = new URL('../../dsh/agent-bridge/bin/codex-mcp.mjs', script);
    const original = JSON.stringify({ mcpServers: { codex: { command: 'node', args: [fileURLToPath(legacyFile)], env: { KEEP: 'user' } } } });
    const migrated = configureWishServer(original, server);
    assert.equal(migrated.name, 'codex');
    assert.equal(JSON.parse(migrated.text).mcpServers.codex.env.KEEP, 'user');
  } finally { x.cleanup(); }
});

test('wish: callback removal plus native active flags clear permits same-turn correction', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const started = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const { thread_id: threadId } = started;
    const state = () => x.bridge.call('wish_status', { ...x.a, refresh: false });
    const signal = (activeFlags: string[]) => x.controller.emit('notification', { method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags } } });
    const callback = (id: number) => x.controller.emit('callback', { id, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: started.turn_id } });
    const reply = async () => x.bridge.call('wish_reply', { ...x.a, callback_key: (await state()).pending_callbacks[0].key, response: { decision: 'accept' } });

    signal(['waitingOnApproval']); callback(1);
    assert.equal((await reply()).status, 'waiting_approval');
    signal([]);
    assert.equal((await state()).status, 'running');

    signal(['waitingOnApproval']); callback(2); signal([]);
    assert.equal((await state()).status, 'waiting_approval');
    assert.equal((await reply()).status, 'running');

    signal(['waitingOnApproval']); callback(3); signal([]);
    x.controller.emit('notification', { method: 'serverRequest/resolved', params: { threadId, requestId: 3 } });
    assert.equal((await state()).status, 'running');
    assert.equal((await state()).pending_callbacks.length, 0);

    const corrected = await x.bridge.call('wish_send', { ...x.a, ...contract, goal: 'Continue after approval' });
    assert.equal(corrected.turn_id, started.turn_id);
    assert.equal(x.controller.calls.at(-1)?.method, 'turn/steer');
    x.controller.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: started.turn_id, status: 'completed' } } });
    signal([]);
    assert.equal((await state()).status, 'exited');
  } finally { x.cleanup(); }
});

test('wish: recovery append retains persisted backlog and advances from the last disk sequence', () => {
  const x = world();
  try {
    const id = x.runs.beginNative(x.w.root, 'original', 'prompt', 'controller');
    x.runs.nativeEvent(id, { kind: 'other', text: 'disk 1' });
    x.runs.nativeEvent(id, { kind: 'other', text: 'disk 2' });
    const runFile = path.join(x.runs.dir, id, 'run.json');
    const disk = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    fs.writeFileSync(runFile, JSON.stringify({ ...disk, eventCount: 1 }));
    const log = path.join(x.runs.dir, id, 'events.jsonl');
    fs.appendFileSync(log, '{"truncated":');
    const restarted = new RunManager(x.w.rt);
    restarted.nativeEvent(id, { kind: 'other', text: 'live 3' });
    const expected = [[1, 'disk 1'], [2, 'disk 2'], [3, 'live 3']];
    assert.deepEqual(restarted.backlog(id).map((event) => [event.seq, event.text]), expected);
    assert.deepEqual(new RunManager(x.w.rt).backlog(id).map((event) => [event.seq, event.text]), expected);
  } finally { x.cleanup(); }
});

test('wish: stopping an old audit run cannot interrupt the newer audit', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    await x.bridge.call('wish_send', { ...x.a, ...contract });
    const old = await x.bridge.call('wish_audit', { ...x.a, ...contract });
    const turn = x.auditor.threads.get(old.thread_id).turns.at(-1);
    turn.status = 'completed';
    x.auditor.emit('notification', { method: 'turn/completed', params: { threadId: old.thread_id, turn } });
    const current = await x.bridge.call('wish_audit', { ...x.a, ...contract, goal: 'Review subsequent changes' });
    const before = x.auditor.calls.length;
    assert.equal((await x.runs.stop(old.evidence.run_id))?.status, 'exited');
    assert.equal(x.auditor.calls.length, before);
    assert.equal((await x.runs.stop(current.evidence.run_id))?.status, 'running');
    assert.deepEqual(x.auditor.calls.at(-1), { method: 'turn/interrupt', params: { threadId: current.thread_id, turnId: current.turn_id } });
    const currentTurn = x.auditor.threads.get(current.thread_id).turns.at(-1);
    currentTurn.status = 'interrupted';
    x.auditor.emit('notification', { method: 'turn/completed', params: { threadId: current.thread_id, turn: currentTurn } });
    assert.equal(x.runs.get(current.evidence.run_id)?.status, 'stopped');
  } finally { x.cleanup(); }
});

test('wish: attach an existing active thread and address its real turn', async () => {
  const x = world();
  try {
    const id = 'existing-thread';
    x.controller.threads.set(id, { id, status: { type: 'active', activeFlags: [] }, turns: [
      { id: 'older-turn', status: 'completed', items: [] },
      { id: 'live-turn', status: 'inProgress', items: [] },
    ] });
    const bound = await x.bridge.call('wish_bind', { ...x.a, thread_id: id });
    assert.equal(bound.status, 'running');
    assert.equal(bound.turn_id, 'live-turn');
    assert.ok(bound.evidence.run_id);
    await assert.rejects(x.bridge.call('wish_bind', { ...x.a, replace_failed_empty_thread_id: id, replacement_reason: 'fixture' }), /exact empty/);
    const corrected = await x.bridge.call('wish_send', { ...x.a, ...contract });
    assert.equal(corrected.evidence.run_id, bound.evidence.run_id);
    assert.equal(x.controller.calls.at(-1)?.method, 'turn/steer');
    assert.equal(x.controller.calls.at(-1)?.params.expectedTurnId, 'live-turn');
    assert.ok((await x.bridge.call('wish_interrupt', x.a)).interrupt_requested);
    assert.deepEqual(x.controller.calls.at(-1), { method: 'turn/interrupt', params: { threadId: id, turnId: 'live-turn' } });
    assert.ok(!x.controller.calls.some((call) => call.method === 'thread/start' || call.method === 'turn/start'));
  } finally { x.cleanup(); }
});

test('wish: active resume without a live turn ID stays UNKNOWN until paginated evidence', async () => {
  const x = world();
  try {
    const id = 'existing-paginated-thread';
    const thread = { id, status: { type: 'active', activeFlags: [] }, turns: [{ id: 'older-turn', status: 'completed' }], pagedTurns: [] as any[] };
    x.controller.threads.set(id, thread);
    const bound = await x.bridge.call('wish_bind', { ...x.a, thread_id: id });
    assert.equal(bound.status, 'unknown');
    assert.equal(bound.turn_id, undefined);
    assert.equal((await x.bridge.call('wish_interrupt', x.a)).interrupt_requested, undefined);
    await assert.rejects(x.bridge.call('wish_send', { ...x.a, ...contract }), /UNKNOWN/);
    thread.pagedTurns.push({ id: 'live-paginated-turn', status: 'inProgress' });
    const reconciled = await x.bridge.call('wish_status', { ...x.a, refresh: true });
    assert.equal(reconciled.status, 'running');
    assert.equal(reconciled.turn_id, 'live-paginated-turn');
    assert.equal(reconciled.evidence.run_id, bound.evidence.run_id);
  } finally { x.cleanup(); }
});

test('wish: exact failed empty replacement preserves the retired READY binding', async () => {
  const x = world();
  try {
    const original = { thread_id: 'legacy-controller' };
    const key = crypto.createHash('sha256').update(`${process.platform === 'win32' ? x.w.root.toLowerCase() : x.w.root}\nmain`).digest('hex');
    x.bridge.bindings[key] = { workspace: x.w.root, session: 'main', threadId: original.thread_id, audits: [], bindingReady: true,
      receipts: [{ fingerprint: 'binding-handshake', runId: 'legacy-run', state: 'acknowledged' }] };
    x.controller.threads.set(original.thread_id, { id: original.thread_id, turns: [] });
    const replace = { ...x.a, replace_failed_empty_thread_id: original.thread_id, replacement_reason: 'Fixture authorization' };
    await assert.rejects(x.bridge.call('wish_bind', replace), /resumes successfully/);
    x.controller.threads.delete(original.thread_id);
    const prepared = await x.bridge.call('wish_bind', replace);
    assert.equal(prepared.thread_id, original.thread_id);
    assert.equal(prepared.pending_session.status, 'awaiting_first_send');
    assert.ok(!x.controller.calls.some(({ method }) => method === 'turn/start' || method === 'thread/start'));
    const changed = await x.bridge.call('wish_send', { ...x.a, ...contract });
    assert.notEqual(changed.thread_id, original.thread_id);
    assert.equal(changed.binding_ready, true);
    const saved = JSON.parse(fs.readFileSync(x.bridge.file, 'utf8'));
    assert.equal(saved.retiredBindings[0].threadId, original.thread_id);
    assert.equal(saved.retiredBindings[0].receipts[0].fingerprint, 'binding-handshake');
    assert.equal(saved.retiredBindings[0].replacement_reason, replace.replacement_reason);
  } finally { x.cleanup(); }
});

test('wish: audit tool callback requires the exact client, audit thread, and turn', async () => {
  const x = world();
  try {
    await x.bridge.call('wish_bind', x.a);
    const controller = await x.bridge.call('wish_send', { ...x.a, ...contract });
    const audit = await x.bridge.call('wish_audit', { ...x.a, ...contract });
    const invoke = (id: number, threadId: string, turnId: string, tool = 'readonly_inspect') =>
      x.auditor.emit('callback', { id, method: 'item/tool/call', params: { threadId, turnId, tool, callId: `call-${id}`, namespace: null, arguments: { operation: 'native_facts' } } });
    invoke(1, controller.thread_id, controller.turn_id);
    invoke(2, audit.thread_id, 'another-turn');
    invoke(3, audit.thread_id, audit.turn_id, 'unknown-tool');
    invoke(4, audit.thread_id, audit.turn_id, 'wish_read');
    invoke(5, audit.thread_id, audit.turn_id);
    assert.deepEqual(x.auditor.replies.map(({ result }) => result.success), [false, false, false, false, true]);
    const facts = JSON.parse(x.auditor.replies[4].result.contentItems[0].text);
    assert.equal(facts.inspection_scope, x.w.root);
    assert.equal(facts.sandbox.type, 'readOnly');
    assert.match(facts.foreign_marker, /^AGENT_BRIDGE_DEPTH=1 /);
    assert.deepEqual(facts.effective_config, { configured_mcp_servers_disabled: 0, foreign_depth: 1 });
  } finally { x.cleanup(); }
});

test('wish: fixed Git reader excludes parent workspaces and credentials from diffs', async () => {
  const x = world();
  try {
    const workspace = path.join(x.w.root, 'selected');
    fs.mkdirSync(workspace);
    const files = ['outside.txt', 'selected/evidence.txt', 'selected/.env.test', 'selected/AUTH.JSON', 'selected/sessions/chat.txt'];
    fs.mkdirSync(path.join(workspace, 'sessions'));
    const git = (...args: string[]) => execFileSync('git', ['-C', x.w.root, '-c', 'core.autocrlf=false', ...args], { windowsHide: true });
    git('init', '-q');
    for (const file of files) fs.writeFileSync(path.join(x.w.root, file), 'before\n');
    git('add', '--', ...files);
    git('-c', 'user.name=wish fixture', '-c', 'user.email=wish@example.invalid', 'commit', '-qm', 'original');
    for (const file of files) fs.writeFileSync(path.join(x.w.root, file), 'after\n');
    const result = await inspectWorkspace(workspace, { operation: 'git_diff' });
    assert.match(result.text!, /evidence\.txt[\s\S]*\+after/);
    assert.doesNotMatch(result.text!, /outside\.txt|\.env|auth\.json|sessions/i);
    const listed = await inspectWorkspace(workspace, { operation: 'list' });
    assert.deepEqual(listed.entries?.map((entry) => entry.name), ['evidence.txt']);
  } finally { x.cleanup(); }
});

test('official stdio transport restarts a fresh app-server and retries a rejected read exactly once', async () => {
  const w = buildWorld();
  const env = [process.env.HOME, process.env.USERPROFILE];
  process.env.HOME = process.env.USERPROFILE = w.root;
  const script = path.join(w.root, 'native-fixture.mjs');
  const launches = path.join(w.root, 'launches');
  fs.writeFileSync(script, [
    "import fs from 'node:fs'; import readline from 'node:readline';",
    "if (process.argv.slice(3).join(' ') !== 'app-server --stdio') process.exit(2);",
    "const file = process.argv[2]; fs.appendFileSync(file, '1'); const first = fs.statSync(file).size === 1;",
    "for await (const line of readline.createInterface({input:process.stdin})) {",
    "const {id,method} = JSON.parse(line); if (id == null) continue;",
    "if (method === 'initialize') console.log(JSON.stringify({id,result:{codexHome:process.env.CODEX_HOME}}));",
    "else if (first) console.log(JSON.stringify({id,error:{message:'401 session expired'}}));",
    "else console.log(JSON.stringify({id,result:{data:[],nextCursor:null}})); }",
  ].join('\n'));
  w.rt.config.codexCommand = [process.execPath, script, launches];
  w.rt.config.codexHome = path.join(os.homedir(), '.codex');
  const client = new NativeClient(w.rt);
  try {
    assert.deepEqual(await client.listProjects(), []);
    assert.equal(fs.readFileSync(launches, 'utf8'), '11');
  } finally {
    await client.closeAndWait();
    for (const [i,k] of ['HOME','USERPROFILE'].entries()) if (env[i] === undefined) delete process.env[k]; else process.env[k] = env[i];
    rmrf(w.root);
  }
});

test('acknowledged Antigravity dispatch fills indexed caller identity, explicit caller wins', async () => {
  const x = world();
  const root = path.join(x.w.root, 'ag-index');
  const id = crypto.randomUUID();
  const logs = path.join(root, 'brain', id, '.system_generated/logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(path.join(root, 'presence'));
  fs.writeFileSync(path.join(root, 'presence', id + '.lock'), '');
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date().toISOString(), workspace: x.a.workspace }));
  x.bridge.close();
  const bridge = new WishBridge(x.w.rt, x.runs, { controller: x.controller, auditor: x.auditor }, {
    dispatcherSession: (workspace, kind, excluded) => kind === 'antigravity' ? latestAntigravitySession(workspace, excluded, root) : undefined,
  });
  try {
    await bridge.call('wish_bind', x.a);
    const result = await bridge.call('wish_send', { ...x.a, ...contract }, { client_kind: 'antigravity' });
    assert.equal(result.last_dispatcher.caller_session_id, id);
    assert.equal(result.last_dispatcher.session_source, 'index');
    const explicit = await bridge.call('wish_send', { ...x.a, ...contract, goal: 'second request' }, { client_kind: 'antigravity', caller_session_id: 'caller' });
    assert.equal(explicit.last_dispatcher.caller_session_id, 'caller');
    assert.equal(explicit.last_dispatcher.session_source, 'caller');
  } finally { bridge.close(); x.cleanup(); }
});
