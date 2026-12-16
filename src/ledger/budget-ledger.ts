import { z } from 'zod';
import {
  AgentBossConfigSchema,
  type AgentBossConfig,
} from '../config/config.js';
import type { RouteBudgetChecker } from '../router/model-router.js';
import {
  ModelTierSchema,
  ReceiptSchema,
  TaskBudgetSchema,
  WorkerTierSchema,
  type ModelTier,
  type Receipt,
  type TaskBudget,
  type WorkerTier,
} from '../types/protocol.js';

export const NANO_USD_SCALE = 1_000_000_000n;
const PRICE_PER_1M_DIVISOR = 1_000_000n;
const HALF_DIVISOR = 500_000n;
const DECIMAL_USD_REGEX = /^(\d+)(?:\.(\d+))?$/u;
const INTEGER_KEY_REGEX = /^\d+$/u;

export const BUDGET_ENTRY_CATEGORIES = [
  'orchestrator',
  'worker',
  'planner',
  'arbitrator',
  'blind-qa',
] as const;

export const BudgetEntryCategorySchema = z.enum(BUDGET_ENTRY_CATEGORIES);
export type BudgetEntryCategory = z.infer<typeof BudgetEntryCategorySchema>;

export const BUDGET_CHECK_FAILURE_CODES = [
  'RUN_BUDGET_EXCEEDED',
  'RUN_RESERVE_INSUFFICIENT',
  'TASK_TOKEN_BUDGET_EXCEEDED',
  'TASK_USD_BUDGET_EXCEEDED',
] as const;

export const BudgetCheckFailureCodeSchema = z.enum(BUDGET_CHECK_FAILURE_CODES);
export type BudgetCheckFailureCode = z.infer<typeof BudgetCheckFailureCodeSchema>;

export const BUDGET_CIRCUIT_BREAK_REASONS = ['RUN_BUDGET_EXCEEDED'] as const;
export const BudgetCircuitBreakReasonSchema = z.enum(BUDGET_CIRCUIT_BREAK_REASONS);
export type BudgetCircuitBreakReason = z.infer<typeof BudgetCircuitBreakReasonSchema>;

const NonNegativeUsdSchema = z.number().finite().min(0);
const PositiveUsdSchema = z.number().finite().gt(0);
const NonNegativeIntSchema = z.number().int().min(0);
const TaskIdSchema = z.string().min(1).max(64);
const AttemptSchema = z.number().int().min(1).max(10);
const OperationSchema = z.string().min(1).max(120);

export const BudgetLedgerOptionsSchema = z.strictObject({
  runId: z.string().min(1).max(64).default('default-run'),
  maxTotalUsd: PositiveUsdSchema.default(2.0),
  defaultTaskBudget: TaskBudgetSchema.optional(),
});

export type BudgetLedgerOptions = z.infer<typeof BudgetLedgerOptionsSchema>;
export type BudgetLedgerOptionsInput = z.input<typeof BudgetLedgerOptionsSchema>;

export const BudgetUsageInputSchema = z.strictObject({
  category: BudgetEntryCategorySchema,
  taskId: TaskIdSchema.optional(),
  attempt: AttemptSchema.optional(),
  modelUsed: z.string().min(1).max(120),
  tier: ModelTierSchema.optional(),
  operation: OperationSchema.optional(),
  inputTokens: NonNegativeIntSchema,
  outputTokens: NonNegativeIntSchema,
  costUsd: NonNegativeUsdSchema,
  durationMs: NonNegativeIntSchema.default(0),
  toolCalls: NonNegativeIntSchema.default(0),
  idempotencyKey: z.string().min(1).max(160).optional(),
  timestamp: z.string().min(1).optional(),
});

export type BudgetUsageInput = z.input<typeof BudgetUsageInputSchema>;
export type ValidatedBudgetUsageInput = z.infer<typeof BudgetUsageInputSchema>;

export const BudgetLedgerEntrySchema = z.strictObject({
  seq: z.number().int().min(1),
  timestamp: z.string().min(1),
  category: BudgetEntryCategorySchema,
  taskId: TaskIdSchema.optional(),
  attempt: AttemptSchema.optional(),
  modelUsed: z.string().min(1).max(120),
  tier: ModelTierSchema.optional(),
  operation: OperationSchema.optional(),
  inputTokens: NonNegativeIntSchema,
  outputTokens: NonNegativeIntSchema,
  totalTokens: NonNegativeIntSchema,
  costUsd: NonNegativeUsdSchema,
  durationMs: NonNegativeIntSchema,
  toolCalls: NonNegativeIntSchema,
  idempotencyKey: z.string().min(1).max(160).optional(),
});

