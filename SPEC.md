# AgentBoss 系统架构宪章（SPEC.md）

> **版本**：v1.0.0（正式定稿）
> **项目名**：`agentboss`
> **定位**：开源工业级“元代理调度器（Meta-Agent Orchestrator）”命令行与本地服务
> **技术栈**：TypeScript（ESM，strict 模式）+ Node.js 22+（支持 `npx agentboss` 一行运行）

---

## 1. 核心愿景与三大不可妥协硬指标

`agentboss` 的使命是“替人类当包工头管 Agent”，彻底解决现有多代理框架上下文滚雪球烧钱、子代理偷懒瞎报喜、后台交互卡死、并行改文件打架、只能写代码干不了杂活五大顽疾：

1. **Token 消耗极少（Extreme Token Efficiency）**
   - 调度主循环 **100% 由纯代码状态机驱动（Tier-0，0 Token 消耗）**。
   - **严禁将完整聊天历史传递给子代理**；子代理只接收外科手术级切片派单包 `TaskPacket`（硬上限 `< 500 Tokens`），只返回极简结构化交工回执 `Receipt`（硬上限 `< 200 Tokens`）+ 本地文件路径指针。
   - **仅初始任务拆解（Planner）与重试耗尽后的异常仲裁（Arbitrator）唤醒顶级推理模型**；所有过程日志仅落盘供人类排错，严禁回灌任何上游/下游上下文。
2. **活干得极好（Read/Write-Separated Verification）**
   - 实行**干活与验货物理读写分离**：干活子代理无权把任务标为完成（`Receipt.status` 刻意禁止 `DONE`）。
   - 所有交付物必须依次闯过两道铁面闸门：**Gate 1 确定性代码校验（0 Token）** + **Gate 2 只读盲审微代理（Blind QA，绝不听干活代理借口）**；不过即附结构化缺陷自动打回重做（限次 + 升档）。
3. **能干的活种类极多（Domain-Agnostic Skill Packs）**
   - 调度底座与具体业务彻底解耦：既可驱动本地外部 CLI 代理（`claude` / `codex` / `opencode` 等），也可直连任意 OpenAI/Anthropic 兼容 API + 按需 MCP 工具。
   - 通过声明式插拔卡带（`Skill Pack`：`pack.yaml` + `SKILL.md`），开箱即用支持**软件工程、深度调研、表格数据清洗、爆款内容/视频脚本**等跨界工种。

---

## 2. 核心模块边界与依赖约束

```mermaid
flowchart TD
  CLI["CLI / 终端看板 (TUI) / 本地 HTTP-SSE"] --> ORCH["Deterministic Orchestrator (Tier-0 FSM)"]
  CLI --> PLANNER["Planner & Arbitrator (Tier-2 仅拆单与异常仲裁)"]
  ORCH --> LEDGER["Token 预算账本 & 熔断器 (Tier-0)"]
  ORCH --> SLICER["文件系统黑板 & 上下文切片器 (Tier-0)"]
  ORCH --> LOCK["写范围锁 & Git Worktree 隔离器 (Tier-0)"]
  ORCH --> ROUTER["三级模型路由中枢 (Tier-0/1/2)"]
  ORCH --> PACKS["Skill Pack 插拔注册表 (Tier-0)"]
  ORCH --> WORKERS["统一 Worker 适配层 (CLI / API+MCP / Mock)"]
  ORCH --> GATE1["Gate 1 确定性脚本校验 (Tier-0)"]
  ORCH --> GATE2["Gate 2 只读盲审微代理 (Blind QA)"]
  WORKERS --> WATCHDOG["进程树看门狗 & 错误指纹 LoopBreaker (Tier-0)"]
```

### 严格边界禁令（Architectural Invariants）

