# AgentBoss

> **0-Token Deterministic Meta-Agent Orchestrator** — 替人类当包工头管 Agent。

`agentboss` 是一个开源工业级元代理调度器（CLI + 本地可观测服务 + TypeScript SDK），用纯代码确定性状态机（Tier-0，0 Token）调度多代理 DAG 任务，彻底根治上下文滚雪球烧钱、子代理偷懒瞎报喜、CLI 交互弹窗假死、并行改文件打架与业务强耦合五大顽疾。

---

## 核心特性

1. **极致省 Token（0-Token 调度主循环 + 外科手术上下文切片）**
   - DAG 拓扑推进、并发排班、锁队列、预算拦截与 Gate 1 验收 100% 由纯 TypeScript 确定性状态机执行（`orchestratorLlmTokens === 0`）。
   - 严禁转发聊天历史：每次派单仅通过切片器生成 `< 500 Tokens` 的 `TaskPacket` + 本地文件路径指针，交工仅收 `< 200 Tokens` 的 `Receipt`。
   - **三级模型路由（Tier-0 / Tier-1 / Tier-2）**：常规任务默认下沉 Tier-1 廉价/本地模型，仅在初始拆单、失败自动升档重试或重试耗尽后的异常仲裁（每任务至多 1 次）时按预算唤醒 Tier-2 顶级模型。
2. **读写分离双层铁面验收（Gate 1 + Gate 2 Blind QA）**
   - Worker 永远无权声明 `DONE`（Schema 硬编码禁止 `DONE`，仅允许 `SUBMITTED | BLOCKED | FAILED`）。
   - **Gate 1（0 Token 确定性机检）**：自动校验交付文件存在、非空字节、JSON/CSV Schema、正则、受看门狗保护的测试命令与外链存活；不通过直接秒拒，省下 100% 盲审 Token。
   - **Gate 2（只读盲审微代理）**：严格的信息隔离墙（Iron Curtain）只读取任务目标、验收标准、Gate 1 摘要与最终产物切片（`<= 5000 chars`），**绝不读取 Worker 日志或辩解**，零写权限。
3. **并发隔离、看门狗与多层熔断**
   - `WriteScopeLockManager` 静态 + 运行时写范围互斥锁与路径越界防线。
   - `GitWorktreeManager` 为代码类并行任务自动分配隔离 worktree 与临时分支，双闸门通过后串行 `git merge --no-ff` 合入，冲突自动 `merge --abort` 并 `finally` 彻底回收。
   - `runGuardedProcess` + `LoopBreaker`：强制关闭 `stdin`、注入无头非交互参数、硬超时/静默心跳超时/交互弹窗（`[y/N]`、`Press any key` 等）毫秒级进程树强杀，连续 3 次同错误指纹自动熔断。
4. **跨界插拔卡带（Domain-Agnostic Skill Packs）**
   - 内置 4 大开箱即用跨界工种卡带，并支持项目级（`.agentboss/skill-packs/`）与配置级目录热发现覆盖：
     - `software-engineering`：软件工程与代码补丁（Git Worktree + 单测 + 盲审）
     - `deep-research`：深度联网调研与来源核查（Task Sandbox + 外链核验 + 反幻觉盲审）
     - `tabular-data-cleaning`：表格脏数据清洗与分析（CSV/JSON Schema 校验 + 统计口径核对）
     - `viral-content-pipeline`：爆款长文/视频脚本流水线（结构分镜正则 + 反 AI 水话盲审）

---

## 环境要求与安装

- Node.js `>= 22.0.0`
- pnpm（开发构建）

```bash
pnpm install
pnpm run build
```

---

## 30 秒极速体验（零 API Key）

构建完成后，直接运行离线多工种端到端演示：

```bash
node dist/cli.js demo
```

演示会自动执行一个 3 任务跨界 DAG（`tabular-data-cleaning` 与 `deep-research` 并行执行，汇合至 `viral-content-pipeline`），实时呈现：
- 终端实时看板（进度条、任务状态、预算与 `FSM Control: 0 tokens`）；
- `viral-script` 第 1 次草稿被 **Gate 2 Blind QA 铁面打回（REJECT）** → 自动从 `tier-1` 升档至 `tier-2` → 第 2 次返工通过（PASS）；
- 全量运行状态、派单包、回执、产物与日志落盘至 `.agentboss/runs/<runId>/`。

