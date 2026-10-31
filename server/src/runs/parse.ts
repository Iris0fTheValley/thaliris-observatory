// Normalizers for headless CLI JSON streams.
//   claude -p --output-format stream-json --verbose   (system/init, assistant, user, result ...)
//   codex exec --json                                  (thread.started, item.*, turn.completed ...)
// Unknown shapes are passed through as kind 'other' with the raw object; nothing is dropped.
import type { RunStreamEvent, Usage } from '../../../shared/api.ts';
import { fromClaudeUsage, fromCodexUsage, addUsage, emptyUsage } from '../model/usage.ts';

export type Partial0 = Omit<RunStreamEvent, 'seq' | 'ts'>;

export interface StreamFacts {
  sessionId?: string;
  model?: string;
  lastText?: string;
  usage?: Usage;
  costUsd?: number;
  isError?: boolean;
  resultText?: string;
}

function textOf(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: any) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '')).join('\n');
  return c == null ? '' : JSON.stringify(c);
}

/** Shrink a raw CLI object kept for the "raw" expander: real claude system events carry tool/command catalogues and
 *  hook payloads (tens of KB) that would otherwise be persisted and streamed for every run. */
export function slim(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.length > 1000 ? `${v.slice(0, 1000)}… [+${v.length - 1000} chars]` : v;
  if (Array.isArray(v)) return v.length > 8 ? `[${v.length} items]` : v.map((x) => slim(x, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 6) return '[object]';
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, slim(x, depth + 1)]));
  }
  return v;
}

export function normalizeClaude(o: any, facts: StreamFacts): Partial0[] {
  if (!o || typeof o !== 'object') return [{ kind: 'other', raw: o }];
  if (typeof o.session_id === 'string') facts.sessionId = o.session_id;
  switch (o.type) {
    case 'system':
      if (o.subtype === 'init') {
        if (typeof o.model === 'string') facts.model = o.model;
        return [{ kind: 'init', text: `session ${o.session_id ?? '?'} model ${o.model ?? '?'} permissionMode ${o.permissionMode ?? '?'}`, raw: slim(o) }];
      }
      return [{ kind: 'other', text: o.subtype, raw: slim(o) }];
    case 'assistant': {
      const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
      if (typeof o.message?.model === 'string') facts.model = o.message.model;
      const out: Partial0[] = [];
      for (const b of blocks) {
        if (b?.type === 'text') {
          facts.lastText = b.text;
          out.push({ kind: 'assistant', text: b.text });
        } else if (b?.type === 'thinking') out.push({ kind: 'reasoning', text: b.thinking ?? '' });
        else if (b?.type === 'tool_use') out.push({ kind: 'tool_call', tool: { name: b.name, id: b.id, input: b.input } });
      }
      if (!out.length) out.push({ kind: 'other', raw: o });
      else out[0].raw = o;
      return out;
    }
    case 'user': {
      const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
      const out: Partial0[] = [];
      for (const b of blocks)
        if (b?.type === 'tool_result') out.push({ kind: 'tool_result', tool: { name: 'tool', id: b.tool_use_id, output: textOf(b.content).slice(0, 65536), isError: b.is_error || undefined } });
      if (!out.length) out.push({ kind: 'other', raw: o });
      else out[0].raw = o;
      return out;
    }
    case 'result': {
      if (o.usage) facts.usage = fromClaudeUsage(o.usage);
      if (typeof o.total_cost_usd === 'number') facts.costUsd = o.total_cost_usd;
      facts.isError = !!o.is_error;
      if (typeof o.result === 'string') facts.resultText = o.result;
      return [{ kind: o.is_error ? 'error' : 'result', text: typeof o.result === 'string' ? o.result : o.subtype, usage: facts.usage, raw: o }];
    }
    default:
      return [{ kind: 'other', text: typeof o.type === 'string' ? o.type : undefined, raw: slim(o) }];
  }
}

export function normalizeCodex(o: any, facts: StreamFacts): Partial0[] {
  if (!o || typeof o !== 'object') return [{ kind: 'other', raw: o }];
  const type = String(o.type ?? '');
  if (type === 'thread.started') {
    if (typeof o.thread_id === 'string') facts.sessionId = o.thread_id;
    return [{ kind: 'init', text: `thread ${o.thread_id ?? '?'}`, raw: o }];
  }
  if (type === 'turn.started') return [{ kind: 'other', text: type, raw: o }];
  if (type === 'turn.completed') {
    if (o.usage) {
      const u = fromCodexUsage(o.usage);
      facts.usage = addUsage(facts.usage ?? emptyUsage(), u);
    }
    return [{ kind: 'result', text: 'turn completed', usage: facts.usage, raw: o }];
  }
  if (type === 'turn.failed' || type === 'error') {
    facts.isError = true;
    return [{ kind: 'error', text: o.error?.message ?? o.message ?? JSON.stringify(o), raw: o }];
  }
  if (type.startsWith('item.')) {
    const it = o.item ?? {};
    const itype = String(it.type ?? it.item_type ?? '');
    const done = type === 'item.completed';
    switch (itype) {
      case 'agent_message':
      case 'assistant_message':
        if (!done) return [{ kind: 'other', raw: o }];
        facts.lastText = it.text ?? facts.lastText;
        return [{ kind: 'assistant', text: it.text ?? '', raw: o }];
      case 'reasoning':
        return done ? [{ kind: 'reasoning', text: it.text ?? '', raw: o }] : [{ kind: 'other', raw: o }];
      case 'command_execution':
        if (!done) return [{ kind: 'tool_call', tool: { name: 'exec', id: it.id, input: it.command }, raw: o }];
        return [
          {
            kind: 'tool_result',
            tool: { name: 'exec', id: it.id, output: String(it.aggregated_output ?? '').slice(0, 65536), isError: typeof it.exit_code === 'number' ? it.exit_code !== 0 : it.status === 'failed' || undefined },
            raw: o,
          },
        ];
      case 'mcp_tool_call':
      case 'web_search':
      case 'file_change':
        if (!done) return [{ kind: 'tool_call', tool: { name: itype === 'mcp_tool_call' ? `${it.server ?? 'mcp'}.${it.tool ?? '?'}` : itype, id: it.id, input: it.arguments ?? it.query ?? it.changes }, raw: o }];
        return [{ kind: 'tool_result', tool: { name: itype, id: it.id, output: JSON.stringify(it.result ?? it.changes ?? it.status ?? '').slice(0, 65536), isError: it.status === 'failed' || undefined }, raw: o }];
      case 'error':
        return [{ kind: 'error', text: it.message ?? JSON.stringify(it), raw: o }];
      default:
        return [{ kind: 'other', raw: o }];
    }
  }
  return [{ kind: 'other', raw: o }];
}
