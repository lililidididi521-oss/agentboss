#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  RunBlackboard,
  SafeRunIdSchema,
  generateRunId,
  type RunStateSnapshot,
} from './blackboard/workspace.js';
import {
  DEFAULT_CONFIG_FILENAME,
  loadConfig,
  mergeConfig,
  resolveModelApiKey,
  writeConfigTemplate,
  type AgentBossConfig,
} from './config/config.js';
import {
  DeterministicOrchestrator,
  type OrchestratorRunResult,
} from './engine/orchestrator.js';
import { BudgetLedger } from './ledger/budget-ledger.js';
import { CliLlmClient } from './llm/cli-llm-client.js';
import {
  UnifiedLlmClient,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from './llm/client.js';
import { TaskPlanner, validateDagPlan } from './planner/planner.js';
import { ModelRouter } from './router/model-router.js';
import { AgentBossHttpServer } from './server/http-server.js';
import { createSkillPackRegistry, type SkillPackRegistry } from './skill-packs/registry.js';
import {
  DagPlanSchema,
  WorkerEngineSchema,
  type DagPlanInput,
  type WorkerEngine,
} from './types/protocol.js';
import {
  TerminalDashboard,
  renderRunSummary,
  renderSkillPacksTable,
  renderStatusTable,
  type DashboardWriteStream,
} from './ui/terminal-dashboard.js';
import { BlindQaVerifier } from './verifier/blind-qa.js';
import { ScriptGateVerifier } from './verifier/script-gate.js';
import type { WorkerAdapter } from './workers/adapter.js';
import { ApiWorkerAdapter } from './workers/api-worker.js';
import { CliWorkerAdapter } from './workers/cli-worker.js';
import { MockWorkerAdapter, type MockWorkerOutcome } from './workers/mock-worker.js';

export const CLI_COMMANDS = ['demo', 'init', 'packs', 'run', 'status', 'serve'] as const;
export const CliCommandSchema = z.enum(CLI_COMMANDS);
export type CliCommand = z.infer<typeof CliCommandSchema>;

export const DEMO_SCENARIOS = ['all', 'software', 'research', 'data', 'content'] as const;
export const DemoScenarioSchema = z.enum(DEMO_SCENARIOS);
export type DemoScenario = z.infer<typeof DemoScenarioSchema>;

export interface CliIoOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdout?: DashboardWriteStream;
  readonly stderr?: DashboardWriteStream;
  readonly color?: boolean;
  readonly abortSignal?: AbortSignal;
}

interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'project',
  'p',
  'config',
  'c',
  'path',
  'engine',
  'cli-preset',
  'run-id',
  'max-usd',
  'max-concurrency',
  'plan',
  'goal',
  'host',
  'port',
  'id',
  'scenario',
]);

function readPackageVersion(): string {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    let dir = path.resolve(currentDir);
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = path.join(dir, 'package.json');
      if (existsSync(candidate)) {
        const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'));
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'name' in parsed &&
          'version' in parsed &&
          (parsed as { name: unknown }).name === 'agentboss' &&
          typeof (parsed as { version: unknown }).version === 'string'
        ) {
          return (parsed as { version: string }).version;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  } catch {
    // Fallback to default version string if package.json cannot be inspected.
  }
  return '0.1.0';
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (token === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        const rest = argv[j];
        if (rest !== undefined) {
          positionals.push(rest);
        }
      }
      break;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const name = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        flags.set(name, value);
      } else {
        const name = token.slice(2);
        if (VALUE_FLAGS.has(name)) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw new Error(`Flag "--${name}" requires a value`);
          }
          flags.set(name, next);
          i += 1;
        } else {
          flags.set(name, true);
        }
      }
      continue;
    }

    if (token.startsWith('-') && token.length === 2) {
      const shortName = token.slice(1);
      if (VALUE_FLAGS.has(shortName)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new Error(`Flag "-${shortName}" requires a value`);
        }
        flags.set(shortName, next);
        i += 1;
      } else {
        flags.set(shortName, true);
      }
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function getStringFlag(flags: ReadonlyMap<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags.get(name);
    if (typeof val === 'string') {
      return val;
    }
  }
  return undefined;
}

function getBoolFlag(flags: ReadonlyMap<string, string | boolean>, ...names: string[]): boolean {
  for (const name of names) {
    const val = flags.get(name);
    if (val === true) {
      return true;
    }
    if (typeof val === 'string' && (val === 'true' || val === '1')) {
      return true;
    }
  }
  return false;
}

