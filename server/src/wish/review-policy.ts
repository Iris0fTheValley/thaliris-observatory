import path from 'node:path';
import type { WishContract } from './bridge.ts';
import { inspectWorkspace } from './inspect.ts';

export type Rework = { kind: 'code' | 'test'; findings: { file: string; line: number; issue: string }[] };

function marker(text: string, prefix: string): any {
  const results = text.split(/\r?\n/).filter((line) => line.startsWith(prefix + ' '));
  if (results.length !== 1) return;
  try { return JSON.parse(results[0].slice(prefix.length + 1)); } catch { return undefined; }
}

const humanDecision = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:blocked|waiting (?:for|on)|approval (?:needed|required)|requires (?:your|user) (?:input|approval|confirmation)|please (?:approve|confirm|decide)|等待(?:用户|批准|确认)|(?:需要|请)(?:用户)?(?:批准|确认|决定)|阻塞(?:原因|中|：|:))/iu;
const inlineDecision = /\b(?:awaiting (?:your|user) (?:input|approval|confirmation)|waiting (?:on|for) (?:your|user) (?:input|approval|confirmation)|(?:need|require)s? your (?:input|approval|confirmation|decision)|please (?:approve|confirm)\b|blocked (?:on|by)|can you (?:confirm|approve))|等待(?:您|你|用户)(?:的)?(?:输入|批准|确认|决定)|(?:需要|请)(?:您|你|用户)(?:的)?(?:批准|确认|决定)/iu;

// A question appended to a delivery report does not make the whole report a question.
export function reportOrDecisionOnly(text: string) {
  if (/^(?:status (?:report|update) only|read[- ]only (?:report|investigation)|仅(?:状态汇报|汇报|只读调查)|只读调查)[：:。.\s]/iu.test(text.trim())) return true;
  const lines = text.trim().split(/(?<=[.!?。！？])(?:\s+|(?=[^\x00-\x7f]))|\n+/u).filter(Boolean);
  return lines.length > 0 && lines.every((line) =>
    humanDecision.test(line) || inlineDecision.test(line) || /[?？]\s*$/u.test(line));
}

export function visualAcceptance(contract: WishContract) {
  return /\b(?:visual|screenshot|pixel.perfect|UI screenshot)\b|视觉|截图|像素级|图像验收/iu.test(contract.acceptance.join('\n'));
}

function eligibleLocation(file: unknown, line: unknown): file is string {
  return typeof file === 'string' && file.length <= 240 && !/[\x00-\x1f:]/.test(file) &&
    !path.isAbsolute(file) && !file.split(/[\\/]/).some((part) => part === '..' || part === '.') &&
    Number.isSafeInteger(line) && Number(line) > 0;
}

export async function classifyAuditFailure(workspace: string, excerpt: string, cleanIssue = (issue: string) => issue):
  Promise<{ rework?: Rework; locations: string[] }> {
  const data = marker(excerpt, 'REWORK_FINDINGS');
  const locations = new Set<string>();
  for (const match of excerpt.matchAll(/(?:^|[\s\x60("'“])([\p{L}\d_.-]+(?:[\\/][\p{L}\d_. -]+)*\.[A-Za-z0-9]+):([1-9]\d*)/gmu)) {
    if (eligibleLocation(match[1], Number(match[2]))) locations.add(match[1] + ':' + match[2]);
    if (locations.size >= 8) break;
  }
  const findings: Rework['findings'] = [];
  if (!data || !['code', 'test'].includes(data.kind) || data.spec_conflict !== false || data.in_scope !== true ||
      !Array.isArray(data.findings) || !data.findings.length) return { locations: [...locations] };
  let allValid = true;
  for (const { file, line, issue } of data.findings.map((f: any) => f ?? {})) {
    if (!eligibleLocation(file, line) || typeof issue !== 'string' || !issue.trim()) {
      allValid = false;
      continue;
    }
    const normalized = file.replaceAll('\\', '/');
    locations.add(normalized + ':' + line);
    try {
      const result = await inspectWorkspace(workspace, { operation: 'read', path: normalized, limit: 64000 });
      const canonical = path.relative(workspace, result.path!).split(path.sep).join('/');
      if (canonical !== normalized || !result.text?.split('\n').some((entry) => entry.startsWith(line + ': ')) ||
          !/\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|[ch](?:pp)?|cs|rb|php|vue|svelte|css|scss|html|sql|sh|ps1|md|jsonc?|toml|ya?ml|cmd|bat|vbs|txt)$/i.test(file)) {
        allValid = false;
        continue;
      }
      findings.push({ file: normalized, line, issue: cleanIssue(issue).slice(0, 500).toWellFormed() });
    } catch { allValid = false; }
  }
  return { ...(allValid && { rework: { kind: data.kind, findings } }), locations: [...locations] };
}
