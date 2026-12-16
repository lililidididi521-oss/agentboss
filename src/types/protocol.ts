import { z } from 'zod';

export const MAX_TASK_PACKET_TOKENS = 500;
export const MAX_RECEIPT_TOKENS = 200;

export const MODEL_TIERS = ['tier-0', 'tier-1', 'tier-2'] as const;
export const WORKER_TIERS = ['tier-1', 'tier-2'] as const;
export const WORKER_ENGINES = ['api', 'cli', 'mock'] as const;
export const ISOLATION_MODES = ['git-worktree', 'write-scope-lock', 'task-sandbox'] as const;
export const OUTPUT_FORMATS = ['code', 'markdown', 'json', 'csv', 'text', 'any'] as const;

// Security invariant (SPEC §4.2): Worker receipts are strictly forbidden from declaring DONE.
export const RECEIPT_STATUSES = ['SUBMITTED', 'BLOCKED', 'FAILED'] as const;
export const BLIND_QA_VERDICTS = ['PASS', 'REJECT'] as const;

export const TASK_STATES = [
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
] as const;

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/u;
const SAFE_TASK_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

export const ModelTierSchema = z.enum(MODEL_TIERS);
export const WorkerTierSchema = z.enum(WORKER_TIERS);
export const WorkerEngineSchema = z.enum(WORKER_ENGINES);
export const IsolationModeSchema = z.enum(ISOLATION_MODES);
export const OutputFormatSchema = z.enum(OUTPUT_FORMATS);
export const ReceiptStatusSchema = z.enum(RECEIPT_STATUSES);
export const BlindQaVerdictKindSchema = z.enum(BLIND_QA_VERDICTS);
export const TaskStateSchema = z.enum(TASK_STATES);

export type ModelTier = z.infer<typeof ModelTierSchema>;
export type WorkerTier = z.infer<typeof WorkerTierSchema>;
export type WorkerEngine = z.infer<typeof WorkerEngineSchema>;
export type IsolationMode = z.infer<typeof IsolationModeSchema>;
export type OutputFormat = z.infer<typeof OutputFormatSchema>;
export type ReceiptStatus = z.infer<typeof ReceiptStatusSchema>;
export type BlindQaVerdictKind = z.infer<typeof BlindQaVerdictKindSchema>;
export type TaskState = z.infer<typeof TaskStateSchema>;

export const TaskInputRefSchema = z.strictObject({
  path: z.string().min(1),
  summary: z.string().max(120),
  readOnly: z.literal(true),
});

export type TaskInputRef = z.infer<typeof TaskInputRefSchema>;

export const ExpectedOutputSchema = z.strictObject({
  path: z.string().min(1),
  format: OutputFormatSchema,
  description: z.string().max(100).optional(),
});

export type ExpectedOutput = z.infer<typeof ExpectedOutputSchema>;

export const TaskBudgetSchema = z.strictObject({
  maxTokens: z.number().int().min(500),
  maxUsd: z.number().finite().gt(0),
  timeoutSec: z.number().int().min(5).max(1800),
  idleTimeoutSec: z.number().int().min(5).max(600),
  maxRepeatedErrors: z.number().int().min(1).max(10),
});

export type TaskBudget = z.infer<typeof TaskBudgetSchema>;

export const TaskBudgetOverrideSchema = z.strictObject({
  maxTokens: z.number().int().min(500).optional(),
  maxUsd: z.number().finite().gt(0).optional(),
  timeoutSec: z.number().int().min(5).max(1800).optional(),
  idleTimeoutSec: z.number().int().min(5).max(600).optional(),
  maxRepeatedErrors: z.number().int().min(1).max(10).optional(),
});

export type TaskBudgetOverride = z.infer<typeof TaskBudgetOverrideSchema>;