| 模块 | 允许职责 | 严禁越界行为 |
| :--- | :--- | :--- |
| **Orchestrator FSM** | DAG 拓扑推进、状态转换、并发锁调度、预算拦截、重试升级、事件广播 | **严禁在常规调度循环中调用任何 LLM**；严禁硬编码具体工种逻辑 |
| **Blackboard & Slicer** | 管理 `.agentboss/runs/<runId>/` 磁盘状态、SHA-256 指纹、裁剪 `TaskPacket` | 严禁把原始终端日志或长文件内容直接内联进 `TaskPacket` |
| **Concurrency Layer** | 静态写范围交集检测、运行时锁、`git worktree` 创建/串行合并/强清理 | 严禁在未通过双层验收前将 worktree 合并回主分支 |
| **Worker Adapters** | 接收 `TaskPacket`，在白名单写范围内产出文件，落盘日志，返回 `Receipt` | **严禁直接修改 FSM 状态或宣称 `DONE`**；严禁在无看门狗保护下派生子进程 |
| **Gate 1 & Gate 2 Verifier** | Gate 1 跑确定性脚本；Gate 2 只读盲审产物与标准，输出 `PASS/REJECT` | **Gate 2 严禁写任何工作区文件**；**严禁读取干活代理的聊天记录、思考过程或借口** |
| **Skill Pack Registry** | 解析声明式 `pack.yaml` 与 `SKILL.md`，为路由、工具、验收提供配置 | 严禁包含任意可执行脚本绕过调度器安全边界 |

---

## 3. 0-Token 确定性状态机流转图

总控循环完全由纯 TypeScript 确定性状态机驱动，**严禁 `RUNNING -> DONE` 直接跳转**：

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> READY: 所有上游依赖均 DONE
  PENDING --> FAILED: 任一上游依赖 FAILED/CIRCUIT_BROKEN
  PENDING --> CIRCUIT_BROKEN: 整单预算耗尽

  READY --> LOCK_WAITING: 写范围与运行中任务冲突
  LOCK_WAITING --> READY: 冲突锁释放
  READY --> RUNNING: 获取写锁或 Worktree 隔离成功
  READY --> CIRCUIT_BROKEN: 整单预算耗尽

  RUNNING --> VERIFYING_SCRIPT: Worker 返回 SUBMITTED
  RUNNING --> RETRY_SCHEDULED: Worker 返回 FAILED/BLOCKED 且未超重试上限
  RUNNING --> ARBITRATING: Worker 失败且重试次数耗尽
  RUNNING --> CIRCUIT_BROKEN: 预算/死循环熔断或无仲裁器

  VERIFYING_SCRIPT --> VERIFYING_BLIND_QA: Gate 1 全部通过 (0 Token)
  VERIFYING_SCRIPT --> MERGING: Gate 1 通过且盲审显式关闭
  VERIFYING_SCRIPT --> RETRY_SCHEDULED: Gate 1 失败且未超重试上限
  VERIFYING_SCRIPT --> ARBITRATING: Gate 1 失败且重试耗尽

  VERIFYING_BLIND_QA --> MERGING: Blind QA 返回 PASS (Worktree 模式)
  VERIFYING_BLIND_QA --> DONE: Blind QA 返回 PASS (非 Worktree 模式)
  VERIFYING_BLIND_QA --> RETRY_SCHEDULED: Blind QA 返回 REJECT 且未超重试上限
  VERIFYING_BLIND_QA --> ARBITRATING: Blind QA 拒绝且重试耗尽

  MERGING --> DONE: 串行合并主分支成功并清理 Worktree
  MERGING --> RETRY_SCHEDULED: 合并冲突自动回滚并重新派单
  MERGING --> CIRCUIT_BROKEN: 合并失败且重试耗尽

  ARBITRATING --> RETRY_SCHEDULED: Tier-2 仲裁批准最后 1 次升档/指导重试
  ARBITRATING --> CIRCUIT_BROKEN: 仲裁判定中止或仲裁异常

  RETRY_SCHEDULED --> READY: 注入结构化缺陷摘要并执行模型升档
  DONE --> [*]
  CIRCUIT_BROKEN --> [*]
  FAILED --> [*]
