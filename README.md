<div align="center">

# AgentBoss

### **Stop burning 5x tokens on naive sub-agents.**

**The 0-Token Deterministic Meta-Agent Orchestrator** — Surgical `<500-token` context slicing, 3-tier cost routing, physical Git worktree isolation, watchdog process-tree killing, and Read/Write-Separated Blind QA for coding, data, research, and content workflows.

[English](./README.md) · [简体中文](./README_CN.md) · [Benchmark Suite](./benchmarks/README.md) · [Architecture Spec](./SPEC.md) · [Contributing](./CONTRIBUTING.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-10B981.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22.0-339933.svg)](https://nodejs.org/)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6.svg)](./tsconfig.json)
[![Control Loop](https://img.shields.io/badge/FSM%20Control%20Plane-0%20Tokens-8957E5.svg)](#core-architecture)
[![Zero Handle Leaks](https://img.shields.io/badge/Tests-21%2F21%20Suites%20Zero--Leak-1F6FEB.svg)](./scripts/run-tests.mjs)

</div>

---

## Why AgentBoss Exists

Most multi-agent frameworks fail in production for five brutal reasons:

| Pain Point in Existing Frameworks | How AgentBoss Solves It at the Architecture Level |
| :--- | :--- |
| **1. Token Snowballing (`5x–8x` burn)** — LLM supervisors + forwarding full chat histories & entire repos across every wave. | **0-Token Tier-0 FSM** (`orchestratorLlmTokens === 0`) + **Surgical Slicer** emitting `<500-token` `TaskPacket` + read-only file pointers + `<200-token` `Receipt`. |
| **2. Workers Lying About `DONE`** — Sub-agents leave `TODO` stubs, broken math, or untested code and self-declare victory. | **Read/Write Verification Separation** — Schema literally forbids `DONE` (`SUBMITTED \| BLOCKED \| FAILED` only). **Gate 1 (0-Token scripts)** + **Gate 2 (Read-Only Blind QA behind an Iron Curtain)** decide `DONE`. |
| **3. Interactive CLI Hangs & Runaway Loops** — Background `claude`/`codex`/`opencode` processes freeze on `[y/N]` prompts or loop endlessly. | **Process-Tree Watchdog + `LoopBreaker`** — Closes `stdin`, injects headless flags, kills interactive prompts & silent hangs across the full process tree, trips circuit breaker after 3 identical error fingerprints. |
| **4. Parallel File Collisions** — Concurrent agents clobber the same files and corrupt branches. | **`WriteScopeLockManager` + `GitWorktreeManager`** — Conservative glob/directory overlap locking + isolated per-task Git worktrees with serialized `--no-ff` merges & clean conflict rollback. |
| **5. Code-Only Lock-In** — Hardcoded to software engineering and cannot run cross-domain workflows. | **Declarative Skill Packs** — Drop a `pack.yaml` + `SKILL.md` card to teach AgentBoss data cleaning, deep research, video scripts, legal review, or any new profession in 5 minutes. |

---

## Real Live Benchmark Results (Reproducible)

> Measured live via [`benchmarks/run-benchmark.mjs`](./benchmarks/run-benchmark.mjs) across **3 standardized cross-domain tasks** (**44 hidden deterministic ground-truth assertions**):
> **Code Repair** (16 checks) · **Multi-Source Data Cleaning** (14 checks) · **Structured Architecture Proposal** (14 checks).
> Models: `Tier-1 = gemini-4-carbon-low`, `Tier-2 = gemini-4-neon-low`. Full raw JSON telemetry: [`benchmarks/results/benchmark-report.json`](./benchmarks/results/benchmark-report.json).

![AgentBoss Golden Benchmark Overview](./benchmarks/results/benchmark-overview.svg)

### 3-Way Executive Comparison

| Architecture | First-Pass Acceptance | Ground-Truth Score | Total Tokens (3 Tasks) | Orchestrator Control Tokens | Blended Cost (USD) | Wall Time |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: |
| **Naive Full-Context Sub-Agent** (LLM supervisor + full history) | 3/3 (100.0%) | 100.0 / 100 | 148,491 | 80,941 | $0.3250 | 402.9s |
| **Single Monolithic LLM** (Flagship Tier-2 all-in-one) | 3/3 (100.0%) | 100.0 / 100 | 50,156 | 0 | $0.2161 | 242.8s |
| **AgentBoss (0-Token FSM + Slicer + Blind QA)** | **3/3 (100.0%)** | **100.0 / 100** | **39,624** | **0** | **$0.0307** | **249.0s** |

- **Up to `5.75x` fewer tokens (`-82.6%`)** on Multi-Source Data Cleaning (`39,713 -> 6,907` tokens) and **`-73.3%` (`3.75x` fewer tokens)** across the full 3-domain suite vs Naive Full-Context Sub-Agents.
- **`-90.6%` USD cost (`10.6x` cheaper)** vs Naive Full-Context Sub-Agents (`$0.3250 -> $0.0307`) and **`-85.8%` USD cost (`7.0x` cheaper)** vs Single Monolithic Flagship LLM (`$0.2161 -> $0.0307`).
- **`0` Orchestrator Control Tokens** vs **`80,941` tokens** burned purely on LLM supervisor chatter in Naive Sub-Agents.
- **`38.2%` faster wall-clock execution** than Naive Full-Context Sub-Agents (`249.0s` vs `402.9s`) — including **1 live self-healed `Tier-1 -> Tier-2` auto-escalation** on `Code Repair`!

### Per-Domain Breakdown

| Domain | Single Monolithic LLM | Naive Full-Context Sub-Agent | AgentBoss (0-Token FSM) | Token Savings vs Naive | Cost Savings vs Naive |
| :--- | :--- | :--- | :--- | :---: | :---: |
| **Code Repair** (`16/16` checks) | 18,086 tok · `$0.0777` | 51,854 tok · `$0.1067` | **16,518 tok · `$0.0187`** *(1 live auto-escalation)* | **-68.1%** (`3.14x`) | **-82.5%** |
| **Multi-Source Data Cleaning** (`14/14` checks) | 10,135 tok · `$0.0281` | 39,713 tok · `$0.0777` | **6,907 tok · `$0.0039`** | **-82.6%** (`5.75x`) | **-95.0%** |
| **Structured Proposal** (`14/14` checks) | 21,935 tok · `$0.1104` | 56,924 tok · `$0.1406` | **16,199 tok · `$0.0082`** | **-71.5%** (`3.51x`) | **-94.2%** |

<details>
<summary><b>Click to expand Per-Domain Token & Cost Visualizations + Reproduction Commands</b></summary>

![Per-Domain Token Consumption](./benchmarks/results/token-breakdown.svg)

![Quality Matrix and Blended Cost](./benchmarks/results/quality-and-cost.svg)

```bash
# Reproduce LIVE with your own OpenAI / DeepSeek / Anthropic / Gemini API key (.env):
node benchmarks/run-benchmark.mjs --mode api

# Reproduce LIVE with local authenticated CLI (agy / claude):
node benchmarks/run-benchmark.mjs --mode cli --cli-preset agy

# Run zero-key deterministic CI replay verification:
pnpm run benchmark:replay
```

</details>

---

## Core Architecture

Every scheduling tick runs inside a **0-Token TypeScript Finite State Machine**. Workers never see conversation history and can **never** transition a task to `DONE`:

```mermaid
flowchart TD
  USER["User Goal / DAG Plan"] --> PLANNER["One-Shot Planner (Tier-2, runs once)"]
  PLANNER --> FSM["0-Token Deterministic FSM Orchestrator (Tier-0 · 0 Tokens)"]

  subgraph ControlPlane["Tier-0 Pure-Code Control Plane ($0 / 0 Tokens)"]
    FSM --> LEDGER["Budget Ledger & Circuit Breaker (maxTotalUsd / maxTokens)"]
    FSM --> LOCK["WriteScope Lock & Git Worktree Isolator"]
    FSM --> SLICER["Surgical Context Slicer (TaskPacket < 500 Tokens + File Pointers)"]
    FSM --> ROUTER["3-Tier Model Router (Tier-1 default -> Tier-2 on failure)"]
  end

  SLICER --> WORKER["Scoped Worker: API + MCP or Watchdog-Guarded CLI (claude / codex / opencode / agy)"]
  WORKER -->|"Receipt < 200 Tokens (SUBMITTED only, NEVER DONE)"| GATE1["Gate 1: Deterministic Script Verifier (Tier-0 · 0 Tokens)"]
  WORKER -.->|"Raw stdout/stderr logs isolated on disk"| DISK[".agentboss/runs/<runId>/logs/"]

  GATE1 -->|"FAIL (skips Gate 2, saves 100% QA tokens)"| RETRY["RETRY_SCHEDULED -> Escalate Tier-1 to Tier-2"]
  GATE1 -->|"PASS"| GATE2["Gate 2: Read-Only Blind QA (Iron Curtain: NEVER sees Worker logs/excuses)"]

  GATE2 -->|"REJECT + structured defects"| RETRY
  RETRY -->|"Retries exhausted (max 1x)"| ARB["Tier-2 Exception Arbitrator"]
  ARB -->|"Approve guided retry"| FSM
  ARB -->|"Abort"| CB["CIRCUIT_BROKEN"]
  RETRY --> FSM

  GATE2 -->|"PASS"| MERGE["Serialized git merge --no-ff & Worktree Cleanup"]
  MERGE --> DONE["DONE (Verified Deliverables)"]
```

### Strict Architectural Invariants

1. **Zero LLM Calls in the Control Loop**: DAG wave dispatch, write-scope conflict queueing, retry accounting, budget enforcement, and Gate 1 checks always consume `0` tokens.
2. **Hard `<500-Token` `TaskPacket` Budget**: Progressive deterministic compression (`lastRejection` -> `inputs.summary` -> `expectedOutputs.description` -> `acceptanceCriteria`); rejects dispatch if uncompressible.
3. **Iron Curtain Blind QA**: Gate 2 receives ONLY `goal`, `acceptanceCriteria`, `Skill Pack` checklist, Gate 1 summary, and truncated artifact slices (`<= 5,000 chars`) — **zero worker logs, zero chain-of-thought, zero write/shell tools**.
4. **Cross-Platform Process-Tree Watchdog**: Runs on Windows & POSIX with closed `stdin`, debounced interactive prompt hunting (`[y/N]`, `Press any key`, `Do you want to proceed?`), anti-spinner idle detection, hard timeout, and full grandchild process-tree termination.

---

## 30-Second One-Line Quickstart

**Requirements**: Node.js `>= 22.0.0`

### 1. Zero-Key Instant Demo (Runs in 30 Seconds)

```bash
npx agentboss demo
```

Watch AgentBoss execute a 3-task cross-domain DAG (`tabular-data-cleaning` + `deep-research` in parallel -> `viral-content-pipeline`) right in your terminal:
- Live terminal dashboard displaying `FSM Control: 0 tokens` and real-time budget burn;
- `viral-script` Draft #1 gets **caught & rejected by Gate 2 Blind QA** -> automatically escalates `tier-1 -> tier-2` -> passes on Attempt #2;
- Full state snapshot, packets, receipts, and logs persisted under `.agentboss/runs/<runId>/`.

Test the hard budget circuit breaker in one line:

```bash
npx agentboss demo --max-usd 0.0001
```

### 2. Run on Real Work in 1 Minute

```bash
# Option A: Drop ONE API key into .env (DeepSeek / OpenAI / Anthropic / Gemini / OpenRouter / Ollama)
cp .env.example .env
# Edit .env -> set DEEPSEEK_API_KEY=... (or OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY)
npx agentboss init
npx agentboss run "Refactor src/parser.ts and add unit tests covering malformed UTF-8 inputs"

# Option B: Zero extra API keys — orchestrate your locally authenticated CLI agent!
npx agentboss run --engine cli --cli-preset claude "Clean raw_sales.csv and write reconciliation.json"
```

---

## Built-In Cross-Domain Skill Packs

Inspect all installed packs anytime with `npx agentboss packs`:

| Skill Pack ID | Domain | Default Tier | Isolation Mode | Gate 1 (0-Token) + Gate 2 (Blind QA) |
| :--- | :--- | :---: | :---: | :--- |
| `software-engineering` | Scoped code fixes & tests | `tier-1` -> `tier-2` | `git-worktree` | Rejects `TODO`/empty `catch`, runs real tests/typecheck; blind diff audit |
| `tabular-data-cleaning` | Dirty CSV/JSON ETL & reconciliation | `tier-1` | `task-sandbox` | Validates RFC-4180 CSV schema, non-empty cells, strict JSON keys; statistical reconciliation audit |
| `deep-research` | Multi-source research & proposals | `tier-1` | `task-sandbox` | Enforces min depth + concurrent `urls_alive` verification; anti-hallucination citation audit |
| `viral-content-pipeline` | High-retention articles & video scripts | `tier-1` -> `tier-2` | `task-sandbox` | Enforces section/timestamp regex + anti-AI-fluff filter; 3-second hook & pacing audit |

---

## How to Write a Skill Pack in 5 Minutes

You do **not** need to touch a single line of TypeScript to teach AgentBoss a brand-new profession. A Skill Pack is just **two declarative files** (`SKILL.md` + `pack.yaml`) dropped into `.agentboss/skill-packs/<your-pack-id>/`!

Let's teach AgentBoss to become a **Legal Contract Reviewer** in 5 minutes:

### Step 1: Create the folder

```bash
mkdir -p .agentboss/skill-packs/contract-reviewer
```

### Step 2: Write the Markdown Rule Card (`SKILL.md`, `<= 800 chars`)

```markdown
<!-- .agentboss/skill-packs/contract-reviewer/SKILL.md -->
# Legal Contract Reviewer Skill Pack

1. Read the target contract and company legal playbook via `read_file`.
2. Flag every high-risk clause: uncapped liability, auto-renewal traps, unilateral IP assignment, and >30-day data retention.
3. Quote exact section numbers verbatim; never invent clauses or cite statutes not present in source files.
4. Output a structured Markdown risk matrix plus concrete redline replacement language strictly inside `writeScope`.
5. Return `SUBMITTED` only after every required section is complete; report `BLOCKED` if source pages are missing.
```

### Step 3: Declare Tools & Dual Verification Gates (`pack.yaml`)

```yaml
# .agentboss/skill-packs/contract-reviewer/pack.yaml
id: contract-reviewer
name: Legal Contract Risk Auditor
description: Reviews vendor MSAs and DPAs against company playbooks with zero shell access and blind clause-grounding QA.
version: 1.0.0
defaultTier: tier-1
defaultEngine: api
isolation: task-sandbox
allowedTools:
  - read_file
  - write_file
  - list_dir          # Notice: NO run_command / shell tool — strictly least-privilege!
mcpServers: []
scriptChecks:         # Gate 1 (0 Tokens): deterministic structure & anti-fluff checks
  - type: min_bytes
    target: '@format:markdown'
    minBytes: 400
  - type: regex_match
    target: '@format:markdown'
    pattern: '## High-Risk Clauses'
    mustMatch: true
  - type: regex_match
    target: '@format:markdown'
    pattern: '## Proposed Redlines'
    mustMatch: true
blindQaChecklist:     # Gate 2 (Read-Only Blind QA behind Iron Curtain)
  - Every flagged risk quotes an exact section number from the input contract.
  - Zero fabricated clauses or unsupported legal assumptions.
  - Each high-risk finding includes concrete, copy-pasteable redline wording.
maxRetries: 2
blindQaEnabled: true
```

### Step 4: Hot-Discover & Run Immediately (Zero Rebuild!)

```bash
npx agentboss packs --id contract-reviewer
npx agentboss run "Audit vendor_msa.md against legal_playbook.md and output out/contract_audit.md"
```

> **Security Built-In**: AgentBoss automatically rejects any `.js`/`.ts`/`.sh`/`.ps1` executable scripts placed inside a Skill Pack folder and hot-merges packs in strict override priority: `Built-in` -> `Project (.agentboss/skill-packs/)` -> `Config (skillPackDirs)`.

---

## CLI Command Reference & Local Observability Server

| Command | Description | Example |
| :--- | :--- | :--- |
| `agentboss demo` | Zero-key offline multi-domain walkthrough (`--scenario all\|software\|research\|data\|content`) | `npx agentboss demo` |
| `agentboss init` | Generate a starter `agentboss.config.yaml` (`--force` to overwrite) | `npx agentboss init` |
| `agentboss packs` | List discovered Skill Packs or inspect one pack (`--id <packId>`, `--json`) | `npx agentboss packs` |
| `agentboss run` | Run a DAG plan file (`--plan`) or auto-plan & run a natural language goal | `npx agentboss run --plan ./plan.yaml` |
| `agentboss status` | Inspect persisted run snapshots, budgets, and artifacts (`--latest`, `--json`) | `npx agentboss status --latest` |
| `agentboss serve` | Start local read-only HTTP + SSE observability server (`127.0.0.1:4318`) | `npx agentboss serve --port 4318` |

**Local HTTP + SSE Endpoints** (`agentboss serve`):
- `GET /health` — runtime health, version, active SSE streams, persisted runs & pack count
- `GET /skill-packs` — discovered Skill Packs & override precedence report
- `GET /runs` · `GET /runs/:runId` — persisted run snapshots, packets & receipts
- `GET /events` — Server-Sent Events real-time stream (`?runId=<id>`, `?replay=1`, `Last-Event-ID`)

---

## TypeScript SDK Usage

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
  console.log(result.status, 'FSM tokens:', result.budget.orchestratorLlmTokens); // COMPLETED FSM tokens: 0
} finally {
  detach();
  dashboard.stop();
}
```

---

## Development & Verification

```bash
pnpm install
pnpm run typecheck          # Strict TypeScript check (src + tests, 0 warnings)
pnpm run build              # Compile ESM + .d.ts declarations to dist/
pnpm test                   # Isolated test suite with strict zero handle/process leak guard
pnpm run benchmark:replay   # Zero-key CI verification of the Golden Benchmark Suite
pnpm run pack:check         # Dry-run verify npm publish tarball
```

## Documentation & Governance

- [SPEC.md](./SPEC.md) — System Architecture Charter, FSM state diagram & strict JSON Schemas
- [AGENTS.md](./AGENTS.md) — Engineering Iron Laws (TDD, zero stubs, strict TS, zero leaks)
- [ROADMAP.md](./ROADMAP.md) — 18/18 Completed Atomic Engineering Milestones
- [benchmarks/README.md](./benchmarks/README.md) — Golden Benchmark methodology & reproduction guide
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Contributor guide & Skill Pack PR checklist
- [LICENSE](./LICENSE) — MIT License
