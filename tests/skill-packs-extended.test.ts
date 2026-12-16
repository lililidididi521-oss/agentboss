import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BlindQaVerifier,
  DeterministicOrchestrator,
  ExceptionArbitrator,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MockWorkerAdapter,
  ScriptGateVerifier,
  SkillPackRegistry,
  UnifiedLlmClient,
  createDefaultConfig,
  createSkillPackRegistry,
  mergeConfig,
  resolveBuiltinSkillPacksDir,
  type AgentBossConfig,
  type DagPlanInput,
  type LlmChatRequest,
  type LlmChatResponse,
  type MockWorkerOutcome,
  type OrchestratorEvent,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkillPackFiles(
  rootDir: string,
  folderName: string,
  packYaml: string,
  skillMd: string,
): string {
  const packDir = path.join(rootDir, folderName);
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, 'pack.yaml'), packYaml, 'utf8');
  writeFileSync(path.join(packDir, 'SKILL.md'), skillMd, 'utf8');
  return packDir;
}

function createTestConfig(overrides?: {
  readonly maxTotalUsd?: number;
  readonly maxRetries?: number;
  readonly blindQaEnabled?: boolean;
  readonly arbitratorEnabled?: boolean;
}): AgentBossConfig {
  const base = createDefaultConfig();
  return mergeConfig(base, {
    defaults: {
      engine: 'mock',
      maxConcurrency: 2,
      maxRetries: overrides?.maxRetries ?? 2,
      blindQaEnabled: overrides?.blindQaEnabled ?? true,
      arbitratorEnabled: overrides?.arbitratorEnabled ?? false,
    },
    budget: {
      maxTotalUsd: overrides?.maxTotalUsd ?? 2.0,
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

function makeMockLlmResponse(
  content: string,
  model = 'mock-tier1-fast',
  costUsd = 0.001,
): LlmChatResponse {
  return {
    provider: 'mock',
    model,
    content,
    toolCalls: [],
    stopReason: 'stop',
    usage: {
      inputTokens: 140,
      outputTokens: 70,
      totalTokens: 210,
      costUsd,
      reported: true,
    },
    durationMs: 4,
  };
}

describe('Milestone 17: Extended Domain Skill Packs (tabular-data-cleaning & viral-content-pipeline)', () => {
  describe('Zero-core-change built-in discovery & SPEC §10.2 contract', () => {
    it('discovers all 4 built-in domain skill packs and enforces SPEC §10.2 schemas for tabular-data-cleaning & viral-content-pipeline', () => {
      const tempProjectRoot = createTempDir('agentboss-m17-discovery-');
      try {
        const builtinDir = resolveBuiltinSkillPacksDir();
        assert.equal(existsSync(builtinDir), true);

        const registry = createSkillPackRegistry({ projectRoot: tempProjectRoot });
        assert.deepEqual(registry.listIds(), [
          'deep-research',
          'software-engineering',
          'tabular-data-cleaning',
          'viral-content-pipeline',
        ]);

        // Pack 3: tabular-data-cleaning
        const tabular = registry.require('tabular-data-cleaning');
        assert.equal(tabular.defaultTier, 'tier-1');
        assert.equal(tabular.defaultEngine, 'api');
        assert.equal(tabular.isolation, 'task-sandbox');
        assert.equal(tabular.blindQaEnabled, true);
        assert.ok(tabular.scriptChecks.length >= 2, 'tabular-data-cleaning must ship real Gate 1 scriptChecks');
        assert.deepEqual(
          [...tabular.allowedTools],
          ['read_file', 'write_file', 'list_dir', 'run_command'],
        );
        assert.ok(tabular.blindQaChecklist.length >= 4);
        assert.ok(tabular.instructions.length > 40);
        assert.ok(tabular.instructions.length <= MAX_SKILL_INSTRUCTIONS_CHARS);
        assert.equal(registry.getEntry('tabular-data-cleaning')?.sourceTier, 'builtin');

        // Pack 4: viral-content-pipeline
        const viral = registry.require('viral-content-pipeline');
        assert.equal(viral.defaultTier, 'tier-1');
        assert.equal(viral.defaultEngine, 'api');
        assert.equal(viral.isolation, 'task-sandbox');
        assert.equal(viral.blindQaEnabled, true);
        assert.ok(viral.scriptChecks.length >= 2, 'viral-content-pipeline must ship real Gate 1 scriptChecks');
        assert.deepEqual(
          [...viral.allowedTools],
          ['read_file', 'write_file', 'list_dir', 'web_search'],
        );
        assert.ok(viral.blindQaChecklist.length >= 4);
        assert.ok(viral.instructions.length > 40);
        assert.ok(viral.instructions.length <= MAX_SKILL_INSTRUCTIONS_CHARS);
        assert.equal(registry.getEntry('viral-content-pipeline')?.sourceTier, 'builtin');

        // Planner hints expose all 4 built-in packs automatically
        const plannerHintIds = registry.toPlannerHints().map((hint) => hint.id);
        assert.equal(plannerHintIds.includes('tabular-data-cleaning'), true);
        assert.equal(plannerHintIds.includes('viral-content-pipeline'), true);
      } finally {
        rmSync(tempProjectRoot, { recursive: true, force: true });
      }
    });

    it('supports project-level override and hot reload fallback for tabular-data-cleaning', () => {
      const projectRoot = createTempDir('agentboss-m17-override-');
      try {
        const registry = new SkillPackRegistry({ projectRoot });
        const builtinName = registry.require('tabular-data-cleaning').name;
        assert.equal(registry.getEntry('tabular-data-cleaning')?.sourceTier, 'builtin');

        const overrideDir = writeSkillPackFiles(
          path.join(projectRoot, '.agentboss', 'skill-packs'),
          'tabular-data-cleaning',
          [
            'id: tabular-data-cleaning',
            'name: Custom Finance Tabular Cleaner',
            'description: Project override for financial CSV reconciliation',
            'defaultTier: tier-2',
            'isolation: task-sandbox',
            'allowedTools: [read_file, write_file, list_dir, run_command]',
            'maxRetries: 3',
          ].join('\n'),
          'Enforce strict financial decimal rounding and reconciliation checks.',
        );

        registry.reload();
        assert.equal(registry.getEntry('tabular-data-cleaning')?.sourceTier, 'project');
        assert.equal(
          registry.require('tabular-data-cleaning').name,
          'Custom Finance Tabular Cleaner',
        );
        assert.equal(registry.require('tabular-data-cleaning').defaultTier, 'tier-2');

        rmSync(overrideDir, { recursive: true, force: true });
        registry.reload();
        assert.equal(registry.getEntry('tabular-data-cleaning')?.sourceTier, 'builtin');
        assert.equal(registry.require('tabular-data-cleaning').name, builtinName);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });
  });

  describe('Built-in tabular-data-cleaning pack E2E (Dirty CSV/JSON -> Gate 1 Schema & Script -> Blind QA)', () => {
    it('short-circuits Gate 2 on dirty CSV empty cells, rejects inconsistent metrics at Gate 2, escalates to tier-2, and passes downstream aggregation', async () => {
      const workspaceDir = createTempDir('agentboss-m17-tabular-e2e-');
      try {
        // Seed raw dirty dataset + deterministic validation helper script in workspace.
        mkdirSync(path.join(workspaceDir, 'data'), { recursive: true });
        mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });

        writeFileSync(
          path.join(workspaceDir, 'data', 'raw_orders.csv'),
          [
            'order_id,customer,region,amount_usd,order_date',
            'ORD-101,Alice,US,120.50,2026-01-05',
            'ORD-101,Alice,US,120.50,2026-01-05',
            'ORD-102,Bob,,85.00,2026-01-06',
            'ORD-103,Carol,EU,-40.00,2026-01-07',
            'ORD-104,Dave,APAC,210.25,2026/01/08',
            'ORD-105,Eve,EU,64.75,2026-01-09',
          ].join('\n'),
          'utf8',
        );

        // Deterministic verification script run by Gate 1 `command` check.
        writeFileSync(
          path.join(workspaceDir, 'scripts', 'verify_cleaned.mjs'),
          [
            "import { readFileSync } from 'node:fs';",
            "const csvLines = readFileSync('artifacts/clean/orders_clean.csv', 'utf8').trim().split(/\\r?\\n/);",
            "const report = JSON.parse(readFileSync('artifacts/clean/cleaning_report.json', 'utf8'));",
            'const rows = csvLines.slice(1).map((line) => line.split(","));',
            'const seen = new Set();',
            'let total = 0;',
            'for (const row of rows) {',
            '  if (row.length !== 5) { console.error("Invalid column count"); process.exit(1); }',
            '  const [id, , , amtStr, dateStr] = row;',
            '  if (seen.has(id)) { console.error("Duplicate order_id: " + id); process.exit(1); }',
            '  seen.add(id);',
            '  const amt = Number(amtStr);',
            '  if (!Number.isFinite(amt) || amt <= 0) { console.error("Invalid amount: " + amtStr); process.exit(1); }',
            '  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(dateStr)) { console.error("Non-ISO date: " + dateStr); process.exit(1); }',
            '  total += amt;',
            '}',
            'if (Math.abs(total - 395.5) > 0.001) { console.error("Unexpected total: " + total); process.exit(1); }',
            'if (typeof report.cleanRowCount !== "number") { console.error("Missing cleanRowCount"); process.exit(1); }',
          ].join('\n'),
          'utf8',
        );

        const config = createTestConfig({ maxRetries: 2, blindQaEnabled: true });
        const registry = new SkillPackRegistry({ projectRoot: workspaceDir, config });

        const observedTiers: Record<string, string[]> = {};
        const secretTabularLog = 'SECRET_TABULAR_WORKER_EXCUSE_DO_NOT_LEAK';

        const mockWorker = new MockWorkerAdapter({
          handler: async (ctx): Promise<MockWorkerOutcome> => {
            assert.equal(ctx.skillPack.id, 'tabular-data-cleaning');
            const history = observedTiers[ctx.packet.taskId] ?? [];
            history.push(ctx.packet.tier);
            observedTiers[ctx.packet.taskId] = history;

            if (ctx.packet.taskId === 'clean-orders') {
              if (ctx.packet.attempt === 1) {
                // Attempt 1 (tier-1): Leaves empty region cell -> Gate 1 csv_schema MUST reject & skip QA.
                return {
                  status: 'SUBMITTED',
                  files: {
                    'artifacts/clean/orders_clean.csv': [
                      'order_id,customer,region,amount_usd,order_date',
                      'ORD-101,Alice,US,120.50,2026-01-05',
                      'ORD-102,Bob,,85.00,2026-01-06',
                      'ORD-104,Dave,APAC,210.25,2026-01-08',
                    ].join('\n'),
                    'artifacts/clean/cleaning_report.json': JSON.stringify({
                      rawRowCount: 6,
                      cleanRowCount: 3,
                      droppedRows: 3,
                      totalAmountUsd: 415.75,
                      rulesApplied: ['deduplicate order_id'],
                    }),
                  },
                  summary: secretTabularLog,
                  logContent: secretTabularLog,
                  metrics: { inputTokens: 160, outputTokens: 90, costUsd: 0.002 },
                };
              }

              if (ctx.packet.attempt === 2) {
                // Attempt 2 (tier-2): Clean CSV passes Gate 1 csv_schema + json_valid + command check,
                // BUT cleaning_report.json misstates cleanRowCount (says 99 instead of 3) -> Gate 2 MUST reject.
                assert.equal(ctx.packet.tier, 'tier-2');
                assert.ok(ctx.packet.lastRejection?.includes('empty cell'));
                return {
                  status: 'SUBMITTED',
                  files: {
                    'artifacts/clean/orders_clean.csv': [
                      'order_id,customer,region,amount_usd,order_date',
                      'ORD-101,Alice,US,120.50,2026-01-05',
                      'ORD-104,Dave,APAC,210.25,2026-01-08',
                      'ORD-105,Eve,EU,64.75,2026-01-09',
                    ].join('\n'),
                    'artifacts/clean/cleaning_report.json': JSON.stringify(
                      {
                        rawRowCount: 6,
                        cleanRowCount: 99,
                        droppedRows: 3,
                        totalAmountUsd: 395.5,
                        rulesApplied: [
                          'Removed duplicate ORD-101',
                          'Dropped missing region ORD-102',
                          'Dropped negative amount ORD-103',
                          'Normalized ORD-104 date to ISO-8601',
                        ],
                      },
                      null,
                      2,
                    ),
                  },
                  summary: secretTabularLog,
                  logContent: secretTabularLog,
                  metrics: { inputTokens: 210, outputTokens: 110, costUsd: 0.004 },
                };
              }

              // Attempt 3 (tier-2): Consistent CSV + exact cleaning_report.json.
              assert.equal(ctx.packet.tier, 'tier-2');
              assert.ok(ctx.packet.lastRejection?.includes('cleanRowCount'));
              return {
                status: 'SUBMITTED',
                files: {
                  'artifacts/clean/orders_clean.csv': [
                    'order_id,customer,region,amount_usd,order_date',
                    'ORD-101,Alice,US,120.50,2026-01-05',
                    'ORD-104,Dave,APAC,210.25,2026-01-08',
                    'ORD-105,Eve,EU,64.75,2026-01-09',
                  ].join('\n'),
                  'artifacts/clean/cleaning_report.json': JSON.stringify(
                    {
                      rawRowCount: 6,
                      cleanRowCount: 3,
                      droppedRows: 3,
                      totalAmountUsd: 395.5,
                      rulesApplied: [
                        'Removed duplicate ORD-101',
                        'Dropped missing region ORD-102',
                        'Dropped negative amount ORD-103',
                        'Normalized ORD-104 date to ISO-8601',
                      ],
                    },
                    null,
                    2,
                  ),
                },
                summary: 'Cleaned orders CSV and reconciled exact cleaning report metrics.',
                metrics: { inputTokens: 200, outputTokens: 100, costUsd: 0.004 },
              };
            }

            // Downstream analysis task receives upstream cleaned artifact pointers.
            assert.equal(ctx.packet.taskId, 'summarize-orders');
            assert.ok(
              ctx.packet.inputs.some((ref) => ref.path === 'artifacts/clean/orders_clean.csv'),
              'Downstream analysis task must receive cleaned CSV pointer',
            );
            assert.ok(
              ctx.packet.inputs.some((ref) => ref.path === 'artifacts/clean/cleaning_report.json'),
              'Downstream analysis task must receive cleaning report pointer',
            );

            return {
              status: 'SUBMITTED',
              files: {
                'artifacts/summary/revenue_summary.json': JSON.stringify(
                  {
                    validOrders: 3,
                    totalRevenueUsd: 395.5,
                    averageOrderUsd: 131.83,
                    revenueByRegion: {
                      APAC: 210.25,
                      US: 120.5,
                      EU: 64.75,
                    },
                  },
                  null,
                  2,
                ),
              },
              summary: 'Generated reconciled revenue summary JSON from cleaned CSV.',
              metrics: { inputTokens: 150, outputTokens: 80, costUsd: 0.0015 },
            };
          },
        });

        let qaCalls = 0;
        const llmClient = new UnifiedLlmClient({
          mockResponder: (request: LlmChatRequest): LlmChatResponse => {
            qaCalls += 1;
            const prompt = request.messages.map((m) => m.content).join('\n');

            // Iron Curtain assertion: worker secret excuse/log must never leak to Blind QA.
            assert.equal(prompt.includes(secretTabularLog), false);
            // Verify tabular-data-cleaning checklist was injected.
            assert.ok(prompt.toLowerCase().includes('schema') || prompt.toLowerCase().includes('cleaning'));

            if (prompt.includes('"cleanRowCount": 99')) {
              return makeMockLlmResponse(
                JSON.stringify({
                  verdict: 'REJECT',
                  score: 42,
                  defects: [
                    'cleaning_report.json reports cleanRowCount=99, contradicting the 3 actual data rows in orders_clean.csv',
                  ],
                  summary: 'Rejected due to contradictory row count between CSV and cleaning report.',
                }),
              );
            }

            return makeMockLlmResponse(
              JSON.stringify({
                verdict: 'PASS',
                score: 97,
                defects: [],
                summary: 'Cleaned dataset, schema rules, and summary metrics are fully reconciled.',
              }),
            );
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: workspaceDir,
          config,
          adapters: [mockWorker],
          skillPacks: registry.asSkillPackSource(),
          scriptGate: new ScriptGateVerifier(),
          blindQa: new BlindQaVerifier({ llmClient }),
        });

        const plan: DagPlanInput = {
          goal: 'Clean raw_orders.csv, validate schema and totals, then produce revenue summary JSON',
          tasks: [
            {
              id: 'clean-orders',
              title: 'Clean dirty raw_orders.csv',
              goal: 'Deduplicate orders, drop empty/negative rows, normalize dates to ISO-8601, and output cleaning report',
              skillPack: 'tabular-data-cleaning',
              engine: 'mock',
              inputs: [
                {
                  path: 'data/raw_orders.csv',
                  summary: 'Raw orders CSV with duplicates, missing region, negative amount, slash date',
                  readOnly: true,
                },
              ],
              expectedOutputs: [
                { path: 'artifacts/clean/orders_clean.csv', format: 'csv' },
                { path: 'artifacts/clean/cleaning_report.json', format: 'json' },
              ],
              writeScope: ['artifacts/clean/**'],
              acceptanceCriteria: [
                'Zero empty cells and valid 5-column CSV schema',
                'Exact totals and row counts reconciled in cleaning_report.json',
              ],
              scriptChecks: [
                {
                  type: 'csv_schema',
                  path: 'artifacts/clean/orders_clean.csv',
                  requiredColumns: ['order_id', 'customer', 'region', 'amount_usd', 'order_date'],
                  minRows: 3,
                  allowEmptyCells: false,
                },
                {
                  type: 'json_valid',
                  path: 'artifacts/clean/cleaning_report.json',
                  requiredKeys: ['rawRowCount', 'cleanRowCount', 'droppedRows', 'totalAmountUsd'],
                },
                {
                  type: 'command',
                  command: process.execPath,
                  args: ['scripts/verify_cleaned.mjs'],
                  timeoutSec: 20,
                },
              ],
            },
            {
              id: 'summarize-orders',
              title: 'Aggregate cleaned order revenue metrics',
              goal: 'Compute validOrders, totalRevenueUsd, averageOrderUsd, and revenueByRegion from cleaned CSV',
              skillPack: 'tabular-data-cleaning',
              dependsOn: ['clean-orders'],
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/summary/revenue_summary.json', format: 'json' }],
              writeScope: ['artifacts/summary/**'],
              acceptanceCriteria: [
                'Summary JSON contains validOrders, totalRevenueUsd, revenueByRegion',
                'Metrics match cleaned CSV exactly',
              ],
              scriptChecks: [
                {
                  type: 'json_valid',
                  path: 'artifacts/summary/revenue_summary.json',
                  requiredKeys: ['validOrders', 'totalRevenueUsd', 'revenueByRegion'],
                },
              ],
            },
          ],
        };

        const result = await orchestrator.runPlan(plan);

        assert.equal(result.status, 'COMPLETED');
        assert.equal(result.budget.orchestratorLlmTokens, 0);
        assert.deepEqual(observedTiers['clean-orders'], ['tier-1', 'tier-2', 'tier-2']);
        assert.deepEqual(observedTiers['summarize-orders'], ['tier-1']);
        // clean-orders attempt 1 failed Gate 1 (QA skipped) -> QA ran on attempts 2 & 3 + summarize-orders attempt 1 = 3 calls.
        assert.equal(qaCalls, 3);

        const summaryRaw = readFileSync(
          path.join(workspaceDir, 'artifacts', 'summary', 'revenue_summary.json'),
          'utf8',
        );
        const summaryJson = JSON.parse(summaryRaw) as { totalRevenueUsd: number; validOrders: number };
        assert.equal(summaryJson.validOrders, 3);
        assert.equal(summaryJson.totalRevenueUsd, 395.5);
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe('Built-in viral-content-pipeline pack E2E (Outline -> Script Structure Gate 1 -> Anti-Fluff Blind QA)', () => {
    it('rejects missing storyboard markers at Gate 1 (0 QA tokens), rejects AI-fluff script at Gate 2, escalates to tier-2, and delivers crisp script', async () => {
      const workspaceDir = createTempDir('agentboss-m17-viral-e2e-');
      try {
        const config = createTestConfig({ maxRetries: 2, blindQaEnabled: true });
        const registry = new SkillPackRegistry({ projectRoot: workspaceDir, config });

        const observedTiers: Record<string, string[]> = {};
        const hiddenCreatorExcuse = 'HIDDEN_CREATOR_EXCUSE_DO_NOT_LEAK_TO_QA';

        const mockWorker = new MockWorkerAdapter({
          handler: async (ctx): Promise<MockWorkerOutcome> => {
            assert.equal(ctx.skillPack.id, 'viral-content-pipeline');
            const tiers = observedTiers[ctx.packet.taskId] ?? [];
            tiers.push(ctx.packet.tier);
            observedTiers[ctx.packet.taskId] = tiers;

            if (ctx.packet.taskId === 'plan-outline') {
              return {
                status: 'SUBMITTED',
                files: {
                  'artifacts/outline/topic_outline.md': [
                    '# Video Topic Outline: Why 90% of Multi-Agent Demos Burn $20 Doing Nothing',
                    '',
                    '## Core Angle',
                    '- Contrast runaway chat-history loops against deterministic 0-token finite state machines.',
                    '',
                    '## Beat Sheet (60s)',
                    '- 00:00-00:03 Hook: Show a live $18.40 token bill from a 4-minute agent loop.',
                    '- 00:03-00:25 Problem: Context snowball + agents grading their own homework.',
                    '- 00:25-00:50 Solution: <500-token TaskPacket + Gate 1 scripts + Blind QA.',
                    '- 00:50-00:60 CTA: Link to open-source benchmark checklist.',
                  ].join('\n'),
                },
                summary: 'Created 60-second beat sheet outline.',
                metrics: { inputTokens: 130, outputTokens: 85, costUsd: 0.0015 },
              };
            }

            assert.equal(ctx.packet.taskId, 'write-script');
            assert.ok(
              ctx.packet.inputs.some((ref) => ref.path === 'artifacts/outline/topic_outline.md'),
              'Script node must receive upstream outline pointer',
            );

            if (ctx.packet.attempt === 1) {
              // Attempt 1 (tier-1): Missing required [HOOK] / [00:00-00:03] / [CTA] markers -> Gate 1 regex_match fails, skips QA.
              return {
                status: 'SUBMITTED',
                files: {
                  'artifacts/script/video_script.md': [
                    '# Draft Script',
                    'Today we talk about AI agents and why saving tokens is nice for developers.',
                    'Thanks for watching!',
                  ].join('\n'),
                },
                summary: hiddenCreatorExcuse,
                logContent: hiddenCreatorExcuse,
                metrics: { inputTokens: 140, outputTokens: 60, costUsd: 0.0015 },
              };
            }

            if (ctx.packet.attempt === 2) {
              // Attempt 2 (tier-2 escalated): Passes Gate 1 min_bytes & regex_match, but full of generic AI fluff -> Gate 2 MUST reject.
              assert.equal(ctx.packet.tier, 'tier-2');
              assert.ok(ctx.packet.lastRejection !== undefined);
              return {
                status: 'SUBMITTED',
                files: {
                  'artifacts/script/video_script.md': [
                    '# Video Script: Multi-Agent Orchestration',
                    '',
                    '## [HOOK] [00:00-00:03]',
                    'In this ever-evolving digital era, it is widely believed that AI agents are transformative.',
                    '',
                    '## [SCENE 1] [00:03-00:25]',
                    'Visual: Generic laptop typing stock footage.',
                    'Voiceover: In conclusion, token efficiency is worth exploring deeply for modern teams.',
                    '',
                    '## [SCENE 2] [00:25-00:50]',
                    'Visual: Flowchart fade-in.',
                    'Voiceover: Furthermore, needless to say, better architecture empowers modern productivity across workflows.',
                    '',
                    '## [CTA] [00:50-00:60]',
                    'Visual: Subscribe button.',
                    'Voiceover: Overall, thank you for watching and remember to like and subscribe.',
                  ].join('\n'),
                },
                summary: hiddenCreatorExcuse,
                logContent: hiddenCreatorExcuse,
                metrics: { inputTokens: 200, outputTokens: 130, costUsd: 0.004 },
              };
            }

            // Attempt 3 (tier-2): Sharp 3-second hook, concrete visuals, tight pacing, zero AI-fluff clichés.
            assert.equal(ctx.packet.tier, 'tier-2');
            assert.ok(ctx.packet.lastRejection?.toLowerCase().includes('fluff') || ctx.packet.lastRejection?.includes('hook'));
            return {
              status: 'SUBMITTED',
              files: {
                'artifacts/script/video_script.md': [
                  '# Video Script: Stop Paying $18 for 4-Minute Agent Loops',
                  '',
                  '## [HOOK] [00:00-00:03]',
                  'Visual: Smash cut to terminal billing ticker hitting $18.40 in red.',
                  'Voiceover: Your AI agent just burned $18 arguing with itself over one missing semicolon.',
                  '',
                  '## [SCENE 1] [00:03-00:25]',
                  'Visual: Split screen — left side shows a 40,000-token chat log snowballing; right side freezes on a fake "Done!" badge.',
                  'Voiceover: Most agent frameworks fail for two reasons: they replay the entire chat history every turn, and they let the worker grade its own homework.',
                  '',
                  '## [SCENE 2] [00:25-00:50]',
                  'Visual: Clean pipeline diagram snapping into place: 500-token packet -> 0-token test gate -> blind reviewer.',
                  'Voiceover: Flip the loop into pure code. Hand each worker a 500-token brief, run zero-token unit tests first, and send only the diff to a blind reviewer who never hears the worker excuse.',
                  '',
                  '## [CTA] [00:50-00:60]',
                  'Visual: QR card and terminal command overlay `npx agentboss demo`.',
                  'Voiceover: Comment "FSM" for the open-source template and cut your next agent run bill by 80%.',
                ].join('\n'),
              },
              summary: 'Delivered crisp 60s storyboard script with sharp 3-second hook and zero fluff.',
              metrics: { inputTokens: 220, outputTokens: 150, costUsd: 0.0045 },
            };
          },
        });

        let qaCallCount = 0;
        const llmClient = new UnifiedLlmClient({
          mockResponder: (request: LlmChatRequest): LlmChatResponse => {
            qaCallCount += 1;
            const prompt = request.messages.map((m) => m.content).join('\n');

            // Iron Curtain check
            assert.equal(prompt.includes(hiddenCreatorExcuse), false);
            // viral-content-pipeline Blind QA checklist must be injected
            assert.ok(
              prompt.toLowerCase().includes('hook') || prompt.toLowerCase().includes('3-second'),
            );

            if (
              prompt.includes('ever-evolving digital era') ||
              prompt.includes('empowers seamless synergy')
            ) {
              return makeMockLlmResponse(
                JSON.stringify({
                  verdict: 'REJECT',
                  score: 38,
                  defects: [
                    'Weak opening hook using generic AI-fluff cliché ("ever-evolving digital era")',
                    'Body relies on hollow filler ("seamless synergy", "needless to say") instead of concrete visuals',
                  ],
                  summary: 'Rejected for generic AI fluff and weak first-3-second hook.',
                }),
              );
            }

            return makeMockLlmResponse(
              JSON.stringify({
                verdict: 'PASS',
                score: 95,
                defects: [],
                summary: 'High-tension 3-second hook, tight visual beats, and zero AI filler.',
              }),
            );
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: workspaceDir,
          config,
          adapters: [mockWorker],
          skillPacks: registry.asSkillPackSource(),
          scriptGate: new ScriptGateVerifier(),
          blindQa: new BlindQaVerifier({ llmClient }),
        });

        const plan: DagPlanInput = {
          goal: 'Produce a 60-second viral tech explainer video outline and full storyboard script',
          tasks: [
            {
              id: 'plan-outline',
              title: 'Create 60s video topic outline',
              goal: 'Define core angle and timed beat sheet for 60s short video',
              skillPack: 'viral-content-pipeline',
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/outline/topic_outline.md', format: 'markdown' }],
              writeScope: ['artifacts/outline/**'],
              acceptanceCriteria: [
                'Includes concrete angle and timed beat sheet',
                'Zero vague filler',
              ],
              scriptChecks: [
                { type: 'min_bytes', path: 'artifacts/outline/topic_outline.md', minBytes: 150 },
                {
                  type: 'regex_match',
                  path: 'artifacts/outline/topic_outline.md',
                  pattern: '00:00-00:03',
                  mustMatch: true,
                },
              ],
            },
            {
              id: 'write-script',
              title: 'Write full storyboard video script',
              goal: 'Expand outline into full script with [HOOK], timed [SCENE] blocks, and [CTA]',
              skillPack: 'viral-content-pipeline',
              dependsOn: ['plan-outline'],
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/script/video_script.md', format: 'markdown' }],
              writeScope: ['artifacts/script/**'],
              acceptanceCriteria: [
                'Has [HOOK] [00:00-00:03], at least 2 [SCENE] beats, and [CTA]',
                'Sharp concrete hook with zero AI-fluff clichés',
              ],
              scriptChecks: [
                { type: 'min_bytes', path: 'artifacts/script/video_script.md', minBytes: 400 },
                {
                  type: 'regex_match',
                  path: 'artifacts/script/video_script.md',
                  pattern: '\\[HOOK\\]\\s*\\[00:00-00:03\\]',
                  mustMatch: true,
                },
                {
                  type: 'regex_match',
                  path: 'artifacts/script/video_script.md',
                  pattern: '\\[SCENE\\s+1\\][\\s\\S]*\\[SCENE\\s+2\\][\\s\\S]*\\[CTA\\]',
                  mustMatch: true,
                },
                {
                  type: 'regex_match',
                  path: 'artifacts/script/video_script.md',
                  pattern: '\\[TBD\\]|\\[INSERT_[A-Z_]+\\]',
                  flags: 'i',
                  mustMatch: false,
                },
              ],
            },
          ],
        };

        const result = await orchestrator.runPlan(plan);

        assert.equal(result.status, 'COMPLETED');
        assert.equal(result.budget.orchestratorLlmTokens, 0);
        assert.deepEqual(observedTiers['plan-outline'], ['tier-1']);
        assert.deepEqual(observedTiers['write-script'], ['tier-1', 'tier-2', 'tier-2']);
        // 1 QA for plan-outline + 2 QA for write-script (attempt 1 skipped at Gate 1!) = 3 calls.
        assert.equal(qaCallCount, 3);

        const finalScript = readFileSync(
          path.join(workspaceDir, 'artifacts', 'script', 'video_script.md'),
          'utf8',
        );
        assert.equal(finalScript.includes('[HOOK] [00:00-00:03]'), true);
        assert.equal(finalScript.includes('$18'), true);
        assert.equal(finalScript.includes('ever-evolving digital era'), false);
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe('Extreme boundary guards (Watchdog timeout kill, Budget circuit breaker, Arbitrator abort)', () => {
    it('kills hung Gate 1 validation command via watchdog timeout without leaking child processes in tabular-data-cleaning', async () => {
      const workspaceDir = createTempDir('agentboss-m17-timeout-kill-');
      try {
        mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });
        // Intentionally hang forever until watchdog terminates the process tree.
        writeFileSync(
          path.join(workspaceDir, 'scripts', 'hang_validator.mjs'),
          'setInterval(() => {}, 1000);\n',
          'utf8',
        );

        const config = createTestConfig({ maxRetries: 0, blindQaEnabled: false });
        const registry = new SkillPackRegistry({ projectRoot: workspaceDir, config });

        const mockWorker = new MockWorkerAdapter({
          handler: async (): Promise<MockWorkerOutcome> => ({
            status: 'SUBMITTED',
            files: {
              'artifacts/clean/out.csv': 'id,value\n1,100\n',
            },
            summary: 'Wrote clean CSV.',
            metrics: { inputTokens: 80, outputTokens: 40, costUsd: 0.001 },
          }),
        });

        const events: OrchestratorEvent[] = [];
        const orchestrator = new DeterministicOrchestrator({
          projectRoot: workspaceDir,
          config,
          adapters: [mockWorker],
          skillPacks: registry.asSkillPackSource(),
          scriptGate: new ScriptGateVerifier({
            commandTimeoutOverrideMs: 250,
            commandIdleTimeoutOverrideMs: 200,
          }),
          onEvent: (event) => {
            events.push(event);
          },
        });

        const plan: DagPlanInput = {
          goal: 'Verify hung tabular validation script is killed immediately by watchdog',
          tasks: [
            {
              id: 'hung-gate1',
              title: 'Run hung tabular validator',
              goal: 'Trigger Gate 1 watchdog kill',
              skillPack: 'tabular-data-cleaning',
              engine: 'mock',
              maxRetries: 0,
              expectedOutputs: [{ path: 'artifacts/clean/out.csv', format: 'csv' }],
              writeScope: ['artifacts/clean/**'],
              acceptanceCriteria: ['CSV exists and script validator exits 0'],
              scriptChecks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: ['scripts/hang_validator.mjs'],
                  timeoutSec: 5,
                },
              ],
            },
          ],
        };

        const startedAt = Date.now();
        const result = await orchestrator.runPlan(plan);
        const elapsedMs = Date.now() - startedAt;

        assert.equal(result.status, 'CIRCUIT_BROKEN');
        assert.equal(result.tasks['hung-gate1']?.state, 'CIRCUIT_BROKEN');
        assert.ok(elapsedMs < 5_000, `Expected watchdog kill well under 5s, took ${elapsedMs}ms`);

        const gate1FailEvent = events.find(
          (e): e is Extract<OrchestratorEvent, { readonly type: 'gate1_completed' }> =>
            e.type === 'gate1_completed' && e.passed === false,
        );
        assert.ok(gate1FailEvent !== undefined);
        assert.ok(
          gate1FailEvent.summary.includes('watchdog') ||
            gate1FailEvent.summary.includes('TIMEOUT'),
          `Expected watchdog termination reason in Gate 1 summary, got: ${gate1FailEvent.summary}`,
        );
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('trips budget circuit breaker on overspend and invokes Tier-2 Arbitrator at most once when Blind QA exhausts retries', async () => {
      // Part A: Overspend circuit breaker on viral-content-pipeline
      const budgetWorkspace = createTempDir('agentboss-m17-budget-');
      try {
        const budgetConfig = createTestConfig({
          maxTotalUsd: 0.01,
          maxRetries: 2,
          blindQaEnabled: false,
        });
        const registry = new SkillPackRegistry({ projectRoot: budgetWorkspace, config: budgetConfig });

        const overspendWorker = new MockWorkerAdapter({
          handler: async (): Promise<MockWorkerOutcome> => ({
            status: 'SUBMITTED',
            files: {
              'artifacts/outline/brief.md': '# Brief\nOverspending content draft.\n',
            },
            summary: 'Overspent total budget.',
            metrics: { inputTokens: 800, outputTokens: 600, costUsd: 0.025 },
          }),
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: budgetWorkspace,
          config: budgetConfig,
          adapters: [overspendWorker],
          skillPacks: registry.asSkillPackSource(),
        });

        const plan: DagPlanInput = {
          goal: 'Abort viral pipeline cleanly on budget overspend',
          tasks: [
            {
              id: 'draft-1',
              title: 'Overspending draft',
              goal: 'Trigger budget breaker',
              skillPack: 'viral-content-pipeline',
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/outline/brief.md', format: 'markdown' }],
              writeScope: ['artifacts/outline/**'],
              acceptanceCriteria: ['Brief exists'],
            },
            {
              id: 'draft-2',
              title: 'Blocked downstream script',
              goal: 'Must never execute after circuit break',
              skillPack: 'viral-content-pipeline',
              dependsOn: ['draft-1'],
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/script/final.md', format: 'markdown' }],
              writeScope: ['artifacts/script/**'],
              acceptanceCriteria: ['Script exists'],
            },
          ],
        };

        const budgetResult = await orchestrator.runPlan(plan);
        assert.equal(budgetResult.status, 'CIRCUIT_BROKEN');
        assert.equal(budgetResult.tasks['draft-1']?.state, 'CIRCUIT_BROKEN');
        assert.equal(budgetResult.tasks['draft-2']?.state, 'CIRCUIT_BROKEN');
        assert.equal(overspendWorker.getCalls().length, 1);
      } finally {
        rmSync(budgetWorkspace, { recursive: true, force: true });
      }

      // Part B: Blind QA exhausts retries -> Tier-2 Arbitrator invoked exactly once and aborts cleanly.
      const arbWorkspace = createTempDir('agentboss-m17-arbitrator-');
      try {
        const arbConfig = createTestConfig({
          maxTotalUsd: 2.0,
          maxRetries: 1,
          blindQaEnabled: true,
          arbitratorEnabled: true,
        });
        const registry = new SkillPackRegistry({ projectRoot: arbWorkspace, config: arbConfig });

        const stubbornWorker = new MockWorkerAdapter({
          handler: async (): Promise<MockWorkerOutcome> => ({
            status: 'SUBMITTED',
            files: {
              'artifacts/script/fluff.md':
                '## [HOOK] [00:00-00:03]\nToday we are going to talk broadly about general software concepts with a very slow, unfocused opening and zero concrete numbers.\n',
            },
            summary: 'Submitted fluff draft.',
            metrics: { inputTokens: 100, outputTokens: 60, costUsd: 0.002 },
          }),
        });

        let qaRejectCount = 0;
        let arbitratorCallCount = 0;
        const llmClient = new UnifiedLlmClient({
          mockResponder: (request: LlmChatRequest): LlmChatResponse => {
            const prompt = request.messages.map((m) => m.content).join('\n');
            if (prompt.includes('Arbitrator') || prompt.includes('ABORT_CIRCUIT_BREAK')) {
              arbitratorCallCount += 1;
              return makeMockLlmResponse(
                JSON.stringify({
                  action: 'ABORT_CIRCUIT_BREAK',
                  reason: 'Worker repeatedly produced generic AI fluff across both attempts.',
                }),
                'mock-tier2-pro',
                0.005,
              );
            }
            qaRejectCount += 1;
            return makeMockLlmResponse(
              JSON.stringify({
                verdict: 'REJECT',
                score: 25,
                defects: ['Repeated generic AI fluff with zero concrete hook'],
                summary: 'Rejected for persistent AI fluff.',
              }),
            );
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: arbWorkspace,
          config: arbConfig,
          adapters: [stubbornWorker],
          skillPacks: registry.asSkillPackSource(),
          scriptGate: new ScriptGateVerifier(),
          blindQa: new BlindQaVerifier({ llmClient }),
          arbitrator: new ExceptionArbitrator({ llmClient }),
        });

        const plan: DagPlanInput = {
          goal: 'Verify arbitrator terminates persistently rejected viral script cleanly',
          tasks: [
            {
              id: 'fluff-script',
              title: 'Persistently rejected script',
              goal: 'Write non-fluff hook script',
              skillPack: 'viral-content-pipeline',
              engine: 'mock',
              maxRetries: 1,
              expectedOutputs: [{ path: 'artifacts/script/fluff.md', format: 'markdown' }],
              writeScope: ['artifacts/script/**'],
              acceptanceCriteria: ['Zero generic AI fluff'],
            },
          ],
        };

        const arbResult = await orchestrator.runPlan(plan);
        assert.equal(arbResult.status, 'CIRCUIT_BROKEN');
        assert.equal(arbResult.tasks['fluff-script']?.state, 'CIRCUIT_BROKEN');
        assert.equal(stubbornWorker.getCalls().length, 2);
        assert.equal(qaRejectCount, 2);
        assert.equal(arbitratorCallCount, 1);
      } finally {
        rmSync(arbWorkspace, { recursive: true, force: true });
      }
    });
  });
});
