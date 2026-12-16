import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import {
  BlindQaVerdictSchema,
  DagPlanSchema,
  MAX_RECEIPT_TOKENS,
  MAX_TASK_PACKET_TOKENS,
  RECEIPT_STATUSES,
  ReceiptSchema,
  ScriptCheckRuleSchema,
  TASK_STATES,
  TaskPacketSchema,
  TaskStateSchema,
  parseBlindQaVerdict,
  parseDagPlan,
  parseReceipt,
  parseTaskPacket,
  type DagPlanInput,
  type Receipt,
} from '../src/index.js';

function createValidTaskPacket() {
  return {
    taskId: 'task-auth-01',
    runId: 'run-20261214-001',
    attempt: 1,
    skillPack: 'software-engineering',
    tier: 'tier-1' as const,
    goal: 'Implement strict protocol schema validation with Zod.',
    inputs: [
      {
        path: 'SPEC.md',
        summary: 'System architecture and JSON schema definitions.',
        readOnly: true as const,
      },
    ],
    expectedOutputs: [
      {
        path: 'src/types/protocol.ts',
        format: 'code' as const,
        description: 'Zod protocol schemas and inferred TypeScript types.',
      },
    ],
    writeScope: ['src/types/protocol.ts'],
    acceptanceCriteria: [
      'TaskPacket enforces estimatedTokens <= 500',
      'Receipt status strictly forbids DONE',
    ],
    budget: {
      maxTokens: 16_000,
      maxUsd: 0.25,
      timeoutSec: 180,
      idleTimeoutSec: 45,
      maxRepeatedErrors: 3,
    },
    estimatedTokens: 320,
  };
}

function createValidReceipt() {
  return {
    taskId: 'task-auth-01',
    attempt: 1,
    workerId: 'worker-api-01',
    modelUsed: 'deepseek-chat',
    status: 'SUBMITTED' as const,
    artifacts: [
      {
        path: 'src/types/protocol.ts',
        sha256: 'a'.repeat(64),
        bytes: 4096,
        brief: 'Strict Zod protocol schema module',
      },
    ],
    summary: 'Implemented TaskPacket, Receipt, BlindQaVerdict, and DagPlan schemas.',
    logPath: '.agentboss/runs/run-20261214-001/logs/task-auth-01.attempt-1.log',
    metrics: {
      inputTokens: 480,
      outputTokens: 610,
      costUsd: 0.0042,
      durationMs: 2450,
      toolCalls: 3,
    },
  };
}

function createValidDagPlan(): DagPlanInput {
  return {
    planId: 'plan-001',
    goal: 'Build and verify user profile CSV cleaner pipeline.',
    summary: 'Clean raw CSV data in parallel then synthesize final summary report.',
    maxTotalUsd: 2.0,
    maxConcurrency: 3,
    tasks: [
      {
        id: 'clean-csv',
        title: 'Clean raw customer CSV',
        goal: 'Normalize dates and strip invalid rows from raw customer export.',
        skillPack: 'tabular-data-cleaning',
        dependsOn: [],
        tier: 'tier-1',
        engine: 'api',
        isolation: 'task-sandbox',
        inputs: [
          {
            path: 'data/raw.csv',
            summary: 'Raw customer export with malformed dates.',
            readOnly: true,
          },
        ],
        expectedOutputs: [
          {
            path: 'artifacts/clean-csv/customers.csv',
            format: 'csv',
            description: 'Cleaned CSV table.',
          },
        ],
        writeScope: ['artifacts/clean-csv/**'],
        acceptanceCriteria: [
          'Output CSV has id,email,created_at columns',
          'Zero empty cells in required columns',
        ],
        scriptChecks: [
          { type: 'file_exists', path: 'artifacts/clean-csv/customers.csv' },
          {
            type: 'csv_schema',
            path: 'artifacts/clean-csv/customers.csv',
            requiredColumns: ['id', 'email', 'created_at'],
            minRows: 1,
            allowEmptyCells: false,
          },
        ],
        blindQaEnabled: true,
        maxRetries: 2,
        budget: {
          maxTokens: 12_000,
          maxUsd: 0.2,
        },
      },
      {
        id: 'write-report',
        title: 'Write cleaning summary report',
        goal: 'Generate markdown quality audit report from cleaned CSV.',
        skillPack: 'tabular-data-cleaning',
        dependsOn: ['clean-csv'],
        expectedOutputs: [
          {
            path: 'artifacts/write-report/report.md',
            format: 'markdown',
          },
        ],
        writeScope: ['artifacts/write-report/**'],
        acceptanceCriteria: ['Summarizes row counts and removed anomalies'],
      },
    ],
  };
}