export type BudgetLedgerEntry = z.infer<typeof BudgetLedgerEntrySchema>;

export const UsageTotalsSchema = z.strictObject({
  inputTokens: NonNegativeIntSchema,
  outputTokens: NonNegativeIntSchema,
  totalTokens: NonNegativeIntSchema,
  costUsd: NonNegativeUsdSchema,
  calls: NonNegativeIntSchema,
  durationMs: NonNegativeIntSchema,
  toolCalls: NonNegativeIntSchema,
});

export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

export const TaskUsageSummarySchema = z.strictObject({
  taskId: TaskIdSchema,
  budget: TaskBudgetSchema.optional(),
  total: UsageTotalsSchema,
  attempts: z.record(z.string().regex(INTEGER_KEY_REGEX), UsageTotalsSchema),
});

export type TaskUsageSummary = z.infer<typeof TaskUsageSummarySchema>;

export const BudgetLedgerSnapshotSchema = z.strictObject({
  runId: z.string().min(1).max(64),
  maxTotalUsd: PositiveUsdSchema,
  defaultTaskBudget: TaskBudgetSchema.optional(),
  spentUsd: NonNegativeUsdSchema,
  remainingUsd: NonNegativeUsdSchema,
  totalTokens: NonNegativeIntSchema,
  workerTokens: NonNegativeIntSchema,
  workerUsd: NonNegativeUsdSchema,
  orchestratorLlmTokens: NonNegativeIntSchema,
  orchestratorLlmUsd: NonNegativeUsdSchema,
  controlLlmTokens: NonNegativeIntSchema,
  controlLlmUsd: NonNegativeUsdSchema,
  circuitBroken: z.boolean(),
  circuitBreakReason: BudgetCircuitBreakReasonSchema.optional(),
  total: UsageTotalsSchema,
  worker: UsageTotalsSchema,
  orchestrator: UsageTotalsSchema,
  planner: UsageTotalsSchema,
  arbitrator: UsageTotalsSchema,
  blindQa: UsageTotalsSchema,
  tasks: z.record(TaskIdSchema, TaskUsageSummarySchema),
  entries: z.array(BudgetLedgerEntrySchema),
});

export type BudgetLedgerSnapshot = z.infer<typeof BudgetLedgerSnapshotSchema>;

export const DispatchBudgetCheckRequestSchema = z.strictObject({
  taskId: TaskIdSchema,
  attempt: AttemptSchema.default(1),
  estimatedMinReserveUsd: NonNegativeUsdSchema.default(0),
  taskBudget: TaskBudgetSchema.optional(),
});

export type DispatchBudgetCheckRequest = z.input<typeof DispatchBudgetCheckRequestSchema>;

export const TaskAttemptBudgetCheckRequestSchema = z.strictObject({
  taskId: TaskIdSchema,
  attempt: AttemptSchema,
  taskBudget: TaskBudgetSchema.optional(),
  projectedTokens: NonNegativeIntSchema.default(0),
  projectedUsd: NonNegativeUsdSchema.default(0),
  estimatedMinReserveUsd: NonNegativeUsdSchema.default(0),
});

export type TaskAttemptBudgetCheckRequest = z.input<typeof TaskAttemptBudgetCheckRequestSchema>;

export interface BudgetCheckResult {
  readonly allowed: boolean;
  readonly code?: BudgetCheckFailureCode;
  readonly reason: string;
  readonly remainingRunUsd: number;
  readonly remainingTaskTokens?: number;
  readonly remainingTaskUsd?: number;
}

export interface RecordUsageOptions {
  readonly taskBudget?: TaskBudget;
}

export interface RecordReceiptOptions {
  readonly tier?: WorkerTier;
  readonly taskBudget?: TaskBudget;
  readonly idempotencyKey?: string;
}

export interface RecordUsageResult {
  readonly entry: BudgetLedgerEntry;
  readonly deduplicated: boolean;
  readonly runCircuitBroken: boolean;
  readonly runCircuitBreakReason?: BudgetCircuitBreakReason;
  readonly taskBudgetExceeded: boolean;
  readonly taskBudgetReason?: 'TASK_TOKEN_BUDGET_EXCEEDED' | 'TASK_USD_BUDGET_EXCEEDED';
  readonly spentUsd: number;
  readonly remainingRunUsd: number;
}

