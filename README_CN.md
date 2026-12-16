<div align="center">

# AgentBoss

### **Stop burning 5x tokens on naive sub-agents.**
### **别再让傻瓜式多代理把你的 Token 烧出 5 倍天价。**

**0-Token 确定性元代理调度器（Meta-Agent Orchestrator）** —— 替人类当包工头管 Agent：纯代码状态机总控、`<500 Tokens` 上下文外科切片、三级成本路由、Git Worktree 物理隔离、跨平台看门狗进程树强杀，以及读写分离盲审闸门。开箱即用干编程、洗数据、做调研、写爆款脚本。

[English](./README.md) · [简体中文](./README_CN.md) · [对比评测基准](./benchmarks/README.md) · [系统架构宪章](./SPEC.md) · [贡献指南](./CONTRIBUTING.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-10B981.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22.0-339933.svg)](https://nodejs.org/)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6.svg)](./tsconfig.json)
[![Control Loop](https://img.shields.io/badge/FSM%20总控循环-0%20Tokens-8957E5.svg)](#核心架构总览)
[![Zero Handle Leaks](https://img.shields.io/badge/自动化测试-21%2F21%20全绿零泄漏-1F6FEB.svg)](./scripts/run-tests.mjs)

</div>

---

## 为什么现有多代理框架在真实工程里频频翻车？

| 传统多代理框架五大顽疾 | AgentBoss 架构级根治方案 |
| :--- | :--- |
| **1. 上下文滚雪球烧钱（`5x–8x` 浪费）** —— 用 LLM 当总管，每步转发全量聊天记录与整个仓库代码。 | **0-Token Tier-0 确定性状态机**（`orchestratorLlmTokens === 0`）+ **外科手术切片器**（派单 `TaskPacket < 500 Tokens` + 只读文件指针，交工 `Receipt < 200 Tokens`）。 |
| **2. 子代理偷懒瞎报喜** —— 留下 `TODO` 占位符、算错账、不跑单测就直接宣称 “已完成”。 | **干活与验货读写物理分离** —— Schema 硬编码禁止 Worker 提交 `DONE`（仅允许 `SUBMITTED \| BLOCKED \| FAILED`）。必须连过 **Gate 1（0-Token 机检）** + **Gate 2（只读盲审铁幕）** 才能转 `DONE`。 |
| **3. 后台 CLI 交互弹窗假死 / 死循环空转** —— `claude`/`codex`/`opencode` 在后台卡死 `[y/N]` 或死循环烧干余额。 | **跨平台进程树看门狗 + `LoopBreaker`** —— 强制关闭 `stdin`、注入无头参数、毫秒级猎杀交互弹窗与静默假死（含孙子进程树强杀），连续 3 次同错指纹自动熔断。 |
| **4. 并行改文件互相踩踏** —— 多个子代理同时改共享分支，合并即灾难。 | **`WriteScopeLockManager` + `GitWorktreeManager`** —— Glob/目录写范围互斥排班 + 每任务独立 Git Worktree，双闸门通过后串行 `--no-ff` 合入，冲突自动回滚。 |
| **5. 只能写代码，干不了杂活** —— 调度底座与代码业务写死在一起。 | **声明式插拔卡带（Skill Packs）** —— 只需写两份纯文本规则卡（`SKILL.md` + `pack.yaml`），5 分钟就能教会它洗财务表格、深度调研、审法务合同或写爆款脚本。 |

---

## 真实大模型对比跑分铁证（公开可复现）

> 使用 [`benchmarks/run-benchmark.mjs`](./benchmarks/run-benchmark.mjs) 在三大标准化跨界题集（共 **44 条隐藏确定性验收断言**）上真实跑出：**代码修复**（16 项断言）· **多源脏数据清洗与汇率对账**（14 项断言）· **多源矛盾深度调研与 CTO 架构方案撰写**（14 项断言）。
> 实测模型：`Tier-1 = gemini-4-carbon-low`，`Tier-2 = gemini-4-neon-low`。完整原始机器遥测 JSON 见 [`benchmarks/results/benchmark-report.json`](./benchmarks/results/benchmark-report.json)。

![AgentBoss 黄金对比评测总览](./benchmarks/results/benchmark-overview.svg)

### 三方实战对比大表

| 架构方案 | 任务一次验收通过率 | 隐藏真值质量得分 | 三题总消耗 Token | 总控调度额外 Token | 综合估算成本 (USD) | 总耗时 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: |
| **普通全量上下文子代理**（LLM 总管 + 全量历史转发） | 3/3 (100.0%) | 100.0 / 100 | 148,491 | 80,941 | $0.3250 | 402.9s |
| **单一大模型一锅炖**（旗舰 Tier-2 单会话全包） | 3/3 (100.0%) | 100.0 / 100 | 50,156 | 0 | $0.2161 | 242.8s |
| **AgentBoss（本项目：0-Token FSM + 外科切片 + 盲审）** | **3/3 (100.0%)** | **100.0 / 100** | **39,624** | **0** | **$0.0307** | **249.0s** |

- **极致省流**：多源数据清洗单题直降 **`-82.6%` Tokens（`5.75 倍`省流，`39,713 -> 6,907`）**；全三题综合相比普通全量上下文子代理节省 **`-73.3%` Tokens（`3.75 倍`）**，相比单一大模型一锅炖同样节省 **`-21.0%` Tokens**。
- **极致省钱**：凭借 Tier-0 纯代码总控 + Tier-1 廉价主力 + 失败按需升档 Tier-2，实测美元账单相比普通子代理狂降 **`-90.6%`（便宜 `10.6 倍`）**，相比旗舰大模型一锅炖狂降 **`-85.8%`（便宜 `7.0 倍`）**。
- **零总控税**：普通全量上下文子代理光是 LLM 总管协调就白烧了 **`80,941` Tokens**，而 AgentBoss 总控消耗严格为 **`0` Tokens**。
- **更快且自愈**：端到端耗时比普通子代理快 **`38.2%`**（`249.0s` vs `402.9s`）；且在实跑 `代码修复` 题中真实触发了 **1 次 `Tier-1 -> Tier-2` 失败自动升档自愈**，最终 44/44 全部满分过关！

### 分领域实测明细

| 评测领域 | 单一大模型一锅炖 | 普通全量上下文子代理 | AgentBoss（本项目） | 相比普通子代理省 Token | 相比普通子代理省成本 |
| :--- | :--- | :--- | :--- | :---: | :---: |
| **代码修复**（16/16 断言） | 18,086 tok · `$0.0777` | 51,854 tok · `$0.1067` | **16,518 tok · `$0.0187`** *(含 1 次真实升档自愈)* | **-68.1%** (`3.14x`) | **-82.5%** |
| **多源数据清洗**（14/14 断言） | 10,135 tok · `$0.0281` | 39,713 tok · `$0.0777` | **6,907 tok · `$0.0039`** | **-82.6%** (`5.75x`) | **-95.0%** |
| **结构化方案撰写**（14/14 断言） | 21,935 tok · `$0.1104` | 56,924 tok · `$0.1406` | **16,199 tok · `$0.0082`** | **-71.5%** (`3.51x`) | **-94.2%** |

<details>
<summary><b>点击展开：分领域 Token / 成本可视化对比图 & 一行命令亲自复现</b></summary>

![分领域 Token 消耗对比](./benchmarks/results/token-breakdown.svg)

![质量验收矩阵与成本效率对比](./benchmarks/results/quality-and-cost.svg)

```bash
# 用你自己的 API Key（OpenAI / DeepSeek / Anthropic / Gemini）实时复现跑分：
node benchmarks/run-benchmark.mjs --mode api

# 或直接用本机已登录 CLI（agy / claude）实时复现：
node benchmarks/run-benchmark.mjs --mode cli --cli-preset agy

# 零 Key 离线回放自检（适合 CI 环境验证评测脚本）：
pnpm run benchmark:replay
```

</details>

---

## 核心架构总览

主调度循环 **100% 由纯 TypeScript 确定性状态机驱动**，绝不向 Worker 灌输聊天历史，也绝不允许 Worker 自己宣布 `DONE`：

```mermaid
flowchart TD
  USER["用户目标 / DAG 计划"] --> PLANNER["一次拆单器 Planner (Tier-2 仅运行 1 次)"]
  PLANNER --> FSM["0-Token 确定性状态机总控 (Tier-0 · 0 Tokens)"]

  subgraph ControlPlane["Tier-0 纯代码总控层 ($0 / 0 Tokens)"]
    FSM --> LEDGER["Token 预算账本 & 熔断器 (maxTotalUsd / maxTokens)"]
    FSM --> LOCK["写范围互斥锁 & Git Worktree 物理隔离器"]
    FSM --> SLICER["外科手术切片器 (TaskPacket < 500 Tokens + 文件指针)"]
    FSM --> ROUTER["三级模型路由中枢 (默认 Tier-1 -> 失败升档 Tier-2)"]
  end

  SLICER --> WORKER["受限干活子代理: API + MCP 或 看门狗托管 CLI (claude / codex / opencode / agy)"]
  WORKER -->|"极简回执 < 200 Tokens (仅 SUBMITTED，严禁 DONE)"| GATE1["Gate 1: 确定性脚本机检 (Tier-0 · 0 Tokens)"]
  WORKER -.->|"原始 stdout/stderr 仅落盘隔离"| DISK[".agentboss/runs/<runId>/logs/"]

  GATE1 -->|"不通过 (秒拒，省下 100% 盲审 Token)"| RETRY["RETRY_SCHEDULED -> 附精简缺陷自动升档 Tier-2"]
  GATE1 -->|"通过"| GATE2["Gate 2: 只读盲审微代理 (信息隔离墙：绝不看 Worker 日志与辩解)"]

  GATE2 -->|"REJECT 打回 + 缺陷清单"| RETRY
  RETRY -->|"重试耗尽 (每任务至多 1 次)"| ARB["Tier-2 异常仲裁器 Arbitrator"]
  ARB -->|"批准最后 1 次指导重试"| FSM
  ARB -->|"判定中止"| CB["CIRCUIT_BROKEN"]
  RETRY --> FSM

  GATE2 -->|"PASS 放行"| MERGE["串行 git merge --no-ff & 强制回收 Worktree"]
  MERGE --> DONE["DONE (双闸门验货通过)"]
```

---

## 30 秒一行命令快速上手

**运行环境**：Node.js `>= 22.0.0`

### 1. 零 API Key 极速体验（30 秒看全流程）

```bash
npx agentboss demo
```

这行命令会在本地离线跑通一个 3 任务跨界 DAG（`tabular-data-cleaning` 与 `deep-research` 并行执行，汇合到 `viral-content-pipeline`），实时呈现：
- 终端实时看板（进度条、任务状态、资金消耗与 **`FSM Control: 0 tokens`**）；
- `viral-script` 第 1 版带 AI 水话的草稿被 **Gate 2 盲审铁面打回（REJECT）** → 自动从 `tier-1` 升档至 `tier-2` → 第 2 次返工精准通过（PASS）；
- 完整状态快照、派单包、回执、交付物与日志全部落盘至 `.agentboss/runs/<runId>/`。

一行测试预算超支硬熔断：

```bash
npx agentboss demo --max-usd 0.0001
```

### 2. 1 分钟接入真实大模型开始干活

```bash
# 方式 A：填入任意 1 个 API Key（支持 DeepSeek / OpenAI / Anthropic / Gemini / OpenRouter / 本地 Ollama）
cp .env.example .env
# 在 .env 中填写 DEEPSEEK_API_KEY=...（自动拆成 Tier-1=deepseek-chat + Tier-2=deepseek-reasoner）
npx agentboss init
npx agentboss run "修复 src/parser.ts 中的编码边界 Bug 并补齐单元测试"

# 方式 B：零额外 API Key，直接调度本机已登录的 claude / codex / opencode / agy CLI！
npx agentboss run --engine cli --cli-preset claude "清洗 raw_sales.csv 并输出 reconciliation.json"
```

---

## 内置 4 大跨界工种卡带（Skill Packs）

随时运行 `npx agentboss packs` 查看全部已热发现的工种卡带：

| 卡带 ID | 工种能力 | 默认档位 | 隔离模式 | Gate 1（0-Token 机检）+ Gate 2（盲审要点） |
| :--- | :--- | :---: | :---: | :--- |
| `software-engineering` | 软件工程与代码补丁 | `tier-1` -> `tier-2` | `git-worktree` | 拦截 `TODO`/空 `catch`、实跑类型检查与单测；盲审 Diff 完整性 |
| `tabular-data-cleaning` | 表格脏数据清洗与对账 | `tier-1` | `task-sandbox` | RFC-4180 CSV Schema、零空值、严格 JSON 键名校验；盲审统计口径一致 |
| `deep-research` | 深度联网调研与来源核查 | `tier-1` | `task-sandbox` | 最小正文深度 + 并发 `urls_alive` 链接存活检测；反幻觉盲审 |
| `viral-content-pipeline` | 爆款长文 / 视频分镜脚本 | `tier-1` -> `tier-2` | `task-sandbox` | 分镜时间轴正则 + 反 AI 水话黑名单；黄金前 3 秒钩子与节奏密度盲审 |

---

## 5 分钟新增一个新工种（How to Write a Skill Pack）

**不需要改一行 TypeScript 源码，不需要重新编译！** 任何普通人只需在 `.agentboss/skill-packs/<你的工种名>/` 下写一份 **Markdown 作业规范卡（`SKILL.md`）** 和一份 **YAML 权限与验货单（`pack.yaml`）**，AgentBoss 就会立刻学会干新活。

下面示范 5 分钟教会 AgentBoss 当一名 **法务合同审查员（`contract-reviewer`）**：

### 第 1 步：新建卡带目录

```bash
mkdir -p .agentboss/skill-packs/contract-reviewer
```

### 第 2 步：写一份 Markdown 规则卡（`SKILL.md`，硬上限 `<= 800` 字符）

```markdown
<!-- .agentboss/skill-packs/contract-reviewer/SKILL.md -->
# 法务合同审查员（Contract Reviewer）

1. 先用 `read_file` 阅读待审合同与公司法务红线手册。
2. 逐条排查四大高危条款：无限连带责任、自动续约陷阱、单方面知识产权归属、超 30 天数据留存。
3. 每条风险必须原样引用合同条款编号，严禁编造不存在的法条或条款。
4. 在 `writeScope` 内输出结构化风险清单 Markdown 与可直接替换的修改建议（Redlines）。
5. 全部必填章节完成后提交 `SUBMITTED`；若原件缺页则如实上报 `BLOCKED`。
```

### 第 3 步：写一份声明式权限与验收配置（`pack.yaml`）

```yaml
# .agentboss/skill-packs/contract-reviewer/pack.yaml
id: contract-reviewer
name: 法务合同风险审查员
description: 对照公司法务红线审查供应商 MSA/DPA 合同，零 Shell 权限，盲审核验条款引用真实性。
version: 1.0.0
defaultTier: tier-1
defaultEngine: api
isolation: task-sandbox
allowedTools:
  - read_file
  - write_file
  - list_dir          # 最小权限原则：不给 run_command，彻底杜绝执行任意命令！
mcpServers: []
scriptChecks:         # Gate 1（0 Token 机检）：结构不达标当场秒拒，不浪费盲审费
  - type: min_bytes
    target: '@format:markdown'
    minBytes: 400
  - type: regex_match
    target: '@format:markdown'
    pattern: '## 高危风险条款'
    mustMatch: true
  - type: regex_match
    target: '@format:markdown'
    pattern: '## 建议修订文本'
    mustMatch: true
blindQaChecklist:     # Gate 2（只读盲审清单）
  - 每一条高危风险均标注了合同原文精确条款编号。
  - 零编造条款、零无依据的法律臆断。
  - 每一项高危风险均附带可直接复制替换的修订措辞。
maxRetries: 2
blindQaEnabled: true
```

### 第 4 步：零编译热发现，立刻开干！

```bash
npx agentboss packs --id contract-reviewer
npx agentboss run "对照 legal_playbook.md 审查 vendor_msa.md，输出 out/contract_audit.md"
```

> **安全边界保障**：注册表按 `内置目录 -> 项目级 (.agentboss/skill-packs/) -> 配置级 (skillPackDirs)` 优先级热发现覆盖，并强制禁止在卡带目录中夹带 `.js`/`.ts`/`.sh`/`.ps1` 可执行脚本，绝不绕过调度器安全护栏。

---

## CLI 命令手册与本地可观测服务

| 命令 | 说明 | 常用示例 |
| :--- | :--- | :--- |
| `agentboss demo` | 零 Key 离线全链路演示（支持 `--scenario all\|software\|research\|data\|content`） | `npx agentboss demo` |
| `agentboss init` | 在项目根目录生成标准 `agentboss.config.yaml`（`--force` 覆盖） | `npx agentboss init` |
| `agentboss packs` | 列出所有已热发现的 Skill Pack 卡带（支持 `--id <packId>`、`--json`） | `npx agentboss packs` |
| `agentboss run` | 执行 `--plan <file.json\|yaml>` 或自动拆单执行自然语言目标 | `npx agentboss run --plan ./plan.yaml` |
| `agentboss status` | 查看所有落盘运行记录或单次运行详情（支持 `<runId>`、`--latest`、`--json`） | `npx agentboss status --latest` |
| `agentboss serve` | 启动本地只读 HTTP + SSE 可观测服务（默认 `127.0.0.1:4318`） | `npx agentboss serve --port 4318` |

**本地 HTTP + SSE 接口**（`agentboss serve`）：
- `GET /health`：服务健康状态、版本号、活跃 SSE 连接数、运行记录数与卡带数
- `GET /skill-packs`：热发现卡带列表与覆盖关系报告
- `GET /runs` · `GET /runs/:runId`：落盘运行状态快照、派单包与回执索引
- `GET /events`：Server-Sent Events 实时状态与预算流（支持 `?runId=<id>`、`?replay=1`、`Last-Event-ID` 断线重放）

---

## 本地开发与全量自检

```bash
pnpm install
pnpm run typecheck          # 最严 TypeScript 静态检查（源码 + 测试，零警告）
pnpm run build              # 构建 ESM + 类型声明至 dist/
pnpm test                   # 隔离运行全量 21 组测试 + 严格零句柄/进程泄漏检测
pnpm run benchmark:replay   # 零 Key 离线验证黄金评测套件
pnpm run pack:check         # 预检 npm 发布包内容
```

## 架构与开源文档

- [SPEC.md](./SPEC.md) — 系统架构宪章、FSM 状态图与严格 JSON Schema
- [AGENTS.md](./AGENTS.md) — 工程开发最高铁律（TDD、零假货、最严类型、零泄漏）
- [ROADMAP.md](./ROADMAP.md) — 18 / 18 全部完成的原子里程碑地图
- [benchmarks/README.md](./benchmarks/README.md) — 黄金对比评测方法论与复现指南
- [CONTRIBUTING.md](./CONTRIBUTING.md) — 开源贡献与新卡带提交指南
- [LICENSE](./LICENSE) — MIT 开源协议
