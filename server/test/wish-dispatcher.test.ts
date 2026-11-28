import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { test } from 'node:test';
import { createApp } from '../src/http/server.ts';
import { Indexer } from '../src/index/indexer.ts';
import { latestDispatcherSession } from '../src/index/queries.ts';
import { latestAntigravitySession } from '../src/wish/antigravity-session.ts';
import { WishWake, wishSessionKey } from '../src/wish/wake.ts';
import type { WakeConfig, WakePacket, WakeTarget } from '../src/wish/wake.ts';
import { buildWorld, rmrf, tmpDir } from './helpers.ts';

const packetFor = (workspace: string): WakePacket => ({
  event_id: randomUUID(), type: 'WAKE_WISH', workspace, session: 'main', wish_session_key: wishSessionKey(workspace, 'main'),
  thread_id: 'controller-thread', turn_id: 'turn', git_head: null, ds_assessment: null, audit_verdict: null,
  last_3_messages: ['Latest progress'], context_pointers: ['source.ts:4'], rework_count: 0, wake_count: 1,
  memento_draft: { tried_strategies: ['First repair'], failed_paths: [], current_baseline: ['source.ts:4'], common_cause: 'Confirm direction' },
});
const dispatch = { dispatched_at: '2026-11-26T00:00:00.000Z', session_source: 'caller' } as const;

test('Wish stdio uses MCP initialize clientInfo and sends private metadata through authenticated HTTP', async () => {
  const w = buildWorld();
  const app = createApp(w.rt, { token: 'fixture-token', passive: true, noProcesses: true });
  const calls: unknown[][] = [];
  app.wish.call = async (...args) => { calls.push(args); return { ok: true }; };
  async function exercise(name: string, extra: Record<string, string>, overlay = false) {
    const client = new Client({ name, version: 'fixture' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL(overlay ? '../../scripts/wish-overlay.mjs' : '../src/wish/mcp.ts', import.meta.url))],
      env: { OBSERVATORY_HOME: w.appHome, ...extra },
    });
    try {
      await client.connect(transport);
      assert.equal((await client.listTools()).tools.length, 8);
      const result = await client.callTool({ name: 'wish_bind', arguments: { workspace: w.workspace } });
      assert.equal(result.isError, false);
      if (overlay) await client.callTool({ name: 'wish_send', arguments: { workspace: w.workspace } });
    } finally { await client.close(); }
  }
  try {
    const port = await app.listen(0);
    const refused = await fetch(`http://127.0.0.1:${port}/api/wish/call`, { method: 'POST', body: '{}' });
    assert.equal(refused.status, 401);
    await exercise('Claude Code', {});
    await exercise('Gemini CLI', { WISH_CLIENT_KIND: 'gemini-cli', WISH_CALLER_SESSION_ID: 'session-fixture', WISH_CALLER_CWD: w.workspace }, true);
    const args = { workspace: w.workspace };
    const overlay = { client_kind: 'dsh', client_name: 'Gemini CLI', caller_session_id: 'session-fixture', caller_cwd: w.workspace };
    assert.deepEqual(calls, [
      ['wish_bind', args, { client_kind: 'claude-code', client_name: 'Claude Code' }],
      ['wish_bind', args, overlay],
      ['wish_send', args, overlay],
    ]);
  } finally { await app.close(); rmrf(w.root); }
});

test('Wish stdio refuses an HTTP redirect carrying its local token and call metadata', async () => {
  const dir = tmpDir('wish-http-');
  const paths: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    if (req.url === '/api/wish/call') res.writeHead(307, { Location: '/untrusted' });
    res.end();
  });
  const client = new Client({ name: 'Claude Desktop', version: 'fixture' });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    fs.writeFileSync(path.join(dir, 'wish-connection.json'), JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token: 'fixture-token' }));
    await client.connect(new StdioClientTransport({ command: process.execPath, env: { OBSERVATORY_HOME: dir },
      args: [fileURLToPath(new URL('../src/wish/mcp.ts', import.meta.url))] }));
    assert.equal((await client.callTool({ name: 'wish_send', arguments: { workspace: dir } })).isError, true);
    assert.deepEqual(paths, ['/api/wish/call']);
  } finally { await client.close(); await new Promise<void>((resolve) => server.close(() => resolve())); rmrf(dir); }
});

