# 许愿层 → 固定 Codex Controller → 独立只读检查

Claude Code / Desktop 与 Antigravity 使用相同的 `codex` MCP 配置入口。各自的 stdio 进程只转发请求；唯一控制服务是 Observatory（默认 `http://127.0.0.1:7842`）。先正常启动 `Observatory.cmd`。服务离线会明确报错，不自动重派任务或私建另一套服务。

## 许愿层规则

<!-- thaliris-wish:begin -->
# 许愿层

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
<!-- thaliris-wish:end -->

## 使用

1. 前端用当前工作区绝对路径调用 `wish_bind`，只负责调度和审查，不直接修改业务代码。桥接按真实路径和 Git 工作树复用已有 Codex Desktop App 项目及 Observatory 工作区。Desktop App 项目以 App 持久化项目登记为准；原生 `project/list` 只用于核对该 App 项目映射的原生项目 ID 和路径，单独列出原生项目不代表 App 已登记或用户已同意访问。缺少 App 登记时，桥接调用官方 `codex app <路径>` 打开登记流程；如出现文件夹访问或信任提示，由用户在 Codex Desktop 中完成。App UUID、对应原生 ID 和实际路径未全部核对前，`wish_bind` 保持待处理，不写 Observatory 工作区配置或绑定，也不创建 Controller 线程。API 默认 `session_mode=resume`，适用于继续、切换前端、后续追问和纠偏。独立业务新目标优先显式用 `session_mode=new`，在同一项目和逻辑会话下启动无旧聊天的原生 Controller。新线程不再发送仅回复 READY 的握手 turn：`wish_bind(session_mode="new")` 仅准备新逻辑会话切换，紧接着的 `wish_send` 直接以真实四要素目标作为第一条消息调用 `thread/start` + `turn/start`；仅在首条真实派单获原生确认后落盘新 `threadId` 并归档旧会话，失败时无损保留原绑定。
2. `wish_send` 提交 `goal`、`context_pointers`、`acceptance`、`autonomy`，任务包统一采用 6 段纯工程结构（Goal / Scope & Non-Goals / Context Pointers 精确到 `file:line` / 可机检 Acceptance Criteria / 原生工程 Evidence Required / Autonomy & Stop Conditions），不夹带许愿层内部术语。运行中的纠偏用原生 `turn/steer`。每次由人或许愿层发起新的非自动 `wish_send` 里程碑时自动重置当前绑定的 `wake_count` 预算；在 `last_dispatcher` / `relay` 闭环模式下，独立只读 `wish_audit` 返回 `PASS` 同样自动路由唤醒最后派单方以推进下一里程碑。成功派单后立即答复用户，或只短暂确认一次 `wish_status` 后答复；同一用户回合禁止循环查看状态或用 `wait_ms` 盯盘。Controller 在后台自主推进，用户下次询问或收到闭环唤醒后再收取进展和证据。
3. `wish_status` 返回真实运行、回调、终态或 UNKNOWN、模型摘要和实际事件位置。配置中的前端忽略 `wait_ms`，同一来源查询同一绑定和审查对象时，冷却期内无状态变化则收到 `UNCHANGED`，应结束本回合，等待后台唤醒或下一次用户询问。状态变化或冷却期届满时返回完整状态。底层执行者和 CLI 可用最长 25 秒的 `wait_ms` 等待有意义事件。模型声明需要实际证据。
4. 关键改动调用 `wish_audit`，用相同四要素给出目标、diff 和已有验证位置；不要轻信口头完成，审查证据不足判 `FAIL`。独立审查默认通过后台无落盘 CLI（`codex exec --ephemeral --sandbox read-only --json`）执行，不向 Codex Desktop 写入持久会话，不 fork、不继承主线程聊天历史，强制 `read-only` 沙箱与 `approval_policy="never"`，注入 `AGENT_BRIDGE_DEPTH=1` 通用 foreign 标记，禁用用户配置中的全部外部 MCP 服务并仅挂载临时只读 `readonly_inspect` stdio MCP。本机 `THALIRIS_FOREIGN_CHILD=1` 属于需要精确 handoff 的专用 XHost 路径，不混用。审查只读工具 `readonly_inspect` 的 `read` / `list` 支持本地绝对路径、工作区相对路径及跨目录链接，可检查工作区外的临时报告、Antigravity brain 规格和 Observatory acceptance 证据。`read` 返回行号和文件 SHA-256，每文件最多 10 MiB，每页最多 128000 个源字符，可按 `next_offset` 续读。工作区内的 `git_diff` 提供已跟踪变更，`git_status` 同时列出未跟踪文件。凭据、私钥、主聊天历史（含配置的 Claude profile 下的 `projects` 和 Observatory 的 `relay_transcript`）与 `.git` 内部路径在请求和链接解析时均受限，目录和 Git 输出过滤受限路径。工具只提供固定只读操作，任务状态和记录由 pinned runner 的 task-status/task-get 提供。`native_facts` 提供实际只读启动策略回执，`bootstrap_receipt` 仅定向选取现有原生 bootstrap 命令结果并验证 END 完整性，不读取聊天。`wish_status(audit=true)` 回收 PASS/FAIL 与最小 file:line 返工单，返工送回原 Controller。
5. `wish_events` 按游标取事件。完整事件留在 Observatory 的 `/runs/<run_id>`、原有 SSE 与 run 文件中。`wish_interrupt` 只申请中断，收到原生 terminal 事件后才报告已停止。输入/批准请求上浮给人；`wish_reply` 仅转交真实用户选择，不处理身份认证令牌。
6. 仅在已知确切路径且涉及不超过两个文件时直接局部读取。跨文件查找、引用链和日志由原生只读探索返回 `file:line` 坐标，再由主会话读取原文。前端改动验收必须经原生浏览器按真实交互路径走查并保留改造前后截图与回读证据，禁止以「编译通过」或「无 console 报错」充当验收。

