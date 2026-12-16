# AgentBoss Golden Benchmark Report

- **Execution Mode**: `cli` (Token Accounting: `protocol-payload`)
- **Models**: Tier-1 = `gemini-4-carbon-low`, Tier-2 = `gemini-4-neon-low`
- **Timestamp**: `2026-12-16T08:04:14.235Z`
- **Reproduce Command**: `node benchmarks/run-benchmark.mjs --mode cli`

## Executive Comparison

![AgentBoss Benchmark Overview](./benchmark-overview.svg)

| Architecture | First-Pass Acceptance | Avg Quality Score | Total Tokens (3 Tasks) | Orchestrator Control Tokens | Est. Cost (USD) |
| :--- | :---: | :---: | ---: | ---: | ---: |
| Single Monolithic LLM (单一大模型一锅炖) | 3/3 (100.0%) | 100.0/100 | 50,156 | 0 | $0.2161 |
| Naive Full-Context Sub-Agent (普通全量上下文子代理) | 3/3 (100.0%) | 100.0/100 | 148,491 | 80,941 | $0.3250 |
| **AgentBoss (0-Token FSM) (AgentBoss (本项目))** | **3/3 (100.0%)** | **100.0/100** | **39,624** | **0** | **$0.0307** |

> **Measured Highlights**: AgentBoss cuts total tokens by **73.3%** (**3.75x fewer tokens**) vs Naive Full-Context Sub-Agents and **21.0%** vs Single Monolithic LLMs, with **0 orchestrator LLM tokens** and **-90.6%** USD cost savings vs Naive Sub-Agents.

## Per-Domain Breakdown

![Token Breakdown](./token-breakdown.svg)

![Quality and Cost](./quality-and-cost.svg)

| Benchmark Domain | Single Monolithic LLM | Naive Full-Context Sub-Agent | AgentBoss (0-Token FSM) | Token Savings vs Naive |
| :--- | :--- | :--- | :--- | :---: |
| **Code Repair** (代码修复) | PASS (100/100) · 18,086 tok | PASS (100/100) · 51,854 tok | **PASS (100/100) · 16,518 tok** | **-68.1%** |
| **Data Cleaning** (多源数据清洗) | PASS (100/100) · 10,135 tok | PASS (100/100) · 39,713 tok | **PASS (100/100) · 6,907 tok** | **-82.6%** |
| **Structured Proposal** (结构化方案撰写) | PASS (100/100) · 21,935 tok | PASS (100/100) · 56,924 tok | **PASS (100/100) · 16,199 tok** | **-71.5%** |

## Failed Ground-Truth Assertions Audit

_No failed assertions recorded._

