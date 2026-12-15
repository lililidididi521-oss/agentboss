# AgentBoss 原子闯关开发地图（ROADMAP.md）

> **使用规则**：严格按里程碑顺序推进，遵循 `AGENTS.md` 四大最高铁律（TDD 测试先行 → 零假货零空壳 → 严格类型与零警告 → 每关实时更新本文件并规范 `git commit`）。
> **当前进度**：`12 / 18`（已完成 Milestone 1–12，待启动 Milestone 13）

---

## Phase 1：工程基线、核心协议与零膨胀账本

### [x] 已完成 · Milestone 1：最严类型基线、静态检查与测试框架搭建
- **目标**：配置最严格的 TypeScript 编译选项（`strict`、`noUncheckedIndexedAccess`、`noUnusedLocals`、`noUnusedParameters`、`noImplicitReturns`）、最小依赖（`yaml`、`zod`）、测试编译配置与进程/句柄泄漏检查脚本。
- **交付范围**：`package.json`、`tsconfig.json`、`tsconfig.test.json`、`.gitignore`、最小健康自检测试。
- **TDD 验收标准**：`pnpm run typecheck`、`pnpm run build`、`pnpm test` 全绿零警告，测试进程退出无残留句柄。

### [x] 已完成 · Milestone 2：核心协议 Schema 与强校验层（`TaskPacket` / `Receipt` / `BlindQaVerdict` / `DagPlan`）
- **目标**：依据 `SPEC.md §4` 用 Zod 实现所有核心数据契约的运行时校验与 TypeScript 类型导出，硬编码封死 `Receipt.status` 禁止 `DONE`。
- **交付范围**：`src/types/protocol.ts`、`tests/protocol.test.ts`。
- **TDD 验收标准**：测试覆盖合法/非法 `TaskPacket`、超 500 Token 拦截、`Receipt` 提交 `DONE` 必报错、`DagPlan` 字段边界。

### [x] 已完成 · Milestone 3：配置加载器与三级模型路由中枢（Tier-0 / Tier-1 / Tier-2）
- **目标**：实现 `agentboss.config.yaml` 加载与合并、环境变量密钥解析、`init` 模板生成，以及 `Tier-0 / Tier-1 / Tier-2` 路由与失败自动升档策略。
- **交付范围**：`src/config/config.ts`、`src/router/model-router.ts`、`tests/config-and-router.test.ts`。
- **TDD 验收标准**：验证缺省配置回退、YAML 局部覆盖、Tier-1 失败自动升档至 Tier-2、关闭自动升档时保持原档位。

### [x] 已完成 · Milestone 4：Token 预算账本与实时成本追踪器
- **目标**：实现单任务与整单 Token/USD 记账账本（精确区分 Worker 消耗与总控 LLM 消耗），提供派单前预算预检与超支熔断判定。
- **交付范围**：`src/ledger/budget-ledger.ts`、`tests/budget-ledger.test.ts`。
- **TDD 验收标准**：验证单任务超 Token/USD 拦截、整单 `maxTotalUsd` 熔断、总控 0-Token 消耗独立统计精确无浮点漂移。

### [x] 已完成 · Milestone 5：文件系统黑板与外科手术上下文切片器（`< 500 Tokens`）
- **目标**：实现 `.agentboss/runs/<runId>/` 磁盘黑板（packets/receipts/logs/artifacts/state 持久化与 SHA-256 指纹）及确定性 `<500 Tokens` 切片器。
- **交付范围**：`src/blackboard/workspace.ts`、`src/blackboard/slicer.ts`、`tests/blackboard-and-slicer.test.ts`。
- **TDD 验收标准**：验证中英文 Token 保守估算、超长输入/驳回意见自动渐进裁剪至 `<= 500 Tokens`、原始日志仅落盘、SHA-256 指纹准确。

---

## Phase 2：并发防打架、看门狗与熔断器

### [x] 已完成 · Milestone 6：写范围锁与路径越界防线（`WriteScopeLockManager`）
- **目标**：实现 Glob/目录/文件级静态写范围交集检测、运行时互斥锁队列，以及防止越界写入和 `..` 目录穿越的路径安全校验。
- **交付范围**：`src/concurrency/write-scope-lock.ts`、`tests/write-scope-lock.test.ts`。
- **TDD 验收标准**：验证重叠路径（如 `src/a.ts` 与 `src/**`）必阻断并报告持有者、无交集路径可并行获取、释放后立即可重获、目录穿越必拒绝。