Controller 的 Thaliris bootstrap、任务入场、内部角色调度、检查、证据和最终判断沿用现有机制。桥接不创建竞争任务账本，不修改 `AGENTS.md` 或角色 profiles。

## 本机配置与数据

运行 `node scripts/setup-wish.mjs` 无损合并：

- Claude Code 的 `~/.claude.json` 使用 `WISH_CLIENT_KIND=claude-code`，规则写入 `~/.claude/CLAUDE.md` 的独立标记区块。
- Claude Desktop 的 `%APPDATA%/Claude/claude_desktop_config.json` 使用 `WISH_CLIENT_KIND=claude-desktop`。MCP initialize 同时发送精简规则，不依赖 Desktop 读取 Claude Code 的文件。
- Antigravity 的 `~/.gemini/config/mcp_config.json` 使用 `WISH_CLIENT_KIND=antigravity`。全局规则同步到 `~/.gemini/GEMINI.md`，已有 `~/.gemini/config/GEMINI.md` 也保留并更新其标记区块。
- 保留其他键与规则。旧 agent-bridge 的 `codex` 条目迁移到新入口；未知同名条目保留并改用 `thaliris-wish` 名称。每次变更先备份原字节，清单位于 `~/.thaliris-observatory/setup/`。不要把备份中的个人设置提交到 Git。
- 原生程序固定为实际桌面用户的 Codex 可执行文件与 `~/.codex`；初始化响应必须 corroborate 相同 `codexHome`。诊断只报告认证方式和是否需要登录，不输出凭据。
- Desktop App 项目来自 Codex Desktop 持久化的 `local-projects` 登记及其 App UUID 到原生项目 ID 的映射；原生 `project/list` 不能代替 App 项目登记或用户的文件夹同意。缺少登记时，`codex app <路径>` 打开官方流程，用户在 Codex Desktop 中完成出现的访问/信任提示。已有项目按真实路径或同一 Git 工作树复用。`wish_bind` 回执中的 `desktop_project_id` 是 App UUID，`project_id` 是映射并由原生 `project/list` 和实际路径复核的 app-server 原生项目 ID；新 Controller 的 `projectId` 使用后者。只有 App 登记、映射及两侧路径均确认后，Observatory 才在备份及并发检查后向 `config.json` 追加缺少的工作区，并让当前服务读取该工作区；未确认时不会写配置、绑定或 Controller 线程。
- `~/.thaliris-observatory/wish-bindings.json` 保存逻辑工作区、原生线程、审查链接、turn/run ID、游标和传输回执。`session_mode=new` 在首条真实 `wish_send` 获原生确认后落盘新 `threadId`，并将旧会话连同真实派单、审查及证据归档。`archived_sessions` 提供旧 run 的 Observatory 路径；仍在运行的旧任务继续记录事件，可从对应 run 停止。恢复失败保留绑定。相同四要素在当前会话内自动去重。
- `wish-connection.json` 是本机 stdio 客户端连接凭据，勿分享。沿用 Observatory 的 loopback、Origin/Host 校验及请求令牌。

客户端可能缓存旧 MCP 配置；重新连接 MCP 或开启新会话后核对 8 个 `wish_*` 工具，其中 `wish_release` 是新工具。客户端权限询问、登录失败、配额问题都应如实呈现，不能当成任务已完成。安装脚本优先选择已安装的 Codex MSIX 可执行文件，应用仍需核对实际初始化的可执行文件和桌面用户 `CODEX_HOME`。Windows sandbox provisioning 当前不支持独立命令启动，审查使用原生只读读取工具，保持原生 readOnly 策略；不切换到全权限以规避限制。Claude Code 实际推理返回账号侧 403；用户明确接受保留该说明，以双端 MCP 接通及真实 Codex/Gemini 闭环验收。

