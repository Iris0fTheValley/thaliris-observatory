// Builds a fully synthetic "home" (Claude, Codex, Thaliris) in a temp dir. No real user data is used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadRuntime } from '../src/config.ts';
import type { Config, Runtime } from '../src/config.ts';
import { sha256 } from '../src/util/misc.ts';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_CLI = path.join(here, 'fixtures', 'fake-cli.mjs');

export const IDS = {
  claudeSession: 'c0ffee00-0000-4000-8000-000000000001',
  claudeAgent: 'aaaa0000bbbb1111c',
  codexParent: '01a00000-0000-7000-8000-0000000000a1',
  codexChild: '01a00000-0000-7000-8000-0000000000b2',
  codexZst: '01a00000-0000-7000-8000-0000000000d4',
  codexBadZst: '01a00000-0000-7000-8000-0000000000e5',
  taskClaude: '7a5c0000-0000-4000-8000-0000000000f1',
  taskCodex: '7a5c0000-0000-4000-8000-0000000000f2',
};

const LEDGER = '.' + 'context'; // Thaliris ledger dir name

export function tmpDir(prefix = 'obs-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const jl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

export function iso(offsetSec: number, base = Date.parse('2026-10-30T10:00:00.000Z')) {
  return new Date(base + offsetSec * 1000).toISOString();
}

export function claudeSessionLines(): unknown[] {
  const env = { sessionId: IDS.claudeSession, cwd: '/work/proj', version: '2.1.309', isSidechain: false };
  const U1 = { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50, output_tokens_details: { thinking_tokens: 10 } };
  const U2 = { input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 20 };
  return [
    { type: 'queue-operation', operation: 'enqueue', content: 'SECRET PROMPT COPY', sessionId: IDS.claudeSession },
    { ...env, type: 'user', uuid: 'u1', parentUuid: null, timestamp: iso(0), origin: { kind: 'human' }, message: { role: 'user', content: 'Please build the widget' } },
    { ...env, type: 'attachment', uuid: 'at1', parentUuid: 'u1', timestamp: iso(1), attachment: { type: 'instructions' }, rendered: ['x'.repeat(400)] },
    { ...env, type: 'assistant', uuid: 'a1', parentUuid: 'at1', timestamp: iso(2), requestId: 'req_A', message: { id: 'msg_A', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }], stop_reason: 'tool_use', usage: U1 } },
    { ...env, type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: iso(2), requestId: 'req_A', message: { id: 'msg_A', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_A1', name: 'Bash', input: { command: 'ls -la' } }], stop_reason: 'tool_use', usage: U1 } },
    { ...env, type: 'assistant', uuid: 'a3', parentUuid: 'a2', timestamp: iso(2), requestId: 'req_A', message: { id: 'msg_A', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_AG', name: 'Agent', input: { description: 'sub task', subagent_type: 'thaliris:investigator', prompt: 'go' } }], stop_reason: 'tool_use', usage: U1 } },
    { ...env, type: 'user', uuid: 'u2', parentUuid: 'a2', timestamp: iso(4), sourceToolAssistantUUID: 'a2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A1', content: 'file1\nfile2' }] }, toolUseResult: { stdout: 'file1\nfile2' } },
    { ...env, type: 'user', uuid: 'u3', parentUuid: 'a3', timestamp: iso(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_AG', content: [{ type: 'text', text: 'Async agent launched' }] }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: IDS.claudeAgent } },
    { ...env, type: 'assistant', uuid: 'a4', parentUuid: 'u3', timestamp: iso(60), requestId: 'req_B', message: { id: 'msg_B', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'All done.' }], stop_reason: 'end_turn', usage: U2 } },
    { type: 'cost-state', sessionId: IDS.claudeSession, totalCostUSD: 0.5 },
    { type: 'custom-title', sessionId: IDS.claudeSession, customTitle: 'Widget session' },
    { type: 'api-request-blob', sessionId: IDS.claudeSession, hash: 'h', message: { content: 'SECRET BLOB' } },
  ];
}

export function claudeSubagentLines(): unknown[] {
  const env = { sessionId: IDS.claudeSession, agentId: IDS.claudeAgent, cwd: '/work/proj', isSidechain: true };
  return [
    { ...env, type: 'user', uuid: 's1', parentUuid: null, timestamp: iso(6), message: { role: 'user', content: 'Investigate the widget' } },
    { ...env, type: 'assistant', uuid: 's2', parentUuid: 's1', timestamp: iso(20), message: { id: 'msg_S', model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'Report' }], stop_reason: 'end_turn', usage: { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 300, output_tokens: 40 } } },
  ];
}

