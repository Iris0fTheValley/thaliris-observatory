import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parse } from 'smol-toml';
import { RunManager } from '../src/runs/launcher.ts';
import { WishBridge } from '../src/wish/bridge.ts';
import { auditCliMcpOverride, CliAuditClient } from '../src/wish/cli-auditor.ts';
import { NativeClient } from '../src/wish/native.ts';
import { buildWorld, rmrf } from './helpers.ts';

const contract = { goal: 'Check independent evidence', context_pointers: ['repair.ts:1'], acceptance: ['Read applicable evidence'], autonomy: 'Audit current changes' };
const finding = { file: 'repair.ts', line: 1, issue: 'The fixture needs its local correction' };
const failure = 'FAIL\nrepair.ts:1\nREWORK_FINDINGS ' + JSON.stringify({ kind: 'code', spec_conflict: false, in_scope: true, findings: [finding] });
const inventory = [{ name: 'dot.server', enabled: true }, { name: 'quote"server', enabled: true }];

test('CLI audit overrides dotted and quoted MCP keys exactly and reserves its only enabled server', () => {
  const override = auditCliMcpOverride(inventory, { TEST: 'space \\ then "quote"' });
  const servers = parse(override).mcp_servers as Record<string, any>;
  assert.deepEqual(Object.keys(servers).sort(), ['dot.server', 'quote"server', 'readonly_inspect']);
  assert.deepEqual({ ...servers['dot.server'] }, { enabled: false });
  assert.deepEqual({ ...servers['quote"server'] }, { enabled: false });
  assert.equal(servers.readonly_inspect.command, process.execPath);
  assert.deepEqual(servers.readonly_inspect.enabled_tools, ['readonly_inspect']);
  assert.equal(servers.readonly_inspect.tools.readonly_inspect.approval_mode, 'approve');
  assert.equal(servers.readonly_inspect.env.TEST, 'space \\ then "quote"');
  assert.throws(() => auditCliMcpOverride([{ name: 'readonly_inspect' }], {}), /reserved/);
});

function fixture(t: TestContext, mode: 'answer' | 'hang' | 'finish-hang' = 'answer', answer = 'PASS\nEvidence verified') {
  const w = buildWorld({ codexHome: path.join(os.homedir(), '.codex') });
  t.after(() => rmrf(w.root));
  const workspace = path.join(w.root, 'checkout');
  fs.mkdirSync(workspace);
  execFileSync('git', ['init', '-q', workspace], { windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'repair.ts'), 'export const repair = false;\n');
  execFileSync('git', ['-C', workspace, 'add', 'repair.ts'], { windowsHide: true });
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture baseline'], { windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'auth.json'), 'private-value');
  const report = path.join(w.root, 'cli-process.json');
  const cli = path.join(w.root, 'fixture.mjs');
  fs.writeFileSync(cli, `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    import { parse } from ${JSON.stringify(import.meta.resolve('smol-toml'))};
    const argv = process.argv.slice(2);
    const override = argv.find(value => value.startsWith('mcp_servers='));
    const config = override && parse(override).mcp_servers;
    if (argv[0] === 'mcp') {
      console.log(JSON.stringify(!config ? ${JSON.stringify(inventory)} : Object.entries(config).map(([name, row]) => ({
        name, enabled: row.enabled, transport: row.enabled ? { type: 'stdio', command: row.command, args: row.args, env: row.env } : undefined
      }))));
    } else {
      assert.deepEqual(argv.slice(0, 9), ['exec','--ephemeral','--sandbox','read-only','--json','--skip-git-repo-check','-C',process.cwd(),'-c']);
      assert.ok(argv.includes('approval_policy="never"'));
      assert.equal(argv.at(-1), '-');
      assert.equal(process.env.AGENT_BRIDGE_DEPTH, '1');
      assert.equal(process.env.THALIRIS_FOREIGN_CHILD, undefined);
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      const prompt = Buffer.concat(chunks).toString();
      assert.ok(prompt);
      assert.doesNotMatch(prompt, /\\b(?:WISH_[A-Z_]+|wish_[a-z_]+)\\b/);
      const mode = ${JSON.stringify(mode)};
      const descendant = mode !== 'answer' && spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, descendant: descendant?.pid, receipt: config.readonly_inspect.env.AUDIT_INSPECTION_RECEIPT }));
      const event = data => console.log(JSON.stringify(data));
      event({ type: 'thread.started', thread_id: 'real-cli-id' });
      event({ type: 'turn.started' });
      if (mode !== 'hang') {
        event({ type: 'item.completed', item: { id: 'progress', type: 'agent_message', text: 'FAIL provisional' } });
        event({ type: 'item.completed', item: { id: 'final', type: 'agent_message', text: ${JSON.stringify(answer)} } });
        event({ type: 'turn.completed', usage: {} });
      }
      if (mode !== 'answer') setInterval(() => {}, 1000);
    }
  `);
  w.rt.config.codexCommand = [process.execPath, cli];
  return { w, workspace, report };
}