interface MutableUsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costNanoUsd: bigint;
  calls: number;
  durationMs: number;
  toolCalls: number;
}

interface MutableTaskTracker {
  readonly taskId: string;
  budget?: TaskBudget;
  readonly total: MutableUsageAccumulator;
  readonly attempts: Map<number, MutableUsageAccumulator>;
}

function createEmptyAccumulator(): MutableUsageAccumulator {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costNanoUsd: 0n,
    calls: 0,
    durationMs: 0,
    toolCalls: 0,
  };
}

function addToAccumulator(
  acc: MutableUsageAccumulator,
  inputTokens: number,
  outputTokens: number,
  costNanoUsd: bigint,
  durationMs: number,
  toolCalls: number,
): void {
  acc.inputTokens += inputTokens;
  acc.outputTokens += outputTokens;
  acc.totalTokens += inputTokens + outputTokens;
  acc.costNanoUsd += costNanoUsd;
  acc.calls += 1;
  acc.durationMs += durationMs;
  acc.toolCalls += toolCalls;
}

function toUsageTotals(acc: MutableUsageAccumulator): UsageTotals {
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    totalTokens: acc.totalTokens,
    costUsd: nanoUsdToUsd(acc.costNanoUsd),
    calls: acc.calls,
    durationMs: acc.durationMs,
    toolCalls: acc.toolCalls,
  };
}

export function usdToNanoUsd(usd: number): bigint {
  const validUsd = NonNegativeUsdSchema.parse(usd);
  if (validUsd === 0) {
    return 0n;
  }
  const fixed = validUsd.toFixed(9);
  const match = DECIMAL_USD_REGEX.exec(fixed);
  if (match === null || match[1] === undefined) {
    throw new RangeError(`Unable to convert USD amount to nano-USD: ${usd}`);
  }
  const wholePart = BigInt(match[1]);
  const fracPart = BigInt((match[2] ?? '').padEnd(9, '0').slice(0, 9));
  return wholePart * NANO_USD_SCALE + fracPart;
}

export function nanoUsdToUsd(nanoUsd: bigint): number {
  if (nanoUsd < 0n) {
    throw new RangeError(`nanoUsd must be non-negative, received ${nanoUsd.toString()}`);
  }
  if (nanoUsd === 0n) {
    return 0;
  }
  const whole = nanoUsd / NANO_USD_SCALE;
  const frac = nanoUsd % NANO_USD_SCALE;
  const fracStr = frac.toString().padStart(9, '0');
  return Number(`${whole.toString()}.${fracStr}`);
}

export function calculateTokenCostNanoUsd(
  inputTokens: number,
  outputTokens: number,
  inputPricePer1MTokens: number,
  outputPricePer1MTokens: number,
): bigint {
  const validInput = NonNegativeIntSchema.parse(inputTokens);
  const validOutput = NonNegativeIntSchema.parse(outputTokens);
  const inputPriceNano = usdToNanoUsd(inputPricePer1MTokens);
  const outputPriceNano = usdToNanoUsd(outputPricePer1MTokens);

  const numerator =
    BigInt(validInput) * inputPriceNano + BigInt(validOutput) * outputPriceNano;
  if (numerator === 0n) {
    return 0n;
  }
  return (numerator + HALF_DIVISOR) / PRICE_PER_1M_DIVISOR;
}

export function calculateTokenCostUsd(
  inputTokens: number,
  outputTokens: number,
  inputPricePer1MTokens: number,
  outputPricePer1MTokens: number,
): number {
  return nanoUsdToUsd(
    calculateTokenCostNanoUsd(
      inputTokens,
      outputTokens,
      inputPricePer1MTokens,
      outputPricePer1MTokens,
    ),
  );
}

export class BudgetLedger implements RouteBudgetChecker {
  private readonly runId: string;
  private readonly maxTotalNanoUsd: bigint;
  private readonly defaultTaskBudget?: TaskBudget;

  private readonly totalAcc: MutableUsageAccumulator = createEmptyAccumulator();
  private readonly categoryAccs: Record<BudgetEntryCategory, MutableUsageAccumulator> = {
    orchestrator: createEmptyAccumulator(),
    worker: createEmptyAccumulator(),
    planner: createEmptyAccumulator(),
    arbitrator: createEmptyAccumulator(),
    'blind-qa': createEmptyAccumulator(),
  };
  private readonly taskTrackers = new Map<string, MutableTaskTracker>();
  private readonly entries: BudgetLedgerEntry[] = [];
  private readonly idempotencyIndex = new Map<string, BudgetLedgerEntry>();

