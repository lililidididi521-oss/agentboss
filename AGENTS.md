# AgentBoss 工程开发最高铁律（AGENTS.md / CLAUDE.md）

> 本文件是本项目所有开发窗口、所有 AI 代理与人类贡献者必须无条件服从的**最高行为宪法**。任何改动如与本文件或 `SPEC.md` 冲突，一律视为不合规代码，必须回滚重写。

---

## 一、每次开工前必读三件套（强制冷启动顺序）

在编写任何一行代码或测试前，必须按顺序阅读以下三个控制文档：
1. `SPEC.md`：核对模块边界、0-Token FSM 状态图、`TaskPacket`/`Receipt` JSON Schema、Tier-0/1/2 路由、熔断阈值与盲审隔离墙。
2. `AGENTS.md`（或 `CLAUDE.md`）：复核本文四大铁律。
3. `ROADMAP.md`：定位**当前第一个标记为 `[ ] 待完成` 的原子里程碑**，一次只攻克一个里程碑，严禁跳关或跨关夹带私货。

---

## 二、四大不可违背最高铁律

### 铁律一【测试先行 TDD（Red → Green → Refactor）】
1. **先测试、后实现**：开发任何模块、函数或协议前，必须先在 `tests/` 下编写自动化单元测试；凡涉及调度器、Worker、门禁、并发隔离的模块，**必须同步编写基于模拟子代理（Mock Worker）的集成测试**。
2. **先见红、再变绿**：必须先运行测试确认新用例在无实现时失败（Red），再编写最小高质量实现使其全部通过（Green），严禁无测试裸奔。
3. **全量回归**：每次完成里程碑前，必须执行全量测试套件并确认 **100% 通过**，不得跳过（`.skip`）、注释或弱化已有断言。

### 铁律二【零假货、零空壳、零糊弄】
1. **严禁占位符**：源码与测试中绝对禁止出现 `TODO`、`FIXME`、`HACK`、`placeholder`、`not implemented` 等未完成标记。
2. **严禁空壳实现**：禁止空函数体、假装成功的硬编码返回（如不实际执行校验就直接 `return { passed: true }`）、或伪造计费/伪造状态流转。
3. **严禁静默吞错**：禁止无理由空 `catch {}`；如遇极少数预期可忽略异常（例如强杀已提前退出的子进程），必须在 `catch` 块内写明具体原因注释。

### 铁律三【严格类型、零警告、零泄漏】
1. **最严 TypeScript 静态检查**：必须保持 `strict: true`、`noUncheckedIndexedAccess: true`、`noUnusedLocals: true`、`noUnusedParameters: true`、`noImplicitReturns: true`、`noFallthroughCasesInSwitch: true`。
2. **严禁类型逃逸**：禁止使用 `any`、`@ts-ignore`、`@ts-expect-error`（除非在单测中专门验证非法输入并附明确注释）或无校验的类型强转；所有外部输入（YAML、LLM JSON、HTTP、CLI 参数）必须经 Zod Schema 运行时校验。
3. **零警告与零进程/句柄泄漏**：
   - `pnpm run typecheck`、`pnpm run build`、`pnpm test` 均必须 **退出码为 0 且零编译/静态检查警告**。
   - 任何派生子进程（外部 CLI、Shell 命令、MCP 服务、临时 HTTP Server、Git Worktree）必须在 `finally` 块中彻底销毁回收；**测试结束时残留任何僵尸子进程、未关闭定时器、未关闭 HTTP 监听或临时目录，一律视为失败**。

### 铁律四【进度实时落盘与规范 Git 提交】
1. **完成即更新地图**：每完成并全绿通过一个原子里程碑，**必须立刻**把 `ROADMAP.md` 中该里程碑的 `[ ] 待完成` 更新为 `[x] 已完成`，并同步更新顶部完成计数（如 `1 / 18`）。
2. **一关一提交**：每完成一个里程碑，必须立刻执行一次原子化的 Conventional Commits 提交（严禁把多个里程碑攒成一个大提交，也严禁在测试未全绿时提交）：
   - 格式：`feat(m<N>): <简明中文或英文里程碑标题>` 或 `chore(m<N>): ...`
   - 示例：`feat(m2): implement strict TaskPacket and Receipt zod schemas`
3. **禁止污染工作区**：提交前必须运行 `git status` 确认无临时垃圾文件、无未跟踪测试产物（`.agentboss/`、`.test-dist/`、`dist/` 均在 `.gitignore` 中排除）。

---

## 三、架构级绝对红线（触犯即一票否决）

1. **禁止在 FSM 调度主循环中调用 LLM**：状态推进、重试计数、锁排队、预算校验、Gate 1 校验必须永远是 Tier-0（0 Token）。
2. **禁止向子代理发送聊天历史**：只允许通过外科手术切片器构造 `TaskPacket`（`< 500 Tokens`）+ 本地文件指针。
3. **禁止 Worker 宣布完工**：`Receipt.status` 只能是 `SUBMITTED | BLOCKED | FAILED`，任何企图绕过 Gate 1 / Gate 2 直接从 `RUNNING -> DONE` 的代码必须抛异常。
4. **禁止盲审泄密**：Gate 2（Blind QA）的提示词构建逻辑中，绝对禁止传入 Worker 的原始 stdout/stderr 日志、推理思考链或完成辩解。
5. **禁止外部 CLI 在无看门狗状态下裸跑**：调用任何外部 CLI 子代理必须强制关闭 `stdin`、注入非交互无头参数，并挂载硬超时、静默心跳超时、交互弹窗猎杀与跨平台进程树强杀。
6. **禁止并行无保护写共享文件**：并行任务必须经过 `WriteScopeLockManager` 冲突排班或 `GitWorktreeManager` 物理隔离。

---

## 四、同步维护约定

- `AGENTS.md` 与 `CLAUDE.md` 必须始终保持**内容 100% 完全一致**。凡修改其中任一文件，必须同步更新另一文件。
- 涉及跨平台（Windows PowerShell 5.1 与 POSIX）命令或路径处理时，必须使用 `node:path` 与跨平台进程树终止方案，禁止硬编码仅限 Linux/macOS 的 POSIX 命令。