describe('Milestone 2: Protocol constants and FSM task states', () => {
  it('exports hard token ceilings and complete 12-state FSM enum from SPEC §3 & §4', () => {
    assert.equal(MAX_TASK_PACKET_TOKENS, 500);
    assert.equal(MAX_RECEIPT_TOKENS, 200);
    assert.deepEqual([...RECEIPT_STATUSES], ['SUBMITTED', 'BLOCKED', 'FAILED']);
    const receiptStatusList: readonly string[] = RECEIPT_STATUSES;
    assert.equal(receiptStatusList.includes('DONE'), false);

    const expectedStates = [
      'PENDING',
      'READY',
      'LOCK_WAITING',
      'RUNNING',
      'VERIFYING_SCRIPT',
      'VERIFYING_BLIND_QA',
      'MERGING',
      'RETRY_SCHEDULED',
      'ARBITRATING',
      'DONE',
      'CIRCUIT_BROKEN',
      'FAILED',
    ];
    assert.deepEqual([...TASK_STATES], expectedStates);
    for (const state of expectedStates) {
      assert.equal(TaskStateSchema.parse(state), state);
    }
    assert.equal(TaskStateSchema.safeParse('SKIPPED').success, false);
  });
});

describe('Milestone 2: TaskPacket schema (< 500 Tokens hard ceiling)', () => {
  it('accepts a valid TaskPacket with optional fields and all supported output formats', () => {
    const packet = {
      ...createValidTaskPacket(),
      tier: 'tier-2' as const,
      lastRejection: 'Gate 1 failed: missing export in protocol.ts',
      expectedOutputs: [
        { path: 'a.ts', format: 'code' as const },
        { path: 'b.md', format: 'markdown' as const },
        { path: 'c.json', format: 'json' as const },
        { path: 'd.csv', format: 'csv' as const },
        { path: 'e.txt', format: 'text' as const },
        { path: 'f.bin', format: 'any' as const, description: 'Binary payload' },
      ],
      estimatedTokens: 500,
    };

    const parsed = parseTaskPacket(packet);
    assert.equal(parsed.estimatedTokens, 500);
    assert.equal(parsed.tier, 'tier-2');
    assert.equal(parsed.expectedOutputs.length, 6);
  });

  it('rejects TaskPacket when estimatedTokens exceeds 500 or is below 1', () => {
    const overBudget = { ...createValidTaskPacket(), estimatedTokens: 501 };
    assert.throws(() => parseTaskPacket(overBudget), z.ZodError);

    const wayOverBudget = { ...createValidTaskPacket(), estimatedTokens: 2048 };
    assert.equal(TaskPacketSchema.safeParse(wayOverBudget).success, false);

    const zeroTokens = { ...createValidTaskPacket(), estimatedTokens: 0 };
    assert.equal(TaskPacketSchema.safeParse(zeroTokens).success, false);

    const floatTokens = { ...createValidTaskPacket(), estimatedTokens: 120.5 };
    assert.equal(TaskPacketSchema.safeParse(floatTokens).success, false);
  });

  it('rejects unknown fields including forbidden chatHistory injection', () => {
    const withChatHistory = {
      ...createValidTaskPacket(),
      chatHistory: [{ role: 'user', content: 'full conversation dump' }],
    };
    assert.equal(TaskPacketSchema.safeParse(withChatHistory).success, false);

    const withNestedUnknown = {
      ...createValidTaskPacket(),
      budget: {
        ...createValidTaskPacket().budget,
        extraAllowance: 999,
      },
    };
    assert.equal(TaskPacketSchema.safeParse(withNestedUnknown).success, false);
  });

  it('rejects tier-0, non-readOnly inputs, and field boundary violations', () => {
    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), tier: 'tier-0' }).success,
      false,
    );

    assert.equal(
      TaskPacketSchema.safeParse({
        ...createValidTaskPacket(),
        inputs: [{ path: 'README.md', summary: 'Writable attempt', readOnly: false }],
      }).success,
      false,
    );

    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), attempt: 0 }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), attempt: 11 }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), goal: '' }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), goal: 'x'.repeat(361) }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), expectedOutputs: [] }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...createValidTaskPacket(), writeScope: [] }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({
        ...createValidTaskPacket(),
        acceptanceCriteria: ['1', '2', '3', '4', '5', '6', '7'],
      }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({
        ...createValidTaskPacket(),
        lastRejection: 'r'.repeat(301),
      }).success,
      false,
    );
  });

  it('enforces strict budget thresholds on TaskPacket', () => {
    const base = createValidTaskPacket();
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, maxTokens: 499 } }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, maxUsd: 0 } }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, maxUsd: -0.01 } }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({
        ...base,
        budget: { ...base.budget, maxUsd: Number.POSITIVE_INFINITY },
      }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, timeoutSec: 4 } }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, timeoutSec: 1801 } }).success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, idleTimeoutSec: 4 } })
        .success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, idleTimeoutSec: 601 } })
        .success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, maxRepeatedErrors: 0 } })
        .success,
      false,
    );
    assert.equal(
      TaskPacketSchema.safeParse({ ...base, budget: { ...base.budget, maxRepeatedErrors: 11 } })
        .success,
      false,
    );
  });
});