test('dispatcher lookup uses real indexed top-level sessions in the same worktree and client', async () => {
  const w = buildWorld();
  const index = new Indexer(w.rt, { passive: true, noProcesses: true });
  try {
    execFileSync('git', ['init', '-q', w.workspace]);
    const subdir = fs.mkdtempSync(path.join(w.workspace, 'src-'));
    const alias = path.join(w.root, 'project-alias');
    fs.symlinkSync(subdir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const other = fs.mkdtempSync(path.join(w.root, 'different-'));
    let seconds = 12;
    const stamp = () => new Date(Date.now() - seconds-- * 1000).toISOString();
    function claude(cwd: string, timestamp = stamp()) {
      const id = randomUUID();
      fs.writeFileSync(path.join(path.dirname(w.files.claudeSession), `${id}.jsonl`), JSON.stringify({
        sessionId: id, cwd, type: 'user', timestamp, message: { role: 'user', content: 'fixture dispatch' },
      }) + '\n');
      return id;
    }
    function codex(cwd: string, source: string, originator: string, parent_thread_id?: string) {
      const id = randomUUID();
      const timestamp = stamp();
      fs.writeFileSync(path.join(path.dirname(w.files.codexParent), `rollout-2026-10-30T10-00-00-${id}.jsonl`), [
        { timestamp, type: 'session_meta', payload: { id, cwd, source, originator, parent_thread_id } },
        { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture dispatch' }] } },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');
      return id;
    }
    const olderClaude = claude(w.workspace);
    const latestClaude = claude(alias);
    claude(other);
    const cli = codex(w.workspace, 'cli', 'codex_cli_rs');
    codex(other, 'cli', 'codex_cli_rs');
    codex(w.workspace, 'cli', 'codex_cli_rs', cli);
    const desktop = codex(w.workspace, 'vscode', 'Codex Desktop');
    const controlled = codex(w.workspace, 'cli', 'codex_cli_rs');
    await index.start();
    const find = (kind: Parameters<typeof latestDispatcherSession>[2], excluded: string[] = []) => latestDispatcherSession(index, w.workspace, kind, new Set(excluded));
    assert.deepEqual(find('claude-code'), { caller_session_id: latestClaude, caller_cwd: fs.realpathSync.native(alias) });
    assert.equal(find('claude-code', [latestClaude])?.caller_session_id, olderClaude);
    assert.equal(find('codex-cli', [controlled])?.caller_session_id, cli);
    assert.equal(find('codex-desktop')?.caller_session_id, desktop);
    assert.equal(find('codex-cli', [cli, controlled]), undefined);
    for (const kind of ['claude-desktop', 'antigravity', 'gemini-cli', 'dsh', 'unknown'] as const) assert.equal(find(kind), undefined);
  } finally { index.stop(); rmrf(w.root); }
});

test('last dispatcher command resumes explicitly and opens isolated new sessions with literal argv', async () => {
  const dir = tmpDir('wish-route-');
  try {
    const workspace = path.join(dir, 'project ; & with spaces');
    fs.mkdirSync(workspace);
    const output = path.join(dir, 'command.jsonl');
    const script = path.join(dir, 'receiver.cjs');
    fs.writeFileSync(script, `const fs = require('node:fs');
const [output, ...argv] = process.argv.slice(2);
const packet = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(output, JSON.stringify({ argv, cwd: process.cwd(), packet }) + '\\n');`);
    const target: WakeTarget = { mode: 'command', executable: process.execPath,
      resume_argv: [script, output, 'resume', '{{session_id}}', '{{workspace}}'],
      new_argv: [script, output, 'new', '{{wish_session_key}}', '{{wish_session_uuid}}'] };
    const config: WakeConfig = { mode: 'last_dispatcher', targets: { 'claude-code': target, 'gemini-cli': target }, fallback_order: ['gemini-cli'] };
    const wake = new WishWake(config, () => assert.fail('Unexpected local notice'));
    const packet = packetFor(workspace);
    const claude = { ...packet, last_dispatcher: { ...dispatch, client_kind: 'claude-code' as const, caller_session_id: 'claude-session' } };
    assert.equal((await wake.deliver(claude)).result, 'delivered');
    const firstNew = { ...packet, event_id: randomUUID() };
    const secondNew = { ...packet, event_id: randomUUID() };
    assert.equal((await wake.deliver(firstNew)).result, 'delivered');
    assert.equal((await wake.deliver(secondNew)).result, 'delivered');
    const rows = fs.readFileSync(output, 'utf8').trimEnd().split('\n').map((row) => JSON.parse(row));
    assert.deepEqual(rows[0].argv, ['resume', 'claude-session', workspace]);
    assert.equal(rows[0].cwd, workspace);
    assert.deepEqual(rows[0].packet.wake_target, { client_kind: 'claude-code', session_mode: 'resume' });
    for (const row of rows.slice(1)) {
      assert.deepEqual(row.argv.slice(0, 2), ['new', packet.wish_session_key]);
      assert.match(row.argv[2], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(row.packet.caller_session_id, undefined);
    }
    assert.notEqual(rows[1].argv[2], rows[2].argv[2]);
    const desktop = new WishWake({ mode: 'last_dispatcher', targets: { dsh: target } }, () => {});
    const refusedDesktopCommand = await desktop.deliver({ ...packet,
      last_dispatcher: { ...dispatch, client_kind: 'dsh', caller_session_id: 'desktop-session' } });
    assert.equal(refusedDesktopCommand.attempts?.[0].reason, 'gui_client_no_headless_resume');

    for (const [resumeArgv, newArgv, id] of [
      [[script, output, '--resume={{session_id}}'], [], 'claude-session'],
      [[script, output, '{{session_id}}', '{{bad}}'], [], 'claude-session'],
      [[script, output, '{{session_id}}'], [script, output, '{{session_id}}', '{{wish_session_key}}'], '--dangerous-option'],
    ] as const) {
      const rejected = new WishWake({ mode: 'last_dispatcher', targets: { 'claude-code': {
        mode: 'command', command: process.execPath, resume_argv: [...resumeArgv], new_argv: [...newArgv],
      } } }, () => {});
      const result = await rejected.deliver({ ...claude, last_dispatcher: { ...claude.last_dispatcher, caller_session_id: id } });
      assert.equal(result.attempts?.[0].reason, 'invalid_command_template');
      assert.equal(result.mode, 'notify_only');
    }
    assert.equal(fs.readFileSync(output, 'utf8').trimEnd().split('\n').length, 3);
  } finally { rmrf(dir); }
});

test('last dispatcher falls through GUI, HTTP failures and nonzero or timed-out commands', async () => {
  const dir = tmpDir('wish-fallback-');
  try {
    const packet: WakePacket = { ...packetFor(dir), last_dispatcher: { ...dispatch, client_kind: 'antigravity', caller_session_id: 'gui-session' } };
    const script = path.join(dir, 'receiver.cjs');
    fs.writeFileSync(script, `const fs = require('node:fs');
const [reason, sessionKey] = process.argv.slice(2);
const body = JSON.parse(fs.readFileSync(0, 'utf8'));
if (body.caller_session_id || body.last_dispatcher || body.wake_target.session_mode !== 'new' || body.wish_session_key !== sessionKey || !body.memento_draft) process.exit(42);
if (reason === 'timeout') setTimeout(() => process.exit(0), 5000);
else { if (reason === 'auth') console.error('authentication failed with private details'); process.exit(7); }`);
    const command = (reason: string, timeout_ms = 5000): WakeTarget => ({ mode: 'command', executable: process.execPath,
      new_argv: [script, reason, '{{wish_session_key}}'], timeout_ms });
    const config: WakeConfig = { mode: 'last_dispatcher', targets: {
      dsh: { mode: 'webhook', url: 'http://127.0.0.1:8123/wish' }, 'claude-code': command('exit'),
      'gemini-cli': command('timeout', 300), 'codex-cli': command('auth'),
    }, fallback_order: ['antigravity', 'dsh', 'dsh', 'claude-code', 'gemini-cli', 'codex-cli'] };
    for (const status of [403, 429, 'connection'] as const) {
      let noticeCount = 0;
      let requests = 0;
      const wake = new WishWake(config, () => { noticeCount++; }, async (url, options) => {
        assert.equal(String(url), 'http://127.0.0.1:8123/wish');
        requests++;
        const body = String(options?.body);
        const routed = JSON.parse(body) as WakePacket;
        const headers = new Headers(options?.headers);
        assert.equal(headers.get('X-Wish-Event-Id'), packet.event_id);
        assert.equal(headers.get('X-Wish-Signature'), 'sha256=' + createHmac('sha256', 'fixture-secret').update(body).digest('hex'));
        assert.deepEqual(routed.fallback_from, { client_kind: 'antigravity', reason: 'gui_client_no_headless_resume' });
        assert.equal(routed.caller_session_id, undefined);
        assert.equal(routed.last_dispatcher, undefined);
        assert.equal(routed.wish_session_key, packet.wish_session_key);
        assert.deepEqual(routed.memento_draft, packet.memento_draft);
        assert.deepEqual(routed.context_pointers, packet.context_pointers);
        if (status === 'connection') throw new TypeError('connection lost');
        return new Response(null, { status });
      }, () => 'fixture-secret');
      const outcome = await wake.deliver(packet);
      assert.equal(requests, 1);
      assert.equal(noticeCount, 1);
      assert.equal(outcome.mode, 'notify_only');
      assert.deepEqual(outcome.attempts?.map(({ client_kind, reason, exit_code }) => [client_kind, reason, exit_code]), [
        ['antigravity', 'gui_client_no_headless_resume', undefined],
        ['dsh', status === 'connection' ? 'webhook_connection_failed' : `http_${status}`, undefined],
        ['claude-code', 'command_nonzero_exit', 7], ['gemini-cli', 'timeout', undefined],
        ['codex-cli', 'authentication_failed', 7], [undefined, 'no_target_delivered', undefined],
      ]);
      assert.equal(outcome.attempts?.[1].http_status, typeof status === 'number' ? status : undefined);
      assert.ok(outcome.attempts?.every(({ started_at, finished_at }) => Date.parse(started_at) <= Date.parse(finished_at!)));
      assert.doesNotMatch(JSON.stringify(outcome), /private details/);
    }
  } finally { rmrf(dir); }
});

test('Antigravity binds the newest matching top-level Wish caller from native presence and transcript evidence', async () => {
  const w = buildWorld();
  const old = [process.env.USERPROFILE, process.env.HOME];
  process.env.USERPROFILE = process.env.HOME = w.root;
  const root = path.join(w.root, '.gemini/antigravity');
  const add = (ws: string, day: number, child = false, present = true) => {
    const id = randomUUID();
    const dir = path.join(root, 'brain', id, '.system_generated/logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(root, 'presence'), { recursive: true });
    fs.mkdirSync(path.join(root, 'annotations'), { recursive: true });
    if (present) fs.writeFileSync(path.join(root, 'presence', id + '.lock'), '');
    fs.writeFileSync(path.join(root, 'annotations', id + '.pbtxt'), 'last_user_view_time:{seconds:12}');
    const rows = [{ type: child ? 'SYSTEM_MESSAGE' : 'USER_INPUT', source: child ? 'SYSTEM' : 'USER_EXPLICIT', content: w.workspace },
      { type: 'PLANNER_RESPONSE', created_at: new Date(day * 86400000).toISOString(), tool_calls: [
        { name: 'call_mcp_tool', args: { ServerName: '"codex"', ToolName: '"wish_bind"', Arguments: JSON.stringify({ workspace: ws }) } },
      ] }];
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), rows.map(x => JSON.stringify(x)).join('\n'));
    return id;
  };
  try {
    const index = { states: () => [], statusOf: () => { throw Error('unexpected'); } };
    add(w.workspace, 1);
    const uri = pathToFileURL(process.platform === 'win32' ? w.workspace.toUpperCase() : w.workspace).href;
    const latest = add(uri, 2);
    const latestLog = path.join(root, 'brain', latest, '.system_generated/logs/transcript.jsonl');
    fs.appendFileSync(latestLog, '\n' + JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(8 * 86400000).toISOString(), tool_calls: [
      { name: 'call_mcp_tool', args: { ServerName: '"codex"', ToolName: '"wish_status"', Arguments: JSON.stringify({ workspace: w.root }) } },
      { name: 'call_mcp_tool', args: { ServerName: '"codex"', ToolName: '"unrelated"', Arguments: JSON.stringify({ workspace: w.root }) } },
    ] }));
    const browsing = add(w.root, 9);
    fs.appendFileSync(path.join(root, 'brain', browsing, '.system_generated/logs/transcript.jsonl'),
      '\n' + JSON.stringify({ type: 'USER_INPUT', workspace: uri, created_at: new Date(10 * 86400000).toISOString() }));
    add(w.root, 3); add(uri, 4, true); add(uri, 5, false, false);
    const resolve = () => latestDispatcherSession(index, w.workspace, 'antigravity', new Set());
    assert.deepEqual(resolve(), { caller_session_id: latest, caller_cwd: w.workspace });
    add(uri, 2);
    assert.equal(resolve(), undefined);
  } finally {
    for (const [i,k] of ['USERPROFILE','HOME'].entries()) if (old[i] === undefined) delete process.env[k]; else process.env[k] = old[i];
    rmrf(w.root);
  }
});

test('Antigravity resolves fresh top-level brain transcripts without presence and requires matching structured evidence', async () => {
  const w = buildWorld();
  const old = [process.env.USERPROFILE, process.env.HOME];
  process.env.USERPROFILE = process.env.HOME = w.root;
  const root = path.join(w.root, '.gemini/antigravity');
  const now = Date.now();
  const add = (age: number, fields: object, toolCalls: object[] = []) => {
    const id = randomUUID();
    const dir = path.join(root, 'brain', id, '.system_generated/logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(now - age).toISOString(), ...fields },
      { type: 'PLANNER_RESPONSE', created_at: new Date(now - age).toISOString(), tool_calls: toolCalls },
    ].map(row => JSON.stringify(row)).join('\n'));
    return id;
  };
  try {
    const index = { states: () => [], statusOf: () => { throw Error('unexpected'); } };
    const resolve = (excluded = new Set<string>()) => latestDispatcherSession(index, w.workspace, 'antigravity', excluded);
    const call = { name: 'call_mcp_tool', args: { ServerName: 'codex', ToolName: 'wish_send', Arguments: { workspace: w.workspace } } };
    add(2_000_000, { workspace: w.workspace }, [call]);
    add(0, { content: w.workspace });
    add(0, { parent_id: randomUUID() }, [call]);
    add(0, { source: 'MODEL', workspace: w.workspace }, [call]);
    add(0, { workspace: w.root });
    assert.equal(resolve(), undefined);
    const dispatch = add(20_000, {}, [call]);
    const native = add(10_000, { cwd: w.workspace });
    assert.deepEqual(resolve(), { caller_session_id: dispatch, caller_cwd: w.workspace });
    assert.deepEqual(resolve(new Set([dispatch])), { caller_session_id: native, caller_cwd: w.workspace });
  } finally {
    for (const [i, key] of ['USERPROFILE', 'HOME'].entries()) {
      if (old[i] === undefined) delete process.env[key];
      else process.env[key] = old[i];
    }
    rmrf(w.root);
  }
});

