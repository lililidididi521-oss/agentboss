# AgentBoss Golden Benchmark Suite

This directory contains the fully reproducible, open-source 3-way benchmark comparing:

1. **Single Monolithic LLM (`monolith`)** — A flagship Tier-2 model receiving the full project workspace context in a single session with a standard conversational self-review turn (no deterministic Gate 1 verification, no Blind QA isolation).
2. **Naive Full-Context Sub-Agent (`naive-subagent`)** — A classic LLM-supervised multi-agent workflow where an LLM supervisor dispatches every subtask, forwards the full workspace snapshot and growing conversation/raw-output transcript downstream (`O(N^2)` context snowballing), and signs off based on sub-agent self-reports.
3. **AgentBoss (`agentboss`)** — Our production `DeterministicOrchestrator` (`0-Token Tier-0 FSM`), surgical `<500-token` `TaskPacket` file-pointer slicing, `Tier-1` cheap worker default with selective `Tier-2` escalation, **Gate 1 (0-Token deterministic verification scripts)**, and **Gate 2 (Read-Only Blind QA behind an Information Iron Curtain)**.

---

## Standardized Cross-Domain Task Suite (44 Deterministic Assertions)

| Domain | Task ID | What It Tests | Ground-Truth Evaluator |
| :--- | :--- | :--- | :---: |
| **Code Repair** | `code-fix` | 4 subtle bugs across a multi-file ESM billing engine (`currency.mjs`, `discount.mjs`, `proration.mjs`, `invoice.mjs`) surrounded by realistic repo ADRs, production logs, and legacy v1 code. | 16 assertions |
| **Multi-Source Data Cleaning** | `data-cleaning` | Dirty Stripe orders CSV (18 rows) + dirty ERP refunds JSON (7 records) + FX rates (`USD`/`EUR`/`GBP`), surrounded by noisy ETL logs & legacy CoA archives. Exact cent-level reconciliation + executive audit summary. | 14 assertions |
| **Structured Proposal** | `structured-proposal` | 4 contradictory enterprise evidence sources (vendor pitch, FinOps CSV, SRE incident log, InfoSec audit) + 24KB historical RFP/meeting noise. Requires exact 5-contradiction JSON matrix, 120-dev TCO math, explicit pilot caveats, and zero AI fluff. | 14 assertions |

All 3 strategies solve the **exact same generated workspace fixtures**, call the **exact same underlying LLM backend**, and are graded identically by the **exact same hidden deterministic evaluators** in [`lib/evaluators.mjs`](./lib/evaluators.mjs).

---

## Reproduce It Yourself

```bash
# 1. Build AgentBoss
pnpm install && pnpm run build

# 2. Run LIVE benchmark using your own API key (.env: OPENAI_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY)
node benchmarks/run-benchmark.mjs --mode api

# Or run LIVE benchmark using a local authenticated CLI (agy / claude)
node benchmarks/run-benchmark.mjs --mode cli --cli-preset agy

# Or run zero-API-key deterministic CI verification replay (writes to a custom temp folder)
node benchmarks/run-benchmark.mjs --mode replay --out .agentboss/replay-check
```

---

## Transparent Token Accounting Methodology

- **`--mode api` (Direct LLM API)**: Uses exact provider-reported `usage.input_tokens` and `usage.output_tokens` directly from the OpenAI / Anthropic / DeepSeek / Gemini HTTP response.
- **`--mode cli` (Local CLI Bridge)**: When using a local IDE CLI wrapper (`agy`) that injects a fixed ~12.5k-token IDE system prompt per invocation, `MeasuredLlmClient` computes exact **protocol payload tokens** (`estimateTextTokens` on the actual prompts sent and actual live completions received) so the comparison strictly reflects orchestration architecture rather than CLI IDE wrapper overhead—while preserving `rawProviderTokens` transparently in `results/benchmark-report.json`.
- **First-Pass Acceptance Rate**: Percentage of tasks whose delivered files pass **100% of hidden ground-truth evaluator assertions** on the first handoff (without human intervention).
- **Quality Score (0–100)**: Percentage of individual deterministic assertions passed per task, averaged across all 3 domains.