describe('Milestone 2: Receipt schema (hard-forbids DONE status)', () => {
  it('accepts SUBMITTED, BLOCKED, and FAILED receipts with valid SHA-256 and metrics', () => {
    const submitted = parseReceipt(createValidReceipt());
    assert.equal(submitted.status, 'SUBMITTED');

    const blocked = parseReceipt({
      ...createValidReceipt(),
      status: 'BLOCKED',
      artifacts: [],
      blockReason: 'Missing API credential in environment',
    });
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.blockReason, 'Missing API credential in environment');

    const failed = parseReceipt({
      ...createValidReceipt(),
      status: 'FAILED',
      artifacts: [],
      metrics: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 100,
        toolCalls: 0,
      },
    });
    assert.equal(failed.status, 'FAILED');
  });

  it('hard-blocks Receipt.status === DONE at both compile-time and runtime', () => {
    // Intentional compile-time check that TypeScript rejects 'DONE' on Receipt['status'].
    // @ts-expect-error Worker receipts are architecturally forbidden from declaring DONE.
    const illegalCompileTimeStatus: Receipt['status'] = 'DONE';
    assert.equal(illegalCompileTimeStatus, 'DONE');

    const forgedDoneReceipt = {
      ...createValidReceipt(),
      status: 'DONE',
    };
    assert.equal(ReceiptSchema.safeParse(forgedDoneReceipt).success, false);
    assert.throws(() => parseReceipt(forgedDoneReceipt), z.ZodError);
  });

  it('rejects malformed SHA-256 fingerprints, negative metrics, and extra fields', () => {
    const badShaUpper = {
      ...createValidReceipt(),
      artifacts: [{ path: 'a.ts', sha256: 'A'.repeat(64), bytes: 10, brief: 'Upper hex' }],
    };
    assert.equal(ReceiptSchema.safeParse(badShaUpper).success, false);

    const badShaLength = {
      ...createValidReceipt(),
      artifacts: [{ path: 'a.ts', sha256: 'a'.repeat(63), bytes: 10, brief: 'Too short' }],
    };
    assert.equal(ReceiptSchema.safeParse(badShaLength).success, false);

    const negativeBytes = {
      ...createValidReceipt(),
      artifacts: [{ path: 'a.ts', sha256: 'b'.repeat(64), bytes: -1, brief: 'Negative' }],
    };
    assert.equal(ReceiptSchema.safeParse(negativeBytes).success, false);

    const negativeCost = {
      ...createValidReceipt(),
      metrics: { ...createValidReceipt().metrics, costUsd: -0.01 },
    };
    assert.equal(ReceiptSchema.safeParse(negativeCost).success, false);

    const extraField = {
      ...createValidReceipt(),
      reasoningTrace: 'Worker excuse should never be accepted on Receipt',
    };
    assert.equal(ReceiptSchema.safeParse(extraField).success, false);
  });
});