## 配置中心、热更新与桌面入口

- **全量配置中心 API（`/api/config`）**：按 6 组（模型与服务商、各 Harness 角色默认模型、可配置提示词、闭环与哨兵参数、唤醒与跨端接力、本机透明清单与环境状态）读写本机配置。API Key 仅写入 `OBSERVATORY_HOME/wish-secrets.json` 且永不回显明文；每次保存前执行精确字节备份与回读校验，校验失败不覆盖原文件。自定义提示词存于 `OBSERVATORY_HOME/wish-prompts.json`（缺失字段回退内置默认），修改 `wishRules` 后可通过 `/api/config/prompts/sync-rules` 一键调用 `setup-wish.mjs --rules-only` 同步各客户端。
- **Electron 默认 Vite HMR**：直接运行 `Observatory.cmd`、`npm run desktop` 或 `electron .` 时，Electron 默认拉起本地后端与 Vite 开发服务器并加载热更新地址，前端修改即时生效；退出时自动回收子 Vite 与后端进程，不留孤儿端口。如需回退静态构建模式，可设置 `OBSERVATORY_STATIC=1` 或执行 `npm run desktop:static`。
- **Windows 开始屏幕快捷方式**：运行 `npm run shortcut`（`scripts/shortcut.mjs`）默认在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Thaliris Observatory.lnk` 生成标准快捷方式（可右键「固定到开始屏幕」），绑定 `assets/observatory.ico` 并无黑窗启动；追加 `--desktop` 或 `--all` 可同步创建桌面快捷方式。

## 本地闭环

- **默认唤醒与跨端接力策略**：默认唤醒模式为 `last_dispatcher`（优先续接最后派单方，而非默认跨端切换）。若最后派单方仅发生普通断连、进程退出、瞬态超时或本地 Sidecar 离线，Observatory 先自动重读本地密钥、重连或重启受管原端进程继续工作；只有当当前最后派单方明确**无可用额度**（quota / 429）、经合规自愈与重连后仍**彻底失败**，或由人显式发起 `switch` 换端时，才按 `fallback_order` 触发跨端接力保底。

在 Observatory `config.json` 设 `"loop_enabled": true` 启用。DeepSeek（DS）只读评估，响应仅接受 `CONTINUE_SILENT`、`AUDIT` 和 `WAKE_WISH`。DS 无权派单、纠偏或切换会话。人类显式调用 `wish_send` 时，桥接仍使用原生 `turn/start` 或活动 turn 的 `turn/steer`。

哨兵与状态摘要可识别围栏或说明文字包裹的 JSON 对象，提取所需字段，并按配置截断输出。哨兵的 `WAKE_WISH` 仍要求有效类别，`new_session` 还要求有效的 Memento 数组。

- 单个 turn 的 diff 同时达到 `cross_module_files` 和至少两个顶层模块时，最多触发一次范围评估。普通编辑、绿灯测试和一般 handoff 进入本地轨迹。每积累 `cadence_steps` 次有效工具完成或子阶段推进才触发巡检。重放的同一事件不累计，空闲期间不产生巡检。
- 非终态节点按绑定和 turn 批处理。Compaction、重复同类错误或连续工具完成但没有可验证推进会立即提交。终态会立即处理待提交节点。
- 每个绑定持久化 `trajectory_rollup`，记录最多八条近期阶段进度、累计至少三次的文件热点、同类测试或子任务次数、涉及的 turn 数，以及总体和逐项验收证据。DS 和 wake 都携带 `trajectory_rollup.acceptance.items`，顺序与原 `acceptance` 数组一致。`id` 是完整验收文本 JSON 的 SHA-256（无填充 base64url），后接同文条目的出现序号，从 `1` 开始。`evidence` 是 `evidence_pointers` 中的零基索引。相同 goal 和 autonomy 下，重排和增删按 ID 迁移，重复项按出现顺序匹配。新增项、旧绑定补齐项，以及变更 goal 或 autonomy 后的条目从 `unknown` 开始。wake 附运行事件指针及 `contract_sha256` 供定位原约定，Memento 以 `#/trajectory_rollup/acceptance` 引用同包对照。
- 严格认知隔离：Codex Controller 不感知许愿层存在，也不承担任何 `WISH_ACCEPTANCE`、`WISH_MILESTONE_COMPLETE` 等协议汇报税；Controller 的 `wish_send` 与自动返工提示词不再注入此类汇报标记。Observatory 仅从外部原生运行事件（`turn/completed`、`turn/diff/updated`、文件编辑、测试命令退出码、`turn/plan/updated` 与子代理完成事件）采集进度与逐项验收状态。原验收项唯一匹配实际执行的测试命令时，退出码非 0 记为 `failed`，通过记为 `in_progress`；已核实的新鲜独立全验收审查 PASS 将各项记为 `verified`，独立新鲜 FAIL 将总体状态记为 `audit_failed` 并记录失败文件与位置。逐项状态随绑定持久化为历史推进证据，当前版本的判定仍以新鲜独立审查为准。
- 完整 goal（含红线）和 acceptance 原样序列化。工作包和最终请求 JSON 均限制为 24,576 UTF-8 字节。超限时先压缩或丢弃消息，再处理 diff，最后去掉低优先级指针（保留的指针完整可用）。必要字段仍放不下时，记录 `packet_too_large` 并在本地通知写明原因。
- 只要 Controller 的真实任务 turn 到达终态（`completed` / `failed` / `interrupted`），除非存在未决的原生阻塞回调（`waiting_input` / `waiting_approval`），一律进入终态处理，绝不静默丢弃。`completed` 终态不解析也不依赖任何 `WISH_MILESTONE_COMPLETE` 或协议暗号，完全基于外部运行事件、diff/工作树变化与轨迹汇总，优先由 24 KB DeepSeek 哨兵结合原 `goal`、`acceptance`、最终回复与运行证据做语义判断（`AUDIT` 或 `WAKE_WISH`）；若 DeepSeek 超时、报错、无密钥或未返回明确动作，有代码改动时默认拉起只读 `wish_audit`，无代码改动或纯汇报/提问时默认触发 `WAKE_WISH` 唤醒许愿层。`failed` 与 `interrupted` 终态同样必触发 `WAKE_WISH`（附失败摘要与 `memento_draft`）。
- 哨兵错误与任务未完成隔离：DeepSeek 哨兵发生超时、连接失败、HTTP 异常、JSON 解析失败、无密钥或超包时，明确标记为 `sentinel_error`（附错误码、时间与连续失败次数，并暴露在 `wish_status` 与工作台接口的 `loop.sentinel` 中），不与「任务未完成 / `CONTINUE_SILENT`」混为一谈。`turn/completed` 终态遇到 `sentinel_error` 且存在本轮代码/工作树改动时，必须强制触发独立只读 `wish_audit`，不得因哨兵故障或回复措辞跳过审计；无代码改动时则在 `WAKE_WISH` 中明示 `sentinel_error` 原因。非终态巡检连续发生 2 次及以上 `sentinel_error` 时主动上报 `loop_error` 以便外部看门狗与界面及时告警。
- 严格只读冷审：由于已彻底剥离 Codex 侧的协议汇报标记（含 `WISH_ACCEPTANCE`、`WISH_MILESTONE_COMPLETE`、`WISH_INTERNAL_REVIEW` 与 `WISH_REWORK`），Controller 及其子代理不承担任何协议回报税；终态代码改动统一由外部独立只读审查核验并产出中性结构化审查发现（`REWORK_FINDINGS`），`skip_cold_audit_on_internal_review` 配置键为兼容历史配置而保留但不再生效。

