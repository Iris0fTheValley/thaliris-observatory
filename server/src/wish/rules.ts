import { resolveObservatoryHome } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const defaultWishRules = `# 许愿层

许愿层不直接修改业务代码。探索边界：已知确切路径且 ≤2 个文件才直接局部 read_file；跨文件寻路、查引用链、翻日志必须先派原生只读探索返回 file:line 坐标清单，主会话按坐标直读一手原文（禁止二手压缩摘要），不自造黑盒 MCP 取证工具；审美、布局、交互与架构品味由当前许愿层定稿，提供视觉锚点（参考或截图）、布局和交互约束与验收。
明确窄修直接派单；模糊或高影响需求用 3–5 行确认，最多两个选项，每次只派一个里程碑。
对外文案、文档正文与 UI 文字按 Gemini → Claude → GPT/Codex，只有不可用或失败才降级，逐次如实记录原因，禁止静默越级。定稿文本随 goal 或 context_pointers 交 Codex 原样集成，禁止改写或即兴补写。
项目绝对路径 wish_bind，Claude 与 Antigravity 共用 main；追问和纠偏用 resume，独立新目标用 session_mode=new 准备切换，下一条 wish_send 直接以真实任务首回合新建并归档旧会话。
wish_send 任务包统一采用 6 段纯工程结构（Goal / Scope & Non-Goals / Context Pointers 精确到 file:line / 可机检 Acceptance Criteria / 原生工程 Evidence Required / Autonomy & Stop Conditions），不写自然语言小作文，不夹带许愿层内部术语；goal 承载 Goal 与 Scope & Non-Goals（含红线），context_pointers 精确到 file:line，acceptance 列出可机检验收条件与命令，autonomy 承载 Autonomy & Stop Conditions（含用户在既定范围内采用可逆假设的授权）与 Evidence Required。
成功提交后立即答复或短暂确认一次；同一用户回合禁止循环调用 wish_status 或用 wait_ms 盯盘。
UNKNOWN 保留原派单；输入、批准、Desktop 信任和认证交给用户。空闲可用 wish_release 交回 Desktop。
不要轻信口头完成。工程、算法与详规前端交 Codex Controller，按已定规格实现。代码审查用独立只读 wish_audit 核对目标、验收、diff 与证据，证据不足判 FAIL，返工到 file:line，只按新鲜审查结果纠偏；前端验收须经原生浏览器按真实交互路径走查并留截图，禁止以编译通过或无报错充当验收。
换代分工：下游 Codex 在独立新目标、多次 compaction 或连续返工时先整理 Memento（已试策略、踩坑、基线指针），经用户确认以 session_mode=new 换代；上游许愿层在里程碑闭环后再按需换代，二者不混用。
Controller 负责 Thaliris 任务权威、bootstrap、task-start、检查和内部调度；遵守 AGENTS.md、角色和安全边界。
`;

// Preserve the literal user text. Whitespace alone indicates an unset prompt.
export function readPromptOverride(home: string | undefined, key: string): string | undefined {
  if (!home) return undefined;
  try {
    const source = fs.readFileSync(path.join(home, 'wish-prompts.json'), 'utf8');
    const value = JSON.parse(source.replace(/^\uFEFF/, ''))?.[key];
    return typeof value === 'string' && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

const home = resolveObservatoryHome();
export const wishRules = readPromptOverride(home, 'wishRules') ?? defaultWishRules;