test('Antigravity ranks a fresh full transcript with intact dispatch arguments above older presence', () => {
  const root = tmpDir('wish-transcript-');
  const workspace = path.join(root, 'workspace');
  const present = randomUUID();
  const fresh = randomUUID();
  const now = Date.now();
  const row = (tool: string, args: unknown, age: number) => ({
    type: 'PLANNER_RESPONSE', created_at: new Date(now - age).toISOString(), tool_calls: [
      { name: 'call_mcp_tool', args: { ServerName: 'codex', ToolName: tool, Arguments: args } },
    ],
  });
  const write = (id: string, name: string, data: string) => {
    const logs = path.join(root, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, name), data);
  };
  const header = '\uFEFF' + JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '界'.repeat(10_000) }) + '\r\n';
  const resolve = (tailBytes?: number) => latestAntigravitySession(workspace, new Set(), root, tailBytes)?.caller_session_id;
  try {
    fs.mkdirSync(path.join(root, 'presence'));
    fs.writeFileSync(path.join(root, 'presence', present + '.lock'), '');
    write(present, 'transcript.jsonl', header + JSON.stringify(row('wish_bind', JSON.stringify({ workspace }), 20_000)));
    const fullArgs = { goal: 'long argument '.repeat(100_000), workspace };
    const truncated = JSON.stringify(fullArgs).slice(0, 1024) + '...';
    write(fresh, 'transcript.jsonl', header + JSON.stringify(row('wish_send', truncated, 5_000)));
    assert.equal(resolve(), present);
    assert.equal(resolve(1024), present);
    const tail = JSON.stringify(row('wish_send', fullArgs, 5_000)) + '\r\n' + '{"partial\r\n' +
      JSON.stringify({ created_at: { toString: false } }) + '\r\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'x'.repeat(1_100_000) }) + '\r\n' + '{"not_flushed":';
    write(fresh, 'transcript_full.jsonl', header + tail);
    assert.equal(resolve(), fresh);
    assert.equal(resolve(Buffer.byteLength(tail)), fresh);
    assert.equal(resolve(Buffer.byteLength(tail) - 1), present);
    assert.equal(resolve(1024 * 1024), present);
  } finally { rmrf(root); }
});