服务优先使用进程环境变量 `DEEPSEEK_API_KEY`。环境变量缺失或为空时，只读加载 `OBSERVATORY_HOME/wish-secrets.json` 中的 `deepseek_api_key`。缺失、不可读或无效的凭据返回 `keyless`。限制凭据文件的访问权限。

最小配置为 `{"loop_enabled":true}`。其余设置在 `wish_loop`。

| 字段 | 默认值和用途 |
| --- | --- |
| `checkpoint_kinds` | `scope`、`milestone`、`friction`、`outcome`，可选择启用的类别。 |
| `batch_ms` | 8000 毫秒，接受 1000–30000 的整数。 |
| `cross_module_files` | 5 个文件，且需横跨至少两个顶层模块。 |
| `cadence_steps` | 10 次推进，按绑定跨 turn 累积。 |
| `stalled_tools` | 12 次工具完成且没有可验证推进。 |
| `skip_cold_audit_on_internal_review` | 为兼容历史配置保留，已停用。 |
| `max_rework` / `max_wakes` | 分别为 3 次本地返工 / 3 次许愿层唤醒。 |
| `status_cooldown_ms` | 默认 15000 毫秒，设为 0 时始终返回完整状态。 |
| `frontend_wish_clients` | 默认 `antigravity`、`claude-code`、`claude-desktop`，按 MCP 来源识别。 |