export function codexParentLines(future: number): unknown[] {
  const P = IDS.codexParent;
  let ord = 0;
  const L = (t: number, type: string, payload: unknown) => ({ timestamp: iso(t), ordinal: ord++, type, payload });
  const tu = (input: number, cached: number, output: number) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 7, total_tokens: input + output });
  return [
    L(0, 'session_meta', { id: P, session_id: P, cwd: '/work/proj', source: 'vscode', originator: 'Codex Desktop', thread_source: 'user', base_instructions: 'B'.repeat(4000) }),
    L(1, 'turn_context', { turn_id: 't1', model: 'gpt-6.1-sol', effort: 'high' }),
    L(1, 'event_msg', { type: 'task_started', turn_id: 't1', model_context_window: 272000 }),
    L(2, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'D'.repeat(800) }] }),
    L(2, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }),
    L(3, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Do the thing please' }] }),
    L(4, 'response_item', { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'c1', arguments: JSON.stringify({ task_name: 'worker', agent_type: 'thaliris-investigator', message: 'go' }) }),
    L(5, 'response_item', { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ task_name: '/root/worker' }) }),
    L(6, 'response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c2', input: 'ls missing' }),
    L(9, 'response_item', { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'Script finished\n{"exit_code":1}' }] }),
    L(10, 'token_usage_record', { thread_id: P, turn_id: 't1', session_id: P, response_id: 'resp_1', usage: tu(1000, 800, 100) }),
    L(10, 'event_msg', { type: 'token_count', info: { total_token_usage: tu(1000, 800, 100), last_token_usage: tu(1000, 800, 100), model_context_window: 272000 }, rate_limits: { limit_id: 'codex', plan_type: 'plus', primary: { used_percent: 12.5, window_minutes: 300, resets_at: future }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: future + 86400 } } }),
    L(11, 'world_state', { full: true, state: { huge: 'W'.repeat(1000) } }),
    L(12, 'token_usage_record', { thread_id: P, turn_id: 't1', session_id: P, response_id: 'resp_2', usage: tu(2000, 1500, 200) }),
    L(12, 'event_msg', { type: 'token_count', info: { total_token_usage: tu(3000, 2300, 300), last_token_usage: tu(2000, 1500, 200), model_context_window: 272000 }, rate_limits: null }),
    L(13, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Finished.' }] }),
    L(14, 'event_msg', { type: 'task_complete', turn_id: 't1', duration_ms: 13000, last_agent_message: 'Finished.' }),
  ];
}

export function codexChildLines(future: number): unknown[] {
  const P = IDS.codexParent;
  const C = IDS.codexChild;
  let ord = 0;
  const L = (t: number, type: string, payload: unknown) => ({ timestamp: iso(t), ordinal: ord++, type, payload });
  const tu = (input: number, cached: number, output: number) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
  const spawn = { parent_thread_id: P, depth: 1, agent_path: '/root/worker', agent_nickname: 'Worker', agent_role: 'thaliris-investigator' };
  return [
    L(5, 'session_meta', { id: C, session_id: P, parent_thread_id: P, cwd: '/work/proj', source: { subagent: { thread_spawn: spawn } }, thread_source: 'subagent', agent_path: '/root/worker', agent_nickname: 'Worker', agent_role: 'thaliris-investigator' }),
    L(5, 'turn_context', { turn_id: 'ct1', model: 'gpt-6-luna' }),
    // No token_usage_record in this file → token_count deltas are used; the duplicate total is skipped.
    L(6, 'event_msg', { type: 'token_count', info: { total_token_usage: tu(400, 100, 100), last_token_usage: tu(400, 100, 100), model_context_window: 272000 }, rate_limits: null }),
    L(7, 'event_msg', { type: 'token_count', info: { total_token_usage: tu(400, 100, 100), last_token_usage: tu(400, 100, 100), model_context_window: 272000 }, rate_limits: null }),
    L(8, 'event_msg', { type: 'token_count', info: { total_token_usage: tu(650, 300, 150), last_token_usage: tu(250, 200, 50), model_context_window: 272000 }, rate_limits: { limit_id: 'codex', plan_type: 'pro', primary: { used_percent: 25, window_minutes: 10080, resets_at: future }, secondary: null } }),
  ];
}

