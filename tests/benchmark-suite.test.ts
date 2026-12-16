import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
// Works from both tests/ and .test-dist/tests/
const repoRoot = currentDir.endsWith(path.join('.test-dist', 'tests'))
  ? path.resolve(currentDir, '..', '..')
  : path.resolve(currentDir, '..');

interface BenchmarkRunRecord {
  readonly strategyId: string;
  readonly taskId: string;
  readonly telemetry: {
    readonly totalTokens: number;
    readonly controlTokens: number;
    readonly costUsd: number;
  };
  readonly extras: {
    readonly orchestratorFsmTokens: number;
    readonly gate1Rejections: number;
    readonly maxPacketTokens: number;
  };
  readonly evaluation: {
    readonly accepted: boolean;
    readonly passedChecks: number;
    readonly totalChecks: number;
    readonly qualityScore: number;
  };
}

interface BenchmarkSuiteOutput {
  readonly report: {
    readonly metadata: {
      readonly mode: string;
      readonly accountingMode: string;
    };
    readonly tasks: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly runs: readonly BenchmarkRunRecord[];
    readonly summary: {
      readonly byStrategy: Record<
        string,
        {
          readonly acceptedCount: number;
          readonly taskCount: number;
          readonly firstPassAcceptanceRate: number;
          readonly avgQualityScore: number;
          readonly totalTokens: number;
          readonly totalControlTokens: number;
          readonly totalCostUsd: number;
        }
      >;
      readonly comparisons: {
        readonly tokenSavingsVsNaivePct: number;
        readonly tokenSavingsVsMonolithPct: number;
        readonly tokenRatioNaiveOverAgentBoss: number;
      };
    };
  };
  readonly files: {
    readonly jsonPath: string;
    readonly mdPath: string;
    readonly overviewSvgPath: string;
    readonly tokenSvgPath: string;
    readonly qualitySvgPath: string;
  };
}

describe('Golden Benchmark Suite (benchmarks/run-benchmark.mjs)', () => {
  it('runs all 3 domains x 3 strategies in replay mode, verifies 0-token FSM + Gate 1 catch, and generates valid SVG/MD/JSON artifacts with zero residue', async () => {
    const tmpOut = mkdtempSync(path.join(os.tmpdir(), 'agentboss-bench-test-'));
    try {
      const runnerUrl = pathToFileURL(path.join(repoRoot, 'benchmarks', 'run-benchmark.mjs')).href;
      const mod = (await import(runnerUrl)) as {
        executeBenchmarkSuite: (opts: {
          mode: string;
          outDir: string;
          silent: boolean;
        }) => Promise<BenchmarkSuiteOutput>;
      };

      const { report, files } = await mod.executeBenchmarkSuite({
        mode: 'replay',
        outDir: tmpOut,
        silent: true,
      });

      assert.equal(report.metadata.mode, 'replay');
      assert.equal(report.tasks.length, 3);
      assert.equal(report.runs.length, 9);

      const abStats = report.summary.byStrategy['agentboss'];
      const naiveStats = report.summary.byStrategy['naive-subagent'];
      const monoStats = report.summary.byStrategy['monolith'];
      assert.ok(abStats && naiveStats && monoStats);

      // AgentBoss invariants: 0-token FSM control plane, 100% pass across all 3 tasks (44/44 checks),
      // surgical <500-token TaskPackets, Gate 1 caught the intentional attempt-1 defect, massive token savings
      assert.equal(abStats.totalControlTokens, 0);
      assert.equal(abStats.acceptedCount, 3);
      assert.equal(abStats.firstPassAcceptanceRate, 100);
      assert.equal(abStats.avgQualityScore, 100);
      assert.ok(naiveStats.totalControlTokens > 0, 'Naive sub-agent must incur LLM supervisor control tokens');
      assert.ok(
        report.summary.comparisons.tokenSavingsVsNaivePct > 70,
        `Expected >70% token savings vs naive, got ${String(report.summary.comparisons.tokenSavingsVsNaivePct)}%`,
      );
      assert.ok(
        report.summary.comparisons.tokenSavingsVsMonolithPct > 20,
        `Expected >20% token savings vs monolith, got ${String(report.summary.comparisons.tokenSavingsVsMonolithPct)}%`,
      );

      const abCodeRun = report.runs.find(
        (r) => r.strategyId === 'agentboss' && r.taskId === 'code-fix',
      );
      assert.ok(abCodeRun);
      assert.equal(abCodeRun.extras.orchestratorFsmTokens, 0);
      assert.ok(abCodeRun.extras.gate1Rejections >= 1, 'Expected Gate 1 to catch attempt-1 discount bug');
      assert.ok(abCodeRun.extras.maxPacketTokens > 0 && abCodeRun.extras.maxPacketTokens <= 500);

      // Verify all generated JSON, Markdown, and SVG charts exist and are well-formed
      for (const p of [
        files.jsonPath,
        files.mdPath,
        files.overviewSvgPath,
        files.tokenSvgPath,
        files.qualitySvgPath,
      ]) {
        assert.ok(existsSync(p), `Missing benchmark artifact: ${p}`);
      }

      const overviewSvg = readFileSync(files.overviewSvgPath, 'utf8');
      const tokenSvg = readFileSync(files.tokenSvgPath, 'utf8');
      const qualitySvg = readFileSync(files.qualitySvgPath, 'utf8');
      assert.ok(overviewSvg.includes('<svg') && overviewSvg.includes('</svg>'));
      assert.ok(tokenSvg.includes('<svg') && tokenSvg.includes('</svg>'));
      assert.ok(qualitySvg.includes('<svg') && qualitySvg.includes('</svg>'));

      const md = readFileSync(files.mdPath, 'utf8');
      assert.ok(md.includes('AgentBoss Golden Benchmark Report'));
      assert.ok(md.includes('benchmark-overview.svg'));
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
