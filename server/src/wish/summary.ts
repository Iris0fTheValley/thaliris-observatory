import { DEFAULT_DEEPSEEK_MODEL, DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import { createHash } from 'node:crypto';
import { wishLoopTunable } from '../config.ts';
import type { WishBridge } from './bridge.ts';
import { bounded, completionEndpoint, localKey, parseResponseObject } from './evaluator.ts';
import { readPrompt } from './prompts.ts';
import { clip } from './trajectory.ts';
import { workbenchBinding } from './workbench.ts';
import { pathIdentity } from './workspace.ts';

type Available = { available: true; doing: string; next_or_blocker: string };
type Summary = Available | { available: false; reason: 'keyless' | 'timeout' | 'failed' | 'binding_not_found' };
const failed = { available: false, reason: 'failed' } as const;

function sentence(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

async function requestSummary(fetcher: typeof fetch, endpoint: string, key: string, body: string, timeoutMs: number, fieldChars: number): Promise<Summary> {
  const signal = AbortSignal.timeout(timeoutMs);
  const read = async (): Promise<Summary> => {
    const response = await fetcher(endpoint, { method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body });
    if (!response.ok) return failed;
    const envelope = await response.json() as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
    const choice = envelope.choices?.[0];
    const content = choice?.message?.content;
    if (choice?.finish_reason !== 'stop' || typeof content !== 'string') return failed;
    const { doing, next_or_blocker } = parseResponseObject(content);
    if (!sentence(doing) || !sentence(next_or_blocker) || doing.includes(key) || next_or_blocker.includes(key)) return failed;
    const clipField = (field: string) => [...field.trim()].slice(0, fieldChars).join('');
    return { available: true, doing: clipField(doing), next_or_blocker: clipField(next_or_blocker) };
  };
  try {
    return await Promise.race([read(), new Promise<Summary>(resolve => signal.addEventListener('abort',
      () => resolve({ available: false, reason: 'timeout' }), { once: true }))]);
  } catch {
    return signal.aborted ? { available: false, reason: 'timeout' } : failed;
  }
}

/** On-demand read-only summaries. Cache only complete answers within this app instance. */
export class WishSummary {
  private wish: WishBridge;
  private fetcher: typeof fetch;
  private completed = new Map<string, Available>();
  private pending = new Map<string, Promise<Summary>>();

  constructor(wish: WishBridge, fetcher: typeof fetch = fetch) {
    this.wish = wish;
    this.fetcher = fetcher;
  }

  async summarize(input: unknown): Promise<Summary> {
    try {
      const { rt } = this.wish;
      const rawKey = localKey(rt.home);
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(key)) return { available: false, reason: 'keyless' };
      const { workspace, session = 'main' } = (input ?? {}) as { workspace?: unknown; session?: unknown };
      if (typeof workspace !== 'string' || typeof session !== 'string') return { available: false, reason: 'binding_not_found' };
      const matches = Object.values(this.wish.bindings).filter(b => b.session === session && pathIdentity(b.workspace) === pathIdentity(workspace));
      if (matches.length !== 1) return { available: false, reason: 'binding_not_found' };
      const { binding, attention, tools } = workbenchBinding(this.wish, matches[0]);
      const config = rt.config.wish_loop;
      const endpoint = completionEndpoint(config?.ds_base_url);
      const effort = config?.ds_reasoning_effort ?? 'disabled';
      if (!endpoint || !['disabled', 'low', 'medium', 'high'].includes(effort)) return failed;
      const packet = { status: binding.status, released: binding.release?.state ?? null, attention: attention.map(a => a.type),
        latestAudit: binding.latestAudit?.verdict ?? null, auditFreshness: binding.latestAudit?.status ?? null,
        messages: binding.recentMessages.map(m => clip(m.text, 1600)), tools: tools.map(t => ({ ...t, name: clip(t.name, 240) })) };
      const body = JSON.stringify({ model: config?.ds_model ?? DEFAULT_DEEPSEEK_MODEL,
        ...(effort === 'disabled' ? { thinking: { type: 'disabled' } } : { reasoning_effort: effort }),
        max_tokens: bounded(config?.ds_max_tokens, effort === 'disabled' ? DEFAULT_WISH_LOOP.summaryMaxTokensDisabled : DEFAULT_WISH_LOOP.dsMaxTokensReasoning, 1, 8192), response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: readPrompt(rt.home, 'coldSummary') }, { role: 'user', content: JSON.stringify(packet) }] });
      if (body.includes(key)) return failed;
      const fieldChars = wishLoopTunable(config, 'summary_field_max_chars');
      const cacheKey = createHash('sha256').update(JSON.stringify([endpoint, key, workspace, session, binding.threadId, binding.runId, body, fieldChars])).digest('hex');
      const cached = this.completed.get(cacheKey);
      if (cached) {
        this.completed.delete(cacheKey);
        this.completed.set(cacheKey, cached);
        return cached;
      }
      const inFlight = this.pending.get(cacheKey);
      if (inFlight) return await inFlight;
      const pending = requestSummary(this.fetcher, endpoint, key, body, bounded(config?.ds_timeout_ms, DEFAULT_WISH_LOOP.dsTimeoutMs, 1, 30000), fieldChars);
      this.pending.set(cacheKey, pending);
      try {
        const result = await pending;
        if (result.available) {
          if (this.completed.size >= 128) this.completed.delete(this.completed.keys().next().value!);
          this.completed.set(cacheKey, result);
        }
        return result;
      } finally { this.pending.delete(cacheKey); }
    } catch { return failed; }
  }
}