  private circuitBroken = false;
  private circuitBreakReason?: BudgetCircuitBreakReason;

  public constructor(options: BudgetLedgerOptionsInput = {}) {
    const parsed = BudgetLedgerOptionsSchema.parse(options);
    this.runId = parsed.runId;
    this.maxTotalNanoUsd = usdToNanoUsd(parsed.maxTotalUsd);
    if (parsed.defaultTaskBudget !== undefined) {
      this.defaultTaskBudget = parsed.defaultTaskBudget;
    }
  }

  public static fromConfig(
    runId: string,
    config: AgentBossConfig,
    maxTotalUsdOverride?: number,
  ): BudgetLedger {
    const validConfig = AgentBossConfigSchema.parse(config);
    const maxTotalUsd =
      maxTotalUsdOverride !== undefined
        ? PositiveUsdSchema.parse(maxTotalUsdOverride)
        : validConfig.budget.maxTotalUsd;

    return new BudgetLedger({
      runId,
      maxTotalUsd,
      defaultTaskBudget: validConfig.budget.defaultTaskBudget,
    });
  }

  public static fromSnapshot(rawSnapshot: unknown): BudgetLedger {
    const snapshot = BudgetLedgerSnapshotSchema.parse(rawSnapshot);
    const ledger = new BudgetLedger({
      runId: snapshot.runId,
      maxTotalUsd: snapshot.maxTotalUsd,
      ...(snapshot.defaultTaskBudget !== undefined
        ? { defaultTaskBudget: snapshot.defaultTaskBudget }
        : {}),
    });

    for (const [taskId, taskSummary] of Object.entries(snapshot.tasks)) {
      if (taskSummary.budget !== undefined) {
        ledger.registerTaskBudget(taskId, taskSummary.budget);
      }
    }

    for (const entry of snapshot.entries) {
      ledger.appendEntryInternal(entry);
    }

    if (snapshot.circuitBroken && !ledger.circuitBroken) {
      ledger.circuitBroken = true;
      ledger.circuitBreakReason = snapshot.circuitBreakReason ?? 'RUN_BUDGET_EXCEEDED';
    }

    return ledger;
  }

  public getRunId(): string {
    return this.runId;
  }

  public getMaxTotalUsd(): number {
    return nanoUsdToUsd(this.maxTotalNanoUsd);
  }

  public getSpentUsd(): number {
    return nanoUsdToUsd(this.totalAcc.costNanoUsd);
  }

  public getRemainingUsd(): number {
    return nanoUsdToUsd(this.getRemainingNanoUsd());
  }

  public isCircuitBroken(): boolean {
    return this.circuitBroken;
  }

  public getCircuitBreakReason(): BudgetCircuitBreakReason | undefined {
    return this.circuitBreakReason;
  }

  public registerTaskBudget(taskId: string, budget: TaskBudget): void {
    const validTaskId = TaskIdSchema.parse(taskId);
    const validBudget = TaskBudgetSchema.parse(budget);
    const tracker = this.getOrCreateTaskTracker(validTaskId);
    tracker.budget = validBudget;
  }

  public getTaskBudget(taskId: string): TaskBudget | undefined {
    const validTaskId = TaskIdSchema.parse(taskId);
    return this.taskTrackers.get(validTaskId)?.budget ?? this.defaultTaskBudget;
  }

  public getTaskAttemptUsage(taskId: string, attempt: number): UsageTotals | undefined {
    const validTaskId = TaskIdSchema.parse(taskId);
    const attemptAcc = this.getAttemptAccumulator(validTaskId, attempt);
    return attemptAcc !== undefined ? toUsageTotals(attemptAcc) : undefined;
  }

  public canAfford(estimatedMinReserveUsd: number): boolean {
    const reserveNanoUsd = usdToNanoUsd(estimatedMinReserveUsd);
    if (this.circuitBroken || this.totalAcc.costNanoUsd >= this.maxTotalNanoUsd) {
      return false;
    }
    return this.totalAcc.costNanoUsd + reserveNanoUsd <= this.maxTotalNanoUsd;
  }

