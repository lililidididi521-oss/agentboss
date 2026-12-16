import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BattleReportCollector,
  BlindQaVerifier,
  DeterministicOrchestrator,
  MockWorkerAdapter,
  ModelRouter,
  ScriptGateVerifier,
  UnifiedLlmClient,
  createDefaultConfig,
  createSkillPackRegistry,
  renderBattleReport,
  type MockWorkerOutcome,
} from '../src/index.js';

describe('BattleReportCollector & renderBattleReport (《战报账单》)', () => {
  it('accurately aggregates DAG steps, Tier-0/1/2 breakdown, Gate 1 & Gate 2 draft interceptions, and packet token slicing', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'agentboss-battle-report-'));
    try {
      const config = createDefaultConfig({
        defaults: {
          engine: 'mock',
          maxConcurrency: 2,
          maxRetries: 2,
          blindQaEnabled: true,
          arbitratorEnabled: false,
        },
        models: {
          'tier-1': {
            provider: 'mock',
            model: 'mock-cheap-t1',
            inputPricePer1MTokens: 0.15,
            outputPricePer1MTokens: 0.6,
          },
          'tier-2': {
            provider: 'mock',
            model: 'mock-pro-t2',
            inputPricePer1MTokens: 3.0,
            outputPricePer1MTokens: 15.0,
          },
        },
      });
      const registry = createSkillPackRegistry({ projectRoot: tempDir, config });
      const router = new ModelRouter(config);

      // Simulate:
      // - step-clean: Attempt 1 fails Gate 1 (empty CSV cell -> 0 Blind QA tokens spent!), Attempt 2 passes!
      // - step-brief: Attempt 1 passes Gate 1, fails Gate 2 Blind QA -> escalates to tier-2 -> Attempt 2 passes!
      const worker = new MockWorkerAdapter({
        handler: async (ctx): Promise<MockWorkerOutcome> => {
          const isTier2 = ctx.packet.tier === 'tier-2';
          if (ctx.packet.taskId === 'step-clean') {
            return {
              status: 'SUBMITTED',
              summary: 'Generated CSV.',
              files: {
                'out/clean.csv':
                  ctx.packet.attempt === 1
                    ? 'id,amount\n1,\n'
                    : 'id,amount\n1,100.50\n2,200.00\n',
              },
              metrics: {
                inputTokens: isTier2 ? 320 : 200,
                outputTokens: isTier2 ? 180 : 120,
                costUsd: isTier2 ? 0.0036 : 0.0001,
                toolCalls: 1,
              },
            };
          }
          return {
            status: 'SUBMITTED',
            summary: 'Drafted brief.',
            files: {
              'out/brief.md':
                ctx.packet.attempt === 1
                  ? '# Financial Data Cleaning Brief\n\nNeeds more numbers and reconciliation details here. This initial draft intentionally omits the exact total figure so Gate 2 Blind QA rejects it cleanly.\n'
                  : '# Financial Data Cleaning Brief\n\n## Reconciled Summary\nTotal reconciled amount is 300.50 across 2 valid rows (row 1: 100.50, row 2: 200.00) with zero discrepancies and full audit traceability.\n',
            },
            metrics: {
              inputTokens: isTier2 ? 400 : 250,
              outputTokens: isTier2 ? 220 : 140,
              costUsd: isTier2 ? 0.0045 : 0.0002,
              toolCalls: 1,
            },
          };
        },
      });

      const blindQaLlm = new UnifiedLlmClient({
        mockResponder: async (req) => {
          const text = req.messages.map((m) => m.content).join('\n');
          const badBrief = text.includes('Needs more numbers');
          const verdict = badBrief
            ? {
                verdict: 'REJECT',
                score: 52,
                defects: ['Missing reconciled total amount'],
                summary: 'Rejected draft brief due to missing totals.',
              }
            : {
                verdict: 'PASS',
                score: 95,
                defects: [],
                summary: 'Verified cleanly.',
              };
          return {
            provider: 'mock',
            model: req.profile.model,
            content: JSON.stringify(verdict),
            toolCalls: [],
            stopReason: 'stop',
            usage: {
              inputTokens: 150,
              outputTokens: 50,
              totalTokens: 200,
              costUsd: 0.0005,
              reported: true,
            },
            durationMs: 3,
          };
        },
      });

      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tempDir,
        config,
        router,
        adapters: [worker],
        skillPacks: (id) => registry.get(id),
        scriptGate: new ScriptGateVerifier(),
        blindQa: new BlindQaVerifier({ llmClient: blindQaLlm, router }),
      });

      const collector = new BattleReportCollector();
      const detach = collector.attach(orchestrator);
      try {
        const result = await orchestrator.runPlan({
          goal: 'Clean CSV and write reconciled brief',
          tasks: [
            {
              id: 'step-clean',
              title: 'Clean CSV',
              goal: 'Clean dirty CSV without empty cells',
              skillPack: 'tabular-data-cleaning',
              engine: 'mock',
              isolation: 'task-sandbox',
              blindQaEnabled: true,
              writeScope: ['out/clean.csv'],
              expectedOutputs: [{ path: 'out/clean.csv', format: 'csv' }],
              acceptanceCriteria: ['No empty cells'],
            },
            {
              id: 'step-brief',
              title: 'Write Brief',
              goal: 'Write reconciled summary brief',
              skillPack: 'deep-research',
              engine: 'mock',
              dependsOn: ['step-clean'],
              isolation: 'task-sandbox',
              blindQaEnabled: true,
              writeScope: ['out/brief.md'],
              expectedOutputs: [{ path: 'out/brief.md', format: 'markdown' }],
              acceptanceCriteria: ['Includes reconciled total 300.50'],
            },
          ],
        });

        assert.equal(result.status, 'COMPLETED');

        const record = collector.buildDomainRecord({
          domainLabel: '数据处理活',
          domainTag: 'tabular-data-cleaning',
          result,
          plannerUsage: {
            modelUsed: 'mock-pro-t2',
            inputTokens: 350,
            outputTokens: 250,
            costUsd: 0.0048,
          },
        });

        assert.equal(record.stepCount, 2);
        assert.equal(record.waveCount, 2);
        assert.equal(record.orchestratorFsmTokens, 0);
        assert.equal(record.gate1Rejections.length, 1);
        assert.equal(record.gate2Rejections.length, 1);
        assert.equal(record.totalDraftsIntercepted, 2);
        assert.equal(record.escalationsCount, 2);
        assert.ok(record.maxPacketTokens > 0 && record.maxPacketTokens <= 500);
        assert.equal(record.plannerTokens, 600);
        assert.ok(record.tier1WorkerTokens > 0);
        assert.ok(record.tier2WorkerTokens > 0);

        const rendered = renderBattleReport([record], { color: false });
        assert.match(rendered, /战报账单/u);
        assert.match(rendered, /数据处理活/u);
        assert.match(rendered, /FSM.*0/u);
        assert.match(rendered, /Gate 1/u);
        assert.match(rendered, /Gate 2/u);
        assert.match(rendered, /step-clean/u);
        assert.match(rendered, /step-brief/u);
      } finally {
        detach();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