export const TaskPacketSchema = z.strictObject({
  taskId: z.string().min(1).max(64),
  runId: z.string().min(1).max(64),
  attempt: z.number().int().min(1).max(10),
  skillPack: z.string().min(1).max(64),
  tier: WorkerTierSchema,
  goal: z.string().min(1).max(360),
  inputs: z.array(TaskInputRefSchema).max(8),
  expectedOutputs: z.array(ExpectedOutputSchema).min(1).max(8),
  writeScope: z.array(z.string().min(1)).min(1),
  acceptanceCriteria: z.array(z.string().min(1).max(120)).max(6),
  lastRejection: z.string().max(300).optional(),
  budget: TaskBudgetSchema,
  estimatedTokens: z.number().int().min(1).max(MAX_TASK_PACKET_TOKENS),
});

export type TaskPacket = z.infer<typeof TaskPacketSchema>;

export const ArtifactRecordSchema = z.strictObject({
  path: z.string().min(1),
  sha256: z
    .string()
    .regex(SHA256_HEX_REGEX, 'Expected 64-character lowercase hexadecimal SHA-256 digest'),
  bytes: z.number().int().min(0),
  brief: z.string().max(120),
});

export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const ExecutionMetricsSchema = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  costUsd: z.number().finite().min(0),
  durationMs: z.number().int().min(0),
  toolCalls: z.number().int().min(0),
});

export type ExecutionMetrics = z.infer<typeof ExecutionMetricsSchema>;

export const ReceiptSchema = z.strictObject({
  taskId: z.string().min(1).max(64),
  attempt: z.number().int().min(1),
  workerId: z.string().min(1).max(64),
  modelUsed: z.string().min(1).max(100),
  status: ReceiptStatusSchema,
  artifacts: z.array(ArtifactRecordSchema),
  summary: z.string().min(1).max(360),
  blockReason: z.string().max(240).optional(),
  logPath: z.string().min(1).optional(),
  metrics: ExecutionMetricsSchema,
});

export type Receipt = z.infer<typeof ReceiptSchema>;

export const BlindQaVerdictSchema = z
  .strictObject({
    verdict: BlindQaVerdictKindSchema,
    score: z.number().int().min(0).max(100),
    defects: z.array(z.string().min(1).max(200)),
    summary: z.string().min(1).max(320),
  })
  .superRefine((value, ctx) => {
    if (value.verdict === 'REJECT' && value.defects.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['defects'],
        message: 'REJECT verdict must include at least one structured defect',
      });
    }
    if (value.verdict === 'PASS' && value.defects.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['defects'],
        message: 'PASS verdict must not contain unresolved defects',
      });
    }
  });

export type BlindQaVerdict = z.infer<typeof BlindQaVerdictSchema>;

export const ScriptCheckRuleSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('file_exists'),
      path: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
    }),
    z.strictObject({
      type: z.literal('min_bytes'),
      path: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
      minBytes: z.number().int().min(1),
    }),
    z.strictObject({
      type: z.literal('json_valid'),
      path: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
      requiredKeys: z.array(z.string().min(1)).max(32).optional(),
    }),
    z.strictObject({
      type: z.literal('csv_schema'),
      path: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
      requiredColumns: z.array(z.string().min(1)).max(64).optional(),
      minRows: z.number().int().min(0).optional(),
      allowEmptyCells: z.boolean().optional(),
    }),
    z.strictObject({
      type: z.literal('regex_match'),
      path: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
      pattern: z.string().min(1),
      flags: z.string().max(8).optional(),
      mustMatch: z.boolean().optional(),
    }),
    z.strictObject({
      type: z.literal('command'),
      command: z.string().min(1),
      args: z.array(z.string()).max(32).optional(),
      timeoutSec: z.number().int().min(5).max(600).optional(),
      cwd: z.string().min(1).optional(),
    }),
    z.strictObject({
      type: z.literal('urls_alive'),
      path: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
      minUrls: z.number().int().min(0).optional(),
      timeoutSec: z.number().int().min(1).max(60).optional(),
      requiredKeywords: z.array(z.string().min(1).max(120)).max(16).optional(),
      maxBodyBytes: z.number().int().min(1_024).max(256_000).optional(),
    }),
  ])
  .superRefine((rule, ctx) => {
    if (rule.type !== 'command' && rule.path === undefined && rule.target === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['target'],
        message: `Script check rule "${rule.type}" requires either "target" or "path"`,
      });
    }
  });