```

---

## 4. 数据流转协议严格 JSON Schema

### 4.1 `TaskPacket`（极简派单包，硬上限 `< 500 Tokens`）

派单前由切片器执行确定性裁剪：严禁附带聊天历史；输入文件只传相对路径与 ≤ 80 字符摘要；若估算 Token 超过 `maxPacketTokens`（默认 `500`），按优先级自动压缩 `lastRejection` → `inputs.summary` → `expectedOutputs.description` → `acceptanceCriteria`，超限仍无法收敛时直接报错拒绝派单。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://agentboss.dev/schemas/task-packet.schema.json",
  "title": "TaskPacket",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "taskId",
    "runId",
    "attempt",
    "skillPack",
    "tier",
    "goal",
    "inputs",
    "expectedOutputs",
    "writeScope",
    "acceptanceCriteria",
    "budget",
    "estimatedTokens"
  ],
  "properties": {
    "taskId": { "type": "string", "minLength": 1, "maxLength": 64 },
    "runId": { "type": "string", "minLength": 1, "maxLength": 64 },
    "attempt": { "type": "integer", "minimum": 1, "maximum": 10 },
    "skillPack": { "type": "string", "minLength": 1, "maxLength": 64 },
    "tier": { "type": "string", "enum": ["tier-1", "tier-2"] },
    "goal": { "type": "string", "minLength": 1, "maxLength": 360 },
    "inputs": {
      "type": "array",
      "maxItems": 8,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "summary", "readOnly"],
        "properties": {
          "path": { "type": "string", "minLength": 1 },
          "summary": { "type": "string", "maxLength": 120 },
          "readOnly": { "type": "boolean", "const": true }
        }
      }
    },
    "expectedOutputs": {
      "type": "array",
      "minItems": 1,
      "maxItems": 8,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "format"],
        "properties": {
          "path": { "type": "string", "minLength": 1 },
          "format": {
            "type": "string",
            "enum": ["code", "markdown", "json", "csv", "text", "any"]
          },
          "description": { "type": "string", "maxLength": 100 }
        }
      }
    },
    "writeScope": {
      "type": "array",
      "minItems": 1,
      "items": { "type": "string", "minLength": 1 }
    },
    "acceptanceCriteria": {
      "type": "array",
      "maxItems": 6,
      "items": { "type": "string", "minLength": 1, "maxLength": 120 }
    },
    "lastRejection": { "type": "string", "maxLength": 300 },
    "budget": {
      "type": "object",
      "additionalProperties": false,
      "required": ["maxTokens", "maxUsd", "timeoutSec", "idleTimeoutSec", "maxRepeatedErrors"],
      "properties": {
        "maxTokens": { "type": "integer", "minimum": 500 },
        "maxUsd": { "type": "number", "exclusiveMinimum": 0 },
        "timeoutSec": { "type": "integer", "minimum": 5, "maximum": 1800 },
        "idleTimeoutSec": { "type": "integer", "minimum": 5, "maximum": 600 },
        "maxRepeatedErrors": { "type": "integer", "minimum": 1, "maximum": 10 }
      }
    },
    "estimatedTokens": { "type": "integer", "minimum": 1, "maximum": 500 }
  }
}
```

### 4.2 `Receipt`（极简交工回执包，硬上限 `< 200 Tokens`）