| `wish_loop` 字段 | 评估行为 |
| --- | --- |
| `ds_base_url` | 默认 `https://api.deepseek.com`。仅接受受信任服务的 HTTPS 域名和默认端口，可保留路径前缀。请求在基址后拼接 `/chat/completions`，拒绝 URL 凭据、查询参数、片段、IP、本地域名和重定向。 |
| `ds_model` | 默认 `deepseek-flash`。 |
| `ds_reasoning_effort` | 默认 `disabled`，请求发送 `thinking.type=disabled`；`low`、`medium`、`high` 发送相应的 `reasoning_effort`。无效值使评估失败。 |
| `ds_max_tokens` | 接受 1–8192 的整数。缺失或越界时，`disabled` 使用 384，其他推理级别使用 2048。 |
| `ds_timeout_ms` | 默认 5000 毫秒，接受 1–30000 的整数。 |
| `ds_reason_max_bytes` | 哨兵理由截断到 500 个 UTF-8 字节。 |
| `ds_memento_item_max_bytes` / `ds_memento_max_items` | 每个 Memento 条目默认截断到 140 个 UTF-8 字节，每个数组默认保留 3 条。 |
| `ds_format_retries` | 默认 1 次，仅重试格式无效的完整响应，复用原超时时间。设为 0 可关闭。 |
| `summary_field_max_chars` | 状态摘要的两个字段默认各截断到 160 个 Unicode 字符。 |

CommandCode 配置示例使用 `{"loop_enabled":true,"wish_loop":{"ds_base_url":"https://api.commandcode.ai/provider/v1","ds_model":"deepseek/deepseek-v4.1-flash-fast","ds_reasoning_effort":"medium","ds_max_tokens":2048,"ds_timeout_ms":15000,"wake":{"mode":"notify_only"}}}`。磁盘配置由服务在启动时加载。

| `wish_loop.wake` | 最小配置 |
| --- | --- |
| `notify_only` | `{"mode":"notify_only"}`。Electron 桌面通知可点击复制续接包，HTTP 也可获取。 |
| `webhook` | `{"mode":"webhook","url":"http://127.0.0.1:8123/wish"}`。配置服务进程环境变量 `WISH_WAKE_WEBHOOK_SECRET`。接收方以原始 JSON body 核对 `X-Wish-Signature: sha256=<HMAC>`，按 `X-Wish-Event-Id` 去重。仅允许数字 loopback 地址和直接响应。 |
| `command` | `{"mode":"command","argv":["C:/绝对路径/receiver.exe","--from-wish"]}`。固定 argv，stdin 收取一行 JSON。配置可选 `timeout_ms`，投递回执记录结果和可用的退出码。 |
| `relay`、`last_dispatcher` | 将 `WAKE_WISH` 和 `audit_pass` 交给单轮 relay。按上述默认唤醒与跨端接力策略处理。全部失败时使用 Electron 通知。 |

普通工程审查 PASS 发送 `audit_pass`。在 `relay` 或 `last_dispatcher` 模式下，唤醒包附审查事件与验收证据路径并路由到最后派单方。`notify_only`、`webhook` 和 `command` 模式下，`audit_pass` 使用本地通知。视觉或截图验收、以及哨兵明确要求确认下一里程碑时发送 `WAKE_WISH`，并附审查事件与可用的验收证据路径。新鲜 FAIL 时，只有结构化发现明确在范围内、没有规格冲突、属于局部代码或测试问题且每条工作区相对文件和行号均可核验，才在 `max_rework` 内给原 Controller 派最小返工。审查回复示例为首行 `FAIL`，另起一行写 `REWORK_FINDINGS {"kind":"test","spec_conflict":false,"in_scope":true,"findings":[{"file":"server/test/example.test.ts","line":42,"issue":"缺少范围内的边界用例"}]}`。规格、方向、越界或证据不足的问题交回许愿层。返工前再次采集快照，过期（`stale_audit=true`）或不可验证（`null`）的审查不触发返工。

`wish_audit` 从派发预检与快照采集开始，直到终态快照收集完成，在同一 Git 工作树或非 Git 工作区的所有绑定间静默自动动作。同一工作区已有写派发进行时不能启动审查，自动冷审还会等已知活动或 UNKNOWN 的 Controller turn 消解。审查期间仍可查看状态、读取证据、由人回复回调或请求中断，新的写入派发等审查完成后再提交。