测试预算超支熔断同样一行搞定：

```bash
node dist/cli.js demo --max-usd 0.0001
```

---

## CLI 命令手册

| 命令 | 说明 | 常用示例 |
| :--- | :--- | :--- |
| `agentboss demo` | 零 Key 离线全链路演示（支持 `--scenario all\|software\|research\|data\|content`、`--max-usd`、`--json`） | `node dist/cli.js demo` |
| `agentboss init` | 在项目根目录生成标准 `agentboss.config.yaml` 模板（`--force` 覆盖） | `node dist/cli.js init` |
| `agentboss packs` | 列出所有已发现的 Skill Pack 卡带（支持 `--id <packId>`、`--json`） | `node dist/cli.js packs` |
| `agentboss run` | 执行 `--plan <file.json\|yaml>` 或自动拆单执行自然语言目标 `"<goal>"` | `node dist/cli.js run --plan ./plan.json --engine mock` |
| `agentboss status` | 查看所有落盘运行记录或单次运行详情（支持 `<runId>`、`--latest`、`--json`） | `node dist/cli.js status --latest` |
| `agentboss serve` | 启动本地只读 HTTP + SSE 可观测服务（默认 `127.0.0.1:4318`） | `node dist/cli.js serve --port 4318` |

---

## 本地 HTTP + SSE 可观测接口

启动 `agentboss serve` 后默认提供以下只读/事件端点：

- `GET /health`：服务健康状态、运行时版本、活跃 SSE 客户端数、落盘运行数与卡带数
- `GET /skill-packs`：热发现的 Skill Pack 清单与目录扫描报告
- `GET /runs`：所有历史/进行中运行摘要列表（按更新时间倒序）
- `GET /runs/:runId`：单次运行完整状态快照、派单包与回执索引
- `GET /events`：Server-Sent Events 实时事件流（支持 `?runId=<id>` 过滤、`?replay=1` 或 `Last-Event-ID` 断线重放）

---

## TypeScript SDK 编程接入

```ts
import {
  DeterministicOrchestrator,
  TerminalDashboard,
  createDefaultConfig,
  createSkillPackRegistry,
  MockWorkerAdapter,
} from 'agentboss';

const projectRoot = process.cwd();
const config = createDefaultConfig({ defaults: { engine: 'mock', blindQaEnabled: false } });
const registry = createSkillPackRegistry({ projectRoot, config });
const orchestrator = new DeterministicOrchestrator({
  projectRoot,
  config,
  adapters: [new MockWorkerAdapter()],
  skillPacks: (id) => registry.get(id),
});

const dashboard = new TerminalDashboard();
const detach = dashboard.attach(orchestrator);
try {
  const result = await orchestrator.runPlan({
    goal: 'Produce a verified markdown summary',
    tasks: [
      {
        id: 'summary',
        title: 'Write Summary',
        goal: 'Write a concise summary markdown file',
        skillPack: 'deep-research',
        isolation: 'task-sandbox',
        blindQaEnabled: false,
        writeScope: ['.agentboss/runs/**'],
        expectedOutputs: [
          { path: '.agentboss/runs/demo/artifacts/summary/report.md', format: 'markdown' },
        ],
        acceptanceCriteria: ['Non-empty markdown file'],
      },
    ],
  });
  console.log(result.status, result.budget.orchestratorLlmTokens);
} finally {
  detach();
  dashboard.stop();
}
```

---

## 开发与验证

```bash
pnpm run typecheck   # 严格模式 TypeScript 静态检查（源码 + 测试，零警告）
pnpm run build       # 构建 ESM + 类型声明至 dist/
pnpm test            # 隔离执行全量自动化测试 + 零句柄/进程泄漏校验
```

---

## 架构文档

- [SPEC.md](./SPEC.md) — 系统架构宪章、FSM 状态图与 JSON Schema 规范
- [AGENTS.md](./AGENTS.md) — 工程开发最高铁律（TDD、零假货、严苛类型、零泄漏）
- [ROADMAP.md](./ROADMAP.md) — 18 关原子里程碑开发地图