### [x] 已完成 · Milestone 7：Git Worktree 物理隔离与串行安全合入器
- **目标**：实现代码任务并行 `git worktree` 创建、Diff 摘要提取、互斥串行 `git merge --no-ff` 合入、冲突自动 `merge --abort` 回滚与 `finally` 强制清理。
- **交付范围**：`src/concurrency/git-worktree.ts`、`tests/git-worktree.test.ts`。
- **TDD 验收标准**：在临时真实 Git 仓库中验证双任务并行改不同文件无损合入、改同一行冲突时干净回滚主分支无脏状态、清理后零残留目录与分支。

### [x] 已完成 · Milestone 8：进程树看门狗与错误指纹熔断器
- **目标**：实现 `runGuardedProcess`（关闭 `stdin`、硬超时、静默心跳超时、交互弹窗 `[y/N]` 实时猎杀、跨平台 Windows/POSIX 进程树强杀）及 `LoopBreaker`。
- **交付范围**：`src/workers/watchdog.ts`、`tests/watchdog-and-loopbreaker.test.ts`。
- **TDD 验收标准**：真实子进程测试验证弹窗秒杀、静默挂起秒杀、无限刷屏硬超时强杀、孙子进程无僵尸残留、`LoopBreaker` 连续 3 次同错必熔断。

---

## Phase 3：双轨干活引擎（标准 LLM API + MCP & 外部 CLI 子代理）

### [x] 已完成 · Milestone 9：统一标准 LLM API 客户端（OpenAI 兼容 + Anthropic）
- **目标**：基于原生 `fetch` 实现零重依赖 LLM 客户端，支持 OpenAI 兼容（含 DeepSeek/Ollama/OpenRouter）与 Anthropic 协议、Tool Calling、严格 JSON 抽取与超时中止。
- **交付范围**：`src/llm/client.ts`、`tests/llm-client.test.ts`。
- **TDD 验收标准**：基于本地模拟 HTTP 服务测试两种协议请求/响应解析、Tool Call 映射、Token/USD 计费、Markdown 代码块内 JSON 抽取及超时中断。

### [x] 已完成 · Milestone 10：最小内置工具箱与轻量 MCP Stdio 客户端
- **目标**：实现按白名单过滤的内置工具（`read_file`/`write_file`/`edit_file`/`list_dir`/`run_command`/`web_search`/`web_fetch`）与轻量 JSON-RPC 2.0 MCP Stdio 客户端。
- **交付范围**：`src/workers/tools.ts`、`src/workers/mcp-client.ts`、`tests/tools-and-mcp.test.ts`。
- **TDD 验收标准**：验证工具写范围拦截、`run_command` 受看门狗保护、本地模拟 MCP Server 完成 `initialize`/`tools/list`/`tools/call` 且关闭后无子进程泄漏。

### [x] 已完成 · Milestone 11：原生 API 微代理适配器（`ApiWorkerAdapter`）与 Mock 适配器
- **目标**：实现统一 `WorkerAdapter` 注册表、`ApiWorkerAdapter`（按 `Skill Pack` 最小装载工具、逐轮预算拦截、接入 `LoopBreaker`、落盘日志并输出 `Receipt`）及 `MockWorkerAdapter`。
- **交付范围**：`src/workers/adapter.ts`、`src/workers/api-worker.ts`、`src/workers/mock-worker.ts`、`tests/api-worker.test.ts`。
- **TDD 验收标准**：通过 Mock LLM 驱动完整多轮工具调用、验证工具越权拦截、预算超限中止、重复报错触发 `LoopBreaker`、返回合法 `Receipt`。

### [x] 已完成 · Milestone 12：外部 CLI 子代理适配器（`CliWorkerAdapter`）
- **目标**：实现驱动外部 CLI 代理（`claude`/`codex`/`opencode`/自定义）的适配器，强制无头非交互参数、关闭 `stdin`、接入看门狗与磁盘日志隔离。
- **交付范围**：`src/workers/cli-worker.ts`、`tests/cli-worker.test.ts`。
- **TDD 验收标准**：通过真实子进程脚本模拟正常交工、交互弹窗挂起、超时失控与非零退出，验证产物指纹提取、日志仅落盘及看门狗准确强杀。

---

## Phase 4：双层铁面验收、一次拆单与 0-Token 状态机总控

