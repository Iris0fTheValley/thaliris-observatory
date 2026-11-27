import path from 'node:path';

export const clientKinds = ['claude-code', 'claude-desktop', 'antigravity', 'gemini-cli', 'codex-cli', 'codex-desktop', 'dsh', 'unknown'] as const;
export type ClientKind = typeof clientKinds[number];

export interface CallMetadata {
  client_kind: ClientKind;
  client_name?: string;
  caller_session_id?: string;
  caller_cwd?: string;
}

export interface LastDispatcher extends CallMetadata {
  dispatched_at: string;
  session_source?: 'caller' | 'index';
  deduplicated?: true;
}

export function clientKind(value: unknown): ClientKind | undefined {
  return clientKinds.find((kind) => kind === value);
}

export function sessionId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) return value;
}

export function callerDirectory(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value) &&
      path.isAbsolute(value) && !(process.platform === 'win32' && path.parse(value).root === '\\')) return value;
}

function clientName(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value)) return value.trim();
}

function kindFromName(name: string | undefined): ClientKind | undefined {
  switch (name?.toLowerCase().replace(/[\s_]+/g, '-')) {
    case 'claude-code': return 'claude-code';
    case 'claude':
    case 'claude-desktop': return 'claude-desktop';
    case 'antigravity':
    case 'google-antigravity': return 'antigravity';
    case 'gemini-cli': return 'gemini-cli';
    case 'codex-cli': return 'codex-cli';
    case 'codex-desktop': return 'codex-desktop';
    case 'dsh': return 'dsh';
  }
}

export function mcpCallMetadata(info: { name: string; title?: string } | undefined, env: NodeJS.ProcessEnv): CallMetadata {
  const reportedName = clientName(info?.name);
  const client_name = clientName(env.WISH_CLIENT_NAME) ?? reportedName;
  return normalizeCallMetadata({
    client_kind: clientKind(env.WISH_CLIENT_KIND) ?? kindFromName(reportedName) ?? kindFromName(clientName(info?.title)) ?? kindFromName(client_name),
    client_name,
    caller_session_id: env.WISH_CALLER_SESSION_ID,
    caller_cwd: env.WISH_CALLER_CWD,
  });
}

export function normalizeCallMetadata(value: unknown): CallMetadata {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const client_kind = clientKind(input.client_kind) ?? 'unknown';
  const client_name = clientName(input.client_name);
  const caller_session_id = client_kind === 'unknown' ? undefined : sessionId(input.caller_session_id);
  const caller_cwd = callerDirectory(input.caller_cwd);
  return { client_kind, ...(client_name && { client_name }), ...(caller_session_id && { caller_session_id }), ...(caller_cwd && { caller_cwd }) };
}
