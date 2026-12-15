import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BudgetLedger,
  DEFAULT_MAX_INPUT_SUMMARY_CHARS,
  MAX_TASK_PACKET_TOKENS,
  RunBlackboard,
  TaskPacketBudgetExceededError,
  TaskPacketSchema,
  computeBufferSha256,
  computeFileFingerprint,
  estimateTaskPacketTokens,
  estimateTextTokens,
  formatRejectionSummary,
  sliceTaskPacket,
  sliceTaskPacketFromNode,
  sliceTaskPacketWithReport,
  summarizeFilePointer,
  type DagPlan,
  type DagTaskNode,
  type Receipt,
  type TaskBudget,
  type TaskPacket,
} from '../src/index.js';

function createTempProjectRoot(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m5-${prefix}-`));
}

function createTaskBudget(overrides: Partial<TaskBudget> = {}): TaskBudget {
  return {
    maxTokens: 16_000,
    maxUsd: 0.25,
    timeoutSec: 180,
    idleTimeoutSec: 45,
    maxRepeatedErrors: 3,
    ...overrides,
  };
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('Milestone 5: Conservative CJK/English token estimation', () => {
  it('estimates empty, English, Chinese/CJK, and mixed strings conservatively and monotonically', () => {
    assert.equal(estimateTextTokens(''), 0);
    assert.equal(estimateTextTokens('   \n\t  '), 0);

    const englishShort = 'Fix auth bug';
    const englishLong = 'Fix auth bug in src/auth/jwt-validator.ts and add regression unit tests';
    const englishShortTokens = estimateTextTokens(englishShort);
    const englishLongTokens = estimateTextTokens(englishLong);

    assert.ok(englishShortTokens >= 3, `Expected >= 3 tokens, got ${englishShortTokens}`);
    assert.ok(englishLongTokens > englishShortTokens);

    // 20 Chinese characters should be conservatively estimated at >= 30 tokens (>= 1.5 tokens/char)
    const chineseText = '请实现文件系统黑板与外科手术上下文切片器模块';
    const chineseCharCount = Array.from(chineseText).length;
    const chineseTokens = estimateTextTokens(chineseText);
    assert.ok(
      chineseTokens >= Math.ceil(chineseCharCount * 1.5),
      `Expected conservative CJK estimate >= ${Math.ceil(chineseCharCount * 1.5)}, got ${chineseTokens}`,
    );

    // Same character length: Chinese must cost strictly more tokens than plain ASCII letters
    const sameLengthAscii = 'a'.repeat(chineseCharCount);
    assert.ok(chineseTokens > estimateTextTokens(sameLengthAscii));

    // Monotonicity: appending content must never decrease token count
    const mixedBase = '检查 src/auth.ts 的 JWT 校验';
    const mixedExtended = `${mixedBase}，并补充过期 Token 单元测试`;
    assert.ok(estimateTextTokens(mixedExtended) > estimateTextTokens(mixedBase));
  });

  it('produces exact self-consistent TaskPacket token estimates', () => {
    const packet = sliceTaskPacket({
      taskId: 'task-estimate',
      runId: 'run-estimate',
      attempt: 1,
      skillPack: 'software-engineering',
      tier: 'tier-1',
      goal: 'Implement deterministic token estimator for English and Chinese text',
      inputs: [
        {
          path: 'SPEC.md',
          summary: 'Architecture specification for TaskPacket budget ceiling',
          readOnly: true,
        },
      ],
      expectedOutputs: [
        {
          path: 'src/blackboard/slicer.ts',
          format: 'code',
          description: 'Token estimator and progressive TaskPacket slicer',
        },
      ],
      writeScope: ['src/blackboard/slicer.ts'],
      acceptanceCriteria: ['pnpm run typecheck exits 0', 'pnpm test passes'],
      budget: createTaskBudget(),
    });

    assert.equal(packet.estimatedTokens, estimateTaskPacketTokens(packet));
    assert.ok(packet.estimatedTokens >= 1 && packet.estimatedTokens <= MAX_TASK_PACKET_TOKENS);
  });
});

describe('Milestone 5: Surgical TaskPacket slicer (< 500 Tokens)', () => {
  it('enforces 80-char input summary cap and validates clean packets without unnecessary compression', () => {
    const longInputSummary =
      'This summary is intentionally longer than eighty characters to verify SPEC 4.1 default input summary trimming behavior.';
    assert.ok(longInputSummary.length > DEFAULT_MAX_INPUT_SUMMARY_CHARS);

    const { packet, report } = sliceTaskPacketWithReport({
      taskId: 'task-clean',
      runId: 'run-clean',
      attempt: 1,
      skillPack: 'software-engineering',
      tier: 'tier-1',
      goal: 'Add unit tests for token slicer',
      inputs: [
        {
          path: 'src\\types\\protocol.ts',
          summary: longInputSummary,
          readOnly: true,
        },
      ],
      expectedOutputs: [
        {
          path: 'tests\\slicer.test.ts',
          format: 'code',
          description: 'Unit tests covering progressive compression',
        },
      ],
      writeScope: ['tests\\slicer.test.ts'],
      acceptanceCriteria: ['All assertions pass'],
      budget: createTaskBudget(),
    });

    // Validated against strict protocol schema
    assert.deepEqual(TaskPacketSchema.parse(packet), packet);
    // Relative paths normalized to POSIX slashes
    assert.equal(packet.inputs[0]?.path, 'src/types/protocol.ts');
    assert.equal(packet.expectedOutputs[0]?.path, 'tests/slicer.test.ts');
    assert.equal(packet.writeScope[0], 'tests/slicer.test.ts');
    // SPEC §4.1: input summary capped to <= 80 chars
    assert.ok((packet.inputs[0]?.summary.length ?? 0) <= DEFAULT_MAX_INPUT_SUMMARY_CHARS);
    assert.equal(report.compressed, false);
    assert.deepEqual(report.appliedStages, []);
    assert.ok(packet.estimatedTokens <= MAX_TASK_PACKET_TOKENS);
  });

  it('compresses strictly in SPEC §4.1 priority order: lastRejection -> inputs.summary -> expectedOutputs.description -> acceptanceCriteria', () => {
    const baseInput = {
      taskId: 'task-priority',
      runId: 'run-priority-01',
      attempt: 2,
      skillPack: 'software-engineering',
      tier: 'tier-2' as const,
      goal: 'Refactor authentication middleware and add strict input validation',
      inputs: [
        {
          path: 'src/auth/middleware.ts',
          summary: 'Current JWT middleware implementation with cookie and header parsing',
          readOnly: true as const,
        },
        {
          path: 'src/auth/tokens.ts',
          summary: 'Token signing and verification utilities using HS256 and RS256',
          readOnly: true as const,
        },
        {
          path: 'src/config/security.ts',
          summary: 'Security defaults including clock skew tolerance and key rotation',
          readOnly: true as const,
        },
      ],
      expectedOutputs: [
        {
          path: 'src/auth/middleware.ts',
          format: 'code' as const,
          description: 'Hardened auth middleware enforcing strict expiration and audience checks',
        },
        {
          path: 'tests/auth-middleware.test.ts',
          format: 'code' as const,
          description: 'Comprehensive regression suite covering expired and tampered tokens',
        },
      ],
      writeScope: ['src/auth/middleware.ts', 'tests/auth-middleware.test.ts'],
      acceptanceCriteria: [
        'Rejects expired JWT tokens with HTTP 401 and structured error code',
        'Rejects alg=none and mismatched audience claims deterministically',
        'Preserves backward compatibility for valid bearer authorization headers',
      ],
      lastRejection:
        'Gate 2 Blind QA rejected attempt 1: (1) expired tokens within 5s still accepted due to missing clock check; ' +
        '(2) missing unit test for malformed base64 payload; (3) swallowed catch block in parseAuthHeader violates error handling rule.',
      budget: createTaskBudget(),
    };

    // Case A: Tight budget where ONLY stage 1 (lastRejection) should be needed
    const fullInitialEstimate = sliceTaskPacketWithReport({
      ...baseInput,
      maxPacketTokens: 500,
    }).report.initialTokens;

    const stage1Budget = Math.max(250, fullInitialEstimate - 30);
    if (stage1Budget < fullInitialEstimate && stage1Budget <= 500) {
      const stage1Result = sliceTaskPacketWithReport({
        ...baseInput,
        maxPacketTokens: stage1Budget,
      });
      assert.ok(stage1Result.packet.estimatedTokens <= stage1Budget);
      assert.equal(stage1Result.report.appliedStages[0], 'lastRejection');
      if (stage1Result.report.appliedStages.length === 1) {
        // Later stages untouched when stage 1 alone converged
        assert.equal(
          stage1Result.packet.inputs[0]?.summary,
          baseInput.inputs[0]?.summary,
        );
        assert.equal(
          stage1Result.packet.expectedOutputs[0]?.description,
          baseInput.expectedOutputs[0]?.description,
        );
        assert.deepEqual(
          stage1Result.packet.acceptanceCriteria,
          baseInput.acceptanceCriteria,
        );
      }
    }

    // Case B: Heavily overloaded Chinese + English packet forcing all 4 stages in exact priority order
    const heavyResult = sliceTaskPacketWithReport({
      taskId: 'task-heavy-cjk',
      runId: 'run-heavy-cjk',
      attempt: 3,
      skillPack: 'deep-research',
      tier: 'tier-2',
      goal: '完成新能源汽车固态电池量产进度与成本对比调研报告并核验所有参考链接',
      inputs: [
        {
          path: 'artifacts/sub-1/industry.md',
          summary: '汇总全球主要动力电池厂商半固态与全固态量产时间表及装车进展摘要数据',
          readOnly: true,
        },
        {
          path: 'artifacts/sub-2/cost.csv',
          summary: '包含硫化物氧化物聚合物三条技术路线的电芯单位成本与良率估算数据表格',
          readOnly: true,
        },
        {
          path: 'artifacts/sub-3/patents.json',
          summary: '整理中日韩欧近三年固态电解质核心专利申请趋势与头部企业分布清单信息',
          readOnly: true,
        },
        {
          path: 'artifacts/sub-4/safety.md',
          summary: '收录针刺热失控测试标准对比以及车企安全冗余设计的公开技术白皮书要点',
          readOnly: true,
        },
      ],
      expectedOutputs: [
        {
          path: 'artifacts/final/solid-state-report.md',
          format: 'markdown',
          description: '结构化深度调研终稿包含核心结论对比表与可验证公开来源链接清单',
        },
        {
          path: 'artifacts/final/metrics.json',
          format: 'json',
          description: '关键能量密度循环寿命与量产成本结构化指标数据供下游图表直接消费',
        },
      ],
      writeScope: ['artifacts/final/**'],
      acceptanceCriteria: [
        '报告正文不少于两千字且包含明确的三条技术路线对比表格与成本拆解明细数据与核心结论综述',
        '所有引用的外部参考链接必须通过确定性存活核验且严禁编造任何来源标题作者或发布时间信息',
        '结论部分必须同时给出保守与乐观两种情景下的装车渗透率预测区间及关键供应链瓶颈风险分析',
        'JSON指标文件字段完整且与Markdown正文中的统计口径保持百分百一致并通过Schema严格校验',
        '所有性能指标必须标注具体测试工况温度循环次数及电芯形态参数不得混用半固态与全固态口径',
        '输出文件必须严格落在白名单目录内且通过Gate1确定性规则与Gate2只读盲审全部检查清单要求',
      ],
      lastRejection:
        '盲审打回：第一版调研报告存在三个严重缺陷：① 硫化物路线成本预测缺少来源链接；② 正文表格中的能量密度数据与JSON指标文件不一致；③ 存在两处死链导致Gate 1外链存活检查失败。请逐项核实并重写对应章节。',
      budget: createTaskBudget(),
      maxPacketTokens: 500,
    });

    assert.ok(heavyResult.report.initialTokens > 500, 'Test fixture must start above 500 tokens');
    assert.ok(heavyResult.packet.estimatedTokens <= 500);
    assert.equal(heavyResult.report.compressed, true);
    assert.deepEqual(TaskPacketSchema.parse(heavyResult.packet), heavyResult.packet);

    // Verify stages appear strictly in SPEC §4.1 priority order
    const expectedOrder = [
      'lastRejection',
      'inputs.summary',
      'expectedOutputs.description',
      'acceptanceCriteria',
    ];
    let lastRank = -1;
    for (const stage of heavyResult.report.appliedStages) {
      const rank = expectedOrder.indexOf(stage);
      assert.ok(rank > lastRank, `Stage ${stage} executed out of priority order`);
      lastRank = rank;
    }
    assert.deepEqual(heavyResult.report.appliedStages, expectedOrder);

    // Ensure no broken UTF-16 surrogate pairs in compressed strings
    const serialized = JSON.stringify(heavyResult.packet);
    assert.equal(/[\uD800-\uDFFF]/u.test(serialized), false);
  });

  it('handles emoji and astral Unicode code points safely without splitting surrogate pairs', () => {
    const emojiRejection = '🚨'.repeat(80) + ' 严重错误需要立即修复';
    const packet = sliceTaskPacket({
      taskId: 'task-unicode',
      runId: 'run-unicode',
      attempt: 2,
      skillPack: 'viral-content-pipeline',
      tier: 'tier-1',
      goal: '优化短视频前3秒黄金钩子并补充字幕节拍标记',
      inputs: [
        {
          path: 'artifacts/draft.md',
          summary: '🔥'.repeat(50) + ' 初稿文案',
          readOnly: true,
        },
      ],
      expectedOutputs: [{ path: 'artifacts/final.md', format: 'markdown' }],
      writeScope: ['artifacts/final.md'],
      acceptanceCriteria: ['前3秒具备强冲突钩子'],
      lastRejection: emojiRejection,
      budget: createTaskBudget(),
      maxPacketTokens: 320,
    });

    assert.ok(packet.estimatedTokens <= 320);
    assert.equal(packet.estimatedTokens, estimateTaskPacketTokens(packet));
    // Ensure no broken lone UTF-16 surrogates in serialized JSON
    const serialized = JSON.stringify(packet);
    let hasLoneSurrogate = false;
    for (let i = 0; i < serialized.length; i += 1) {
      const code = serialized.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = serialized.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
        } else {
          hasLoneSurrogate = true;
          break;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        hasLoneSurrogate = true;
        break;
      }
    }
    assert.equal(hasLoneSurrogate, false);
  });

  it('throws TaskPacketBudgetExceededError when irreducible core fields exceed maxPacketTokens', () => {
    assert.throws(
      () =>
        sliceTaskPacket({
          taskId: 'task-irreducible-overflow',
          runId: 'run-irreducible-overflow',
          attempt: 1,
          skillPack: 'software-engineering',
          tier: 'tier-2',
          goal: '这是一段非常长且不可压缩的核心中文目标描述，用于验证当所有可压缩字段均被裁剪完毕后，如果核心路径与目标依然超过切片器Token硬上限，系统必须直接报错拒绝派单而绝不允许放行超标包。'.repeat(
            3,
          ).slice(0, 350),
          inputs: Array.from({ length: 8 }, (_, index) => ({
            path: `packages/deeply/nested/workspace/module-${index}/src/implementation/service-handler-${index}.ts`,
            summary: 'input summary',
            readOnly: true as const,
          })),
          expectedOutputs: Array.from({ length: 8 }, (_, index) => ({
            path: `packages/deeply/nested/workspace/module-${index}/dist/generated-artifact-${index}.json`,
            format: 'json' as const,
          })),
          writeScope: Array.from(
            { length: 8 },
            (_, index) => `packages/deeply/nested/workspace/module-${index}/dist/**`,
          ),
          acceptanceCriteria: ['passes'],
          budget: createTaskBudget(),
          maxPacketTokens: 500,
        }),
      (error: unknown) => {
        assert.ok(error instanceof TaskPacketBudgetExceededError);
        assert.ok(error.estimatedTokens > error.maxPacketTokens);
        assert.equal(error.maxPacketTokens, 500);
        return true;
      },
    );
  });

  it('rejects forbidden chatHistory/rawLogs injection and path traversal in slicer inputs', () => {
    // Forbidden chatHistory injection
    assert.throws(() =>
      sliceTaskPacket({
        taskId: 'task-inject',
        runId: 'run-inject',
        attempt: 1,
        skillPack: 'software-engineering',
        tier: 'tier-1',
        goal: 'Try injecting chat history',
        expectedOutputs: [{ path: 'src/a.ts', format: 'code' }],
        writeScope: ['src/a.ts'],
        budget: createTaskBudget(),
        // @ts-expect-error Intentionally testing runtime rejection of forbidden chatHistory field
        chatHistory: [{ role: 'user', content: 'full conversation dump' }],
      }),
    );

    // Path traversal in inputs
    assert.throws(
      () =>
        sliceTaskPacket({
          taskId: 'task-traversal',
          runId: 'run-traversal',
          attempt: 1,
          skillPack: 'software-engineering',
          tier: 'tier-1',
          goal: 'Read parent secret',
          inputs: [{ path: '../secrets.env', summary: 'secret', readOnly: true }],
          expectedOutputs: [{ path: 'src/out.txt', format: 'text' }],
          writeScope: ['src/out.txt'],
          budget: createTaskBudget(),
        }),
      /traversal|relative/i,
    );

    // Absolute path in writeScope
    assert.throws(
      () =>
        sliceTaskPacket({
          taskId: 'task-abs',
          runId: 'run-abs',
          attempt: 1,
          skillPack: 'software-engineering',
          tier: 'tier-1',
          goal: 'Write absolute path',
          expectedOutputs: [{ path: 'src/out.txt', format: 'text' }],
          writeScope: [path.resolve(os.tmpdir(), 'outside.txt')],
          budget: createTaskBudget(),
        }),
      /relative|absolute/i,
    );
  });

  it('creates compact <= 80-char file pointers without ever inlining large file content', () => {
    const projectRoot = createTempProjectRoot('file-pointer');
    try {
      const bigFilePath = path.join(projectRoot, 'docs', 'huge-log.txt');
      mkdirSync(path.dirname(bigFilePath), { recursive: true });
      const bigPayload = `${'# Architecture Notes\n'}${'SENSITIVE_TAIL_DATA '.repeat(10_000)}`;
      writeFileSync(bigFilePath, bigPayload, 'utf8');

      const ref = summarizeFilePointer({
        rootDir: projectRoot,
        filePath: 'docs/huge-log.txt',
      });

      assert.equal(ref.path, 'docs/huge-log.txt');
      assert.equal(ref.readOnly, true);
      assert.ok(ref.summary.length > 0 && ref.summary.length <= DEFAULT_MAX_INPUT_SUMMARY_CHARS);
      assert.equal(ref.summary.includes('Architecture Notes'), true);

      // Explicit summary override is also capped to <= 80 chars
      const explicitRef = summarizeFilePointer({
        rootDir: projectRoot,
        filePath: 'docs/huge-log.txt',
        summary: 'Explicit long description '.repeat(10),
      });
      assert.ok(explicitRef.summary.length <= DEFAULT_MAX_INPUT_SUMMARY_CHARS);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('builds a valid sliced TaskPacket directly from a DagTaskNode and formats rejection summaries', () => {
    const node: DagTaskNode = {
      id: 'clean-csv',
      title: 'Clean customer CSV',
      goal: 'Normalize dates and drop duplicate rows in data/customers.csv',
      skillPack: 'tabular-data-cleaning',
      dependsOn: [],
      inputs: [
        {
          path: 'data/raw-customers.csv',
          summary: 'Raw customer export with mixed date formats',
          readOnly: true,
        },
      ],
      expectedOutputs: [
        {
          path: 'artifacts/clean-csv/customers.csv',
          format: 'csv',
          description: 'Cleaned UTF-8 CSV with ISO-8601 dates',
        },
      ],
      writeScope: ['artifacts/clean-csv/**'],
      acceptanceCriteria: ['No empty email cells', 'Valid RFC 4180 CSV'],
      budget: {
        maxUsd: 0.15,
        timeoutSec: 90,
      },
    };

    const rejection = formatRejectionSummary(
      ['Row 14 has empty email cell', 'Date column contains MM/DD/YYYY format'],
      'Gate 1 failed',
    );
    assert.ok(rejection.length <= 300);
    assert.equal(rejection.includes('\n'), false);

    const packet = sliceTaskPacketFromNode({
      node,
      runId: 'run-dag-node',
      attempt: 2,
      tier: 'tier-2',
      defaultBudget: createTaskBudget(),
      lastRejection: rejection,
    });

    assert.equal(packet.taskId, 'clean-csv');
    assert.equal(packet.budget.maxUsd, 0.15);
    assert.equal(packet.budget.timeoutSec, 90);
    assert.equal(packet.budget.maxTokens, 16_000);
    assert.equal(packet.lastRejection, rejection);
    assert.ok(packet.estimatedTokens <= MAX_TASK_PACKET_TOKENS);
  });
});

describe('Milestone 5: Filesystem Blackboard (.agentboss/runs/<runId>/)', () => {
  it('initializes SPEC §11 directory layout and persists packets, receipts, logs, and state atomically', () => {
    const projectRoot = createTempProjectRoot('blackboard-layout');
    try {
      const blackboard = new RunBlackboard({
        projectRoot,
        runId: 'run-2026-001',
      });
      blackboard.ensureLayout();

      // Verify exact SPEC §11 subdirectories exist
      assert.equal(existsSync(blackboard.runDir), true);
      assert.equal(existsSync(blackboard.packetsDir), true);
      assert.equal(existsSync(blackboard.receiptsDir), true);
      assert.equal(existsSync(blackboard.logsDir), true);
      assert.equal(existsSync(blackboard.artifactsDir), true);
      assert.equal(existsSync(blackboard.worktreesDir), true);
      assert.equal(
        blackboard.toRelativePath(blackboard.statePath),
        '.agentboss/runs/run-2026-001/state.json',
      );

      // Write & read TaskPacket
      const packet = sliceTaskPacket({
        taskId: 'task-1',
        runId: 'run-2026-001',
        attempt: 1,
        skillPack: 'software-engineering',
        tier: 'tier-1',
        goal: 'Create greeting helper',
        expectedOutputs: [{ path: 'src/greet.ts', format: 'code' }],
        writeScope: ['src/greet.ts'],
        acceptanceCriteria: ['Exports greet(name)'],
        budget: createTaskBudget(),
      });
      const writtenPacket = blackboard.writeTaskPacket(packet);
      assert.equal(
        writtenPacket.relativePath,
        '.agentboss/runs/run-2026-001/packets/task-1.attempt-1.json',
      );
      assert.equal(writtenPacket.sha256, computeFileFingerprint(writtenPacket.absolutePath).sha256);
      assert.deepEqual(blackboard.readTaskPacket('task-1', 1), packet);
      assert.equal(blackboard.readTaskPacket('task-1', 2), undefined);

      // Write & append disk-only raw log
      const logWrite = blackboard.writeLog('task-1', 1, '[stdout] line 1\n');
      blackboard.appendLog('task-1', 1, '[stderr] warning 2\n');
      assert.equal(
        logWrite.relativePath,
        '.agentboss/runs/run-2026-001/logs/task-1.attempt-1.log',
      );
      assert.equal(blackboard.readLog('task-1', 1), '[stdout] line 1\n[stderr] warning 2\n');

      // Write task artifact & verify SHA-256
      const artifactContent = 'export function greet(name: string): string { return `Hello, ${name}!`; }\n';
      const artifact = blackboard.writeTaskArtifact(
        'task-1',
        'greet.ts',
        artifactContent,
        'Generated greeting helper',
      );
      assert.equal(artifact.path, '.agentboss/runs/run-2026-001/artifacts/task-1/greet.ts');
      assert.equal(artifact.sha256, sha256Hex(artifactContent));
      assert.equal(artifact.bytes, Buffer.byteLength(artifactContent, 'utf8'));
      assert.deepEqual(blackboard.verifyArtifact(artifact), {
        ok: true,
        actualSha256: artifact.sha256,
        actualBytes: artifact.bytes,
      });

      // Write & read Receipt (with logPath pointer only)
      const receipt: Receipt = {
        taskId: 'task-1',
        attempt: 1,
        workerId: 'mock-worker-1',
        modelUsed: 'mock-tier-1',
        status: 'SUBMITTED',
        artifacts: [artifact],
        summary: 'Implemented greeting helper and wrote artifact.',
        logPath: logWrite.relativePath,
        metrics: {
          inputTokens: 120,
          outputTokens: 60,
          costUsd: 0.001,
          durationMs: 42,
          toolCalls: 2,
        },
      };
      const writtenReceipt = blackboard.writeReceipt(receipt);
      assert.equal(
        writtenReceipt.relativePath,
        '.agentboss/runs/run-2026-001/receipts/task-1.attempt-1.json',
      );
      assert.deepEqual(blackboard.readReceipt('task-1', 1), receipt);

      // Save & reload full state snapshot including DagPlan & BudgetLedgerSnapshot
      const ledger = new BudgetLedger({ runId: 'run-2026-001', maxTotalUsd: 2.0 });
      ledger.recordReceipt(receipt, { tier: 'tier-1' });
      const plan: DagPlan = {
        goal: 'Build greeting utility',
        tasks: [
          {
            id: 'task-1',
            title: 'Greeting helper',
            goal: 'Create greeting helper',
            skillPack: 'software-engineering',
            dependsOn: [],
            inputs: [],
            expectedOutputs: [{ path: 'src/greet.ts', format: 'code' }],
            writeScope: ['src/greet.ts'],
            acceptanceCriteria: ['Exports greet(name)'],
          },
        ],
      };

      const savedState = blackboard.saveState({
        runId: 'run-2026-001',
        goal: 'Build greeting utility',
        status: 'RUNNING',
        createdAt: '2026-12-15T10:00:00.000Z',
        updatedAt: '2026-12-15T10:00:01.000Z',
        plan,
        tasks: {
          'task-1': {
            taskId: 'task-1',
            state: 'VERIFYING_SCRIPT',
            attempt: 1,
            tier: 'tier-1',
            lastPacketPath: writtenPacket.relativePath,
            lastReceiptPath: writtenReceipt.relativePath,
            lastLogPath: logWrite.relativePath,
            artifacts: [artifact],
            arbitrationUsed: false,
            updatedAt: '2026-12-15T10:00:01.000Z',
          },
        },
        budget: ledger.getSnapshot(),
      });

      const loadedState = blackboard.loadState();
      assert.deepEqual(loadedState, savedState);

      // Discover runs via static listRuns
      assert.deepEqual(RunBlackboard.listRuns(projectRoot), ['run-2026-001']);
      assert.equal(blackboard.listTaskPackets('task-1').length, 1);
      assert.equal(blackboard.listReceipts('task-1').length, 1);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('computes accurate SHA-256 fingerprints across empty, UTF-8 CJK, and large chunked binary files and detects tampering', () => {
    const projectRoot = createTempProjectRoot('sha256-accuracy');
    try {
      // Standard SHA-256 test vector for empty input
      assert.equal(
        computeBufferSha256(''),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      assert.equal(
        computeBufferSha256('abc'),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );

      const blackboard = new RunBlackboard({ projectRoot, runId: 'run-sha' });

      // Empty file
      const emptyRecord = blackboard.writeTaskArtifact('t1', 'empty.txt', '');
      assert.equal(
        emptyRecord.sha256,
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      assert.equal(emptyRecord.bytes, 0);

      // UTF-8 Chinese text
      const cjkText = '文件系统黑板 SHA-256 完整性校验测试\n第二行数据';
      const cjkRecord = blackboard.writeTaskArtifact('t1', 'nested/cjk.txt', cjkText);
      assert.equal(cjkRecord.sha256, sha256Hex(Buffer.from(cjkText, 'utf8')));
      assert.equal(cjkRecord.bytes, Buffer.byteLength(cjkText, 'utf8'));

      // Large binary buffer (> 128 KB to exercise multi-chunk fd reading)
      const largeBuf = Buffer.alloc(150_000);
      for (let i = 0; i < largeBuf.length; i += 1) {
        largeBuf[i] = (i * 31 + 7) & 0xff;
      }
      const largeRecord = blackboard.writeTaskArtifact('t1', 'blob.bin', largeBuf);
      assert.equal(largeRecord.sha256, sha256Hex(largeBuf));
      assert.equal(largeRecord.bytes, 150_000);
      assert.equal(blackboard.verifyArtifact(largeRecord).ok, true);

      // Tamper with the file on disk -> verifyArtifact MUST detect hash mismatch
      const absCjkPath = path.join(projectRoot, cjkRecord.path);
      writeFileSync(absCjkPath, `${cjkText}!`, 'utf8');
      const tamperedCheck = blackboard.verifyArtifact(cjkRecord);
      assert.equal(tamperedCheck.ok, false);
      assert.ok(tamperedCheck.reason?.includes('SHA-256') || tamperedCheck.reason?.includes('size'));

      // Missing file -> verifyArtifact MUST report failure
      rmSync(absCjkPath, { force: true });
      const missingCheck = blackboard.verifyArtifact(cjkRecord);
      assert.equal(missingCheck.ok, false);
      assert.ok(missingCheck.reason?.toLowerCase().includes('missing'));
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('blocks unsafe IDs, runId mismatches, Receipt DONE status, and directory traversal', () => {
    const projectRoot = createTempProjectRoot('blackboard-security');
    try {
      // Unsafe runId
      assert.throws(() => new RunBlackboard({ projectRoot, runId: '../escape' }));
      assert.throws(() => new RunBlackboard({ projectRoot, runId: 'a/b' }));

      const blackboard = new RunBlackboard({ projectRoot, runId: 'run-safe' });

      // Unsafe taskId
      assert.throws(() => blackboard.getPacketPath('../evil', 1));
      assert.throws(() => blackboard.writeLog('bad/task', 1, 'hello'));

      // Mismatched runId in TaskPacket
      const foreignPacket = sliceTaskPacket({
        taskId: 't1',
        runId: 'other-run',
        attempt: 1,
        skillPack: 'software-engineering',
        tier: 'tier-1',
        goal: 'Test mismatch',
        expectedOutputs: [{ path: 'out.txt', format: 'text' }],
        writeScope: ['out.txt'],
        budget: createTaskBudget(),
      });
      assert.throws(() => blackboard.writeTaskPacket(foreignPacket), /runId/i);

      // Receipt with DONE must be blocked
      assert.throws(() =>
        blackboard.writeReceipt({
          taskId: 't1',
          attempt: 1,
          workerId: 'w1',
          modelUsed: 'm1',
          // @ts-expect-error Intentionally verifying DONE status rejection on blackboard persistence
          status: 'DONE',
          artifacts: [],
          summary: 'Claiming done illegally',
          metrics: { inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1, toolCalls: 0 },
        }),
      );

      // Traversal out of artifacts/<taskId>
      assert.throws(
        () => blackboard.writeTaskArtifact('t1', '../../outside.txt', 'pwned'),
        /traversal|escape|outside/i,
      );

      // Recording artifact outside projectRoot
      const outsideFile = path.join(os.tmpdir(), `agentboss-outside-${Date.now()}.txt`);
      writeFileSync(outsideFile, 'secret', 'utf8');
      try {
        assert.throws(
          () => blackboard.recordArtifact(outsideFile),
          /outside|escape|relative/i,
        );
      } finally {
        rmSync(outsideFile, { force: true });
      }
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('Milestone 5: Mock Worker integration (disk-only logs + retry packet slicing)', () => {
  it('isolates verbose Mock Worker logs to disk and compresses retry rejection into <= 500-token TaskPacket', () => {
    const projectRoot = createTempProjectRoot('mock-worker-e2e');
    try {
      const blackboard = new RunBlackboard({
        projectRoot,
        runId: 'run-mock-e2e',
      });

      const verboseRawStdout =
        'RAW_WORKER_CHAIN_OF_THOUGHT_DO_NOT_LEAK\n' +
        'Compiling step...\n'.repeat(200) +
        'Finished local edits.\n';

      // Deterministic Mock Worker simulating attempt 1 -> Gate 2 rejection -> attempt 2
      const runMockWorker = (packet: TaskPacket): Receipt => {
        // Persist packet before execution
        blackboard.writeTaskPacket(packet);

        // Raw verbose logs go ONLY to disk
        const logInfo = blackboard.writeLog(
          packet.taskId,
          packet.attempt,
          `[attempt ${packet.attempt}] ${verboseRawStdout}`,
        );

        const content =
          packet.attempt === 1
            ? '{"status":"draft"}'
            : '{"status":"verified","records":42,"cleaned":true}';

        const artifact = blackboard.writeTaskArtifact(
          packet.taskId,
          'result.json',
          content,
          `Attempt ${packet.attempt} JSON artifact`,
        );

        const receipt: Receipt = {
          taskId: packet.taskId,
          attempt: packet.attempt,
          workerId: 'mock-worker-deterministic',
          modelUsed: packet.tier === 'tier-1' ? 'mock-fast' : 'mock-strong',
          status: 'SUBMITTED',
          artifacts: [artifact],
          summary: `Produced ${artifact.path} on attempt ${packet.attempt}`,
          logPath: logInfo.relativePath,
          metrics: {
            inputTokens: packet.estimatedTokens,
            outputTokens: 48,
            costUsd: 0.0005,
            durationMs: 15,
            toolCalls: 1,
          },
        };

        blackboard.writeReceipt(receipt);
        return receipt;
      };

      // Attempt 1
      const packet1 = sliceTaskPacket({
        taskId: 'task-clean-json',
        runId: 'run-mock-e2e',
        attempt: 1,
        skillPack: 'tabular-data-cleaning',
        tier: 'tier-1',
        goal: 'Clean input dataset and emit summary JSON',
        expectedOutputs: [
          {
            path: '.agentboss/runs/run-mock-e2e/artifacts/task-clean-json/result.json',
            format: 'json',
            description: 'Cleaned summary JSON with records count and cleaned flag',
          },
        ],
        writeScope: ['.agentboss/runs/run-mock-e2e/artifacts/task-clean-json/**'],
        acceptanceCriteria: ['Valid JSON with records and cleaned fields'],
        budget: createTaskBudget(),
      });

      const receipt1 = runMockWorker(packet1);
      assert.equal(receipt1.status, 'SUBMITTED');
      assert.equal(receipt1.logPath, '.agentboss/runs/run-mock-e2e/logs/task-clean-json.attempt-1.log');

      // Raw log is strictly on disk and NEVER inside packet1 or receipt1 summary
      const persistedLog1 = readFileSync(
        path.join(projectRoot, receipt1.logPath ?? ''),
        'utf8',
      );
      assert.equal(persistedLog1.includes('RAW_WORKER_CHAIN_OF_THOUGHT_DO_NOT_LEAK'), true);
      assert.equal(JSON.stringify(packet1).includes('RAW_WORKER_CHAIN_OF_THOUGHT_DO_NOT_LEAK'), false);
      assert.equal(receipt1.summary.includes('RAW_WORKER_CHAIN_OF_THOUGHT_DO_NOT_LEAK'), false);

      // Gate 1 / Blind QA rejects attempt 1 with a verbose defect list -> slice attempt 2 packet
      const rejectionSummary = formatRejectionSummary(
        [
          'Missing required key "records" in result.json',
          'Missing required key "cleaned" in result.json',
          'Draft status value is not allowed in final output',
        ],
        'Gate 1 json_valid rejected',
      );

      const packet2 = sliceTaskPacket({
        taskId: 'task-clean-json',
        runId: 'run-mock-e2e',
        attempt: 2,
        skillPack: 'tabular-data-cleaning',
        tier: 'tier-2',
        goal: 'Clean input dataset and emit summary JSON',
        expectedOutputs: [
          {
            path: '.agentboss/runs/run-mock-e2e/artifacts/task-clean-json/result.json',
            format: 'json',
            description: 'Cleaned summary JSON with records count and cleaned flag',
          },
        ],
        writeScope: ['.agentboss/runs/run-mock-e2e/artifacts/task-clean-json/**'],
        acceptanceCriteria: ['Valid JSON with records and cleaned fields'],
        lastRejection: rejectionSummary,
        budget: createTaskBudget(),
      });

      assert.ok(packet2.estimatedTokens <= MAX_TASK_PACKET_TOKENS);
      assert.equal(JSON.stringify(packet2).includes('RAW_WORKER_CHAIN_OF_THOUGHT_DO_NOT_LEAK'), false);
      assert.ok(packet2.lastRejection?.includes('records'));

      const receipt2 = runMockWorker(packet2);
      assert.equal(receipt2.attempt, 2);
      assert.equal(receipt2.artifacts.length, 1);
      const finalArtifact = receipt2.artifacts[0];
      assert.ok(finalArtifact !== undefined);
      assert.equal(blackboard.verifyArtifact(finalArtifact).ok, true);
      assert.notEqual(receipt2.artifacts[0]?.sha256, receipt1.artifacts[0]?.sha256);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
