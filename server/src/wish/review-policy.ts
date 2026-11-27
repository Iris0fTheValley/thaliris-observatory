import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AuditSnapshot } from './audit-snapshot.ts';
import type { WishContract } from './bridge.ts';
import { inspectWorkspace } from './inspect.ts';

export type Rework = { kind: 'code' | 'test'; findings: { file: string; line: number; issue: string }[] };
export type InternalReview = { agentId: string; role: string; evidence: string; snapshot: AuditSnapshot };

function marker(text: string, prefix: string): any {
  const results = text.split(/\r?\n/).filter((line) => line.startsWith(prefix + ' '));
  if (results.length !== 1) return;
  try { return JSON.parse(results[0].slice(prefix.length + 1)); } catch { return undefined; }
}

const humanDecision = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:blocked|waiting (?:for|on)|approval (?:needed|required)|requires (?:your|user) (?:input|approval|confirmation)|please (?:approve|confirm|decide)|等待(?:用户|批准|确认)|(?:需要|请)(?:用户)?(?:批准|确认|决定)|阻塞(?:原因|中|：|:))/iu;
const inlineDecision = /\b(?:awaiting (?:your|user) (?:input|approval|confirmation)|waiting (?:on|for) (?:your|user) (?:input|approval|confirmation)|(?:need|require)s? your (?:input|approval|confirmation|decision)|please (?:approve|confirm)\b|blocked (?:on|by)|can you (?:confirm|approve))|等待(?:您|你|用户)(?:的)?(?:输入|批准|确认|决定)|(?:需要|请)(?:您|你|用户)(?:的)?(?:批准|确认|决定)/iu;
const criticalWork = /\b(?:critical|security|breaking change|migration|cross.module|authorization|permissions?)\b|关键|安全|迁移|跨模块|授权|权限/iu;

// A question appended to a delivery report does not make the whole report a question.
export function reportOrDecisionOnly(text: string) {
  if (/^(?:status (?:report|update) only|read[- ]only (?:report|investigation)|仅(?:状态汇报|汇报|只读调查)|只读调查)[：:。.\s]/iu.test(text.trim())) return true;
  const lines = text.trim().split(/(?<=[.!?。！？])(?:\s+|(?=[^\x00-\x7f]))|\n+/u).filter(Boolean);
  return lines.length > 0 && lines.every((line) =>
    humanDecision.test(line) || inlineDecision.test(line) || /[?？]\s*$/u.test(line));
}

export function criticalAcceptance(contract: WishContract) {
  return criticalWork.test([contract.goal, ...contract.acceptance].join('\n'));
}

export function visualAcceptance(contract: WishContract) {
  return /\b(?:visual|screenshot|pixel.perfect|UI screenshot)\b|视觉|截图|像素级|图像验收/iu.test(contract.acceptance.join('\n'));
}

export function internalReview(item: any, contract: WishContract, spawned: ReadonlySet<string>): InternalReview | undefined {
  const children: [string, any][] = item.type === 'subAgentActivity' ? [[item.agentThreadId, item]] :
    (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map((id: string) => [id, item.agentsStates?.[id]]) : []);
  const contractHash = createHash('sha256').update(JSON.stringify([contract.goal, contract.acceptance])).digest('hex');
  for (const [id, result] of children) {
    if (typeof id !== 'string' || !spawned.has(id) || !result ||
        item.type !== 'subAgentActivity' && result.status !== 'completed' || typeof result.message !== 'string') continue;
    const data = marker(result.message, 'WISH_INTERNAL_REVIEW');
    if (data?.agent_id === id && ['thaliris-reviewer', 'thaliris-verifier'].includes(data.role) && data.readonly === true &&
        data.verdict === 'PASS' && data.contract_sha256 === contractHash &&
        typeof data.evidence === 'string' && /^[^\r\n]{1,500}$/.test(data.evidence) &&
        typeof data.git_head === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(data.git_head) &&
        typeof data.worktree_fingerprint === 'string' && /^[a-f0-9]{64}$/.test(data.worktree_fingerprint)) {
      return { agentId: id, role: data.role, evidence: data.evidence,
        snapshot: { git_head: data.git_head, worktree_fingerprint: data.worktree_fingerprint } };
    }
  }
}

function eligibleLocation(file: unknown, line: unknown): file is string {
  return typeof file === 'string' && file.length <= 240 && !/[\x00-\x1f:]/.test(file) &&
    !path.isAbsolute(file) && !file.split(/[\\/]/).some((part) => part === '..' || part === '.') &&
    Number.isSafeInteger(line) && Number(line) > 0;
}

export async function classifyAuditFailure(workspace: string, excerpt: string): Promise<{ rework?: Rework; locations: string[] }> {
  const data = marker(excerpt, 'WISH_REWORK');
  const locations = new Set<string>();
  for (const match of excerpt.matchAll(/(?:^|[\s\x60("'“])([\p{L}\d_.-]+(?:[\\/][\p{L}\d_. -]+)*\.[A-Za-z0-9]+):([1-9]\d*)/gmu)) {
    if (eligibleLocation(match[1], Number(match[2]))) locations.add(match[1] + ':' + match[2]);
    if (locations.size >= 8) break;
  }
  const findings: Rework['findings'] = [];
  if (!data || !['code', 'test'].includes(data.kind) || data.spec_conflict !== false || data.in_scope !== true ||
      !Array.isArray(data.findings) || !data.findings.length || data.findings.length > 5) return { locations: [...locations] };
  let allValid = true;
  for (const { file, line, issue } of data.findings.map((f: any) => f ?? {})) {
    if (!eligibleLocation(file, line) || typeof issue !== 'string' || !issue.trim() || issue.length > 500) {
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
      findings.push({ file: normalized, line, issue });
    } catch { allValid = false; }
  }
  return { ...(allValid && { rework: { kind: data.kind, findings } }), locations: [...locations] };
}