  public checkDispatch(request: DispatchBudgetCheckRequest): BudgetCheckResult {
    const parsed = DispatchBudgetCheckRequestSchema.parse(request);
    const remainingRunUsd = this.getRemainingUsd();
    const reserveNanoUsd = usdToNanoUsd(parsed.estimatedMinReserveUsd);

    if (this.circuitBroken || this.totalAcc.costNanoUsd >= this.maxTotalNanoUsd) {
      return {
        allowed: false,
        code: 'RUN_BUDGET_EXCEEDED',
        reason: `Run "${this.runId}" exceeded maxTotalUsd ($${this.getSpentUsd()} / $${this.getMaxTotalUsd()})`,
        remainingRunUsd: 0,
      };
    }

    if (this.totalAcc.costNanoUsd + reserveNanoUsd > this.maxTotalNanoUsd) {
      return {
        allowed: false,
        code: 'RUN_RESERVE_INSUFFICIENT',
        reason: `Remaining run budget ($${remainingRunUsd}) is insufficient for $${parsed.estimatedMinReserveUsd} reserve`,
        remainingRunUsd,
      };
    }

    const effectiveBudget = parsed.taskBudget ?? this.getTaskBudget(parsed.taskId);
    if (effectiveBudget !== undefined) {
      const attemptAcc = this.getAttemptAccumulator(parsed.taskId, parsed.attempt);
      const usedTokens = attemptAcc?.totalTokens ?? 0;
      const usedNanoUsd = attemptAcc?.costNanoUsd ?? 0n;
      const maxTaskNanoUsd = usdToNanoUsd(effectiveBudget.maxUsd);
      const remainingTaskTokens = Math.max(0, effectiveBudget.maxTokens - usedTokens);
      const remainingTaskNanoUsd =
        usedNanoUsd >= maxTaskNanoUsd ? 0n : maxTaskNanoUsd - usedNanoUsd;
      const remainingTaskUsd = nanoUsdToUsd(remainingTaskNanoUsd);

      if (usedTokens >= effectiveBudget.maxTokens) {
        return {
          allowed: false,
          code: 'TASK_TOKEN_BUDGET_EXCEEDED',
          reason: `Task "${parsed.taskId}" attempt ${parsed.attempt} reached token limit (${usedTokens}/${effectiveBudget.maxTokens})`,
          remainingRunUsd,
          remainingTaskTokens: 0,
          remainingTaskUsd,
        };
      }

      if (usedNanoUsd >= maxTaskNanoUsd || usedNanoUsd + reserveNanoUsd > maxTaskNanoUsd) {
        return {
          allowed: false,
          code: 'TASK_USD_BUDGET_EXCEEDED',
          reason: `Task "${parsed.taskId}" attempt ${parsed.attempt} cannot afford $${parsed.estimatedMinReserveUsd} within maxUsd ($${effectiveBudget.maxUsd})`,
          remainingRunUsd,
          remainingTaskTokens,
          remainingTaskUsd,
        };
      }

      return {
        allowed: true,
        reason: `Dispatch approved for task "${parsed.taskId}" attempt ${parsed.attempt}`,
        remainingRunUsd,
        remainingTaskTokens,
        remainingTaskUsd,
      };
    }

    return {
      allowed: true,
      reason: `Dispatch approved for task "${parsed.taskId}" attempt ${parsed.attempt}`,
      remainingRunUsd,
    };
  }