`WAKE_WISH` 可以对外投递。静态 `webhook` 和 `command` 可用 `wake.events: ["circuit_open"]` 额外接收熔断。唤醒额度已用完时，返工上限触发的熔断走桌面通知。唤醒或返工超限、反复 compaction 等熔断包会包括 `memento_draft`。其中 `tried_strategies` 源自本地阶段轨迹与重复工作，`failed_paths` 保留历史审查位置，`current_baseline` 指向 HEAD 和证据，`common_cause` 记录升级原因。新的非自动里程碑在原生确认后解除 `wake_limit` 熔断。手动重置或显式新会话可解除熔断。输入、批准、Desktop 信任和原生认证阻塞只发本地通知。

### 最后派单来源

stdio 桥用 MCP initialize 的 `clientInfo` 和可选环境变量 `WISH_CLIENT_KIND`、`WISH_CLIENT_NAME`、`WISH_CALLER_SESSION_ID`、`WISH_CALLER_CWD` 生成内部来源元数据。8 个 MCP 工具的参数维持原样。成功的 `wish_send` 将 `last_dispatcher` 随绑定保存，可通过 `wish_status` 查看。未提供 session 时，索引只从同一实际工作区、同一已识别客户端的活跃顶层会话中取最近一条，排除 Wish 管理的 Controller 和审查线程。没有可信匹配时留空。Claude Desktop 不使用 Claude Code 的索引。来源用于投递路由和前端状态冷却。

另一已知来源可以重放仍是当前约定的已确认 `wish_send` 来接棒。返回的 `deduplicated: true` 表示复用原生回执，`dispatcher_adopted: true` 表示来源已切换。`dispatcher_adopted: false` 会附 `dispatcher_adoption_reason`，用来区分历史回执、未确认回执、未知来源以及同源重放。原生启动或纠偏未获精确确认时，保留已确认来源，暂缓自动续接。内部自动返工沿用原派单来源。

### 单轮 relay 上线

- **密钥与会话认证合规自愈**：Webhook 密钥按「进程环境变量 `WISH_WAKE_WEBHOOK_SECRET` → `OBSERVATORY_HOME/wish-secrets.json` 中的 `wish_wake_webhook_secret` → 本机受管 Sidecar manifest（只读回退）」顺序热加载，不依赖外部手工注入环境变量且绝不回显明文；遇瞬态签名/连接/会话断连时在官方合规边界内自动重载凭据与重连恢复，不再因历史失败永久滞留认证告警。

1. 在 **Antigravity 所在主机**运行 `node scripts/setup-antigravity-sidecar.mjs --workspace '<已登记项目的绝对路径>'` 预览，默认是 `--dry-run`。确认路径后加 `--apply`，只合并 `~/.gemini/config/sidecars/thaliris-wish-relay/sidecar.json`，替换已有 manifest 前保存其原始字节备份。每个实例绑定 `WISH_SIDECAR_WORKSPACE` 和相同 Antigravity 项目的 `projectId`，拒绝来自其他工作区的派单。多个项目需分别配置具有不同 Sidecar ID 和端口的实例，并为该项目使用匹配的 Observatory 接收地址。只使用 Claude Code、Codex 或已有 DSH 接收服务时可跳过此步骤。
2. 在对应主机的配置中手动合并脚本打印的 `antigravity_config.sidecars` 启用项和实际 `projectId`，并为受管 Sidecar 配置签名密钥。当官方 `agentapi` 不直接提供本轮完整终态与回复时，将 `antigravity_hooks` 合并到输出的 `antigravity_hooks_file`，使用官方 Stop 事件确认对应 conversation 的终态，读取 transcript 中的公开回复。将下方的 relay 选项合并到 Observatory 配置，保留已有工作区和评估器。setup 仅写 manifest，不会改写 Antigravity 或 Observatory 的线上 `config.json`，也不会自动注册 hook。
3. Observatory 在投递时按上述顺序热读密钥。先检查 `http://127.0.0.1:8123/health`（默认端口），再用已绑定项目执行一次有明确范围的 `wish-chat switch antigravity`。在 `history` 核对同一 `event_id`、真实 `conversation_id` 和完整回复。`open` 返回会话 ID 供人工在 Antigravity Desktop 切换。若终态未确认，检查该事件和原生会话，沿用原 `event_id` 查询效果，避免以新事件盲重投。

```json
{
  "loop_enabled": true,
  "wish_relay": {
    "timeout_ms": 125000,
    "antigravity_url": "http://127.0.0.1:8123/wish"
  },
  "wish_loop": {
    "wake": {
      "mode": "last_dispatcher",
      "fallback_order": ["antigravity", "claude-code"]
    }
  }
}
```

