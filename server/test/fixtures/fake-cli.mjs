#!/usr/bin/env node
// Fake `claude` / `codex` CLI used by the launcher tests. It never contacts a model.
// Mode is chosen from argv: an `exec` argument means codex (`codex exec --json ...`), otherwise claude.
// Prompt is read from stdin. A prompt containing "SLEEP" spawns a grandchild and waits (for stop tests).
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const isCodex = argv.includes('exec');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', main);

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

function main() {
  out({ type: 'debug_argv', argv, prompt_chars: prompt.length });
  if (prompt.includes('SLEEP')) {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
    out({ type: 'debug_grandchild', pid: child.pid });
    setInterval(() => {}, 1000);
    return;
  }
  if (isCodex) {
    out({ type: 'thread.started', thread_id: '00000000-0000-7000-8000-00000000c0de' });
    out({ type: 'turn.started' });
    out({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'thinking about it' } });
    out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'echo hi', status: 'in_progress' } });
    out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } });
    out({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'done: ' + prompt.trim() } });
    out({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 50 } });
    process.stderr.write('codex fake stderr line\n');
    process.exit(0);
  }
  const sid = '11111111-2222-4333-8444-555555555555';
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', permissionMode: 'default', cwd: process.cwd(), tools: ['Read'] });
  out({ type: 'assistant', session_id: sid, message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'x.txt' } }], usage: { input_tokens: 10, output_tokens: 5 } } });
  out({ type: 'user', session_id: sid, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }] } });
  out({ type: 'assistant', session_id: sid, message: { id: 'msg_2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'echo: ' + prompt.trim() }], usage: { input_tokens: 20, output_tokens: 7 } } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'echo: ' + prompt.trim(), total_cost_usd: 0.0123, num_turns: 2, usage: { input_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 12 } });
  process.exit(0);
}