  public checkTaskAttemptBudget(request: TaskAttemptBudgetCheckRequest): BudgetCheckResult {
    const parsed = TaskAttemptBudgetCheckRequestSchema.parse(request);
    const remainingRunUsd = this.getRemainingUsd();
    const reserveNanoUsd = usdToNanoUsd(
      Math.max(parsed.projectedUsd, parsed.estimatedMinReserveUsd),
    );

    if (this.circuitBroken || this.totalAcc.costNanoUsd >= this.maxTotalNanoUsd) {
      return {
        allowed: false,
        code: 'RUN_BUDGET_EXCEEDED',
        reason: `Run "${this.runId}" exceeded maxTotalUsd ($${this.getSpentUsd()} / $${this.getMaxTotalUsd()})`,
        remainingRunUsd: 0,
      };
    }

    if (this.totalAcc.costNanoUsd + reserveNanoUsd > this.maxTotalNanoUsd) {
      return {
        allowed: false,
        code: 'RUN_RESERVE_INSUFFICIENT',
        reason: `Remaining run budget ($${remainingRunUsd}) is insufficient for next turn reserve`,
        remainingRunUsd,
      };
    }

    const effectiveBudget = parsed.taskBudget ?? this.getTaskBudget(parsed.taskId);
    if (effectiveBudget === undefined) {
      return {
        allowed: true,
        reason: `Attempt ${parsed.attempt} of task "${parsed.taskId}" is within run budget`,
        remainingRunUsd,
      };
    }

    const attemptAcc = this.getAttemptAccumulator(parsed.taskId, parsed.attempt);
    const usedTokens = attemptAcc?.totalTokens ?? 0;
    const usedNanoUsd = attemptAcc?.costNanoUsd ?? 0n;
    const maxTaskNanoUsd = usdToNanoUsd(effectiveBudget.maxUsd);
    const projectedNanoUsd = usdToNanoUsd(parsed.projectedUsd);

    const remainingTaskTokens = Math.max(0, effectiveBudget.maxTokens - usedTokens);
    const remainingTaskNanoUsd =
      usedNanoUsd >= maxTaskNanoUsd ? 0n : maxTaskNanoUsd - usedNanoUsd;
    const remainingTaskUsd = nanoUsdToUsd(remainingTaskNanoUsd);

    if (
      usedTokens >= effectiveBudget.maxTokens ||
      usedTokens + parsed.projectedTokens > effectiveBudget.maxTokens
    ) {
      return {
        allowed: false,
        code: 'TASK_TOKEN_BUDGET_EXCEEDED',
        reason: `Task "${parsed.taskId}" attempt ${parsed.attempt} exceeded token budget (${usedTokens} + ${parsed.projectedTokens} / ${effectiveBudget.maxTokens})`,
        remainingRunUsd,
        remainingTaskTokens,
        remainingTaskUsd,
      };
    }

    if (usedNanoUsd >= maxTaskNanoUsd || usedNanoUsd + projectedNanoUsd > maxTaskNanoUsd) {
      return {
        allowed: false,
        code: 'TASK_USD_BUDGET_EXCEEDED',
        reason: `Task "${parsed.taskId}" attempt ${parsed.attempt} exceeded USD budget ($${nanoUsdToUsd(usedNanoUsd)} + $${parsed.projectedUsd} / $${effectiveBudget.maxUsd})`,
        remainingRunUsd,
        remainingTaskTokens,
        remainingTaskUsd,
      };
    }

    return {
      allowed: true,
      reason: `Task "${parsed.taskId}" attempt ${parsed.attempt} is within token and USD limits`,
      remainingRunUsd,
      remainingTaskTokens,
      remainingTaskUsd,
    };
  }

  public recordDeterministicOp(
    operation: string,
    taskId?: string,
    attempt?: number,
  ): RecordUsageResult {
    const validOp = OperationSchema.parse(operation);
    return this.recordUsage({
      category: 'orchestrator',
      modelUsed: 'tier-0-deterministic',
      tier: 'tier-0',
      operation: validOp,
      ...(taskId !== undefined ? { taskId: TaskIdSchema.parse(taskId) } : {}),
      ...(attempt !== undefined ? { attempt: AttemptSchema.parse(attempt) } : {}),
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: 0,
      toolCalls: 0,
    });
  }

  public recordUsage(
    input: BudgetUsageInput,
    options: RecordUsageOptions = {},
  ): RecordUsageResult {
    const parsed = BudgetUsageInputSchema.parse(input);
    const explicitBudget =
      options.taskBudget !== undefined ? TaskBudgetSchema.parse(options.taskBudget) : undefined;

    if (parsed.idempotencyKey !== undefined) {
      const existing = this.idempotencyIndex.get(parsed.idempotencyKey);
      if (existing !== undefined) {
        return this.buildRecordResult(existing, true, explicitBudget);
      }
    }

    const costNanoUsd = usdToNanoUsd(parsed.costUsd);
    const normalizedCostUsd = nanoUsdToUsd(costNanoUsd);
    const entry: BudgetLedgerEntry = {
      seq: this.entries.length + 1,
      timestamp: parsed.timestamp ?? new Date().toISOString(),
      category: parsed.category,
      ...(parsed.taskId !== undefined ? { taskId: parsed.taskId } : {}),
      ...(parsed.attempt !== undefined ? { attempt: parsed.attempt } : {}),
      modelUsed: parsed.modelUsed,
      ...(parsed.tier !== undefined ? { tier: parsed.tier } : {}),
      ...(parsed.operation !== undefined ? { operation: parsed.operation } : {}),
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      totalTokens: parsed.inputTokens + parsed.outputTokens,
      costUsd: normalizedCostUsd,
      durationMs: parsed.durationMs,
      toolCalls: parsed.toolCalls,
      ...(parsed.idempotencyKey !== undefined ? { idempotencyKey: parsed.idempotencyKey } : {}),
    };

    this.appendEntryInternal(entry);
    return this.buildRecordResult(entry, false, explicitBudget);
  }