`WISH_RELAY_TIMEOUT_MS`、`WISH_RELAY_ANTIGRAVITY_URL`、`WISH_RELAY_DSH_URL` 和 `WISH_RELAY_CLAUDE_EXECUTABLE` 可覆盖 `wish_relay.timeout_ms`、`antigravity_url`、`dsh_url` 和 `claude_executable`。每个 Observatory 进程使用一个 Antigravity 接收地址。Sidecar setup 支持 `WISH_SIDECAR_PORT`，在 Windows 可用 `WISH_SIDECAR_AGENTAPI_EXE` 指向安装中的绝对 `language_server.exe`。Observatory 每个外部尝试默认等待 125 秒，Antigravity 原生侧默认 120 秒，调整外层时应给内层留出回传终态时间。`dsh_url` 无默认值，只填已验证且能返回终态的数字 loopback 接收服务。已有 Ag/DSH `wake.targets.<kind>.url` 在其 `mode=webhook` 时仍可作为地址来源。静态 `wake.mode=webhook` 和 `command` 仍按原来的仅投递协议运行。

每条消息进入同一绑定的 FIFO，其他绑定可并行。用户发送跳过 DeepSeek 哨兵判断和自动额度；后台 `WAKE_WISH` 仍由闭环产生事件、校验来源、核算预算和生成 Memento。在入队执行及备用尝试前重查来源、热开关、审查和原生回调。瞬态失败先按原事件在原端有限恢复和重试，链路共用 `event_id` 和一次 WAKE 额度。结果确认后才更新 `active_wish_peer`。较新的已确认 `wish_send` 来源可以接棒，同端可恢复已验证的 session，备用宿主只收到自己的 session ID。结构化流水落到 Observatory 数据目录的 `relay_transcript`，绑定记录里只存相对指针和薄 peer。

Webhook 仍使用原始请求体的 `X-Wish-Signature: sha256=<HMAC>` 和 `X-Wish-Event-Id`。请求保留原 WAKE 字段，新增 `relay: {sender,text}` 和可选同端 `target_session_id`。只有关联 `event_id`、`status: "completed"`、真实 `session_id` 或 `conversation_id`、完整 `result` 字符串及合法 `desktop_visibility` 的 HTTP 200 算完成。`202`、超时或连接中断表示终态未确认。备用尝试继承上下文、`memento_draft` 和 `fallback_from`；若旧宿主可能已执行，包中带 `may_have_executed`，接手后先核 `wish_status` 和在途动作。跨宿主无法用单个本地锁撤销已送达的远端动作。可能已接受的提交保持 UNKNOWN；Antigravity 可用带 HMAC 的 `GET /wish/receipt` 按事件与原包哈希核对回执，DSH 不重投。没有可完成目标时可从 Electron 通知复制原 WAKE 包，`desktop_ack_at` 只证明已调用 Electron 通知接口。

| 宿主 | 单轮与人工接管 |
| --- | --- |
| Claude Code | 在绑定工作区通过官方 `claude -p --output-format json` 收 stdin。已验证同端会话追加 `--resume`，解析退出后的真实 `session_id` 和完整 `result`。本机 2.1.312 的帮助列出 `--desktop` 与 `--resume`，`open` 先确认帮助和已知后台 busy/waiting 状态。命令返回只能证明发起 Desktop 打开。本机此前 Claude 推理收到 403，本次未发真实推理。Claude Desktop 的原生 ID 不作为 Claude Code 的恢复 ID。 |
| Antigravity | Sidecar 使用官方 `agentapi` 的持久会话。只有可关联的原生完整终态才提交结果。`open` 返回真实 `conversation_id`，由人切换到该会话。本机帮助验证了 `new-conversation` 和 `send-message` 的参数，本次交付未启用本机 Sidecar 或 Stop hook，实际 Desktop 的终态和接管仍需上线后核对。 |
| Codex | 显式用户消息可发到已绑定的 Controller，终态后走 `wish_release` 相同的原生退订。系统 WAKE 只可发给通过工作区和已登记 Desktop 项目核对的独立许愿层 thread，缺少可核验的独立线程时保留本地告警。`open` 对已绑定的 Controller 使用 `wish_release` 门控，并分别返回 `controller_thread_id` 与 `wish_peer_thread_id`；有可核对记录时也返回 Desktop 项目 ID。由人在 Desktop 接管空闲的 Controller。 |
| DSH | 配置真实的数字 loopback 接收服务后按同一 HMAC 和终态契约单轮运行。本机 DSH bundled CLI 未证明有符合此契约的服务，Desktop 接管也未验证。 |

Codex 已确认的本轮原生中断以 `blocked / native_interrupted` 写入 relay 流水并停止本次备用投递。原生 turn 超时后先读取准确 thread/turn 核对终态。原提交可能已执行且仍未确认时，流水保留 `unknown`，等待原生证据。

Relay 依赖单轮终态事件、进程退出或一次超时。受管 Sidecar 启动后短暂探测健康状态；宿主实际推理耗时取决于当地运行状态。