describe('Milestone 2: BlindQaVerdict schema', () => {
  it('accepts valid PASS and REJECT verdicts', () => {
    const passVerdict = parseBlindQaVerdict({
      verdict: 'PASS',
      score: 94,
      defects: [],
      summary: 'Deliverable satisfies all acceptance criteria with clean boundary checks.',
    });
    assert.equal(passVerdict.verdict, 'PASS');
    assert.equal(passVerdict.score, 94);

    const rejectVerdict = parseBlindQaVerdict({
      verdict: 'REJECT',
      score: 42,
      defects: ['Output CSV contains empty email cells in row 3 and row 7.'],
      summary: 'Rejected due to uncleaned empty cells in required column.',
    });
    assert.equal(rejectVerdict.verdict, 'REJECT');
    assert.equal(rejectVerdict.defects.length, 1);
  });

  it('rejects REJECT verdict without defects, out-of-range scores, and unknown fields', () => {
    assert.throws(
      () =>
        parseBlindQaVerdict({
          verdict: 'REJECT',
          score: 30,
          defects: [],
          summary: 'Rejected with no actionable defect list.',
        }),
      z.ZodError,
    );

    assert.equal(
      BlindQaVerdictSchema.safeParse({
        verdict: 'PASS',
        score: 101,
        defects: [],
        summary: 'Score exceeds 100.',
      }).success,
      false,
    );

    assert.equal(
      BlindQaVerdictSchema.safeParse({
        verdict: 'PASS',
        score: -1,
        defects: [],
        summary: 'Negative score.',
      }).success,
      false,
    );

    // Audit Hardening #1: PASS verdict with non-empty defects must be rejected.
    assert.equal(
      BlindQaVerdictSchema.safeParse({
        verdict: 'PASS',
        score: 85,
        defects: ['Core logic missing'],
        summary: 'Contradictory pass with defects.',
      }).success,
      false,
    );

    assert.equal(
      BlindQaVerdictSchema.safeParse({
        verdict: 'PASS',
        score: 88.5,
        defects: [],
        summary: 'Non-integer score.',
      }).success,
      false,
    );

    assert.equal(
      BlindQaVerdictSchema.safeParse({
        verdict: 'APPROVED',
        score: 90,
        defects: [],
        summary: 'Invalid enum value.',
      }).success,
      false,
    );

    assert.equal(
      BlindQaVerdictSchema.safeParse({
        verdict: 'PASS',
        score: 95,
        defects: [],
        summary: 'Extra field test.',
        workerStdout: 'Must not exist',
      }).success,
      false,
    );
  });
});