  public recordReceipt(
    receipt: Receipt,
    options: RecordReceiptOptions = {},
  ): RecordUsageResult {
    const validReceipt = ReceiptSchema.parse(receipt);
    const tier: ModelTier | undefined =
      options.tier !== undefined ? WorkerTierSchema.parse(options.tier) : undefined;

    return this.recordUsage(
      {
        category: 'worker',
        taskId: validReceipt.taskId,
        attempt: validReceipt.attempt,
        modelUsed: validReceipt.modelUsed,
        ...(tier !== undefined ? { tier } : {}),
        inputTokens: validReceipt.metrics.inputTokens,
        outputTokens: validReceipt.metrics.outputTokens,
        costUsd: validReceipt.metrics.costUsd,
        durationMs: validReceipt.metrics.durationMs,
        toolCalls: validReceipt.metrics.toolCalls,
        ...(options.idempotencyKey !== undefined
          ? { idempotencyKey: options.idempotencyKey }
          : {}),
      },
      options.taskBudget !== undefined ? { taskBudget: options.taskBudget } : {},
    );
  }

  public getTaskSummary(taskId: string): TaskUsageSummary | undefined {
    const validTaskId = TaskIdSchema.parse(taskId);
    const tracker = this.taskTrackers.get(validTaskId);
    if (tracker === undefined) {
      return undefined;
    }
    return this.toTaskUsageSummary(tracker);
  }

  public getSnapshot(): BudgetLedgerSnapshot {
    const total = toUsageTotals(this.totalAcc);
    const worker = toUsageTotals(this.categoryAccs.worker);
    const orchestrator = toUsageTotals(this.categoryAccs.orchestrator);
    const planner = toUsageTotals(this.categoryAccs.planner);
    const arbitrator = toUsageTotals(this.categoryAccs.arbitrator);
    const blindQa = toUsageTotals(this.categoryAccs['blind-qa']);

    const controlLlmTokens =
      this.categoryAccs.orchestrator.totalTokens +
      this.categoryAccs.planner.totalTokens +
      this.categoryAccs.arbitrator.totalTokens;
    const controlLlmNanoUsd =
      this.categoryAccs.orchestrator.costNanoUsd +
      this.categoryAccs.planner.costNanoUsd +
      this.categoryAccs.arbitrator.costNanoUsd;

    const tasks: Record<string, TaskUsageSummary> = {};
    for (const [taskId, tracker] of this.taskTrackers.entries()) {
      tasks[taskId] = this.toTaskUsageSummary(tracker);
    }

    return {
      runId: this.runId,
      maxTotalUsd: this.getMaxTotalUsd(),
      ...(this.defaultTaskBudget !== undefined
        ? { defaultTaskBudget: { ...this.defaultTaskBudget } }
        : {}),
      spentUsd: total.costUsd,
      remainingUsd: this.getRemainingUsd(),
      totalTokens: total.totalTokens,
      workerTokens: worker.totalTokens,
      workerUsd: worker.costUsd,
      orchestratorLlmTokens: orchestrator.totalTokens,
      orchestratorLlmUsd: orchestrator.costUsd,
      controlLlmTokens,
      controlLlmUsd: nanoUsdToUsd(controlLlmNanoUsd),
      circuitBroken: this.circuitBroken,
      ...(this.circuitBreakReason !== undefined
        ? { circuitBreakReason: this.circuitBreakReason }
        : {}),
      total,
      worker,
      orchestrator,
      planner,
      arbitrator,
      blindQa,
      tasks,
      entries: this.entries.map((entry) => ({ ...entry })),
    };
  }