以下本机 HTTP 接口要求 `X-Observatory-Token`，令牌来源为本机 `wish-connection.json`。

| 接口 | 操作 |
| --- | --- |
| `GET /api/wish/loop`、`POST /api/wish/loop` | 查看状态或用 `{"loop_enabled":false}` 热切换，生命周期为当前服务进程。 |
| `POST /api/wish/loop/reset` | 人工重置，提交 `workspace`、可选 `session` 与 `confirm:true`。 |
| `GET /api/wish/wakes/<event_id>` | 读取 `packet` 与 `delivery.attempts`。`wish_status` 提供最近事件 ID。 |
| `GET /api/wish/notifications`、`POST /api/wish/notifications/ack` | Electron 订阅本地通知并补收待送事件。通知接口已调用后提交 `event_id`。 |
| `POST /api/wish/release` | 等价于 `wish_release`，提交 `workspace` 与可选 `session`。 |
| `POST /api/wish/relay/send` | 提交 `workspace`、可选 `session`、`text`、可选 `switch_to` 和可选 UUID `event_id`。同一绑定内重用同一事件 ID 只能查询或确认原消息。 |
| `GET /api/wish/relay/history` | 用 `workspace` 和可选 `session` 查询该绑定的完整历史与当前 peer。 |
| `POST /api/wish/relay/open-desktop` | 提交 `workspace` 和可选 `session`，对当前 peer 排队执行桌面接管。 |
| `GET /api/wish/notifications?relay=true&workspace=…&session=…` | 在现有受保护 SSE 上订阅该绑定的 `wish_relay` 条目，使用相同历史数据结构。 |

```powershell
'继续检查这条 Wish 的验收证据' | node scripts/wish-chat.mjs send --workspace 'I:\项目\示例'
'沿用当前 Wish 范围，检查在途动作' | node scripts/wish-chat.mjs switch antigravity --workspace 'I:\项目\示例'
node scripts/wish-chat.mjs history --workspace 'I:\项目\示例'
node scripts/wish-chat.mjs open --workspace 'I:\项目\示例'
```

CLI 使用本机 `wish-connection.json`，消息正文从 stdin 读取。默认逻辑 session 为 `main`。可在发送时指定 `--event-id` 以复查同一事件。仓库默认安装的八个 MCP 工具和调用参数保持兼容。

闭环启用后，Controller turn 终态自动请求原生退订；`wish_release` 可显式交回空闲线程。回执区分 `unsubscribed` 与原生可观察的 `released`（线程卸载）。状态读取不会重新持有写权，下一次主动派单才尝试获取。

## 验证与恢复

```powershell
npm test
npm run build -w web
node scripts/wish-diagnose.mjs
node scripts/wish-e2e.mjs
```

两端已有 MCP 配置时，可用 `node scripts/setup-wish.mjs --rules-only` 更新 `CLAUDE.md` 和 `GEMINI.md` 的标记区块，并在各原有文件旁保留精确字节备份。已有兼容 Antigravity 规则路径会同步更新。

`node scripts/wish-session-probe.mjs <已登记Git项目的子目录> <Desktop codex.exe绝对路径>` 验证无握手新旧线程、真实首回合派单与旧会话归档。可加 `--register-extra`，用专有验收目录通过 Desktop App 登记流程建立项目，再验证已映射的原生项目 ID 在重连后可由 `project/list` 读回；App 项目本身仍以 Desktop 持久化登记为准。回执保存在 `~/.thaliris-observatory/acceptance/`。

`wish-e2e.mjs` 使用真实配置、真实 Codex 推理和原生 Thaliris runner，在专用本地 Git 验收夹具中测试双端同绑定、运行中纠偏、受管任务/check/verify/内部子角色、原线程追问、独立只读检查及 Observatory 事件。夹具、回执与证据留在 `~/.thaliris-observatory/acceptance/`，不覆盖真实项目。脚本保存阶段，可从同一回执继续，不能把失败当成已完成。

服务重启后，在途运行先标记 UNKNOWN。闭环启用时，服务自动读取有原生确认回执的准确 thread/turn，匹配仍在进行的 turn 后恢复订阅。其余可用 `wish_bind` / `wish_status` 检查原始绑定，等待可归属的原生证据。既有绑定、历史证据和已认领节点保留。不要手工删除绑定来重试。空线程永久丢失只能在明确人类授权后用精确旧 ID 和原因执行显式替换，旧记录保存在 retiredBindings；有真实派单的绑定拒绝此操作。`node scripts/wish-call.mjs wish_TOOL <参数JSON绝对路径>` 可做本地诊断，`wish_status ... --wait` 等待真实终态。