function parsePositiveNumberFlag(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Flag "${flagName}" must be a positive number, received "${raw}"`);
  }
  return num;
}

function parseNonNegativeIntFlag(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num) || String(num) !== raw.trim() || num < 0) {
    throw new Error(`Flag "${flagName}" must be a non-negative integer, received "${raw}"`);
  }
  return num;
}

function resolveColorEnabled(
  flags: ReadonlyMap<string, string | boolean>,
  stdout: DashboardWriteStream,
  explicit?: boolean,
): boolean {
  if (getBoolFlag(flags, 'no-color')) {
    return false;
  }
  if (explicit !== undefined) {
    return explicit;
  }
  if (process.env['NO_COLOR'] !== undefined && process.env['NO_COLOR'] !== '') {
    return false;
  }
  return stdout.isTTY === true;
}

export function formatCliHelp(): string {
  const version = readPackageVersion();
  return [
    `AgentBoss v${version} — 0-Token Deterministic Meta-Agent Orchestrator`,
    '',
    'Usage:',
    '  agentboss <command> [options]',
    '',
    'Commands:',
    '  demo      Run an offline, zero-key end-to-end multi-domain workflow demo',
    '  init      Generate a starter agentboss.config.yaml in the project directory',
    '  packs     Discover and list installed Skill Packs (builtin + project + config)',
    '  run       Execute a DAG plan (--plan <file>) or plan & run a goal ("<goal>")',
    '  status    Inspect persisted runs or details for a specific runId',
    '  serve     Start the local read-only HTTP + SSE observability server',
    '',
    'Global Options:',
    '  -p, --project <dir>    Target project directory (default: current directory)',
    '  -c, --config <path>    Path to agentboss.config.yaml',
    '  --json                 Emit machine-readable JSON output',
    '  --no-color             Disable ANSI color codes in terminal output',
    '  -h, --help             Show this help message',
    '  -v, --version          Show version number',
    '',
    'Examples:',
    '  agentboss demo',
    '  agentboss init',
    '  agentboss packs',
    '  agentboss run --plan ./plan.json --engine mock',
    '  agentboss status --latest',
    '  agentboss serve --port 4318',
    '',
  ].join('\n');
}

function createDemoConfig(baseConfig: AgentBossConfig, maxTotalUsd?: number): AgentBossConfig {
  return mergeConfig(baseConfig, {
    defaults: {
      engine: 'mock',
      maxConcurrency: 2,
      maxRetries: 2,
      blindQaEnabled: true,
      arbitratorEnabled: false,
    },
    budget: {
      maxTotalUsd: maxTotalUsd ?? 2.0,
      defaultTaskBudget: {
        maxTokens: 16_000,
        maxUsd: 0.5,
        timeoutSec: 60,
        idleTimeoutSec: 30,
        maxRepeatedErrors: 3,
      },
    },
    routing: {
      autoEscalateOnRetry: true,
      defaultWorkerTier: 'tier-1',
      plannerTier: 'tier-2',
      arbitratorTier: 'tier-2',
      blindQaTier: 'tier-1',
    },
    models: {
      'tier-1': {
        provider: 'mock',
        model: 'mock-tier1-fast',
        inputPricePer1MTokens: 0.15,
        outputPricePer1MTokens: 0.6,
        minReserveUsd: 0.001,
      },
      'tier-2': {
        provider: 'mock',
        model: 'mock-tier2-pro',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        minReserveUsd: 0.005,
      },
    },
  });
}

function buildDemoPlan(runId: string, scenario: DemoScenario): DagPlanInput {
  const baseArtifactDir = `.agentboss/runs/${runId}/artifacts`;

  if (scenario === 'software') {
    return {
      goal: 'Implement and verify a clean TypeScript parser utility with zero placeholders',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'patch-module',
          title: 'Implement Parser Utility',
          goal: 'Write a strict parser utility with edge-case guards and zero incomplete stubs',
          skillPack: 'software-engineering',
          engine: 'mock',
          isolation: 'task-sandbox',
          blindQaEnabled: true,
          writeScope: [`${baseArtifactDir}/patch-module/**`],
          expectedOutputs: [
            {
              path: `${baseArtifactDir}/patch-module/parser.ts`,
              format: 'code',
              description: 'Typed parser module',
            },
          ],
          acceptanceCriteria: [
            'Exports parseKeyValueLine with strict input validation',
            'Zero incomplete stubs or silent empty catch blocks',
          ],
          scriptChecks: [
            {
              type: 'regex_match',
              path: `${baseArtifactDir}/patch-module/parser.ts`,
              pattern: 'export function parseKeyValueLine',
            },
          ],
        },
      ],
    };
  }

  if (scenario === 'research') {
    return {
      goal: 'Synthesize an evidence-backed architecture comparison brief',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'research-brief',
          title: 'Architecture Research Brief',
          goal: 'Compile structured findings with explicit scope boundaries and quantitative benchmarks',
          skillPack: 'deep-research',
          engine: 'mock',
          isolation: 'task-sandbox',
          blindQaEnabled: true,
          writeScope: [`${baseArtifactDir}/research-brief/**`],
          expectedOutputs: [
            {
              path: `${baseArtifactDir}/research-brief/brief.md`,
              format: 'markdown',
              description: 'Structured architecture research brief',
            },
          ],
          acceptanceCriteria: [
            'Includes Executive Summary, Benchmarks, and Scope Limitations sections',
            'Zero fabricated claims or unsupported extrapolations',
          ],
          scriptChecks: [
            {
              type: 'regex_match',
              path: `${baseArtifactDir}/research-brief/brief.md`,
              pattern: '## Executive Summary',
            },
          ],
        },
      ],
    };
  }

  if (scenario === 'data') {
    return {
      goal: 'Clean dirty quarterly revenue metrics and reconcile summary totals',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'clean-metrics',
          title: 'Clean Quarterly Metrics',
          goal: 'Normalize dirty CSV records and output reconciled JSON aggregates',
          skillPack: 'tabular-data-cleaning',
          engine: 'mock',
          isolation: 'task-sandbox',
          blindQaEnabled: true,
          writeScope: [`${baseArtifactDir}/clean-metrics/**`],
          expectedOutputs: [
            {
              path: `${baseArtifactDir}/clean-metrics/cleaned_metrics.csv`,
              format: 'csv',
              description: 'Cleaned quarterly metrics table',
            },
            {
              path: `${baseArtifactDir}/clean-metrics/summary.json`,
              format: 'json',
              description: 'Reconciled aggregate totals',
            },
          ],
          acceptanceCriteria: [
            'CSV contains normalized quarter, channel, revenue_usd, and retention_pct columns',
            'JSON totals reconcile exactly with cleaned CSV rows',
          ],
          scriptChecks: [
            {
              type: 'csv_schema',
              path: `${baseArtifactDir}/clean-metrics/cleaned_metrics.csv`,
              requiredColumns: ['quarter', 'channel', 'revenue_usd', 'retention_pct'],
              minRows: 3,
              allowEmptyCells: false,
            },
            {
              type: 'json_valid',
              path: `${baseArtifactDir}/clean-metrics/summary.json`,
              requiredKeys: ['totalRevenueUsd', 'cleanRowCount', 'droppedRowCount'],
            },
          ],
        },
      ],
    };
  }

  if (scenario === 'content') {
    return {
      goal: 'Draft and blind-audit a high-retention launch video script',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'viral-script',
          title: 'Launch Video Storyboard',
          goal: 'Write a 60-second launch video storyboard with a concrete 3-second hook and zero AI fluff',
          skillPack: 'viral-content-pipeline',
          engine: 'mock',
          isolation: 'task-sandbox',
          blindQaEnabled: true,
          writeScope: [`${baseArtifactDir}/viral-script/**`],
          expectedOutputs: [
            {
              path: `${baseArtifactDir}/viral-script/script.md`,
              format: 'markdown',
              description: 'Timed 60-second video storyboard script',
            },
          ],
          acceptanceCriteria: [
            'Opens with a concrete [00:00-00:03] tension hook',
            'Includes timed storyboard beats and concrete CTA with zero AI-fluff clichés',
          ],
          scriptChecks: [
            {
              type: 'regex_match',
              path: `${baseArtifactDir}/viral-script/script.md`,
              pattern: '\\[00:00-00:03\\]',
            },
          ],
        },
      ],
    };
  }

  // Default 'all': 3-task cross-domain DAG showcasing parallel disjoint execution +
  // Gate 1 deterministic checks + Gate 2 Blind QA rejection & automatic Tier-1 -> Tier-2 escalation!
  return {
    goal: 'Cross-domain launch package: clean metrics + research brief (parallel) -> blind-audited video script',
    maxConcurrency: 2,
    tasks: [
      {
        id: 'clean-metrics',
        title: 'Clean Launch Metrics',
        goal: 'Clean raw benchmark CSV data and output reconciled JSON summary',
        skillPack: 'tabular-data-cleaning',
        engine: 'mock',
        isolation: 'task-sandbox',
        blindQaEnabled: true,
        writeScope: [`${baseArtifactDir}/clean-metrics/**`],
        expectedOutputs: [
          {
            path: `${baseArtifactDir}/clean-metrics/cleaned_metrics.csv`,
            format: 'csv',
            description: 'Cleaned benchmark metrics CSV',
          },
          {
            path: `${baseArtifactDir}/clean-metrics/summary.json`,
            format: 'json',
            description: 'Reconciled metrics JSON',
          },
        ],
        acceptanceCriteria: [
          'Normalized CSV with zero blank cells and 3 valid benchmark rows',
          'JSON summary reconciles row counts and token savings exactly',
        ],
        scriptChecks: [
          {
            type: 'csv_schema',
            path: `${baseArtifactDir}/clean-metrics/cleaned_metrics.csv`,
            requiredColumns: ['workflow', 'legacy_tokens', 'agentboss_tokens', 'savings_pct'],
            minRows: 3,
            allowEmptyCells: false,
          },
          {
            type: 'json_valid',
            path: `${baseArtifactDir}/clean-metrics/summary.json`,
            requiredKeys: ['cleanRowCount', 'avgSavingsPct', 'orchestratorControlTokens'],
          },
        ],
      },
      {
        id: 'research-brief',
        title: 'Competitive Research Brief',
        goal: 'Synthesize multi-agent orchestration bottlenecks with explicit scope boundaries',
        skillPack: 'deep-research',
        engine: 'mock',
        isolation: 'task-sandbox',
        blindQaEnabled: true,
        writeScope: [`${baseArtifactDir}/research-brief/**`],
        expectedOutputs: [
          {
            path: `${baseArtifactDir}/research-brief/brief.md`,
            format: 'markdown',
            description: 'Verified orchestration brief',
          },
        ],
        acceptanceCriteria: [
          'Covers token bloat, false DONE claims, interactive CLI hangs, and parallel write conflicts',
          'Explicitly states benchmark scope and limitations',
        ],
        scriptChecks: [
          {
            type: 'min_bytes',
            path: `${baseArtifactDir}/research-brief/brief.md`,
            minBytes: 180,
          },
          {
            type: 'regex_match',
            path: `${baseArtifactDir}/research-brief/brief.md`,
            pattern: '## Executive Summary',
          },
        ],
      },
      {
        id: 'viral-script',
        title: 'Launch Video Storyboard',
        goal: 'Combine cleaned metrics and research brief into a crisp 60-second launch video script',
        skillPack: 'viral-content-pipeline',
        engine: 'mock',
        dependsOn: ['clean-metrics', 'research-brief'],
        isolation: 'task-sandbox',
        blindQaEnabled: true,
        writeScope: [`${baseArtifactDir}/viral-script/**`],
        expectedOutputs: [
          {
            path: `${baseArtifactDir}/viral-script/launch_script.md`,
            format: 'markdown',
            description: 'Timed 60-second video launch script',
          },
        ],
        acceptanceCriteria: [
          'Concrete [00:00-00:03] tension hook citing real benchmark numbers',
          'Zero AI-fluff clichés; includes timed scenes and terminal demo CTA',
        ],
        scriptChecks: [
          {
            type: 'regex_match',
            path: `${baseArtifactDir}/viral-script/launch_script.md`,
            pattern: '\\[00:00-00:03\\]',
          },
          {
            type: 'regex_match',
            path: `${baseArtifactDir}/viral-script/launch_script.md`,
            pattern: '## Call to Action',
          },
        ],
      },
    ],
  };
}

function buildDemoTaskFiles(
  taskId: string,
  attempt: number,
  expectedPaths: readonly string[],
): Record<string, string> {
  const files: Record<string, string> = {};
  for (const relPath of expectedPaths) {
    if (relPath.endsWith('.csv')) {
      const csv = relPath.includes('cleaned_metrics') && taskId === 'clean-metrics' && relPath.includes('metrics')
        ? [
            'workflow,legacy_tokens,agentboss_tokens,savings_pct',
            'software-engineering,84000,11200,86.7',
            'deep-research,62000,9800,84.2',
            'tabular-data-cleaning,48000,7200,85.0',
            '',
          ].join('\n')
        : [
            'quarter,channel,revenue_usd,retention_pct',
            '2026-Q1,organic,128400,91.2',
            '2026-Q2,partner,154900,93.0',
            '2026-Q3,enterprise,219500,95.4',
            '',
          ].join('\n');
      files[relPath] = csv;
      continue;
    }

    if (relPath.endsWith('.json')) {
      const jsonObj =
        taskId === 'clean-metrics' && expectedPaths.some((p) => p.includes('cleaned_metrics.csv'))
          ? {
              cleanRowCount: 3,
              droppedRowCount: 2,
              totalRevenueUsd: 502800,
              avgSavingsPct: 85.3,
              orchestratorControlTokens: 0,
            }
          : { status: 'ok', attempt };
      files[relPath] = `${JSON.stringify(jsonObj, null, 2)}\n`;
      continue;
    }

    if (relPath.endsWith('.ts')) {
      const code =
        attempt === 1
          ? [
              '// Draft attempt with unparsed empty value to demonstrate Blind QA rejection',
              'export function parseKeyValueLine(line: string): { key: string; value: string } {',
              '  return { key: line, value: "" };',
              '}',
              '',
            ].join('\n')
          : [
              'export function parseKeyValueLine(line: string): { key: string; value: string } {',
              '  const trimmed = line.trim();',
              '  const sep = trimmed.indexOf("=");',
              '  if (sep <= 0) {',
              '    throw new Error(`Invalid key=value line: "${line}"`);',
              '  }',
              '  return {',
              '    key: trimmed.slice(0, sep).trim(),',
              '    value: trimmed.slice(sep + 1).trim(),',
              '  };',
              '}',
              '',
            ].join('\n');
      files[relPath] = code;
      continue;
    }

    if (taskId === 'viral-script') {
      const script =
        attempt === 1
          ? [
              '# AgentBoss Launch Script (Draft 1)',
              '',
              '[00:00-00:03] In this fast-paced digital era, as everyone knows, AI agents are transforming workflows.',
              '[00:03-00:45] Seamless synergy makes everything better and faster in conclusion.',
              '',
              '## Call to Action',
              'Try it today.',
              '',
            ].join('\n')
          : [
              '# AgentBoss 60-Second Launch Storyboard',
              '',
              '## Storyboard Beats',
              '- [00:00-00:03] Hook (Screen recording): "$18 burned in 4 minutes by a stuck agent loop." Hard cut to AgentBoss watchdog killing the prompt hang in 12ms.',
              '- [00:03-00:18] Problem Breakdown: Context snowballing, workers falsely declaring DONE, and parallel file edit collisions.',
              '- [00:18-00:42] Live Architecture Proof: 0-Token TypeScript FSM dispatches <500-token TaskPackets across 3 Skill Packs, slicing token cost by 85.3% (84k -> 11.2k).',
              '- [00:42-00:54] Blind QA Gate: Tier-1 fluff draft gets rejected cleanly; Tier-2 escalation rewrites only the failed slice without touching completed tasks.',
              '',
              '## Call to Action',
              '- [00:54-01:00] Run `npx agentboss demo` right now to watch 0-Token orchestration live in your terminal.',
              '',
            ].join('\n');
      files[relPath] = script;
      continue;
    }

    // Default markdown brief (research-brief etc.)
    const markdown = [
      '# Multi-Agent Orchestration Reliability Brief',
      '',
      '## Executive Summary',
      'Pure-code deterministic state machines eliminate control-loop token burn (0 orchestrator LLM tokens) while preventing silent agent hangs, unverified DONE claims, and concurrent file corruption.',
      '',
      '## Key Failure Modes Addressed',
      '1. **Token Snowballing**: Replaced full chat-history forwarding with <500-token sliced TaskPackets and disk-backed file pointers.',
      '2. **Self-Reported Completion**: Workers can only emit SUBMITTED/BLOCKED/FAILED; Gate 1 deterministic checks and Gate 2 Blind QA control DONE transitions.',
      '3. **CLI Hang & Loop Storms**: Non-interactive stdin closure, interactive prompt hunting, process-tree termination, and SHA-256 error-fingerprint LoopBreaker.',
      '4. **Parallel Write Collisions**: Static + runtime WriteScope locks and isolated Git worktrees.',
      '',
      '## Benchmarks & Scope Limitations',
      'Synthetic workflow benchmarks measure control-loop overhead and packet slicing efficiency; live latency varies by upstream model provider.',
      '',
    ].join('\n');
    files[relPath] = markdown;
  }
  return files;
}

function createDemoBlindQaLlm(): UnifiedLlmClient {
  return new UnifiedLlmClient({
    mockResponder: async (request: LlmChatRequest): Promise<LlmChatResponse> => {
      const userPrompt = request.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n');

      const artifactMarker = '## Delivered Artifact Slices';
      const markerIdx = userPrompt.indexOf(artifactMarker);
      const artifactSection =
        markerIdx >= 0 ? userPrompt.slice(markerIdx + artifactMarker.length) : userPrompt;

      const hasQualityDefect =
        artifactSection.includes('fast-paced digital era') ||
        artifactSection.includes('seamless synergy') ||
        artifactSection.includes('return { key: line, value: "" }');

      const verdict = hasQualityDefect
        ? {
            verdict: 'REJECT',
            score: 44,
            defects: [
              'Deliverable contains generic AI-fluff cliches or incomplete stubbed return value',
              'Opening hook lacks concrete benchmark tension and actionable terminal CTA',
            ],
            summary: 'Rejected by Blind QA: remove AI fluff/incomplete stub and include concrete benchmark data.',
          }
        : {
            verdict: 'PASS',
            score: 96,
            defects: [],
            summary: 'Blind QA verified: concrete deliverables satisfy all acceptance criteria with zero fluff.',
          };

      return {
        provider: 'mock',
        model: request.profile.model,
        content: JSON.stringify(verdict),
        toolCalls: [],
        stopReason: 'stop',
        usage: {
          inputTokens: 160,
          outputTokens: 64,
          totalTokens: 224,
          costUsd: 0.0012,
          reported: true,
        },
        durationMs: 4,
      };
    },
  });
}

function formatSinglePackDetail(registry: SkillPackRegistry, packId: string): string {
  const entry = registry.getEntry(packId);
  if (entry === undefined) {
    throw new Error(`Skill Pack "${packId}" not found. Available: ${registry.listIds().join(', ')}`);
  }
  const spec = entry.spec;
  return [
    `Skill Pack: ${spec.name} (${spec.id})`,
    `Version   : ${spec.version}  |  Source: ${entry.sourceTier} (${entry.sourceDir})`,
    `Defaults  : tier=${spec.defaultTier}, engine=${spec.defaultEngine}, isolation=${spec.isolation}, maxRetries=${String(spec.maxRetries)}, blindQa=${spec.blindQaEnabled ? 'ON' : 'OFF'}`,
    `Tools     : ${spec.allowedTools.length > 0 ? spec.allowedTools.join(', ') : '(none)'}`,
    `Summary   : ${spec.description}`,
    '',
    'Blind QA Checklist:',
    ...spec.blindQaChecklist.map((item, idx) => `  ${String(idx + 1)}. ${item}`),
    '',
    'SKILL.md Instructions:',
    spec.instructions,
  ].join('\n');
}

function formatRunDetailText(snapshot: RunStateSnapshot, statePath: string): string {
  const tasks = Object.values(snapshot.tasks);
  const done = tasks.filter((t) => t.state === 'DONE').length;
  const lines: string[] = [
    `Run ID         : ${snapshot.runId}`,
    `Status         : ${snapshot.status}`,
    `Goal           : ${snapshot.goal}`,
    `Created / Upd  : ${snapshot.createdAt} / ${snapshot.updatedAt}`,
    `Tasks Done     : ${String(done)} / ${String(tasks.length)}`,
    `State File     : ${statePath}`,
  ];
  if (snapshot.budget !== undefined) {
    lines.push(
      `Budget         : $${snapshot.budget.spentUsd.toFixed(4)} / $${snapshot.budget.maxTotalUsd.toFixed(4)} (total ${String(snapshot.budget.totalTokens)} tokens, FSM ${String(snapshot.budget.orchestratorLlmTokens)} tokens)`,
    );
  }
  lines.push('', 'Tasks:');
  for (const task of tasks) {
    const artifacts =
      task.artifacts.length > 0 ? task.artifacts.map((a) => a.path).join(', ') : '(none)';
    lines.push(
      `  - ${task.taskId}: state=${task.state}, attempt=${String(task.attempt)}, tier=${task.tier ?? '-'}, artifacts=${artifacts}`,
    );
    if (task.lastRejection !== undefined) {
      lines.push(`      lastRejection: ${task.lastRejection}`);
    }
  }
  return lines.join('\n');
}

async function handleInitCommand(
  flags: ReadonlyMap<string, string | boolean>,
  projectRoot: string,
  stdout: DashboardWriteStream,
): Promise<number> {
  const force = getBoolFlag(flags, 'force', 'overwrite');
  const jsonMode = getBoolFlag(flags, 'json');
  const rawEngine = getStringFlag(flags, 'engine');
  const engine: WorkerEngine | undefined =
    rawEngine !== undefined ? WorkerEngineSchema.parse(rawEngine) : undefined;
  const customPath = getStringFlag(flags, 'path');
  const targetPath =
    customPath !== undefined
      ? path.resolve(projectRoot, customPath)
      : path.join(projectRoot, DEFAULT_CONFIG_FILENAME);

  const writtenPath = writeConfigTemplate(targetPath, {
    overwrite: force,
    ...(engine !== undefined ? { overrides: { defaults: { engine } } } : {}),
  });

  if (jsonMode) {
    stdout.write(`${JSON.stringify({ ok: true, configPath: writtenPath, overwritten: force }, null, 2)}\n`);
  } else {
    stdout.write(`Initialized AgentBoss configuration at: ${writtenPath}\n`);
    stdout.write('Next step: run `agentboss demo` for a zero-key walkthrough or `agentboss packs` to inspect Skill Packs.\n');
  }
  return 0;
}

async function handlePacksCommand(
  flags: ReadonlyMap<string, string | boolean>,
  projectRoot: string,
  config: AgentBossConfig,
  color: boolean,
  stdout: DashboardWriteStream,
): Promise<number> {
  const jsonMode = getBoolFlag(flags, 'json');
  const singleId = getStringFlag(flags, 'id');
  const registry = createSkillPackRegistry({
    projectRoot,
    config,
    stateDir: config.runtime.stateDir,
  });

  if (singleId !== undefined) {
    const entry = registry.getEntry(singleId);
    if (entry === undefined) {
      throw new Error(`Skill Pack "${singleId}" not found. Available: ${registry.listIds().join(', ')}`);
    }
    if (jsonMode) {
      stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
    } else {
      stdout.write(`${formatSinglePackDetail(registry, singleId)}\n`);
    }
    return 0;
  }

  const entries = registry.listEntries();
  if (jsonMode) {
    stdout.write(
      `${JSON.stringify(
        {
          count: entries.length,
          report: registry.getDiscoveryReport(),
          packs: entries.map((e) => ({
            id: e.spec.id,
            name: e.spec.name,
            version: e.spec.version,
            sourceTier: e.sourceTier,
            defaultTier: e.spec.defaultTier,
            defaultEngine: e.spec.defaultEngine,
            isolation: e.spec.isolation,
            allowedTools: [...e.spec.allowedTools],
            blindQaEnabled: e.spec.blindQaEnabled,
            maxRetries: e.spec.maxRetries,
          })),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(`${renderSkillPacksTable(entries, { color })}\n`);
  }
  return 0;
}

async function handleDemoCommand(
  flags: ReadonlyMap<string, string | boolean>,
  projectRoot: string,
  baseConfig: AgentBossConfig,
  color: boolean,
  stdout: DashboardWriteStream,
  abortSignal?: AbortSignal,
): Promise<number> {
  const jsonMode = getBoolFlag(flags, 'json');
  const scenarioRaw = getStringFlag(flags, 'scenario') ?? 'all';
  const scenario = DemoScenarioSchema.parse(scenarioRaw);
  const rawRunId = getStringFlag(flags, 'run-id');
  const runId = rawRunId !== undefined ? SafeRunIdSchema.parse(rawRunId) : generateRunId('demo');
  const maxTotalUsd = parsePositiveNumberFlag(getStringFlag(flags, 'max-usd'), '--max-usd');

  const demoConfig = createDemoConfig(baseConfig, maxTotalUsd);
  const registry = createSkillPackRegistry({
    projectRoot,
    config: demoConfig,
    stateDir: demoConfig.runtime.stateDir,
  });

  const plan = buildDemoPlan(runId, scenario);
  const mockWorker = new MockWorkerAdapter({
    workerId: 'demo-mock-worker',
    handler: async (ctx): Promise<MockWorkerOutcome> => {
      const outputPaths = ctx.packet.expectedOutputs.map((o) => o.path);
      const files = buildDemoTaskFiles(ctx.packet.taskId, ctx.packet.attempt, outputPaths);
      const isTier2 = ctx.packet.tier === 'tier-2';
      return {
        status: 'SUBMITTED',
        summary: `Produced ${String(outputPaths.length)} deliverable(s) on attempt ${String(ctx.packet.attempt)} (${ctx.packet.tier}).`,
        files,
        metrics: {
          inputTokens: isTier2 ? 260 : 180,
          outputTokens: isTier2 ? 190 : 120,
          costUsd: isTier2 ? 0.0036 : 0.0008,
          toolCalls: outputPaths.length,
        },
      };
    },
  });

  const blindQaLlm = createDemoBlindQaLlm();
  const router = new ModelRouter(demoConfig);
  const orchestrator = new DeterministicOrchestrator({
    projectRoot,
    config: demoConfig,
    router,
    adapters: [mockWorker],
    skillPacks: (id) => registry.get(id),
    scriptGate: new ScriptGateVerifier(),
    blindQa: new BlindQaVerifier({ llmClient: blindQaLlm, router }),
  });

  const dashboard = jsonMode
    ? undefined
    : new TerminalDashboard({
        stream: stdout,
        color,
        title: `AgentBoss Demo (${scenario})`,
      });
  const detach = dashboard?.attach(orchestrator);

  try {
    const result: OrchestratorRunResult = await orchestrator.runPlan(plan, {
      runId,
      ...(maxTotalUsd !== undefined ? { maxTotalUsd } : {}),
      ...(abortSignal !== undefined ? { abortSignal } : {}),
    });

    if (jsonMode) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(`${renderRunSummary(result, { color })}\n`);
    }
    return result.status === 'COMPLETED' ? 0 : 1;
  } finally {
    detach?.();
    dashboard?.stop();
  }
}

function loadPlanFile(planFilePath: string): DagPlanInput {
  if (!existsSync(planFilePath)) {
    throw new Error(`Plan file not found: ${planFilePath}`);
  }
  const rawContent = readFileSync(planFilePath, 'utf8');
  const ext = path.extname(planFilePath).toLowerCase();
  const parsed: unknown =
    ext === '.yaml' || ext === '.yml' ? parseYaml(rawContent) : JSON.parse(rawContent);
  return DagPlanSchema.parse(parsed);
}

async function handleRunCommand(
  positionals: readonly string[],
  flags: ReadonlyMap<string, string | boolean>,
  projectRoot: string,
  baseConfig: AgentBossConfig,
  env: Readonly<Record<string, string | undefined>>,
  color: boolean,
  stdout: DashboardWriteStream,
  abortSignal?: AbortSignal,
): Promise<number> {
  const jsonMode = getBoolFlag(flags, 'json');
  const planFileArg = getStringFlag(flags, 'plan');
  const goalArg = getStringFlag(flags, 'goal') ?? positionals.join(' ').trim();
  const rawEngine = getStringFlag(flags, 'engine');
  const cliPreset = getStringFlag(flags, 'cli-preset');
  const rawRunId = getStringFlag(flags, 'run-id');
  const runId = rawRunId !== undefined ? SafeRunIdSchema.parse(rawRunId) : generateRunId('run');
  const resume = getBoolFlag(flags, 'resume');
  const noBlindQa = getBoolFlag(flags, 'no-blind-qa');
  const maxTotalUsd = parsePositiveNumberFlag(getStringFlag(flags, 'max-usd'), '--max-usd');
  const maxConcurrency = parseNonNegativeIntFlag(
    getStringFlag(flags, 'max-concurrency'),
    '--max-concurrency',
  );

  if (planFileArg === undefined && goalArg.length === 0) {
    throw new Error('Provide either `--plan <file.json|yaml>` or a goal string: `agentboss run "<goal>"`');
  }

  const engineOverride: WorkerEngine | undefined =
    rawEngine !== undefined ? WorkerEngineSchema.parse(rawEngine) : undefined;

  let config = mergeConfig(baseConfig, {
    defaults: {
      ...(engineOverride !== undefined ? { engine: engineOverride } : {}),
      ...(cliPreset !== undefined ? { cliPreset } : {}),
      ...(maxConcurrency !== undefined && maxConcurrency >= 1 ? { maxConcurrency } : {}),
      ...(noBlindQa ? { blindQaEnabled: false } : {}),
    },
    ...(maxTotalUsd !== undefined ? { budget: { maxTotalUsd } } : {}),
  });

  if (config.defaults.engine === 'mock') {
    config = createDemoConfig(config, maxTotalUsd ?? config.budget.maxTotalUsd);
    if (noBlindQa) {
      config = mergeConfig(config, { defaults: { blindQaEnabled: false } });
    }
  }

  const registry = createSkillPackRegistry({
    projectRoot,
    config,
    stateDir: config.runtime.stateDir,
  });
  const router = new ModelRouter(config);

  const hasApiKeys =
    resolveModelApiKey(config.models['tier-1'], env).apiKey !== undefined ||
    resolveModelApiKey(config.models['tier-2'], env).apiKey !== undefined;
  const activePreset = config.defaults.cliPreset;
  const cliBridgeCommand =
    activePreset === 'agy'
      ? (config.cli.presets['agy']?.command ?? 'agy')
      : (config.cli.presets['claude']?.command ?? 'claude');
  const llmClient: LlmClient =
    config.defaults.engine === 'mock'
      ? createDemoBlindQaLlm()
      : config.defaults.engine === 'cli' &&
          !hasApiKeys &&
          (activePreset === 'claude' || activePreset === 'agy')
        ? new CliLlmClient({
            backend: activePreset,
            command: cliBridgeCommand,
            cwd: projectRoot,
            env,
            defaultModel: activePreset === 'agy' ? 'gemini-4-neon-high' : 'sonnet',
          })
        : new UnifiedLlmClient({ env });

  const adapters: WorkerAdapter[] = [
    new ApiWorkerAdapter({ llmClient, modelRouter: router }),
    new CliWorkerAdapter({
      defaultPreset: config.defaults.cliPreset,
      presets: config.cli.presets,
      env,
    }),
    new MockWorkerAdapter({
      workerId: 'cli-mock-worker',
    }),
  ];

  const sharedLedger = BudgetLedger.fromConfig(
    runId,
    config,
    maxTotalUsd ?? config.budget.maxTotalUsd,
  );

  let plan: DagPlanInput;
  if (planFileArg !== undefined) {
    const loaded = loadPlanFile(path.resolve(projectRoot, planFileArg));
    // Pre-validate DAG topology (cycles, missing dependencies, etc.) before starting run.
    validateDagPlan(loaded, { allowedSkillPacks: registry.listIds() });
    plan = loaded;
  } else {
    const planner = new TaskPlanner({ llmClient, router });
    const planResult = await planner.plan({
      input: {
        goal: goalArg,
        runId,
        availableSkillPacks: registry.toPlannerHints(),
        ...(maxTotalUsd !== undefined ? { maxTotalUsd } : {}),
        ...(maxConcurrency !== undefined && maxConcurrency >= 1 ? { maxConcurrency } : {}),
      },
      allowedSkillPacks: registry.listIds(),
      ledger: sharedLedger,
      ...(abortSignal !== undefined ? { abortSignal } : {}),
    });
    plan = planResult.plan;
  }

  // If user forced `--engine mock`, make sure task-level engine defaults do not override it.
  const effectivePlan: DagPlanInput =
    engineOverride !== undefined
      ? {
          ...plan,
          tasks: plan.tasks.map((task) => ({
            ...task,
            engine: engineOverride,
            ...(noBlindQa ? { blindQaEnabled: false } : {}),
          })),
        }
      : plan;

  const orchestrator = new DeterministicOrchestrator({
    projectRoot,
    config,
    router,
    adapters,
    skillPacks: (id) => registry.get(id),
    scriptGate: new ScriptGateVerifier(),
    llmClient,
  });

  const dashboard = jsonMode
    ? undefined
    : new TerminalDashboard({
        stream: stdout,
        color,
      });
  const detach = dashboard?.attach(orchestrator);

  try {
    const result = await orchestrator.runPlan(effectivePlan, {
      runId,
      resumeFromSnapshot: resume,
      ...(!resume ? { ledger: sharedLedger } : {}),
      ...(cliPreset !== undefined ? { cliPreset } : {}),
      ...(maxTotalUsd !== undefined ? { maxTotalUsd } : {}),
      ...(maxConcurrency !== undefined && maxConcurrency >= 1 ? { maxConcurrency } : {}),
      ...(abortSignal !== undefined ? { abortSignal } : {}),
    });

    if (jsonMode) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(`${renderRunSummary(result, { color })}\n`);
    }
    return result.status === 'COMPLETED' ? 0 : 1;
  } finally {
    detach?.();
    dashboard?.stop();
  }
}

async function handleStatusCommand(
  positionals: readonly string[],
  flags: ReadonlyMap<string, string | boolean>,
  projectRoot: string,
  config: AgentBossConfig,
  color: boolean,
  stdout: DashboardWriteStream,
): Promise<number> {
  const jsonMode = getBoolFlag(flags, 'json');
  const latestFlag = getBoolFlag(flags, 'latest');
  const requestedRunId = getStringFlag(flags, 'run-id') ?? positionals[0];
  const stateDir = config.runtime.stateDir;

  const runIds = RunBlackboard.listRuns(projectRoot, stateDir);
  const snapshots: Array<{ readonly snapshot: RunStateSnapshot; readonly statePath: string }> = [];

  for (const id of runIds) {
    try {
      const bb = RunBlackboard.open({ projectRoot, runId: id, stateDir });
      const snap = bb.loadState();
      if (snap !== undefined) {
        snapshots.push({ snapshot: snap, statePath: bb.statePath });
      }
    } catch {
      // Skip corrupt run snapshot directories when inspecting status.
    }
  }

  snapshots.sort((a, b) => b.snapshot.updatedAt.localeCompare(a.snapshot.updatedAt));

  if (requestedRunId !== undefined || latestFlag) {
    let target: { readonly snapshot: RunStateSnapshot; readonly statePath: string } | undefined;
    if (requestedRunId !== undefined) {
      const safeId = SafeRunIdSchema.parse(requestedRunId);
      target = snapshots.find((item) => item.snapshot.runId === safeId);
      if (target === undefined) {
        throw new Error(`Run "${safeId}" not found under ${path.join(projectRoot, stateDir, 'runs')}`);
      }
    } else {
      target = snapshots[0];
      if (target === undefined) {
        throw new Error('No persisted AgentBoss runs found in this workspace.');
      }
    }

    if (jsonMode) {
      stdout.write(`${JSON.stringify(target.snapshot, null, 2)}\n`);
    } else {
      stdout.write(`${formatRunDetailText(target.snapshot, target.statePath)}\n`);
    }
    return 0;
  }

  if (jsonMode) {
    stdout.write(
      `${JSON.stringify(
        {
          count: snapshots.length,
          runs: snapshots.map((item) => item.snapshot),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(`${renderStatusTable(snapshots.map((item) => item.snapshot), { color })}\n`);
  }
  return 0;
}

async function handleServeCommand(
  flags: ReadonlyMap<string, string | boolean>,
  projectRoot: string,
  config: AgentBossConfig,
  stdout: DashboardWriteStream,
  abortSignal?: AbortSignal,
): Promise<number> {
  const jsonMode = getBoolFlag(flags, 'json');
  const host = getStringFlag(flags, 'host') ?? config.runtime.serverHost;
  const portOverride = parseNonNegativeIntFlag(getStringFlag(flags, 'port'), '--port');
  const port = portOverride ?? config.runtime.serverPort;

  const server = new AgentBossHttpServer({
    projectRoot,
    config,
    host,
    port,
  });

  const address = await server.start();

  if (jsonMode) {
    stdout.write(
      `${JSON.stringify({
        ok: true,
        host: address.host,
        port: address.port,
        url: address.url,
        endpoints: ['/health', '/skill-packs', '/runs', '/runs/:runId', '/events'],
      })}\n`,
    );
  } else {
    stdout.write(`AgentBoss local observability server listening at ${address.url}\n`);
    stdout.write(`  GET ${address.url}/health\n`);
    stdout.write(`  GET ${address.url}/skill-packs\n`);
    stdout.write(`  GET ${address.url}/runs\n`);
    stdout.write(`  GET ${address.url}/runs/:runId\n`);
    stdout.write(`  GET ${address.url}/events  (Server-Sent Events)\n`);
    stdout.write('Press Ctrl+C to stop.\n');
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      abortSignal?.removeEventListener('abort', finish);
      resolve();
    };
    const onSignal = (): void => {
      finish();
    };

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    if (abortSignal !== undefined) {
      if (abortSignal.aborted) {
        finish();
      } else {
        abortSignal.addEventListener('abort', finish, { once: true });
      }
    }
  });

  await server.stop();
  return 0;
}

export async function runCli(
  argv: readonly string[],
  io: CliIoOptions = {},
): Promise<number> {
  const cwd = path.resolve(io.cwd ?? process.cwd());
  const stdout: DashboardWriteStream = io.stdout ?? process.stdout;
  const stderr: DashboardWriteStream = io.stderr ?? process.stderr;

  try {
    const { positionals, flags } = parseArgv(argv);

    if (getBoolFlag(flags, 'version', 'v') && positionals.length === 0) {
      stdout.write(`agentboss ${readPackageVersion()}\n`);
      return 0;
    }

    if (
      positionals.length === 0 ||
      getBoolFlag(flags, 'help', 'h') ||
      positionals[0] === 'help'
    ) {
      stdout.write(formatCliHelp());
      return 0;
    }

    const rawCommand = positionals[0] ?? '';
    const parsedCmd = CliCommandSchema.safeParse(rawCommand);
    if (!parsedCmd.success) {
      stderr.write(
        `Unknown command "${rawCommand}". Available commands: ${CLI_COMMANDS.join(', ')}\nRun \`agentboss --help\` for usage.\n`,
      );
      return 1;
    }

    const command = parsedCmd.data;
    const subPositionals = positionals.slice(1);
    const projectFlag = getStringFlag(flags, 'project', 'p');
    const projectRoot =
      projectFlag !== undefined ? path.resolve(cwd, projectFlag) : cwd;
    const configPath = getStringFlag(flags, 'config', 'c');
    const color = resolveColorEnabled(flags, stdout, io.color);

    if (command === 'init') {
      return await handleInitCommand(flags, projectRoot, stdout);
    }

    const loaded = loadConfig({
      projectRoot,
      ...(configPath !== undefined ? { configPath } : {}),
      ...(io.env !== undefined ? { env: io.env, loadDotEnv: false } : { loadDotEnv: true }),
    });
    const effectiveEnv = loaded.resolvedEnv;

    switch (command) {
      case 'packs':
        return await handlePacksCommand(flags, projectRoot, loaded.config, color, stdout);
      case 'demo':
        return await handleDemoCommand(
          flags,
          projectRoot,
          loaded.config,
          color,
          stdout,
          io.abortSignal,
        );
      case 'run':
        return await handleRunCommand(
          subPositionals,
          flags,
          projectRoot,
          loaded.config,
          effectiveEnv,
          color,
          stdout,
          io.abortSignal,
        );
      case 'status':
        return await handleStatusCommand(
          subPositionals,
          flags,
          projectRoot,
          loaded.config,
          color,
          stdout,
        );
      case 'serve':
        return await handleServeCommand(flags, projectRoot, loaded.config, stdout, io.abortSignal);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

function isDirectExecution(moduleUrl: string, entryArg: string | undefined): boolean {
  if (entryArg === undefined || entryArg.trim().length === 0) {
    return false;
  }
  try {
    const modulePath = realpathSync(fileURLToPath(moduleUrl));
    const resolvedEntry = realpathSync(path.resolve(entryArg));
    return modulePath === resolvedEntry;
  } catch {
    const modulePath = path.resolve(fileURLToPath(moduleUrl));
    const resolvedEntry = path.resolve(entryArg);
    return modulePath === resolvedEntry;
  }
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