**安全铁律**：`status` 枚举中**绝对不包含 `DONE`**。Worker 只能提交 `SUBMITTED` 等待双层门禁验货，或诚实上报 `BLOCKED` / `FAILED`。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://agentboss.dev/schemas/receipt.schema.json",
  "title": "Receipt",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "taskId",
    "attempt",
    "workerId",
    "modelUsed",
    "status",
    "artifacts",
    "summary",
    "metrics"
  ],
  "properties": {
    "taskId": { "type": "string", "minLength": 1, "maxLength": 64 },
    "attempt": { "type": "integer", "minimum": 1 },
    "workerId": { "type": "string", "minLength": 1, "maxLength": 64 },
    "modelUsed": { "type": "string", "minLength": 1, "maxLength": 100 },
    "status": {
      "type": "string",
      "enum": ["SUBMITTED", "BLOCKED", "FAILED"]
    },
    "artifacts": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "sha256", "bytes", "brief"],
        "properties": {
          "path": { "type": "string", "minLength": 1 },
          "sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
          "bytes": { "type": "integer", "minimum": 0 },
          "brief": { "type": "string", "maxLength": 120 }
        }
      }
    },
    "summary": { "type": "string", "minLength": 1, "maxLength": 360 },
    "blockReason": { "type": "string", "maxLength": 240 },
    "logPath": { "type": "string", "minLength": 1 },
    "metrics": {
      "type": "object",
      "additionalProperties": false,
      "required": ["inputTokens", "outputTokens", "costUsd", "durationMs", "toolCalls"],
      "properties": {
        "inputTokens": { "type": "integer", "minimum": 0 },
        "outputTokens": { "type": "integer", "minimum": 0 },
        "costUsd": { "type": "number", "minimum": 0 },
        "durationMs": { "type": "integer", "minimum": 0 },
        "toolCalls": { "type": "integer", "minimum": 0 }
      }
    }
  }
}
```

---

## 5. 三级模型路由策略（Tier-0 / Tier-1 / Tier-2）

| 档位 | 名称 | 成本特征 | 适用职责 | 典型配置示例 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier-0** | 纯代码确定性层 | **$0 / 0 Token** | FSM 调度主循环、DAG 拓扑校验、写范围锁、Git Worktree 隔离、预算账本、熔断器、切片器、Gate 1 脚本/格式/单测/链接存活校验 | 纯 TypeScript + Node.js 原生能力 |
| **Tier-1** | 廉价快模型 / 本地模型 | 极低成本 | 常规子任务执行：模板代码生成、脏数据清洗脚本编写、单子题联网资料抓取、常规草稿生成、简单返工修复 | Ollama 本地模型 / DeepSeek / GPT-4o-mini / Claude Haiku / Gemini Flash-Lite |
| **Tier-2** | 顶级推理模型 | 高成本（严控调用） | ① 初始任务 DAG 拆解（仅 1 次）；② 复杂架构与核心攻坚任务；③ Tier-1 验收失败后的自动升档重试；④ 重试耗尽时的异常仲裁（每任务至多 1 次）；⑤ 高风险盲审验收 | Claude Opus/Sonnet / GPT-4.1/5 / Gemini Pro 等顶级推理模型 |

### 路由与升档规则
1. **默认下沉**：所有非核心拆单任务默认优先走 `Tier-1`，仅在 `Skill Pack` 或 `Planner` 显式标记高复杂度时才直接起用 `Tier-2`。
2. **失败升档**：当 `Tier-1` 任务在 Gate 1 或 Gate 2 被打回时，状态机自动将其 `attempt + 1` 并升档至 `Tier-2`（可配置 `autoEscalateOnRetry: true`），同时将精简缺陷摘要注入 `TaskPacket.lastRejection`。
3. **成本硬锁**：任何路由升级前必须通过 `BudgetLedger.canAfford(estimatedMinReserve)` 检查，余额不足直接触发熔断，绝不超支。

---

## 6. 并行文件隔离与防打架协议

1. **静态 + 运行时写范围锁（`WriteScopeLockManager`）**
   - 每个 `TaskPacket` 必须声明 `writeScope`（精确路径或目录/Glob 前缀白名单）。
   - 派单前执行保守交集检测（如 `src/a.ts` 与 `src/**` 视为冲突；`src/a.ts` 与 `src/b.ts` 无冲突）。
   - **有交集的任务进入 `LOCK_WAITING` 自动串行，完全无交集才并发执行**。
   - 工具层（`write_file` / `edit_file`）在运行时二次校验路径必须在 `writeScope` 内且禁止 `..` 目录穿越。
2. **Git Worktree 物理隔离（代码类任务默认）**
   - 在有效 Git 仓库中，每个并行代码任务自动分配独立目录 `.agentboss/runs/<runId>/worktrees/<taskId>-a<attempt>` 与独立分支 `agentboss/<runId>/<taskId>-a<attempt>`。
   - Worker 执行、Gate 1 单测与 Gate 2 盲审均在该隔离 worktree 内完成。
   - 仅当双闸门全部通过后，通过全局串行合并互斥锁执行 `git merge --no-ff`；若遇合并冲突，立即执行 `git merge --abort` 保持主分支洁净并将任务退回 `RETRY_SCHEDULED` 基于最新 `HEAD` 重做。
   - 无论成功或异常，`finally` 块强制回收 `git worktree remove --force` 与临时分支，严禁残留。
3. **任务沙箱隔离（非代码类任务默认）**
   - 调研、表格清洗、文案流水线等任务默认使用 `task-sandbox` 隔离，各子任务仅写专属目录 `.agentboss/runs/<runId>/artifacts/<taskId>/`，下游汇合节点只读上游产物指针并拼装最终成品。

---

## 7. 熔断器与看门狗阈值规则

| 熔断维度 | 默认阈值 | 触发条件 | 确定性处置动作（Tier-0） |
| :--- | :--- | :--- | :--- |
| **整单资金熔断** | `maxTotalUsd = 2.00` | 账本累计 USD ≥ 上限 | 禁止新任务派单，所有未终态任务转 `CIRCUIT_BROKEN`，写盘退出 |
| **单任务预算熔断** | `maxTokens = 16000` / `maxUsd = 0.25` | 单次执行轮次中累计超标 | 立即中止当前 Worker 循环，标记 `FAILED` 交由状态机裁决 |
| **死循环指纹熔断** | `maxRepeatedErrors = 3` | 同一 `SHA256(op + args + normalizedError)` 连续出现 3 次 | 立即强停 Worker，上报 `LoopBreaker tripped`，防止死循环烧钱 |
| **硬超时看门狗** | `timeoutSec = 180` | 外部 CLI 或命令运行超过硬上限 | 触发跨平台进程树强杀（Windows `taskkill /PID <pid> /T /F` / POSIX `kill -9 -pgid`） |
| **静默心跳看门狗** | `idleTimeoutSec = 45` | 连续 45 秒 stdout/stderr 零字节输出 | 判定假死卡死，立即进程树强杀并标记 `FAILED` |
| **交互确认猎杀** | 正则实时匹配 | 输出匹配 `[y/N]` / `[Y/n]` / `Press any key` / `Allow .* command?` | 毫秒级进程树强杀，上报 `interactivePromptDetected` |
| **最大返工熔断** | `maxRetries = 2` | 单任务累计失败超过 `1 + maxRetries` 次 | 若启用仲裁器则触发 **至多 1 次** Tier-2 异常仲裁；否则直接 `CIRCUIT_BROKEN` |

---

## 8. 双层铁面验收与盲审协议

### 8.1 Gate 1：确定性脚本校验（Tier-0，0 Token）
干活代理提交 `Receipt(SUBMITTED)` 后，立即执行：
1. **自动交付契约校验**：`expectedOutputs` 中声明的所有文件必须存在且 `bytes > 0`；若 `format === "json"` 必须可 `JSON.parse`；若 `format === "csv"` 必须行列结构合法。
2. **卡带与节点声明规则校验**：支持 `file_exists`、`min_bytes`、`json_valid`、`csv_schema`、`regex_match`、`command`（如 `pnpm test` / `tsc --noEmit`，受看门狗保护）、`urls_alive`（提取外链并发 HTTP HEAD/GET 存活核验）。
3. **短板秒拒**：任一规则失败立即打回，**跳过 Gate 2，节省 100% 盲审 Token**。

### 8.2 Gate 2：只读盲审微代理（Blind QA）
- **信息隔离墙（Iron Curtain）**：
  - **允许输入**：① 原始 `goal` 与 `acceptanceCriteria`；② `Skill Pack` 盲审检查清单；③ Gate 1 确定性报告摘要；④ 最终产物切片（总字符硬上限 `5000 chars`）或 `git diff` 切片。
  - **绝对禁止输入**：Worker 的对话历史、思维链、工具调用轨迹、原始日志以及 Worker 自己写的辩解/完成汇报。
- **权限隔离**：盲审代理**不挂载任何写工具或 Shell 工具**，纯文本只读审计。
- **输出契约（`BlindQaVerdict`）**：

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "BlindQaVerdict",
  "type": "object",
  "additionalProperties": false,
  "required": ["verdict", "score", "defects", "summary"],
  "properties": {
    "verdict": { "type": "string", "enum": ["PASS", "REJECT"] },
    "score": { "type": "integer", "minimum": 0, "maximum": 100 },
    "defects": {
      "type": "array",
      "items": { "type": "string", "maxLength": 200 }
    },
    "summary": { "type": "string", "maxLength": 320 }
  }
}
```

---

## 9. 底层 Worker 适配器统一接口规范

```ts
export interface WorkerExecutionContext {
  readonly packet: TaskPacket;
  readonly skillPack: SkillPackSpec;
  readonly workingDir: string;
  readonly projectRoot: string;
  readonly blackboard: RunBlackboard;
  readonly abortSignal: AbortSignal;
  readonly cliPreset?: string;
}

export interface WorkerAdapter {
  readonly engine: 'api' | 'cli' | 'mock';
  execute(ctx: WorkerExecutionContext): Promise<Receipt>;
  healthCheck?(): Promise<{ ok: boolean; detail: string }>;
}
```

### 9.1 外部 CLI 子进程模式（`CliWorkerAdapter`）
- **非交互强制锁死**：
  - `stdio: ['ignore', 'pipe', 'pipe']`（彻底关闭 `stdin`）。
  - 环境变量强制注入 `CI=1`、`NO_COLOR=1`、`TERM=dumb`、`FORCE_COLOR=0`。
  - 内置无头参数预设：`claude`（`--print --output-format text --permission-mode bypassPermissions`）、`codex`（`exec --full-auto`）、`opencode`（`run`）以及自定义命令模板。
- **强制看门狗托管**：全程运行于 `runGuardedProcess`，触发硬超时、静默超时或交互弹窗正则即刻强杀进程树。
- **日志隔离**：完整 `stdout`/`stderr` 只写入 `.agentboss/runs/<runId>/logs/<taskId>.attempt-<n>.log`，回执中仅保留 `logPath` 指针与极简客观摘要。

### 9.2 标准 LLM API + MCP 模式（`ApiWorkerAdapter`）
- **协议兼容**：基于 Node.js 原生 `fetch` 实现，零重型 SDK 依赖，同时支持 `openai-compatible`（OpenAI / DeepSeek / Ollama / OpenRouter / vLLM）与 `anthropic` 原生接口。
- **最小化工具装载**：仅注入当前 `Skill Pack` 的 `allowedTools` 与声明的 `mcpServers`（通过轻量 JSON-RPC 2.0 Stdio 客户端按需拉起，任务结束 `finally` 立即销毁子进程）。
- **逐轮护栏**：每轮模型调用前检查单任务预算与硬超时，每次工具报错送入 `LoopBreaker` 校验，绝不允许失控空转。

---

## 10. 多工种 `Skill Pack` 插拔规范

### 10.1 目录与热发现机制
系统按优先级自动扫描并合并（同名后者覆盖前者）：
1. 内置目录：`<packageRoot>/skill-packs/`
2. 项目级目录：`<projectRoot>/.agentboss/skill-packs/`
3. 用户配置目录：`agentboss.config.yaml` 中 `skillPackDirs`

每个 `Skill Pack` 为独立文件夹，包含两个声明式文件：
- `pack.yaml`：工种元数据、默认档位（`tier-1 | tier-2`）、默认引擎、隔离模式（`git-worktree | write-scope-lock | task-sandbox`）、`allowedTools` 白名单、`mcpServers`、`scriptChecks` 规则、`blindQaChecklist`、`maxRetries`。
- `SKILL.md`：精简工种作业规范（硬上限 `<= 800 chars`，避免污染 `TaskPacket`）。

### 10.2 内置 4 大跨界工种卡带规范

| Skill Pack ID | 工种名称 | 默认档位 | 隔离模式 | 允许工具白名单 | 核心 Gate 1 机检 + Gate 2 盲审要点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `software-engineering` | 软件工程与代码补丁 | `tier-1`（失败升 `tier-2`） | `git-worktree` | `read_file`, `write_file`, `edit_file`, `list_dir`, `run_command` | Gate 1：类型检查/单测退出码为 0；Gate 2：Diff 盲审零 TODO、无假实现、边界处理完整 |
| `deep-research` | 深度联网调研与来源核查 | `tier-1` | `task-sandbox` | `read_file`, `write_file`, `list_dir`, `web_search`, `web_fetch` | Gate 1：最小字数 + `urls_alive` 外链存活核验；Gate 2：论断有据可查、零编造引用 |
| `tabular-data-cleaning` | 表格脏数据清洗与分析 | `tier-1` | `task-sandbox` | `read_file`, `write_file`, `list_dir`, `run_command` | Gate 1：输出 CSV/JSON Schema 合法、无空列/脏行残留、校验脚本通过；Gate 2：清洗口径与统计结论一致 |
| `viral-content-pipeline` | 爆款长文/视频脚本流水线 | `tier-1`（终稿可升 `tier-2`） | `task-sandbox` | `read_file`, `write_file`, `list_dir`, `web_search` | Gate 1：结构章节/分镜标记正则、字数与时长区间校验；Gate 2：黄金前 3 秒钩子、节奏密度、无 AI 味水话 |

---

## 11. 落盘目录规范与本地服务接口

- **运行时状态目录**（默认加入 `.gitignore`）：
  - `.agentboss/runs/<runId>/state.json`（可恢复全量状态快照）
  - `.agentboss/runs/<runId>/packets/<taskId>.attempt-<n>.json`
  - `.agentboss/runs/<runId>/receipts/<taskId>.attempt-<n>.json`
  - `.agentboss/runs/<runId>/logs/<taskId>.attempt-<n>.log`
  - `.agentboss/runs/<runId>/artifacts/<taskId>/`
  - `.agentboss/runs/<runId>/worktrees/`（运行结束自动清理）
- **本地 HTTP + SSE 接口**（为终端看板与未来 Web UI 提供统一只读/事件底座）：
  - `GET /health`
  - `GET /skill-packs`
  - `GET /runs`
  - `GET /runs/:runId`
  - `GET /events`（Server-Sent Events 实时推送状态机与预算事件）
