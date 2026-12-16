import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { truncateTextSafely } from '../blackboard/slicer.js';
import {
  buildArtifactRecord,
  normalizeRelativePosixPath,
  resolveSafeRelativePath,
  type RunBlackboard,
} from '../blackboard/workspace.js';
import type { ModelProfile } from '../config/config.js';
import type { BudgetLedger } from '../ledger/budget-ledger.js';
import {
  IsolationModeSchema,
  ReceiptSchema,
  ScriptCheckRuleSchema,
  TaskBudgetOverrideSchema,
  WorkerEngineSchema,
  WorkerTierSchema,
  type ArtifactRecord,
  type ExpectedOutput,
  type Receipt,
  type TaskPacket,
  type WorkerEngine,
} from '../types/protocol.js';
import { McpServerConfigSchema, type McpConnectionPool } from './mcp-client.js';
import { BuiltInToolNameSchema } from './tools.js';

export const MAX_SKILL_INSTRUCTIONS_CHARS = 800;
export const MAX_RECEIPT_SUMMARY_CHARS = 360;
export const MAX_RECEIPT_BLOCK_REASON_CHARS = 240;
export const DEFAULT_MAX_RECEIPT_ARTIFACTS = 16;

const SAFE_SKILL_PACK_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

export const SkillPackBlindQaPolicySchema = z.strictObject({
  tier: WorkerTierSchema.optional(),
  minPassScore: z.number().int().min(0).max(100).optional(),
  highRisk: z.boolean().optional(),
});

export type SkillPackBlindQaPolicy = z.infer<typeof SkillPackBlindQaPolicySchema>;

export const SkillPackSpecSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(
      SAFE_SKILL_PACK_ID_REGEX,
      'SkillPack ID must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/',
    ),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(360),
  version: z.string().trim().min(1).max(32).default('1.0.0'),
  defaultTier: WorkerTierSchema.default('tier-1'),
  defaultEngine: WorkerEngineSchema.default('api'),
  defaultCliPreset: z.string().trim().min(1).max(64).optional(),
  isolation: IsolationModeSchema.default('task-sandbox'),
  allowedTools: z.array(BuiltInToolNameSchema).readonly().default([]),
  mcpServers: z.array(McpServerConfigSchema).readonly().default([]),
  scriptChecks: z.array(ScriptCheckRuleSchema).max(16).readonly().default([]),
  blindQaChecklist: z.array(z.string().trim().min(1).max(200)).max(12).readonly().default([]),
  blindQa: SkillPackBlindQaPolicySchema.optional(),
  maxRetries: z.number().int().min(0).max(5).default(2),
  maxTurns: z.number().int().min(1).max(100).optional(),
  budgetOverride: TaskBudgetOverrideSchema.optional(),
  blindQaEnabled: z.boolean().default(true),
  instructions: z.string().max(MAX_SKILL_INSTRUCTIONS_CHARS).default(''),
  sourceDir: z.string().min(1).optional(),
});

export type SkillPackSpec = z.infer<typeof SkillPackSpecSchema>;
export type SkillPackSpecInput = z.input<typeof SkillPackSpecSchema>;

export interface WorkerExecutionContext {
  readonly packet: TaskPacket;
  readonly skillPack: SkillPackSpec;
  readonly workingDir: string;
  readonly projectRoot: string;
  readonly blackboard: RunBlackboard;
  readonly abortSignal: AbortSignal;
  readonly cliPreset?: string;
  readonly modelProfile?: ModelProfile;
  readonly ledger?: BudgetLedger;
  readonly mcpPool?: McpConnectionPool;
}

export interface WorkerAdapterHealth {
  readonly ok: boolean;
  readonly detail: string;
}

export interface WorkerAdapter {
  readonly engine: WorkerEngine;
  execute(ctx: WorkerExecutionContext): Promise<Receipt>;
  healthCheck?(): Promise<WorkerAdapterHealth>;
}

export const WORKER_ADAPTER_REGISTRY_ERROR_CODES = [
  'ADAPTER_NOT_FOUND',
  'DUPLICATE_ADAPTER',
  'INVALID_RECEIPT',
] as const;

export const WorkerAdapterRegistryErrorCodeSchema = z.enum(WORKER_ADAPTER_REGISTRY_ERROR_CODES);
export type WorkerAdapterRegistryErrorCode = z.infer<typeof WorkerAdapterRegistryErrorCodeSchema>;

export class WorkerAdapterRegistryError extends Error {
  public readonly code: WorkerAdapterRegistryErrorCode;
  public readonly engine?: WorkerEngine;

  public constructor(
    message: string,
    options: {
      readonly code: WorkerAdapterRegistryErrorCode;
      readonly engine?: WorkerEngine;
      readonly cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'WorkerAdapterRegistryError';
    this.code = options.code;
    if (options.engine !== undefined) {
      this.engine = options.engine;
    }
  }
}

export interface RegisterWorkerAdapterOptions {
  readonly overwrite?: boolean;
}

export class WorkerAdapterRegistry {
  private readonly adapters = new Map<WorkerEngine, WorkerAdapter>();

