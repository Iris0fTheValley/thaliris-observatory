// Stream shapes captured from REAL `claude -p --output-format stream-json --verbose` (2.1.x) and
// `codex exec --json` (0.165.x) runs of the prompt "Reply with exactly: OK"; ids/paths sanitized, structure kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeClaude, normalizeCodex, slim } from '../src/runs/parse.ts';
import type { StreamFacts } from '../src/runs/parse.ts';

const SID = '00000000-0000-4000-8000-0000000000aa';

const CLAUDE_REAL = [
  { type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', uuid: 'u1', session_id: SID },
  { type: 'system', subtype: 'hook_response', hook_id: 'h1', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', output: 'x'.repeat(8000), outcome: 'success', session_id: SID },
  { type: 'system', subtype: 'init', cwd: '/scratch/run-cwd', session_id: SID, tools: Array.from({ length: 40 }, (_, i) => `Tool${i}`), model: 'claude-opus-5-5', permissionMode: 'default', apiKeySource: 'none' },
  { type: 'system', subtype: 'commands_changed', commands: Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, description: 'd'.repeat(200) })), session_id: SID },
  {
    type: 'assistant',
    message: { model: 'claude-opus-5-5', id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: null, usage: { input_tokens: 2, output_tokens: 4 } },
    session_id: SID,
  },
  { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1 }, session_id: SID },
  { type: 'system', subtype: 'post_turn_summary', status_category: 'completed', status_detail: 'replied OK', needs_action: '', session_id: SID },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'OK',
    stop_reason: 'end_turn',
    session_id: SID,
    total_cost_usd: 0.314,
    usage: { input_tokens: 2, cache_creation_input_tokens: 39235, cache_read_input_tokens: 0, output_tokens: 4, service_tier: 'standard', iterations: [{ input_tokens: 2 }] },
    modelUsage: { 'claude-opus-5-5': { inputTokens: 2, outputTokens: 4 } },
    permission_denials: [],
    terminal_reason: 'completed',
  },
];

const CODEX_REAL = [
  { type: 'thread.started', thread_id: '00000000-0000-7000-8000-0000000000bb' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'OK' } },
  { type: 'turn.completed', usage: { input_tokens: 18345, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } },
];

test('parse: real claude stream-json lines map to meaningful kinds and facts', () => {
  const facts: StreamFacts = {};
  const evs = CLAUDE_REAL.flatMap((o) => normalizeClaude(o, facts));
  assert.deepEqual(
    evs.map((e) => e.kind),
    ['other', 'other', 'init', 'other', 'assistant', 'other', 'other', 'result'],
  );
  assert.equal(facts.sessionId, SID);
  assert.equal(facts.model, 'claude-opus-5-5');
  assert.equal(facts.lastText, 'OK');
  assert.equal(facts.costUsd, 0.314);
  assert.equal(facts.usage?.cacheWrite, 39235);
  assert.equal(facts.usage?.total, 39241);
  assert.equal(evs[4].text, 'OK');
  // every event has a label; unknown top-level types are labelled by type rather than blank
  assert.ok(evs.every((e) => e.text !== undefined && e.text !== ''), JSON.stringify(evs.map((e) => e.text)));
  assert.equal(evs[5].text, 'rate_limit_event');
  // bulky system payloads are slimmed
  assert.ok(JSON.stringify(evs[1].raw).length < 2000);
  assert.ok(JSON.stringify(evs[2].raw).length < 2000);
  assert.ok(JSON.stringify(evs[3].raw).length < 500);
});

test('parse: real codex exec --json lines map to meaningful kinds and facts', () => {
  const facts: StreamFacts = {};
  const evs = CODEX_REAL.flatMap((o) => normalizeCodex(o, facts));
  assert.deepEqual(
    evs.map((e) => e.kind),
    ['init', 'other', 'assistant', 'result'],
  );
  assert.equal(evs[1].text, 'turn.started');
  assert.equal(facts.sessionId, '00000000-0000-7000-8000-0000000000bb');
  assert.equal(facts.lastText, 'OK');
  assert.equal(facts.usage?.input, 18345);
  assert.equal(facts.usage?.total, 18350);
});

test('slim: truncates long strings and long arrays, keeps short values', () => {
  assert.deepEqual(slim({ a: [1, 2], b: 'ok' }), { a: [1, 2], b: 'ok' });
  assert.equal(slim(Array.from({ length: 9 }, () => 0)), '[9 items]');
  assert.match(String(slim('y'.repeat(1500))), /\[\+500 chars\]$/);
});