  private appendEntryInternal(entry: BudgetLedgerEntry): void {
    const costNanoUsd = usdToNanoUsd(entry.costUsd);
    this.entries.push(entry);
    if (entry.idempotencyKey !== undefined) {
      this.idempotencyIndex.set(entry.idempotencyKey, entry);
    }

    addToAccumulator(
      this.totalAcc,
      entry.inputTokens,
      entry.outputTokens,
      costNanoUsd,
      entry.durationMs,
      entry.toolCalls,
    );

    const categoryAcc = this.categoryAccs[entry.category];
    addToAccumulator(
      categoryAcc,
      entry.inputTokens,
      entry.outputTokens,
      costNanoUsd,
      entry.durationMs,
      entry.toolCalls,
    );

    if (entry.category === 'worker' && entry.taskId !== undefined) {
      const tracker = this.getOrCreateTaskTracker(entry.taskId);
      addToAccumulator(
        tracker.total,
        entry.inputTokens,
        entry.outputTokens,
        costNanoUsd,
        entry.durationMs,
        entry.toolCalls,
      );

      const attemptNumber = entry.attempt ?? 1;
      let attemptAcc = tracker.attempts.get(attemptNumber);
      if (attemptAcc === undefined) {
        attemptAcc = createEmptyAccumulator();
        tracker.attempts.set(attemptNumber, attemptAcc);
      }
      addToAccumulator(
        attemptAcc,
        entry.inputTokens,
        entry.outputTokens,
        costNanoUsd,
        entry.durationMs,
        entry.toolCalls,
      );
    }

    if (this.totalAcc.costNanoUsd >= this.maxTotalNanoUsd) {
      this.circuitBroken = true;
      this.circuitBreakReason = 'RUN_BUDGET_EXCEEDED';
    }
  }

  private buildRecordResult(
    entry: BudgetLedgerEntry,
    deduplicated: boolean,
    explicitBudget?: TaskBudget,
  ): RecordUsageResult {
    let taskBudgetExceeded = false;
    let taskBudgetReason: 'TASK_TOKEN_BUDGET_EXCEEDED' | 'TASK_USD_BUDGET_EXCEEDED' | undefined;

    if (entry.category === 'worker' && entry.taskId !== undefined) {
      const effectiveBudget = explicitBudget ?? this.getTaskBudget(entry.taskId);
      if (effectiveBudget !== undefined) {
        const attemptAcc = this.getAttemptAccumulator(entry.taskId, entry.attempt ?? 1);
        if (attemptAcc !== undefined) {
          const maxTaskNanoUsd = usdToNanoUsd(effectiveBudget.maxUsd);
          if (attemptAcc.totalTokens >= effectiveBudget.maxTokens) {
            taskBudgetExceeded = true;
            taskBudgetReason = 'TASK_TOKEN_BUDGET_EXCEEDED';
          } else if (attemptAcc.costNanoUsd >= maxTaskNanoUsd) {
            taskBudgetExceeded = true;
            taskBudgetReason = 'TASK_USD_BUDGET_EXCEEDED';
          }
        }
      }
    }

    return {
      entry: { ...entry },
      deduplicated,
      runCircuitBroken: this.circuitBroken,
      ...(this.circuitBreakReason !== undefined
        ? { runCircuitBreakReason: this.circuitBreakReason }
        : {}),
      taskBudgetExceeded,
      ...(taskBudgetReason !== undefined ? { taskBudgetReason } : {}),
      spentUsd: this.getSpentUsd(),
      remainingRunUsd: this.getRemainingUsd(),
    };
  }

  private getRemainingNanoUsd(): bigint {
    if (this.totalAcc.costNanoUsd >= this.maxTotalNanoUsd) {
      return 0n;
    }
    return this.maxTotalNanoUsd - this.totalAcc.costNanoUsd;
  }

  private getOrCreateTaskTracker(taskId: string): MutableTaskTracker {
    let tracker = this.taskTrackers.get(taskId);
    if (tracker === undefined) {
      tracker = {
        taskId,
        total: createEmptyAccumulator(),
        attempts: new Map<number, MutableUsageAccumulator>(),
      };
      this.taskTrackers.set(taskId, tracker);
    }
    return tracker;
  }

  private getAttemptAccumulator(
    taskId: string,
    attempt: number,
  ): MutableUsageAccumulator | undefined {
    return this.taskTrackers.get(taskId)?.attempts.get(attempt);
  }

  private toTaskUsageSummary(tracker: MutableTaskTracker): TaskUsageSummary {
    const attempts: Record<string, UsageTotals> = {};
    for (const [attemptNum, acc] of tracker.attempts.entries()) {
      attempts[String(attemptNum)] = toUsageTotals(acc);
    }
    return {
      taskId: tracker.taskId,
      ...(tracker.budget !== undefined ? { budget: { ...tracker.budget } } : {}),
      total: toUsageTotals(tracker.total),
      attempts,
    };
  }
}
