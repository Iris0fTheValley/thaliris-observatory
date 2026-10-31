import type { Usage } from '../../../shared/api.ts';

export function emptyUsage(): Usage {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  a.input += b.input;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
  if (b.cacheWrite1h) a.cacheWrite1h = (a.cacheWrite1h ?? 0) + b.cacheWrite1h;
  a.output += b.output;
  a.reasoning = (a.reasoning ?? 0) + (b.reasoning ?? 0);
  a.total += b.total;
  return a;
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Anthropic message.usage → normalized. input_tokens is already uncached input. */
export function fromClaudeUsage(u: any): Usage {
  const input = n(u?.input_tokens);
  const cacheRead = n(u?.cache_read_input_tokens);
  const cacheWrite = n(u?.cache_creation_input_tokens);
  const output = n(u?.output_tokens);
  const reasoning = n(u?.output_tokens_details?.thinking_tokens);
  const r: Usage = { input, cacheRead, cacheWrite, output, reasoning, total: input + cacheRead + cacheWrite + output };
  // cache_creation.{ephemeral_5m,ephemeral_1h}_input_tokens split the write total by TTL tier; the 1h tier is billed higher.
  const w1h = Math.min(cacheWrite, n(u?.cache_creation?.ephemeral_1h_input_tokens));
  if (w1h > 0) r.cacheWrite1h = w1h;
  return r;
}

/** Codex token usage {input_tokens (INCLUDES cached), cached_input_tokens, cache_write_input_tokens, output_tokens,
 *  reasoning_output_tokens (subset of output), total_tokens} → normalized (input = uncached). */
export function fromCodexUsage(u: any): Usage {
  const inputAll = n(u?.input_tokens);
  const cacheRead = n(u?.cached_input_tokens);
  const cacheWrite = n(u?.cache_write_input_tokens);
  const output = n(u?.output_tokens);
  const reasoning = n(u?.reasoning_output_tokens);
  const input = Math.max(0, inputAll - cacheRead - cacheWrite);
  return { input, cacheRead, cacheWrite, output, reasoning, total: input + cacheRead + cacheWrite + output };
}

export function subUsage(a: Usage, b: Usage): Usage {
  return {
    input: Math.max(0, a.input - b.input),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
    cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
    ...(a.cacheWrite1h || b.cacheWrite1h ? { cacheWrite1h: Math.max(0, (a.cacheWrite1h ?? 0) - (b.cacheWrite1h ?? 0)) } : {}),
    output: Math.max(0, a.output - b.output),
    reasoning: Math.max(0, (a.reasoning ?? 0) - (b.reasoning ?? 0)),
    total: Math.max(0, a.total - b.total),
  };
}

export function promptTokens(u: Usage): number {
  return u.input + u.cacheRead + u.cacheWrite;
}