  public constructor(initialAdapters: readonly WorkerAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  public register(
    adapter: WorkerAdapter,
    options: RegisterWorkerAdapterOptions = {},
  ): this {
    const engine = WorkerEngineSchema.parse(adapter.engine);
    if (this.adapters.has(engine) && options.overwrite !== true) {
      throw new WorkerAdapterRegistryError(
        `Worker adapter for engine "${engine}" is already registered`,
        {
          code: 'DUPLICATE_ADAPTER',
          engine,
        },
      );
    }
    this.adapters.set(engine, adapter);
    return this;
  }

  public unregister(engine: WorkerEngine): boolean {
    const validEngine = WorkerEngineSchema.parse(engine);
    return this.adapters.delete(validEngine);
  }

  public get(engine: WorkerEngine): WorkerAdapter | undefined {
    const validEngine = WorkerEngineSchema.parse(engine);
    return this.adapters.get(validEngine);
  }

  public require(engine: WorkerEngine): WorkerAdapter {
    const validEngine = WorkerEngineSchema.parse(engine);
    const adapter = this.adapters.get(validEngine);
    if (adapter === undefined) {
      throw new WorkerAdapterRegistryError(
        `No worker adapter registered for engine "${validEngine}"`,
        {
          code: 'ADAPTER_NOT_FOUND',
          engine: validEngine,
        },
      );
    }
    return adapter;
  }

  public has(engine: WorkerEngine): boolean {
    const validEngine = WorkerEngineSchema.parse(engine);
    return this.adapters.has(validEngine);
  }

  public listEngines(): WorkerEngine[] {
    return Array.from(this.adapters.keys());
  }

  public listAdapters(): WorkerAdapter[] {
    return Array.from(this.adapters.values());
  }

  public async healthCheckAll(): Promise<Record<string, WorkerAdapterHealth>> {
    const results: Record<string, WorkerAdapterHealth> = {};
    for (const [engine, adapter] of this.adapters.entries()) {
      if (adapter.healthCheck !== undefined) {
        try {
          results[engine] = await adapter.healthCheck();
        } catch (error: unknown) {
          results[engine] = {
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      } else {
        results[engine] = {
          ok: true,
          detail: `WorkerAdapter "${engine}" registered`,
        };
      }
    }
    return results;
  }
}

export function truncateReceiptSummary(
  text: string,
  fallback = 'Worker execution finished.',
): string {
  const truncated = truncateTextSafely(text, MAX_RECEIPT_SUMMARY_CHARS);
  if (truncated.length > 0) {
    return truncated;
  }
  return truncateTextSafely(fallback, MAX_RECEIPT_SUMMARY_CHARS) || 'Worker execution finished.';
}

export function truncateReceiptBlockReason(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  const truncated = truncateTextSafely(text, MAX_RECEIPT_BLOCK_REASON_CHARS);
  return truncated.length > 0 ? truncated : undefined;
}

export interface CollectReceiptArtifactsOptions {
  readonly workingDir: string;
  readonly expectedOutputs: readonly ExpectedOutput[];
  readonly modifiedFiles?: readonly string[];
  readonly maxArtifacts?: number;
}

export function collectReceiptArtifacts(
  options: CollectReceiptArtifactsOptions,
): ArtifactRecord[] {
  const resolvedWorkingDir = path.resolve(options.workingDir);
  const maxArtifacts = options.maxArtifacts ?? DEFAULT_MAX_RECEIPT_ARTIFACTS;
  const briefByPath = new Map<string, string>();
  const orderedCandidates: string[] = [];
  const seen = new Set<string>();

  const addCandidate = (rawPath: string, brief?: string): void => {
    let normalized: string;
    try {
      normalized = normalizeRelativePosixPath(rawPath);
    } catch {
      // Ignore malformed or escaping path entries when scanning candidate artifacts.
      return;
    }
    if (brief !== undefined && brief.trim().length > 0 && !briefByPath.has(normalized)) {
      briefByPath.set(normalized, brief.trim());
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      orderedCandidates.push(normalized);
    }
  };

  for (const expected of options.expectedOutputs) {
    addCandidate(expected.path, expected.description);
  }
  if (options.modifiedFiles !== undefined) {
    for (const modified of options.modifiedFiles) {
      addCandidate(modified);
    }
  }

  const artifacts: ArtifactRecord[] = [];
  for (const relPath of orderedCandidates) {
    if (artifacts.length >= maxArtifacts) {
      break;
    }
    let absolutePath: string;
    try {
      absolutePath = resolveSafeRelativePath(resolvedWorkingDir, relPath).absolutePath;
    } catch {
      // Skip paths that escape workingDir.
      continue;
    }
    if (!existsSync(absolutePath)) {
      continue;
    }
    const stats = statSync(absolutePath);
    if (!stats.isFile()) {
      continue;
    }
    const brief = briefByPath.get(relPath);
    artifacts.push(
      buildArtifactRecord({
        rootDir: resolvedWorkingDir,
        filePath: absolutePath,
        ...(brief !== undefined ? { brief } : {}),
      }),
    );
  }

  return artifacts;
}

export function assertValidWorkerReceipt(
  rawReceipt: unknown,
  expectedTaskId: string,
  expectedAttempt: number,
): Receipt {
  const parsed = ReceiptSchema.safeParse(rawReceipt);
  if (!parsed.success) {
    throw new WorkerAdapterRegistryError(
      `Invalid worker receipt for task "${expectedTaskId}" attempt ${expectedAttempt}: ${parsed.error.message}`,
      {
        code: 'INVALID_RECEIPT',
        cause: parsed.error,
      },
    );
  }
  if (parsed.data.taskId !== expectedTaskId) {
    throw new WorkerAdapterRegistryError(
      `Worker receipt taskId mismatch: expected "${expectedTaskId}", received "${parsed.data.taskId}"`,
      {
        code: 'INVALID_RECEIPT',
      },
    );
  }
  if (parsed.data.attempt !== expectedAttempt) {
    throw new WorkerAdapterRegistryError(
      `Worker receipt attempt mismatch for "${expectedTaskId}": expected ${expectedAttempt}, received ${parsed.data.attempt}`,
      {
        code: 'INVALID_RECEIPT',
      },
    );
  }
  return parsed.data;
}