describe('Milestone 2: DagPlan and ScriptCheckRule schemas', () => {
  it('accepts a valid multi-task DagPlan and all 7 Gate 1 ScriptCheckRule variants', () => {
    const plan = parseDagPlan(createValidDagPlan());
    assert.equal(plan.tasks.length, 2);
    assert.equal(plan.tasks[0]?.id, 'clean-csv');
    assert.deepEqual(plan.tasks[1]?.dependsOn, ['clean-csv']);

    const allRules = [
      { type: 'file_exists', path: 'out/report.md' },
      { type: 'min_bytes', path: 'out/report.md', minBytes: 128 },
      { type: 'json_valid', path: 'out/data.json', requiredKeys: ['items', 'total'] },
      {
        type: 'csv_schema',
        path: 'out/clean.csv',
        requiredColumns: ['id', 'name'],
        minRows: 2,
        allowEmptyCells: false,
      },
      { type: 'regex_match', path: 'out/script.md', pattern: '^## Hook', flags: 'm', mustMatch: true },
      { type: 'command', command: 'pnpm', args: ['test'], timeoutSec: 120 },
      { type: 'urls_alive', path: 'out/research.md', minUrls: 2, timeoutSec: 10 },
    ];
    for (const rule of allRules) {
      const parsedRule = ScriptCheckRuleSchema.parse(rule);
      assert.equal(parsedRule.type, rule.type);
    }

    assert.equal(
      ScriptCheckRuleSchema.safeParse({ type: 'shell_exec', command: 'rm -rf /' }).success,
      false,
    );
    assert.equal(
      ScriptCheckRuleSchema.safeParse({ type: 'min_bytes', path: 'out/a.txt', minBytes: 0 })
        .success,
      false,
    );
    assert.equal(
      ScriptCheckRuleSchema.safeParse({
        type: 'command',
        command: 'pnpm',
        timeoutSec: 4,
      }).success,
      false,
    );
    assert.equal(
      ScriptCheckRuleSchema.safeParse({
        type: 'file_exists',
        path: 'out/a.txt',
        extraField: true,
      }).success,
      false,
    );
  });

  it('rejects empty task list, oversized task list, and unsafe task IDs', () => {
    assert.throws(() => parseDagPlan({ ...createValidDagPlan(), tasks: [] }), z.ZodError);

    const tooManyTasks = Array.from({ length: 33 }, (_, index) => ({
      id: `task-${index + 1}`,
      title: `Task ${index + 1}`,
      goal: `Complete task ${index + 1}`,
      skillPack: 'software-engineering',
      dependsOn: [],
      expectedOutputs: [{ path: `out/${index + 1}.txt`, format: 'text' as const }],
      writeScope: [`out/${index + 1}.txt`],
      acceptanceCriteria: ['File exists'],
    }));
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), tasks: tooManyTasks }).success,
      false,
    );

    const unsafeIdPlan = createValidDagPlan();
    const firstTask = unsafeIdPlan.tasks[0];
    assert.ok(firstTask !== undefined);
    unsafeIdPlan.tasks[0] = { ...firstTask, id: '../escape' };
    assert.equal(DagPlanSchema.safeParse(unsafeIdPlan).success, false);
  });

  it('rejects duplicate task IDs, self-dependencies, missing dependencies, and duplicate dependsOn', () => {
    const duplicateIds = createValidDagPlan();
    const secondTaskDup = duplicateIds.tasks[1];
    assert.ok(secondTaskDup !== undefined);
    duplicateIds.tasks[1] = {
      ...secondTaskDup,
      id: 'clean-csv',
      dependsOn: [],
    };
    assert.equal(DagPlanSchema.safeParse(duplicateIds).success, false);

    const selfDep = createValidDagPlan();
    const firstTaskSelf = selfDep.tasks[0];
    assert.ok(firstTaskSelf !== undefined);
    selfDep.tasks[0] = {
      ...firstTaskSelf,
      dependsOn: ['clean-csv'],
    };
    assert.equal(DagPlanSchema.safeParse(selfDep).success, false);

    const missingDep = createValidDagPlan();
    const secondTaskMissing = missingDep.tasks[1];
    assert.ok(secondTaskMissing !== undefined);
    missingDep.tasks[1] = {
      ...secondTaskMissing,
      dependsOn: ['non-existent-task'],
    };
    assert.equal(DagPlanSchema.safeParse(missingDep).success, false);

    const duplicateDep = createValidDagPlan();
    const secondTaskDupDep = duplicateDep.tasks[1];
    assert.ok(secondTaskDupDep !== undefined);
    duplicateDep.tasks[1] = {
      ...secondTaskDupDep,
      dependsOn: ['clean-csv', 'clean-csv'],
    };
    assert.equal(DagPlanSchema.safeParse(duplicateDep).success, false);
  });

  it('rejects DagPlan boundary violations on budgets, concurrency, retries, and extra properties', () => {
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), goal: '' }).success,
      false,
    );
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), goal: 'g'.repeat(501) }).success,
      false,
    );
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), maxTotalUsd: 0 }).success,
      false,
    );
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), maxConcurrency: 0 }).success,
      false,
    );
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), maxConcurrency: 17 }).success,
      false,
    );
    assert.equal(
      DagPlanSchema.safeParse({ ...createValidDagPlan(), unexpectedKey: true }).success,
      false,
    );

    const badRetries = createValidDagPlan();
    const firstTaskRetries = badRetries.tasks[0];
    assert.ok(firstTaskRetries !== undefined);
    badRetries.tasks[0] = { ...firstTaskRetries, maxRetries: 6 };
    assert.equal(DagPlanSchema.safeParse(badRetries).success, false);

    const badCriteria = createValidDagPlan();
    const firstTaskCriteria = badCriteria.tasks[0];
    assert.ok(firstTaskCriteria !== undefined);
    badCriteria.tasks[0] = { ...firstTaskCriteria, acceptanceCriteria: [] };
    assert.equal(DagPlanSchema.safeParse(badCriteria).success, false);
  });
});