class ControllerFixture extends NativeClient {
  dispatched: string[] = [];
  override async connect() {}
  override close() {}
  override async request(method: string, params: any) {
    if (method === 'thread/resume' || method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'idle' }, turns: [] } };
    if (method === 'turn/start') {
      this.dispatched.push(params.input[0].text);
      return { turn: { id: 'controller-rework-turn' } };
    }
    throw new Error('Unexpected Controller request ' + method);
  }
}

async function eventually<T>(read: () => T | Promise<T>, matches: (value: T) => boolean) {
  const deadline = Date.now() + 10000;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    if (Date.now() >= deadline) assert.fail('Expected audit state was not observed');
    await delay(40);
  }
}

for (const verdict of ['PASS', 'FAIL'] as const) {
  test(`CLI JSONL produces a fresh ${verdict} verdict through the bridge and routes eligible rework to the Controller`, async (t) => {
    const { w, workspace, report } = fixture(t, 'answer', verdict === 'PASS' ? 'PASS\nEvidence verified' : failure);
    w.rt.config.loop_enabled = true;
    const runs = new RunManager(w.rt);
    const controller = new ControllerFixture(w.rt);
    const auditor = new CliAuditClient(w.rt);
    const bridge = new WishBridge(w.rt, runs, { controller, auditor });
    const threadId = 'existing-controller-thread';
    const runId = runs.beginNative(workspace, threadId, 'Existing Controller turn', 'controller');
    runs.nativeEvent(runId, { kind: 'result', text: 'Local work complete' }, { status: 'exited' });
    bridge.bindings.fixture = { threadId, runId, turnId: 'existing-controller-turn', workspace, session: 'main', contract,
      audits: [], receipts: [{ fingerprint: 'existing', kind: 'start', turnId: 'existing-controller-turn', state: 'acknowledged', runId }] };
    try {
      const submitted = await bridge.call('wish_audit', { workspace, ...contract });
      assert.notEqual(submitted.thread_id, threadId);
      const review = await eventually(() => bridge.call('wish_status', { workspace, audit: true }), value => value.audit_verdict === verdict);
      assert.equal(review.status, 'exited');
      assert.equal(review.stale_audit, false);
      assert.equal(review.audit_snapshot.result.status, 'fresh');
      assert.equal(review.controller_thread_id, threadId);
      const events = await bridge.call('wish_events', { workspace, audit: true });
      assert.ok(events.events.some((event: any) => event.raw?.method === 'thread/started' && event.raw.params.nativeThreadId === 'real-cli-id'));
      assert.ok(events.events.some((event: any) => event.raw?.method === 'turn/completed'));
      if (verdict === 'FAIL') {
        const rework = await eventually(() => controller.dispatched[0], Boolean);
        assert.deepEqual(JSON.parse(rework.slice(rework.indexOf('\n') + 1)), { contract, audit_findings: { kind: 'code', findings: [finding] } });
      } else assert.equal(controller.dispatched.length, 0);
      const { receipt } = JSON.parse(fs.readFileSync(report, 'utf8'));
      assert.ok(receipt);
      await eventually(() => fs.existsSync(receipt), value => !value);
      // An Observatory restart can still return its recorded verdict.
      bridge.close();
      const reopened = new WishBridge(w.rt, runs, { controller, auditor: new CliAuditClient(w.rt) });
      try {
        assert.equal((await reopened.call('wish_status', { workspace, audit: true, refresh: true })).audit_verdict, verdict);
      } finally { reopened.close(); }
    } finally { bridge.close(); await auditor.closeAndWait(); }
  });
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

for (const how of ['interrupt', 'close', 'terminal grace'] as const) {
  test(`CLI audit ${how} reaps its process tree and removes the temporary receipt`, async (t) => {
    const { w, workspace, report } = fixture(t, how === 'terminal grace' ? 'finish-hang' : 'hang');
    const audit = new CliAuditClient(w.rt);
    try {
      const thread = (await audit.request('thread/start', { cwd: workspace, sandbox: 'read-only', approvalPolicy: 'never',
        bootstrapReceipt: { receipts: [] } })).thread;
      const terminal = new Promise<any>(resolve => audit.on('notification', event => {
        if (event.method === 'turn/completed') resolve(event);
      }));
      const { turn } = await audit.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Read-only fixture' }] });
      const { pid, descendant, receipt } = JSON.parse(fs.readFileSync(report, 'utf8'));
      assert.ok(pid && descendant);
      if (how === 'interrupt') await audit.request('turn/interrupt', { threadId: thread.id, turnId: turn.id });
      if (how === 'close') {
        await audit.closeAndWait();
        assert.equal(turn.status, 'interrupted');
      } else assert.equal((await terminal).params.turn.status, how === 'interrupt' ? 'interrupted' : 'completed');
      await eventually(() => fs.existsSync(receipt) || running(pid) || running(descendant), value => !value);
    } finally { await audit.closeAndWait(); }
  });
}

test('real stdio inspection exposes read-only Git, launch facts and bootstrap receipt and rejects restricted paths', async (t) => {
  const { w, workspace } = fixture(t);
  const receipt = path.join(w.root, 'receipt.json');
  const bootstrap = { receipts: [{ source: { run_id: 'r', seq: 2 }, integrity: true }] };
  fs.writeFileSync(receipt, JSON.stringify(bootstrap));
  const client = new Client({ name: 'inspection-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/wish/audit-read-mcp.ts', import.meta.url))],
    env: { AGENT_BRIDGE_DEPTH: '1', AUDIT_INSPECTION_ROOT: workspace, AUDIT_INSPECTION_CLAUDE_HOME: w.claudeHome,
      AUDIT_INSPECTION_RECEIPT: receipt, AUDIT_INSPECTION_FACTS: JSON.stringify({ sandbox: { type: 'readOnly' }, approvalPolicy: 'never' }) },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name, annotations }) => ({ name, annotations })), [{
      name: 'readonly_inspect',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }]);
    assert.doesNotMatch(JSON.stringify(tools), /\b(?:WISH_[A-Z_]+|wish_[a-z_]+)\b/);
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'readonly_inspect', arguments: args });
      const content = result.content as { text: string }[];
      return result.isError ? { error: content[0].text } : JSON.parse(content[0].text);
    };
    const file = await call({ operation: 'read', path: 'repair.ts' });
    assert.match(file.text, /^1: export const repair/);
    assert.equal(file.sha256, createHash('sha256').update(fs.readFileSync(path.join(workspace, 'repair.ts'))).digest('hex'));
    fs.writeFileSync(path.join(workspace, 'repair.ts'), 'export const repair = true;\n');
    const status = await call({ operation: 'git_status' });
    assert.match(status.text, /repair\.ts/);
    assert.doesNotMatch(status.text, /auth\.json/);
    assert.equal((await call({ operation: 'native_facts' })).sandbox.type, 'readOnly');
    assert.deepEqual(await call({ operation: 'bootstrap_receipt' }), bootstrap);
    for (const restricted of ['auth.json', '.git/config', w.files.claudeSession]) {
      assert.match((await call({ operation: 'read', path: restricted })).error, /outside audit transport/);
    }
    assert.match((await call({ operation: 'shell' })).error, /Unsupported read operation/);
  } finally { await client.close(); }
});
