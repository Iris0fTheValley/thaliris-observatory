// Color follows the entity, never its rank. Fixed slot order from the validated reference palette.
import type { ContextSegmentKind, Harness } from './api.ts';
import { normRole } from './format.ts';

export const SLOTS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)', 'var(--s7)', 'var(--s8)'];
export const OTHER = 'var(--s-other)';

export const HARNESS_COLOR: Record<Harness, string> = { codex: 'var(--s1)', claude: 'var(--s2)', antigravity: 'var(--harness-antigravity)' };

export const SEGMENTS: { kind: ContextSegmentKind; label: string; color: string }[] = [
  { kind: 'system_and_tools', label: '系统提示与工具定义', color: 'var(--s1)' },
  { kind: 'user', label: '用户消息', color: 'var(--s2)' },
  { kind: 'assistant', label: '助手回复', color: 'var(--s3)' },
  { kind: 'tool_results', label: '工具结果', color: 'var(--s4)' },
  { kind: 'attachments', label: '附件 / 指令', color: 'var(--s5)' },
  { kind: 'subagent_results', label: '子代理结果', color: 'var(--s6)' },
  { kind: 'compaction_summary', label: '压缩摘要', color: 'var(--s7)' },
  { kind: 'other', label: '其他', color: OTHER },
];
export const SEGMENT_BY_KIND = Object.fromEntries(SEGMENTS.map((s) => [s.kind, s])) as Record<ContextSegmentKind, (typeof SEGMENTS)[number]>;

/** Token types, in stacking order (bottom → top). */
export const TOKEN_TYPES = [
  { key: 'input', label: '未缓存输入', color: 'var(--s1)' },
  { key: 'cacheWrite', label: '缓存写入', color: 'var(--s2)' },
  { key: 'cacheRead', label: '缓存读取', color: 'var(--s3)' },
  { key: 'output', label: '输出', color: 'var(--s4)' },
] as const;

const ROLE_ORDER = ['investigator', 'implementer', 'focused-implementer', 'reviewer', 'reasoning-specialist', 'verifier', 'curator'];
export function roleColor(role: string | undefined): string {
  const i = ROLE_ORDER.indexOf(normRole(role));
  return i >= 0 ? SLOTS[i] : OTHER;
}

/** Stable color for an arbitrary category list (top-7 + other). */
export function categorical(keys: string[]): Map<string, string> {
  const m = new Map<string, string>();
  keys.forEach((k, i) => m.set(k, i < 7 ? SLOTS[i] : OTHER));
  return m;
}