test('Antigravity treats audit and reply as dispatch and status, interrupt, events and release as workspace evidence', () => {
  const root = tmpDir('wish-tool-matching-');
  const workspace = path.join(root, 'workspace');
  const older = randomUUID();
  const newer = randomUUID();
  const now = Date.now();
  const write = (id: string, tool: string, age: number, args: unknown) => {
    const logs = path.join(root, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT' },
      { type: 'PLANNER_RESPONSE', created_at: new Date(now - age).toISOString(), tool_calls: [
        { name: 'call_mcp_tool', args: { ServerName: '"codex"', ToolName: JSON.stringify(tool), Arguments: args } },
      ] },
    ].map(row => JSON.stringify(row)).join('\n'));
  };
  const resolve = (excluded = new Set<string>()) => latestAntigravitySession(workspace, excluded, root)?.caller_session_id;
  try {
    write(older, 'wish_send', 30_000, JSON.stringify({ workspace }));
    for (const tool of ['wish_audit', 'wish_reply']) {
      write(newer, tool, 5_000, { workspace });
      assert.equal(resolve(), newer, tool);
    }
    for (const tool of ['wish_status', 'wish_interrupt', 'wish_events', 'wish_release']) {
      write(newer, tool, 5_000, JSON.stringify({ workspace }));
      assert.equal(resolve(), older, tool);
      assert.equal(resolve(new Set([older])), newer, tool);
    }
  } finally { rmrf(root); }
});
