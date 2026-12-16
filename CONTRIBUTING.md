# Contributing to AgentBoss

Thank you for helping build **AgentBoss** — the 0-Token Deterministic Meta-Agent Orchestrator. Whether you are adding a new domain **Skill Pack**, improving a Worker Adapter, expanding the Golden Benchmark Suite, or fixing edge cases, this guide gets you productive in minutes.

---

## 1. Local Development Setup

**Prerequisites**: Node.js `>= 22.0.0`, `pnpm` `>= 9.x`, and Git.

```bash
git clone https://github.com/lililidididi521-oss/agentboss.git
cd agentboss
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

Verify the CLI works end-to-end with zero API keys:

```bash
node dist/cli.js demo
node dist/cli.js packs
```

---

## 2. Non-Negotiable Engineering Standards

Every pull request must uphold the project invariants defined in [`SPEC.md`](./SPEC.md) and [`AGENTS.md`](./AGENTS.md):

1. **Test-Driven Development (Red -> Green -> Refactor)**
   - Add automated unit tests in `tests/` before implementing features or fixes.
   - Modules touching orchestration, workers, gates, or concurrency must include Mock Worker integration tests.
   - All test files run in isolation via `pnpm test` with strict **zero handle / child-process leak** verification.
2. **Zero Stubs, Zero Fake Passes, Zero Silent Swallows**
   - Never commit `TODO`, `FIXME`, `HACK`, placeholder stubs, or empty `catch {}` blocks (rare intentional catches must include a clear explanatory comment).
3. **Strict TypeScript & Runtime Schema Validation**
   - Keep `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, and `noFallthroughCasesInSwitch` enabled with **zero warnings**.
   - Never use `any` or unchecked casts; validate external inputs (YAML, JSON, LLM outputs, CLI flags, HTTP payloads) with Zod schemas.
4. **Core Architectural Red Lines**
   - **0-Token FSM**: Never call an LLM inside the routine state-machine loop (`orchestratorLlmTokens === 0`).
   - **No Chat-History Dumping**: Workers receive only `<500-token` sliced `TaskPacket` payloads + read-only file pointers.
   - **Read/Write Verification Separation**: Workers can only return `SUBMITTED | BLOCKED | FAILED` (never `DONE`).
   - **Blind QA Iron Curtain**: Gate 2 prompts must never include worker stdout/stderr logs, chain-of-thought, or self-reported completion excuses.
   - **Watchdog Protection**: All external CLI / shell subprocesses must close `stdin`, run non-interactively, and clean up process trees in `finally`.

---

## 3. Contributing a New Skill Pack (5-Minute PR)

Skill Packs are purely declarative—no core TypeScript modifications required:

1. Create a folder under `skill-packs/<your-pack-id>/` containing:
   - `pack.yaml` — metadata, `defaultTier`, `isolation`, `allowedTools`, `scriptChecks` (Gate 1), and `blindQaChecklist` (Gate 2).
   - `SKILL.md` — concise domain instructions (`<= 800 characters`).
   - Never place executable `.js`/`.ts`/`.sh`/`.ps1` files inside a Skill Pack directory (blocked by the registry security boundary).
2. Run `node dist/cli.js packs --id <your-pack-id>` to verify discovery and schema validation.
3. Add a Mock Worker end-to-end integration test in `tests/` proving Gate 1 and Gate 2 catch-and-repair behavior.

---

## 4. Expanding the Golden Benchmark Suite

Benchmarks live in [`benchmarks/`](./benchmarks/README.md):

- Run fast zero-key CI replay verification: `pnpm run benchmark:replay`
- Run live benchmarks with your own API key: `node benchmarks/run-benchmark.mjs --mode api`
- New benchmark tasks must include a 100% deterministic hidden ground-truth evaluator in `benchmarks/lib/evaluators.mjs`.

---

## 5. Commit & Pull Request Checklist

We follow [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(scope): ...` — new capability or Skill Pack
- `fix(scope): ...` — bug fix
- `perf(scope): ...` — token or latency optimization
- `docs(scope): ...` — documentation or benchmark report updates
- `chore(scope): ...` — CI, tooling, or release housekeeping

Before opening a PR, verify all four checks exit with code `0`:

```bash
pnpm run typecheck
pnpm run build
pnpm test
pnpm run pack:check
```
