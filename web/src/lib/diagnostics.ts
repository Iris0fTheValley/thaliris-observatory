import { redactDiagnosticQuery } from '../../../shared/diagnostic-query.ts';

const redacted = '[redacted]';

export type DiagnosticInfo = {
  summary?: string;
  code?: string;
  reason?: string;
  detail?: string | null;
  ts?: string | null;
  runId?: string | null;
  eventId?: string;
  pointers?: string[];
};

export function diagnosticText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const token = (typeof document === 'undefined' ? undefined :
    document.querySelector<HTMLMetaElement>('meta[name="observatory-token"]')?.content) || import.meta.env?.VITE_OBSERVATORY_TOKEN;
  const text = token ? value.replaceAll(token, redacted) : value;
  const sanitized = text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, redacted)
    .replace(/\b(https?:\/\/)[^/\s@]+@/gi, '$1' + redacted + '@');
  return redactDiagnosticQuery(sanitized)
    .replace(/\b(Bearer|Basic)\s+[\w+/=.-]+/gi, '$1 ' + redacted)
    .replace(/(["']?(?:[\w.-]*(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|password|passwd|authorization|credential|secret|token|signature)|cookie)["']?\s*[:=]\s*)(?:\[redacted\]|(?:Bearer|Basic)\s+\[redacted\]|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;}&\]]+)/gi, '$1' + redacted)
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|github_pat_[\w]{8,}|xox[bpars]-[\w-]{8,}|AKIA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, redacted)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim() || undefined;
}

export function safeRunId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,199}$/i.test(value)) return;
  return diagnosticText(value) === value ? value : undefined;
}

export function diagnosticPointer(value: unknown) {
  const text = diagnosticText(value);
  return text && !/^(?:javascript|vbscript|data):/i.test(text) ? text : undefined;
}

export function safeFilePointer(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const pointer = value.trim().replace(/^`|`$/g, '');
  if (/^(?:\/api\/|\/\/)/i.test(pointer) || diagnosticText(pointer) !== pointer) return;
  if (!/^(?:[a-z]:[\\/])?[^:\r\n<>|?*"]+\.[\p{L}\p{N}_-]+:[1-9]\d*(?::[1-9]\d*)?$/iu.test(pointer)) return;
  return pointer;
}