### [ ] 待完成 · Milestone 13：双层铁面验收门禁（Gate 1 确定性校验 + Gate 2 只读盲审）
- **目标**：实现 Gate 1 0-Token 规则引擎（含文件/字节/JSON/CSV/正则/命令/外链存活）与 Gate 2 只读盲审微代理（信息隔离墙，绝不注入 Worker 日志与借口）。
- **交付范围**：`src/verifier/script-gate.ts`、`src/verifier/blind-qa.ts`、`tests/verifier-gates.test.ts`。
- **TDD 验收标准**：验证 Gate 1 全部规则类型与秒拒行为；验证 Gate 2 提示词构建器中**绝对不包含** Worker 摘要/日志，仅含标准、Gate 1 报告与产物切片。

### [ ] 待完成 · Milestone 14：一次拆单器（Planner）与异常仲裁器（Arbitrator）
- **目标**：实现初始目标拆解为无环 DAG（Kahn 拓扑环检测）及重试耗尽时的 Tier-2 异常仲裁器（严格限制每任务至多触发 1 次）。
- **交付范围**：`src/planner/planner.ts`、`tests/planner-and-arbitrator.test.ts`。
- **TDD 验收标准**：验证合法 DAG 拆单解析、自环/多节点环检测必报错、缺失依赖必报错、异常仲裁三种裁决（升档重试/指导重试/中止熔断）正确解析。

### [ ] 待完成 · Milestone 15：0-Token 确定性状态机与 DAG 并行总控引擎
- **目标**：实现严格状态转换表（禁止 `RUNNING -> DONE`）与完整 0-Token DAG 调度器，串联写范围锁、Worktree 隔离、双层门禁、失败升档、预算熔断与可恢复状态落盘。
- **交付范围**：`src/engine/fsm.ts`、`src/engine/orchestrator.ts`、`tests/orchestrator-integration.test.ts`。
- **TDD 验收标准**：Mock Worker 全链路集成测试覆盖：非法状态跳转必抛错、总控调度 `orchestratorLlmTokens === 0`、Gate 1 打回跳过盲审、Gate 2 打回自动升档、重叠写范围自动串行、整单预算超线立即熔断、重试耗尽触发仲裁后终结。

---

## Phase 5：Skill Pack 生态、4 大跨界工种卡带与终端看板

### [ ] 待完成 · Milestone 16：`Skill Pack` 插拔注册表 + 软件工程 & 深度调研卡带
- **目标**：实现三级目录热发现注册表（内置/项目级/用户配置），并交付内置卡带 ① `software-engineering`（Git Worktree + 单测 + 盲审）与 ② `deep-research`（Task Sandbox + 外链存活核验 + 反幻觉盲审）。
- **交付范围**：`src/skill-packs/registry.ts`、`skill-packs/software-engineering/`、`skill-packs/deep-research/`、`tests/skill-packs-core.test.ts`。
- **TDD 验收标准**：验证热发现与同名覆盖优先级、`SKILL.md` 长度上限校验，以及两张卡带在 Mock Worker + 双闸门下的完整端到端跑通。

### [ ] 待完成 · Milestone 17：跨界卡带——表格数据清洗 & 爆款内容/视频脚本流水线
- **目标**：零修改核心底座，通过声明式配置交付内置卡带 ③ `tabular-data-cleaning`（脏 CSV/JSON 清洗 + Schema/空值确定性校验）与 ④ `viral-content-pipeline`（选题/大纲/分镜脚本 + 结构正则/字数校验 + 反水话盲审）。
- **交付范围**：`skill-packs/tabular-data-cleaning/`、`skill-packs/viral-content-pipeline/`、`tests/skill-packs-extended.test.ts`。
- **TDD 验收标准**：验证不改动任何核心调度代码即可加载运行两张新卡带，分别通过脏数据清洗纠错与脚本结构驳回返工的端到端集成测试。

### [ ] 待完成 · Milestone 18：实时终端看板（TUI）、完整 CLI 命令集与本地 HTTP/SSE 服务
- **目标**：交付高颜值实时终端监控面板、完整 CLI 入口（`demo` / `init` / `packs` / `run` / `status` / `serve`）、本地 HTTP + SSE 事件服务、公开 SDK 导出与完整 `README.md`。
- **交付范围**：`src/ui/terminal-dashboard.ts`、`src/server/http-server.ts`、`src/cli.ts`、`src/index.ts`、`README.md`、`tests/cli-and-server.test.ts`。
- **TDD 验收标准**：自动化测试验证本地 HTTP/SSE 所有端点响应及干净关闭；CLI 子进程实跑 `demo`、`packs`、`init`、`status` 均退出码 0、全量测试 100% 通过且零警告零泄漏。