export type ScriptCheckRule = z.infer<typeof ScriptCheckRuleSchema>;

export const DagTaskNodeSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(SAFE_TASK_ID_REGEX, 'Task ID must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/'),
  title: z.string().min(1).max(120),
  goal: z.string().min(1).max(360),
  skillPack: z.string().min(1).max(64),
  dependsOn: z.array(z.string().min(1).max(64)).max(16).default([]),
  tier: WorkerTierSchema.optional(),
  engine: WorkerEngineSchema.optional(),
  isolation: IsolationModeSchema.optional(),
  inputs: z.array(TaskInputRefSchema).max(8).default([]),
  expectedOutputs: z.array(ExpectedOutputSchema).min(1).max(8),
  writeScope: z.array(z.string().min(1)).min(1),
  acceptanceCriteria: z.array(z.string().min(1).max(120)).min(1).max(6),
  scriptChecks: z.array(ScriptCheckRuleSchema).max(12).optional(),
  blindQaEnabled: z.boolean().optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  budget: TaskBudgetOverrideSchema.optional(),
});

export type DagTaskNode = z.infer<typeof DagTaskNodeSchema>;
export type DagTaskNodeInput = z.input<typeof DagTaskNodeSchema>;

export const DagPlanSchema = z
  .strictObject({
    planId: z.string().min(1).max(64).optional(),
    goal: z.string().min(1).max(500),
    summary: z.string().min(1).max(360).optional(),
    tasks: z.array(DagTaskNodeSchema).min(1).max(32),
    maxTotalUsd: z.number().finite().gt(0).optional(),
    maxConcurrency: z.number().int().min(1).max(16).optional(),
  })
  .superRefine((plan, ctx) => {
    const taskIds = new Set<string>();

    for (let index = 0; index < plan.tasks.length; index += 1) {
      const task = plan.tasks[index];
      if (task === undefined) {
        continue;
      }
      if (taskIds.has(task.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', index, 'id'],
          message: `Duplicate task ID "${task.id}" in DagPlan`,
        });
      }
      taskIds.add(task.id);
    }

    for (let index = 0; index < plan.tasks.length; index += 1) {
      const task = plan.tasks[index];
      if (task === undefined) {
        continue;
      }
      const seenDeps = new Set<string>();
      for (let depIndex = 0; depIndex < task.dependsOn.length; depIndex += 1) {
        const depId = task.dependsOn[depIndex];
        if (depId === undefined) {
          continue;
        }
        if (depId === task.id) {
          ctx.addIssue({
            code: 'custom',
            path: ['tasks', index, 'dependsOn', depIndex],
            message: `Task "${task.id}" cannot depend on itself`,
          });
          continue;
        }
        if (seenDeps.has(depId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['tasks', index, 'dependsOn', depIndex],
            message: `Duplicate dependency "${depId}" in task "${task.id}"`,
          });
          continue;
        }
        seenDeps.add(depId);
        if (!taskIds.has(depId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['tasks', index, 'dependsOn', depIndex],
            message: `Task "${task.id}" references unknown dependency "${depId}"`,
          });
        }
      }
    }
  });

export type DagPlan = z.infer<typeof DagPlanSchema>;
export type DagPlanInput = z.input<typeof DagPlanSchema>;

export function parseTaskPacket(input: unknown): TaskPacket {
  return TaskPacketSchema.parse(input);
}

export function parseReceipt(input: unknown): Receipt {
  return ReceiptSchema.parse(input);
}

export function parseBlindQaVerdict(input: unknown): BlindQaVerdict {
  return BlindQaVerdictSchema.parse(input);
}

export function parseDagPlan(input: unknown): DagPlan {
  return DagPlanSchema.parse(input);
}
