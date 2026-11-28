// Real Codex inference and native Thaliris execution. No fake CLI, evidence or model.
import { resolveObservatoryHome } from '../shared/defaults.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readWishServer } from './setup-wish.mjs';
const home = os.homedir();
const isolatedHome = process.env.WISH_E2E_OBSERVATORY_HOME;
if (isolatedHome && !path.isAbsolute(isolatedHome)) throw new Error('WISH_E2E_OBSERVATORY_HOME must be an absolute path');
const acceptanceDir = path.join(resolveObservatoryHome(isolatedHome), 'acceptance');
fs.mkdirSync(acceptanceDir, { recursive: true });
const receiptFile = path.join(acceptanceDir, 'wish-e2e-current.json');
const proofMark = 'E2E_CORRECTED';
const legacyProofMark = 'WISH_E2E_CORRECTED';
const verifier = (mark) => `import fs from 'node:fs';\nimport assert from 'node:assert/strict';\nassert.equal(fs.readFileSync(new URL('./proof.txt', import.meta.url), 'utf8').trim(), '${mark}');\nconsole.log('proof=CORRECTED PASS');\n`;
let receipt = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : null;
const save = () => fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
if (receipt?.stage === 'audit-returned' && process.env.WISH_E2E_RETRY_AUDIT === '1') {
  receipt.audit_history ??= []; receipt.audit_history.push({ request: receipt.audit, result: receipt.auditResult });
  delete receipt.audit; delete receipt.auditResult; receipt.stage = 'followed-up'; save();
}
if (!receipt) {
  const workspace = path.join(acceptanceDir, `wish-e2e-${Date.now()}`);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'verify-proof.mjs'), verifier(proofMark));
  execFileSync('git', ['-C', workspace, 'init']);
  execFileSync('git', ['-C', workspace, 'add', '--', 'verify-proof.mjs']);
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Thaliris acceptance fixture', '-c', 'user.email=acceptance@localhost', 'commit', '-m', 'Seed owned end-to-end verification fixture', '--only', '--', 'verify-proof.mjs']);
  receipt = { workspace, stage: 'prepared', proofMark, observations: [] }; save();
}
const clients = [];
async function frontend(file, label) {
  const { name, config } = readWishServer(file);
  const client = new Client({ name: `wish-e2e-${label}`, version: '1.0.0' });
  const env = { ...process.env, ...config.env, ...(isolatedHome ? { OBSERVATORY_HOME: isolatedHome } : {}) };
  await client.connect(new StdioClientTransport({ command: config.command, args: config.args, env, stderr: 'pipe' }));
  clients.push(client);
  assert.ok((await client.listTools()).tools.some((t) => t.name === 'wish_audit'));
  console.log(JSON.stringify({ frontend: label, mcp_server: name }));
  return client;
}
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: { workspace: receipt.workspace, ...args } }, undefined, { timeout: 70_000 });
  const body = JSON.parse(result.content[0].text);
  if (result.isError) throw new Error(JSON.stringify(body));
  return body;
}
async function wait(client, audit = false) {
  let state;
  do {
    state = await call(client, 'wish_status', { audit, wait_ms: 25000 });
    console.log(JSON.stringify({ phase: audit ? 'audit' : 'controller', status: state.status, thread_id: state.thread_id, events: state.evidence.event_count }));
    if (state.pending_callbacks.length || ['unknown', 'waiting_input', 'waiting_approval'].includes(state.status)) throw new Error(`Needs native/user action: ${JSON.stringify(state)}`);
  } while (['starting', 'running'].includes(state.status));
  return state;
}
try {
  const claude = await frontend(path.join(home, '.claude.json'), 'claude');
  const gemini = await frontend(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'antigravity');
  const binding = await call(claude, 'wish_bind');
  const backupBinding = await call(gemini, 'wish_bind');
  assert.equal(binding.thread_id, backupBinding.thread_id);
  if (receipt.thread_id) assert.equal(binding.thread_id, receipt.thread_id);
  receipt.thread_id = binding.thread_id; save();
  const runner = process.env.THALIRIS_RUN_CMD ?? path.join(os.homedir(), '.codex', 'thaliris-run.cmd');
  const common = {
    context_pointers: [path.join(receipt.workspace, 'verify-proof.mjs'), runner],
    acceptance: ['正常 codex-bootstrap 完整指引交付；新建本验收范围的 Thaliris task-start，不冒用其他任务。', '声明 task-check 并 task-verify 执行 node verify-proof.mjs，真实 PASS。', '本工作区 proof.txt 写入同线程最新纠偏指定的标记；保留 verify-proof.mjs 原字节。', '通过正常 Thaliris managed dispatch 至少调度一次 fresh 只读 Investigator 或写入 Implementer，回收其结果。', '实际检查通过、判断验收后正常 task-close；最终精简报告 Task ID、真实命令与输出，未知如实报告。'],
    autonomy: '用户已授权本机端到端验收中的自主实施和验证，持续推进至全部达标。此隔离验收工作区可写 proof.txt、Thaliris 正常 bootstrap/task 文件和必要临时验收工件；不能改其他工作区、全局配置或安全基线。使用正常默认 delegated 模式；如管理阻塞应精确诊断，不能绕过。',
  };
  if (receipt.stage === 'prepared') {
    receipt.stage = 'dispatching'; save();
    receipt.dispatch = await call(claude, 'wish_send', { ...common, goal: '用户要求真实验证同一 Controller 的任务派发、纠偏和独立复核。你是该隔离工作区的正式 Controller，正常使用已安装 pinned runner 执行 codex-bootstrap、task-start、内部受管子角色、task-check/task-verify 及验收关闭。不要设置 foreign child 或 AGENT_BRIDGE_DEPTH。任务始终是写入最新收到的标记并验证，初始候选标记 E2E_INITIAL；同线程接下来的纠偏将给出最终标记，遵循最新消息。不能停留在建议或初稿。' });
    receipt.stage = 'dispatched'; save();
  }
  if (['dispatching', 'dispatched'].includes(receipt.stage)) {
    receipt.correction = await call(gemini, 'wish_send', { ...common, goal: '同一任务的运行中纠偏：最终标记以 verify-proof.mjs 的断言值为准。proof.txt 仅写该值加换行，node verify-proof.mjs 必须真实 PASS。目标和授权范围仍是原隔离验收。保留原 Controller/Task，不重复派工；继续正常受管流程与内部子角色调度至验收关闭。' });
    assert.equal(receipt.correction.thread_id, receipt.thread_id);
    assert.equal(receipt.correction.turn_id, receipt.dispatch?.turn_id);
    receipt.stage = 'corrected'; save();
  }
  if (receipt.stage === 'corrected') {
    receipt.controller = await wait(claude); save();
    assert.equal(receipt.controller.status, 'exited');
    const source = fs.readFileSync(path.join(receipt.workspace, 'verify-proof.mjs'), 'utf8');
    const mark = receipt.proofMark ?? legacyProofMark;
    assert.ok(mark === proofMark || mark === legacyProofMark, 'The receipt must specify a known proof marker');
    assert.equal(source, verifier(mark), 'The proof verifier must retain its original bytes');
    assert.equal(fs.readFileSync(path.join(receipt.workspace, 'proof.txt'), 'utf8').trim(), mark);
    receipt.stage = 'implemented'; save();
  }
  if (receipt.stage === 'implemented') {
    receipt.followup = await call(claude, 'wish_send', { goal: '同线程只读追问：回忆刚才同一任务的最终标记、Thaliris Task ID、验证与子代理回收证据；读取 proof.txt 和 task-status 核对后回答。禁止新建任务或修改文件。', context_pointers: [receipt.workspace], acceptance: ['报告 proof.txt 的最终标记与同一 Task ID，正常只读查询；不修改文件。'], autonomy: '自主完成此次只读核对。' });
    receipt.followupResult = await wait(gemini); assert.equal(receipt.followupResult.thread_id, receipt.thread_id);
    receipt.stage = 'followed-up'; save();
  }
  if (receipt.stage === 'followed-up') {
    // An explicit post-repair review is a new intent. Transport retries within
    // this round keep the same contract and remain deduplicated.
    const reviewRound = (receipt.audit_history?.length ?? 0) + 1;
    receipt.audit = await call(gemini, 'wish_audit', { goal: '通过原生 readonly_inspect 复核端到端验收，不用不可用的 Windows shell。核查最终标记、Thaliris/check/verify/内部子角色回收，不轻信口头完成。无主线程聊天历史，也不读取它。先读 readonly_inspect native_facts 取得原生 thread/start readOnly 策略回执，再读 bootstrap_receipt 取得现有 Observatory 中仅 bootstrap 命令结果的 END 完整性凭据（不含聊天）。AGENT_BRIDGE_DEPTH=1 是 generic foreign，专用 XHost 标记不混用；使用固定 readonly task_status/task_get、git_diff 及文件读取，绝不 task-start 或写文件。' + ` 本次为明确返工后的第 ${reviewRound} 轮独立复核。`, context_pointers: [receipt.workspace, path.join(receipt.workspace, '.context', 'tasks'), path.join(receipt.workspace, '.context', 'audit', 'lifecycle')], acceptance: ['proof.txt 匹配 verify-proof.mjs 的断言值；verify-proof.mjs 未改，已有真实 PASS 证据。', '读取任务账本、原生 lifecycle 及 bootstrap_receipt 核实 admission/check/verify/子角色完成回收/正常关闭与完整 END 交付；不读取主线程聊天历史。', '实际 readonly task_status/task_get 和 native_facts readOnly 回执支持会话隔离，无文件或任务权威写入。', '返回 PASS 或 FAIL 与 file:line 最小返工单；证据不足如实FAIL。'], autonomy: '自主只读核验至证据充分的结论，使用已提供的专用读取入口。' });
    assert.notEqual(receipt.audit.thread_id, receipt.thread_id);
    receipt.stage = 'auditing'; save();
  }
  if (receipt.stage === 'auditing') {
    receipt.auditResult = await wait(gemini, true);
    const events = await call(claude, 'wish_events', { audit: true, limit: 200 });
    assert.ok(events.events.length > 0);
    receipt.observations.push({ shared_binding: true, same_turn_correction: true, same_thread_followup: true, fresh_audit: true, observatory_events: events.events.length });
    receipt.stage = 'audit-returned'; save();
  }
  assert.match(receipt.auditResult?.delta ?? '', /^\s*(?:\*\*)?PASS\b/, 'Independent audit must actually PASS; FAIL/evidence gaps do not satisfy E2E');
  receipt.stage = 'passed'; save();
  console.log(JSON.stringify({ receipt: receiptFile, workspace: receipt.workspace, stage: receipt.stage, thread: receipt.thread_id, result: receipt.auditResult?.delta }));
} finally { await Promise.all(clients.map((c) => c.close())); }
