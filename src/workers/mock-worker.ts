import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  assertPathWithinWriteScope,
  WriteScopeSecurityError,
} from '../concurrency/write-scope-lock.js';
import {
  ExecutionMetricsSchema,
  ReceiptSchema,
  ReceiptStatusSchema,
  TaskPacketSchema,
  type ExpectedOutput,
  type ExecutionMetrics,
  type Receipt,
  type ReceiptStatus,
  type TaskPacket,
  type WorkerTier,
} from '../types/protocol.js';
import {
  SkillPackSpecSchema,
  assertValidWorkerReceipt,
  collectReceiptArtifacts,
  truncateReceiptBlockReason,
  truncateReceiptSummary,
  type WorkerAdapter,
  type WorkerAdapterHealth,
  type WorkerExecutionContext,
} from './adapter.js';

export const DEFAULT_MOCK_WORKER_ID = 'mock-worker';

const MockOutcomeMetricsSchema = ExecutionMetricsSchema.partial();

export const MockWorkerOutcomeSchema = z.strictObject({
  status: ReceiptStatusSchema.default('SUBMITTED'),
  files: z.record(z.string().min(1), z.string()).optional(),
  summary: z.string().min(1).max(360).optional(),
  blockReason: z.string().max(240).optional(),
  logContent: z.string().optional(),
  modelUsed: z.string().min(1).max(100).optional(),
  workerId: z.string().min(1).max(64).optional(),
  delayMs: z.number().int().min(0).max(60_000).optional(),
  metrics: MockOutcomeMetricsSchema.optional(),
  autoGenerateExpectedOutputs: z.boolean().optional(),
});

export type MockWorkerOutcome = z.input<typeof MockWorkerOutcomeSchema>;
export type ValidatedMockWorkerOutcome = z.infer<typeof MockWorkerOutcomeSchema>;

export type MockWorkerScriptEntry =
  | MockWorkerOutcome
  | readonly MockWorkerOutcome[]
  | ((ctx: WorkerExecutionContext) => Promise<MockWorkerOutcome> | MockWorkerOutcome);

export type MockWorkerHandler = (
  ctx: WorkerExecutionContext,
) => Promise<MockWorkerOutcome> | MockWorkerOutcome;

export interface MockWorkerCallRecord {
  readonly taskId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly tier: WorkerTier;
  readonly skillPack: string;
  readonly workingDir: string;
  readonly packet: TaskPacket;
  readonly timestamp: string;
}

export interface MockWorkerAdapterOptions {
  readonly workerId?: string;
  readonly defaultModelPrefix?: string;
  readonly scripts?: Readonly<Record<string, MockWorkerScriptEntry>>;
  readonly handler?: MockWorkerHandler;
  readonly enforceWriteScope?: boolean;
}

function buildDefaultContentForOutput(packet: TaskPacket, output: ExpectedOutput): string {
  switch (output.format) {
    case 'json':
      return `${JSON.stringify(
        {
          taskId: packet.taskId,
          runId: packet.runId,
          attempt: packet.attempt,
          goal: packet.goal,
          outputPath: output.path,
          status: 'generated',
        },
        null,
        2,
      )}\n`;
    case 'csv':
      return `task_id,attempt,item,status\n${packet.taskId},${packet.attempt},item-1,ok\n`;
    case 'markdown':
      return [
        `# ${packet.taskId}`,
        '',
        '## Summary',
        `Goal: ${packet.goal}`,
        `Attempt: ${packet.attempt}`,
        `Skill Pack: ${packet.skillPack}`,
        '',
        '## Deliverables',
        `- Output path: ${output.path}`,
        `- Acceptance criteria count: ${packet.acceptanceCriteria.length}`,
        '',
      ].join('\n');
    case 'code':
      return `export const taskResult = {\n  taskId: ${JSON.stringify(packet.taskId)},\n  attempt: ${packet.attempt},\n};\n`;
    case 'text':
    case 'any':
      return `Task ${packet.taskId} (attempt ${packet.attempt}): ${packet.goal}\n`;
  }
}