export function codexZstLines(): unknown[] {
  const D = IDS.codexZst;
  return [
    { timestamp: iso(-86400 * 30), ordinal: 0, type: 'session_meta', payload: { id: D, session_id: D, cwd: '/old/proj', source: 'exec' } },
    { timestamp: iso(-86400 * 30 + 1), ordinal: 1, type: 'turn_context', payload: { turn_id: 'z1', model: 'gpt-6-luna' } },
    { timestamp: iso(-86400 * 30 + 2), ordinal: 2, type: 'token_usage_record', payload: { thread_id: D, turn_id: 'z1', response_id: 'zr1', usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5, total_tokens: 55 } } },
  ];
}

export interface World {
  root: string;
  claudeHome: string;
  codexHome: string;
  antigravityHome: string;
  thalirisHome: string;
  workspace: string;
  appHome: string;
  rt: Runtime;
  files: { claudeSession: string; claudeSub: string; codexParent: string; codexChild: string; zst: string; badZst: string };
}

export function buildWorld(overrides: Partial<Config> = {}): World {
  const root = tmpDir();
  const claudeHome = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityHome = path.join(root, 'antigravity');
  const thalirisHome = path.join(root, 'thaliris');
  const workspace = path.join(root, 'ws');
  const appHome = path.join(root, 'app');
  const future = Math.floor(Date.now() / 1000) + 3600;

  // Claude
  const pdir = path.join(claudeHome, 'projects', '-work-proj');
  fs.mkdirSync(path.join(pdir, IDS.claudeSession, 'subagents'), { recursive: true });
  const claudeSession = path.join(pdir, `${IDS.claudeSession}.jsonl`);
  fs.writeFileSync(claudeSession, jl(claudeSessionLines()));
  const claudeSub = path.join(pdir, IDS.claudeSession, 'subagents', `agent-${IDS.claudeAgent}.jsonl`);
  fs.writeFileSync(claudeSub, jl(claudeSubagentLines()));
  fs.writeFileSync(
    path.join(pdir, IDS.claudeSession, 'subagents', `agent-${IDS.claudeAgent}.meta.json`),
    JSON.stringify({ agentType: 'thaliris:investigator', description: 'sub task', toolUseId: 'toolu_AG', spawnDepth: 1, model: 'sonnet', finished: true }),
  );
  fs.mkdirSync(path.join(claudeHome, 'sessions'), { recursive: true });

  // Codex
  const day = path.join(codexHome, 'sessions', '2026', '10', '30');
  fs.mkdirSync(day, { recursive: true });
  const codexParent = path.join(day, `rollout-2026-10-30T10-00-00-${IDS.codexParent}.jsonl`);
  const codexChild = path.join(day, `rollout-2026-10-30T10-00-05-${IDS.codexChild}.jsonl`);
  fs.writeFileSync(codexParent, jl(codexParentLines(future)));
  fs.writeFileSync(codexChild, jl(codexChildLines(future)));
  const old = path.join(codexHome, 'sessions', '2026', '09', '30');
  fs.mkdirSync(old, { recursive: true });
  const zst = path.join(old, `rollout-2026-09-30T10-00-00-${IDS.codexZst}.jsonl.zst`);
  fs.writeFileSync(zst, (zlib as any).zstdCompressSync(Buffer.from(jl(codexZstLines()))));
  const badZst = path.join(old, `rollout-2026-09-30T11-00-00-${IDS.codexBadZst}.jsonl.zst`);
  fs.writeFileSync(badZst, Buffer.from('this is not zstd at all, just foreign bytes\n'));

  // Thaliris workspace ledger
  const tdir = (id: string) => path.join(workspace, LEDGER, 'tasks', id);
  fs.mkdirSync(tdir(IDS.taskClaude), { recursive: true });
  fs.mkdirSync(tdir(IDS.taskCodex), { recursive: true });
  fs.writeFileSync(
    path.join(tdir(IDS.taskClaude), 'state.json'),
    JSON.stringify({
      schema_version: 7,
      revision: 5,
      task_id: IDS.taskClaude,
      status: 'ACTIVE',
      goal: 'Build the widget',
      current_milestone: 'M1',
      records: [{ id: 'D1', kind: 'decision', text: 'use node', producer: 'controller', revision: 1, source_refs: [], status: 'active', supersedes: null }],
      active_work: ['investigator: research'],
      pending_results: ['frontend'],
      artifact_refs: [],
      evidence_refs: [],
      verification_results: [],
      evidence_continuity: {
        requirements: [
          { id: 'R1', workchain_ref: 'research' },
          { id: 'R2', workchain_ref: 'backend' },
        ],
        handoffs: [{ id: 'H00000001', parent_handoff_id: null, candidate: 'C1', producer: 'handoff:H00000001', requirement_refs: ['R1'] }],
        observations: [
          { id: 'H00000001.O1', handoff_id: 'H00000001', text: 'found it', source_refs: ['a.ts:1'], candidate: 'C1', requirement_refs: ['R1'] },
          { id: 'H00000001.O2', handoff_id: 'H00000001', text: 'open item', source_refs: ['b.ts:2'], candidate: 'C1', requirement_refs: ['R2'] },
        ],
        judgments: [{ id: 'J1', task_id: IDS.taskClaude, producer: 'controller', candidate: 'C1', requirement_ref: 'R1', observation_refs: ['H00000001.O1'], outcome: 'satisfied', reasoning: 'ok' }],
      },
    }),
  );
  fs.writeFileSync(
    path.join(tdir(IDS.taskClaude), 'claude-lifecycle.json'),
    JSON.stringify({
      version: 1,
      task_id: IDS.taskClaude,
      dispatches: [
        {
          tool_use_id: 'toolu_AG',
          agent_id: IDS.claudeAgent,
          role: 'investigator',
          subagent_type: 'thaliris:investigator',
          parent: 'controller',
          handoff_id: 'H00000001',
          requested_model: 'sonnet',
          observed_model: 'claude-sonnet-5-5',
          native_status: 'stopped',
          created_at: iso(5),
          events: [
            { at: iso(5), event: 'launched' },
            { at: iso(20), event: 'stopped' },
          ],
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(tdir(IDS.taskCodex), 'state.json'),
    JSON.stringify({
      schema_version: 7,
      revision: 2,
      task_id: IDS.taskCodex,
      status: 'DONE',
      goal: 'Codex task',
      current_milestone: null,
      records: [],
      active_work: [],
      pending_results: [],
      verification_results: [{ status: 'PASS' }],
      evidence_continuity: { requirements: [{ id: 'R1', workchain_ref: 'w' }], handoffs: [{ id: 'H00000002', candidate: 'C1', requirement_refs: ['R1'] }], observations: [], judgments: [] },
    }),
  );
  const audit = path.join(workspace, LEDGER, 'audit');
  fs.mkdirSync(path.join(audit, 'lifecycle'), { recursive: true });
  fs.mkdirSync(path.join(audit, 'agent-tasks'), { recursive: true });
  fs.writeFileSync(
    path.join(audit, 'lifecycle', `${sha256(IDS.taskCodex).slice(0, 24)}.json`),
    JSON.stringify({
      version: 12,
      task_id_hash: sha256(IDS.taskCodex).slice(0, 24),
      owner_session_id_hash: sha256(IDS.codexParent),
      children: [{ agent_id_hash: sha256(IDS.codexChild), role: 'investigator', agent_type: 'thaliris-investigator', depth: 1, handoff_id: 'H00000002', native_terminal_status: 'completed' }],
      native_routing_observations: [{ agent_id_hash: sha256(IDS.codexChild), routing: { model: { expected: 'gpt-6-luna', observed: 'gpt-6-luna', status: 'MATCH' } } }],
    }),
  );
  fs.writeFileSync(path.join(audit, 'agent-tasks', `${sha256(IDS.codexChild)}.json`), JSON.stringify({ agent_id_hash: sha256(IDS.codexChild), task_id: IDS.taskCodex, version: 1 }));
  // Authority-like file that must NEVER be read: make it unreadable JSON so reading it would surface an error.
  fs.mkdirSync(path.join(thalirisHome, 'claude', 'task-authority'), { recursive: true });
  fs.writeFileSync(path.join(thalirisHome, 'claude', 'task-authority', `${IDS.taskClaude}.json`), '{ not json');
  fs.mkdirSync(path.join(thalirisHome, 'claude', 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(thalirisHome, 'claude', 'sessions', `${sha256(IDS.claudeSession).slice(0, 16)}.json`),
    JSON.stringify({ associated_at: iso(0), reason: 'task-start', root: workspace, task_id: IDS.taskClaude }),
  );

  const rt = loadRuntime(
    {
      claudeHome,
      codexHome,
      antigravityHome,
      thalirisHome,
      thalirisWorkspaces: [workspace],
      thalirisAutoDiscover: false,
      claudeCommand: [process.execPath, FAKE_CLI],
      codexCommand: [process.execPath, FAKE_CLI],
      port: 0,
      ...overrides,
    },
    appHome,
  );
  return { root, claudeHome, codexHome, antigravityHome, thalirisHome, workspace, appHome, rt, files: { claudeSession, claudeSub, codexParent, codexChild, zst, badZst } };
}

export function rmrf(p: string) {
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
