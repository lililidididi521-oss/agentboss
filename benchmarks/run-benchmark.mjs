#!/usr/bin/env node
/**
 * AgentBoss Public Reproducible 3-Way Benchmark Suite
 *
 * Compares:
 *   1. Single Monolithic LLM          ("单一大模型一锅炖" / monolith)
 *   2. Naive Full-Context Sub-Agent   ("普通全量上下文子代理" / naive-subagent)
 *   3. AgentBoss (0-Token FSM + Slicer + Gate 1 & 2 Blind QA) (agentboss)
 *
 * Across 3 standardized cross-domain tasks:
 *   - code-fix            (Multi-module billing engine bug repair)
 *   - data-cleaning       (Multi-source dirty CSV + JSON FX reconciliation)
 *   - structured-proposal (Contradictory enterprise dossier -> CTO proposal)
 *
 * Usage:
 *   node benchmarks/run-benchmark.mjs                     # Auto-detect API keys or local agy CLI
 *   node benchmarks/run-benchmark.mjs --mode api          # Live API run (OpenAI/DeepSeek/Anthropic/Gemini from .env)
 *   node benchmarks/run-benchmark.mjs --mode cli          # Live local CLI run (agy / claude)
 *   node benchmarks/run-benchmark.mjs --mode replay       # Deterministic zero-key CI verification mode
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliLlmClient,
  UnifiedLlmClient,
  generateRunId,
  isCommandAvailable,
  loadConfig,
  mergeConfig,
  resolveModelApiKey,
} from '../dist/index.js';
import {
  renderBenchmarkMarkdown,
  renderOverviewSvg,
  renderQualityAndCostSvg,
  renderTokenBreakdownSvg,
} from './lib/charts.mjs';
import { BENCHMARK_EVALUATORS } from './lib/evaluators.mjs';
import { STRATEGY_IDS, STRATEGY_META, aggregateBenchmarkResults } from './lib/metrics.mjs';
import { createReplayLlmClient } from './lib/replay-llm.mjs';
import {
  runAgentBossStrategy,
  runMonolithStrategy,
  runNaiveSubAgentStrategy,
} from './lib/strategies.mjs';
import { BENCHMARK_TASK_BUILDERS, BENCHMARK_TASK_IDS } from './lib/tasks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export function parseBenchmarkArgs(argv) {
  let mode = 'auto';
  let tasks = [...BENCHMARK_TASK_IDS];
  let strategies = [...STRATEGY_IDS];
  let outDir = path.join(REPO_ROOT, 'benchmarks', 'results');
  let cliPreset = 'agy';
  let keepWorkspaces = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) {
      mode = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (arg === '--tasks' && argv[i + 1]) {
      tasks = argv[i + 1]
        .split(',')
        .map((s) => s.trim())
        .filter((s) => BENCHMARK_TASK_IDS.includes(s));
      i += 1;
    } else if (arg === '--strategies' && argv[i + 1]) {
      strategies = argv[i + 1]
        .split(',')
        .map((s) => s.trim())
        .filter((s) => STRATEGY_IDS.includes(s));
      i += 1;
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--cli-preset' && argv[i + 1]) {
      cliPreset = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (arg === '--keep-workspaces') {
      keepWorkspaces = true;
    }
  }

  return { mode, tasks, strategies, outDir, cliPreset, keepWorkspaces };
}

function resolveBenchmarkRuntime(options) {
  const loaded = loadConfig({ projectRoot: REPO_ROOT, loadDotEnv: true });
  const env = loaded.resolvedEnv;
  let config = loaded.config;

  const hasApiKey =
    resolveModelApiKey(config.models['tier-1'], env).apiKey !== undefined ||
    resolveModelApiKey(config.models['tier-2'], env).apiKey !== undefined;
  const agyCmd = config.cli.presets['agy']?.command ?? 'agy';
  const claudeCmd = config.cli.presets['claude']?.command ?? 'claude';
  const agyAvailable = isCommandAvailable(agyCmd, env);
  const claudeAvailable = isCommandAvailable(claudeCmd, env);

  let effectiveMode = options.mode;
  if (effectiveMode === 'auto') {
    if (hasApiKey) effectiveMode = 'api';
    else if (agyAvailable) effectiveMode = 'cli';
    else effectiveMode = 'unconfigured';
  }

  if (effectiveMode === 'replay') {
    config = mergeConfig(config, {
      defaults: {
        engine: 'api',
        maxConcurrency: 2,
        maxRetries: 2,
        blindQaEnabled: true,
        arbitratorEnabled: false,
      },
      budget: {
        maxTotalUsd: 5.0,
        defaultTaskBudget: {
          maxTokens: 64_000,
          maxUsd: 1.0,
          timeoutSec: 60,
          idleTimeoutSec: 30,
          maxRepeatedErrors: 3,
        },
      },
      routing: {
        autoEscalateOnRetry: true,
        defaultWorkerTier: 'tier-1',
        blindQaTier: 'tier-1',
      },
      models: {
        'tier-1': {
          provider: 'mock',
          model: 'replay-tier1-fast',
          inputPricePer1MTokens: 0.15,
          outputPricePer1MTokens: 0.6,
          timeoutMs: 30_000,
        },
        'tier-2': {
          provider: 'mock',
          model: 'replay-tier2-flagship',
          inputPricePer1MTokens: 2.5,
          outputPricePer1MTokens: 10.0,
          timeoutMs: 30_000,
        },
      },
    });
    return {
      effectiveMode,
      accountingMode: 'provider',
      config,
      innerLlmClient: createReplayLlmClient(),
    };
  }

  if (effectiveMode === 'cli') {
    const isAgy = options.cliPreset !== 'claude';
    const cmd = isAgy ? agyCmd : claudeCmd;
    if ((isAgy && !agyAvailable) || (!isAgy && !claudeAvailable)) {
      throw new Error(`Requested CLI backend "${options.cliPreset}" (${cmd}) is not installed or not in PATH.`);
    }
    config = mergeConfig(config, {
      defaults: {
        engine: 'api',
        maxConcurrency: 2,
        maxRetries: 2,
        blindQaEnabled: true,
        arbitratorEnabled: false,
      },
      budget: {
        maxTotalUsd: 10.0,
        defaultTaskBudget: {
          maxTokens: 120_000,
          maxUsd: 2.0,
          timeoutSec: 240,
          idleTimeoutSec: 180,
          maxRepeatedErrors: 3,
        },
      },
      routing: {
        autoEscalateOnRetry: true,
        defaultWorkerTier: 'tier-1',
        blindQaTier: 'tier-1',
      },
      models: isAgy
        ? {
            'tier-1': {
              provider: 'openai-compatible',
              model: 'gemini-4-carbon-low',
              inputPricePer1MTokens: 0.15,
              outputPricePer1MTokens: 0.6,
              timeoutMs: 180_000,
            },
            'tier-2': {
              provider: 'openai-compatible',
              model: 'gemini-4-neon-low',
              inputPricePer1MTokens: 1.25,
              outputPricePer1MTokens: 10.0,
              timeoutMs: 180_000,
            },
          }
        : {
            'tier-1': {
              provider: 'anthropic',
              model: 'haiku',
              inputPricePer1MTokens: 0.8,
              outputPricePer1MTokens: 4.0,
              timeoutMs: 120_000,
            },
            'tier-2': {
              provider: 'anthropic',
              model: 'sonnet',
              inputPricePer1MTokens: 3.0,
              outputPricePer1MTokens: 15.0,
              timeoutMs: 180_000,
            },
          },
    });
    const readOnlyCwd = path.join(REPO_ROOT, '.agentboss', 'benchmark-readonly-cwd');
    mkdirSync(readOnlyCwd, { recursive: true });
    return {
      effectiveMode: 'cli',
      accountingMode: isAgy ? 'protocol-payload' : 'provider',
      config,
      innerLlmClient: new CliLlmClient({
        backend: isAgy ? 'agy' : 'claude',
        command: cmd,
        cwd: readOnlyCwd,
        env,
        defaultModel: isAgy ? 'gemini-4-carbon-low' : 'sonnet',
        idleTimeoutMs: 180_000,
      }),
    };
  }

  if (effectiveMode === 'api') {
    if (!hasApiKey) {
      throw new Error('No API key found in .env or environment variables. Configure OPENAI_API_KEY, DEEPSEEK_API_KEY, ANTHROPIC_API_KEY, or GEMINI_API_KEY.');
    }
    config = mergeConfig(config, {
      defaults: {
        engine: 'api',
        maxConcurrency: 2,
        maxRetries: 2,
        blindQaEnabled: true,
        arbitratorEnabled: false,
      },
      budget: {
        maxTotalUsd: 10.0,
        defaultTaskBudget: {
          maxTokens: 120_000,
          maxUsd: 2.0,
          timeoutSec: 240,
          idleTimeoutSec: 120,
          maxRepeatedErrors: 3,
        },
      },
      routing: {
        autoEscalateOnRetry: true,
        defaultWorkerTier: 'tier-1',
        blindQaTier: 'tier-1',
      },
    });
    return {
      effectiveMode: 'api',
      accountingMode: 'provider',
      config,
      innerLlmClient: new UnifiedLlmClient({ env }),
    };
  }

  throw new Error(
    'No live API key or local CLI detected. Set an API key in .env (`--mode api`), run `--mode cli`, or run `--mode replay` for zero-key CI verification.',
  );
}

const STRATEGY_RUNNERS = {
  monolith: runMonolithStrategy,
  'naive-subagent': runNaiveSubAgentStrategy,
  agentboss: runAgentBossStrategy,
};

export async function executeBenchmarkSuite(rawOptions = {}) {
  const options = {
    mode: rawOptions.mode ?? 'auto',
    tasks: rawOptions.tasks ?? [...BENCHMARK_TASK_IDS],
    strategies: rawOptions.strategies ?? [...STRATEGY_IDS],
    outDir: rawOptions.outDir ?? path.join(REPO_ROOT, 'benchmarks', 'results'),
    cliPreset: rawOptions.cliPreset ?? 'agy',
    keepWorkspaces: rawOptions.keepWorkspaces ?? false,
    silent: rawOptions.silent ?? false,
  };

  const runtime = resolveBenchmarkRuntime(options);
  const sessionId = generateRunId('bench');
  const sessionRoot = path.join(REPO_ROOT, '.agentboss', 'benchmarks', sessionId);
  mkdirSync(sessionRoot, { recursive: true });
  mkdirSync(options.outDir, { recursive: true });

  const log = (msg) => {
    if (!options.silent) {
      console.log(msg);
    }
  };

  log(`\n========================================================================`);
  log(`AgentBoss Golden Benchmark Suite (${sessionId})`);
  log(`  Mode       : ${runtime.effectiveMode} (accounting=${runtime.accountingMode})`);
  log(`  Models     : Tier-1=${runtime.config.models['tier-1'].model} | Tier-2=${runtime.config.models['tier-2'].model}`);
  log(`  Tasks      : ${options.tasks.join(', ')}`);
  log(`  Strategies : ${options.strategies.join(', ')}`);
  log(`========================================================================\n`);

  const taskCatalog = [];
  const runs = [];

  try {
    for (const taskId of options.tasks) {
      const builder = BENCHMARK_TASK_BUILDERS[taskId];
      const evaluator = BENCHMARK_EVALUATORS[taskId];
      let catalogEntry;

      for (const strategyId of options.strategies) {
        const wsDir = path.join(sessionRoot, `${taskId}__${strategyId}`);
        const task = builder(wsDir);
        if (!catalogEntry) {
          catalogEntry = { id: task.id, name: task.name, nameZh: task.nameZh };
          taskCatalog.push(catalogEntry);
        }

        log(`▶ [${task.name}] Running ${STRATEGY_META[strategyId].label}...`);
        const runner = STRATEGY_RUNNERS[strategyId];
        const execResult = await runner({
          task,
          innerLlmClient: runtime.innerLlmClient,
          config: runtime.config,
          accountingMode: runtime.accountingMode,
        });
        const evaluation = await evaluator(wsDir);

        log(
          `  ${evaluation.accepted ? '✓ PASS' : '✗ FAIL'} | Score: ${evaluation.qualityScore}/100 (${evaluation.passedChecks}/${evaluation.totalChecks}) | Tokens: ${execResult.telemetry.totalTokens.toLocaleString('en-US')} (ctrl=${execResult.telemetry.controlTokens}) | Cost: $${execResult.telemetry.costUsd.toFixed(4)} | ${(execResult.durationMs / 1000).toFixed(1)}s`,
        );

        runs.push({
          ...execResult,
          taskName: task.name,
          taskNameZh: task.nameZh,
          evaluation,
        });
      }
    }

    const summary = aggregateBenchmarkResults(runs);
    const report = {
      metadata: {
        sessionId,
        timestamp: new Date().toISOString(),
        mode: runtime.effectiveMode,
        accountingMode: runtime.accountingMode,
        models: {
          tier1: runtime.config.models['tier-1'].model,
          tier2: runtime.config.models['tier-2'].model,
        },
        reproduceCommand: `node benchmarks/run-benchmark.mjs --mode ${runtime.effectiveMode}`,
      },
      tasks: taskCatalog,
      runs,
      summary,
    };

    const jsonPath = path.join(options.outDir, 'benchmark-report.json');
    const mdPath = path.join(options.outDir, 'benchmark-report.md');
    const overviewSvgPath = path.join(options.outDir, 'benchmark-overview.svg');
    const tokenSvgPath = path.join(options.outDir, 'token-breakdown.svg');
    const qualitySvgPath = path.join(options.outDir, 'quality-and-cost.svg');

    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(mdPath, `${renderBenchmarkMarkdown(report)}\n`, 'utf8');
    writeFileSync(overviewSvgPath, renderOverviewSvg(report), 'utf8');
    writeFileSync(tokenSvgPath, renderTokenBreakdownSvg(report), 'utf8');
    writeFileSync(qualitySvgPath, renderQualityAndCostSvg(report), 'utf8');

    log(`\n========================================================================`);
    log(`BENCHMARK SUMMARY (${runtime.effectiveMode})`);
    log(`========================================================================`);
    for (const sid of options.strategies) {
      const s = summary.byStrategy[sid];
      log(
        `  ${STRATEGY_META[sid].label.padEnd(30)} | Pass: ${String(s.acceptedCount)}/${String(s.taskCount)} (${s.firstPassAcceptanceRate.toFixed(1).padStart(5)}%) | Score: ${s.avgQualityScore.toFixed(1).padStart(5)}/100 | Tokens: ${String(s.totalTokens).padStart(8)} | Ctrl: ${String(s.totalControlTokens).padStart(6)} | $${s.totalCostUsd.toFixed(4)}`,
      );
    }
    log(`------------------------------------------------------------------------`);
    log(
      `  AgentBoss vs Naive Sub-Agent : -${summary.comparisons.tokenSavingsVsNaivePct.toFixed(1)}% tokens (${summary.comparisons.tokenRatioNaiveOverAgentBoss.toFixed(2)}x fewer) | -${summary.comparisons.costSavingsVsNaivePct.toFixed(1)}% cost`,
    );
    log(
      `  AgentBoss vs Single Monolith : -${summary.comparisons.tokenSavingsVsMonolithPct.toFixed(1)}% tokens (${summary.comparisons.tokenRatioMonolithOverAgentBoss.toFixed(2)}x fewer) | -${summary.comparisons.costSavingsVsMonolithPct.toFixed(1)}% cost`,
    );
    log(`  Artifacts written to         : ${options.outDir}`);
    log(`========================================================================\n`);

    return {
      report,
      files: { jsonPath, mdPath, overviewSvgPath, tokenSvgPath, qualitySvgPath },
    };
  } finally {
    if (!options.keepWorkspaces) {
      rmSync(sessionRoot, { recursive: true, force: true });
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseBenchmarkArgs(process.argv.slice(2));
  await executeBenchmarkSuite(args);
}