function sleepAbortable(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (delayMs <= 0) {
    return Promise.resolve(!signal.aborted);
  }
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isOutcomeArray(
  entry: MockWorkerScriptEntry,
): entry is readonly MockWorkerOutcome[] {
  return Array.isArray(entry);
}

export class MockWorkerAdapter implements WorkerAdapter {
  public readonly engine = 'mock' as const;

  private readonly workerId: string;
  private readonly defaultModelPrefix: string;
  private readonly scripts: Readonly<Record<string, MockWorkerScriptEntry>>;
  private readonly handler: MockWorkerHandler | undefined;
  private readonly enforceWriteScope: boolean;
  private readonly calls: MockWorkerCallRecord[] = [];

  public constructor(options: MockWorkerAdapterOptions = {}) {
    this.workerId = z
      .string()
      .trim()
      .min(1)
      .max(64)
      .default(DEFAULT_MOCK_WORKER_ID)
      .parse(options.workerId);
    this.defaultModelPrefix = options.defaultModelPrefix ?? 'mock';
    this.scripts = options.scripts ?? {};
    this.handler = options.handler;
    this.enforceWriteScope = options.enforceWriteScope ?? true;
  }

  public getCalls(): readonly MockWorkerCallRecord[] {
    return [...this.calls];
  }

  public clearCalls(): void {
    this.calls.length = 0;
  }

  public async healthCheck(): Promise<WorkerAdapterHealth> {
    return {
      ok: true,
      detail: `MockWorkerAdapter (${this.workerId}) ready`,
    };
  }

  public async execute(ctx: WorkerExecutionContext): Promise<Receipt> {
    const startedAt = Date.now();
    const packet = TaskPacketSchema.parse(ctx.packet);
    SkillPackSpecSchema.parse(ctx.skillPack);

    this.calls.push({
      taskId: packet.taskId,
      runId: packet.runId,
      attempt: packet.attempt,
      tier: packet.tier,
      skillPack: packet.skillPack,
      workingDir: ctx.workingDir,
      packet,
      timestamp: new Date().toISOString(),
    });

    const logLines: string[] = [
      `[${new Date().toISOString()}] ${this.workerId} start taskId=${packet.taskId} attempt=${packet.attempt} tier=${packet.tier}`,
    ];

    const rawOutcome = await this.resolveOutcome(ctx, packet);
    const outcome = MockWorkerOutcomeSchema.parse(rawOutcome);

    const modelUsed = (outcome.modelUsed ?? `${this.defaultModelPrefix}-${packet.tier}`).slice(
      0,
      100,
    );
    const workerId = outcome.workerId ?? this.workerId;
    let status: ReceiptStatus = outcome.status;
    let summary =
      outcome.summary ??
      (status === 'SUBMITTED'
        ? `Mock worker generated outputs for ${packet.taskId} (attempt ${packet.attempt}).`
        : status === 'BLOCKED'
          ? `Mock worker blocked on ${packet.taskId}.`
          : `Mock worker failed on ${packet.taskId}.`);
    let blockReason = truncateReceiptBlockReason(outcome.blockReason);

    const modifiedFiles: string[] = [];

    if (ctx.abortSignal.aborted) {
      status = 'FAILED';
      summary = 'Mock worker execution aborted before start.';
      logLines.push(`[${new Date().toISOString()}] aborted before start`);
    } else {
      let abortedDuringDelay = false;
      if (outcome.delayMs !== undefined && outcome.delayMs > 0) {
        const completedDelay = await sleepAbortable(outcome.delayMs, ctx.abortSignal);
        if (!completedDelay) {
          abortedDuringDelay = true;
          status = 'FAILED';
          summary = 'Mock worker execution aborted during simulated work.';
          logLines.push(`[${new Date().toISOString()}] aborted during delayMs=${outcome.delayMs}`);
        }
      }

      if (!abortedDuringDelay && (status !== 'FAILED' || outcome.files !== undefined)) {
        const filesToWrite: Record<string, string> = {};
        if (outcome.files !== undefined) {
          for (const [relPath, content] of Object.entries(outcome.files)) {
            filesToWrite[relPath] = content;
          }
        } else if (
          status === 'SUBMITTED' &&
          outcome.autoGenerateExpectedOutputs !== false
        ) {
          for (const expected of packet.expectedOutputs) {
            const candidateAbs = path.resolve(ctx.workingDir, expected.path);
            if (!existsSync(candidateAbs)) {
              filesToWrite[expected.path] = buildDefaultContentForOutput(packet, expected);
            }
          }
        }

        for (const [relPath, content] of Object.entries(filesToWrite)) {
          if (ctx.abortSignal.aborted) {
            status = 'FAILED';
            summary = 'Mock worker execution aborted while writing outputs.';
            break;
          }

          try {
            const resolved = this.enforceWriteScope
              ? assertPathWithinWriteScope({
                  workingDir: ctx.workingDir,
                  targetPath: relPath,
                  writeScope: packet.writeScope,
                })
              : {
                  absolutePath: path.resolve(ctx.workingDir, relPath),
                  relativePath: relPath.replaceAll('\\', '/'),
                };

            mkdirSync(path.dirname(resolved.absolutePath), { recursive: true });
            writeFileSync(resolved.absolutePath, content, 'utf8');
            modifiedFiles.push(resolved.relativePath);
            logLines.push(
              `[${new Date().toISOString()}] wrote ${resolved.relativePath} (${Buffer.byteLength(content, 'utf8')} bytes)`,
            );
          } catch (error: unknown) {
            status = 'FAILED';
            if (error instanceof WriteScopeSecurityError) {
              summary = truncateReceiptSummary(
                `Mock worker write blocked (${error.code}): ${error.message}`,
              );
            } else {
              summary = truncateReceiptSummary(
                `Mock worker write error: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            blockReason = undefined;
            logLines.push(`[${new Date().toISOString()}] write_failed path=${relPath} ${summary}`);
            break;
          }
        }
      }
    }

    if (outcome.logContent !== undefined && outcome.logContent.length > 0) {
      logLines.push(outcome.logContent);
    }
    logLines.push(`[${new Date().toISOString()}] finish status=${status}`);

    const writtenLog = ctx.blackboard.writeLog(
      packet.taskId,
      packet.attempt,
      `${logLines.join('\n')}\n`,
    );

    const artifacts = collectReceiptArtifacts({
      workingDir: ctx.workingDir,
      expectedOutputs: packet.expectedOutputs,
      modifiedFiles,
    });

    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const metrics: ExecutionMetrics = ExecutionMetricsSchema.parse({
      inputTokens: outcome.metrics?.inputTokens ?? packet.estimatedTokens,
      outputTokens: outcome.metrics?.outputTokens ?? 64,
      costUsd: outcome.metrics?.costUsd ?? 0,
      durationMs: outcome.metrics?.durationMs ?? elapsedMs,
      toolCalls: outcome.metrics?.toolCalls ?? modifiedFiles.length,
    });

    const receipt: Receipt = ReceiptSchema.parse({
      taskId: packet.taskId,
      attempt: packet.attempt,
      workerId,
      modelUsed,
      status,
      artifacts,
      summary: truncateReceiptSummary(summary),
      ...(blockReason !== undefined ? { blockReason } : {}),
      logPath: writtenLog.relativePath,
      metrics,
    });

    return assertValidWorkerReceipt(receipt, packet.taskId, packet.attempt);
  }

  private async resolveOutcome(
    ctx: WorkerExecutionContext,
    packet: TaskPacket,
  ): Promise<MockWorkerOutcome> {
    if (this.handler !== undefined) {
      return this.handler(ctx);
    }

    const attemptKey = `${packet.taskId}#${packet.attempt}`;
    const entry = this.scripts[attemptKey] ?? this.scripts[packet.taskId];
    if (entry === undefined) {
      return { status: 'SUBMITTED' };
    }
    if (typeof entry === 'function') {
      return entry(ctx);
    }
    if (isOutcomeArray(entry)) {
      const byAttempt = entry[packet.attempt - 1] ?? entry[entry.length - 1];
      return byAttempt ?? { status: 'SUBMITTED' };
    }
    return entry;
  }
}
