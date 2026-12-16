import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  formatRejectionSummary,
  sliceTaskPacketFromNode,
  truncateTextSafely,
} from '../blackboard/slicer.js';
import {
  RunBlackboard,
  generateRunId,
  resolveSafeRelativePath,
  type RunStateSnapshot,
  type RunStatus,
  type TaskRuntimeState,
} from '../blackboard/workspace.js';
import {
  GitWorktreeError,
  GitWorktreeManager,
  isGitRepository,
  type GitWorktreeHandle,
  type GitWorktreeManagerOptionsInput,
} from '../concurrency/git-worktree.js';
import {
  WriteScopeLockManager,
  isPathInWriteScope,
  type WriteScopeLockLease,
} from '../concurrency/write-scope-lock.js';
import {
  AgentBossConfigSchema,
  createDefaultConfig,
  type AgentBossConfig,
} from '../config/config.js';
import {
  BudgetLedger,
  type BudgetLedgerSnapshot,
} from '../ledger/budget-ledger.js';
import type { LlmClient } from '../llm/client.js';
import {
  ExceptionArbitrator,
  validateDagPlan,
  type ArbitrationAction,
  type FailureHistoryEntry,
  type FailureStage,
  type TopologicalSortResult,
} from '../planner/planner.js';
import {
  ModelRouter,
  type RetryReason,
} from '../router/model-router.js';
import {
  TaskBudgetSchema,
  type ArtifactRecord,
  type BlindQaVerdictKind,
  type DagPlan,
  type DagPlanInput,
  type DagTaskNode,
  type ExecutionMetrics,
  type IsolationMode,
  type ReceiptStatus,
  type TaskBudget,
  type TaskInputRef,
  type TaskState,
  type WorkerEngine,
  type WorkerTier,
} from '../types/protocol.js';
import {
  BlindQaError,
  BlindQaVerifier,
} from '../verifier/blind-qa.js';
import { ScriptGateVerifier } from '../verifier/script-gate.js';
import { McpConnectionPool } from '../workers/mcp-client.js';
import {
  SkillPackSpecSchema,
  WorkerAdapterRegistry,
  assertValidWorkerReceipt,
  collectReceiptArtifacts,
  type SkillPackSpec,
  type WorkerAdapter,
} from '../workers/adapter.js';
import {
  TaskFsm,
  type TaskTransitionRecord,
} from './fsm.js';

export const ORCHESTRATOR_ERROR_CODES = [
  'SKILL_PACK_NOT_FOUND',
  'BLIND_QA_UNAVAILABLE',
  'ADAPTER_UNAVAILABLE',
  'RUN_DEADLOCKED',
] as const;

export const OrchestratorErrorCodeSchema = z.enum(ORCHESTRATOR_ERROR_CODES);
export type OrchestratorErrorCode = z.infer<typeof OrchestratorErrorCodeSchema>;

export class OrchestratorError extends Error {
  public readonly code: OrchestratorErrorCode;
  public readonly taskId?: string;

  public constructor(
    message: string,
    options: {
      readonly code: OrchestratorErrorCode;
      readonly taskId?: string;
      readonly cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'OrchestratorError';
    this.code = options.code;
    if (options.taskId !== undefined) {
      this.taskId = options.taskId;
    }
  }
}

export type SkillPackSource =
  | ReadonlyMap<string, SkillPackSpec>
  | Readonly<Record<string, SkillPackSpec>>
  | ((skillPackId: string) => SkillPackSpec | undefined);

export type OrchestratorEvent =
  | {
      readonly type: 'run_started';
      readonly runId: string;
      readonly goal: string;
      readonly totalTasks: number;
      readonly maxConcurrency: number;
      readonly maxTotalUsd: number;
      readonly resumed: boolean;
      readonly timestamp: string;
    }
  | {
      readonly type: 'run_completed';
      readonly runId: string;
      readonly status: RunStatus;
      readonly durationMs: number;
      readonly spentUsd: number;
      readonly totalTokens: number;
      readonly orchestratorLlmTokens: number;
      readonly timestamp: string;
    }
  | {
      readonly type: 'task_state_changed';
      readonly runId: string;
      readonly taskId: string;
      readonly from: TaskState;
      readonly to: TaskState;
      readonly attempt: number;
      readonly tier?: WorkerTier;
      readonly reason: string;
      readonly timestamp: string;
    }
  | {
      readonly type: 'task_dispatched';
      readonly runId: string;
      readonly taskId: string;
      readonly attempt: number;
      readonly tier: WorkerTier;
      readonly engine: WorkerEngine;
      readonly isolation: IsolationMode;
      readonly packetPath: string;
      readonly estimatedTokens: number;
      readonly timestamp: string;
    }
  | {
      readonly type: 'task_receipt_received';
      readonly runId: string;
      readonly taskId: string;
      readonly attempt: number;
      readonly status: ReceiptStatus;
      readonly modelUsed: string;
      readonly receiptPath: string;
      readonly metrics: ExecutionMetrics;
      readonly timestamp: string;
    }
  | {
      readonly type: 'gate1_completed';
      readonly runId: string;
      readonly taskId: string;
      readonly attempt: number;
      readonly passed: boolean;
      readonly skipBlindQa: boolean;
      readonly summary: string;
      readonly timestamp: string;
    }
  | {
      readonly type: 'gate2_completed';
      readonly runId: string;
      readonly taskId: string;
      readonly attempt: number;
      readonly passed: boolean;
      readonly verdict: BlindQaVerdictKind;
      readonly score: number;
      readonly summary: string;
      readonly timestamp: string;
    }
  | {
      readonly type: 'task_merged';
      readonly runId: string;
      readonly taskId: string;
      readonly attempt: number;
      readonly status: 'MERGED' | 'CONFLICT' | 'NO_CHANGES';
      readonly mergeCommit?: string;
      readonly conflictedFiles: readonly string[];
      readonly timestamp: string;
    }
  | {
      readonly type: 'arbitration_completed';
      readonly runId: string;
      readonly taskId: string;
      readonly action: ArbitrationAction;
      readonly nextState: 'RETRY_SCHEDULED' | 'CIRCUIT_BROKEN';
      readonly recommendedTier?: WorkerTier;
      readonly reason: string;
      readonly timestamp: string;
    }
  | {
      readonly type: 'budget_updated';
      readonly runId: string;
      readonly spentUsd: number;
      readonly remainingUsd: number;
      readonly totalTokens: number;
      readonly orchestratorLlmTokens: number;
      readonly circuitBroken: boolean;
      readonly timestamp: string;
    }
  | {
      readonly type: 'circuit_breaker_tripped';
      readonly runId: string;
      readonly taskId?: string;
      readonly reason: string;
      readonly timestamp: string;
    };

export type OrchestratorEventListener = (event: OrchestratorEvent) => void;

export interface DeterministicOrchestratorOptions {
  readonly projectRoot: string;
  readonly config?: AgentBossConfig;
  readonly router?: ModelRouter;
  readonly adapters: WorkerAdapterRegistry | readonly WorkerAdapter[];
  readonly skillPacks: SkillPackSource;
  readonly scriptGate?: ScriptGateVerifier;
  readonly blindQa?: BlindQaVerifier;
  readonly arbitrator?: ExceptionArbitrator;
  readonly llmClient?: LlmClient;
  readonly worktreeManagerFactory?: (options: GitWorktreeManagerOptionsInput) => GitWorktreeManager;
  readonly onEvent?: OrchestratorEventListener;
}

export interface RunPlanOptions {
  readonly runId?: string;
  readonly maxTotalUsd?: number;
  readonly maxConcurrency?: number;
  readonly abortSignal?: AbortSignal;
  readonly resumeFromSnapshot?: boolean;
  readonly cliPreset?: string;
  readonly workingDir?: string;
  readonly ledger?: BudgetLedger;
}

export interface OrchestratorRunResult {
  readonly runId: string;
  readonly goal: string;
  readonly status: RunStatus;
  readonly plan: DagPlan;
  readonly topology: TopologicalSortResult;
  readonly tasks: Readonly<Record<string, TaskRuntimeState>>;
  readonly transitions: Readonly<Record<string, readonly TaskTransitionRecord[]>>;
  readonly budget: BudgetLedgerSnapshot;
  readonly statePath: string;
  readonly durationMs: number;
  readonly circuitBreakReason?: string;
}

interface InternalTaskRuntime {
  readonly node: DagTaskNode;
  readonly skillPack: SkillPackSpec;
  readonly taskBudget: TaskBudget;
  readonly fsm: TaskFsm;
  attempt: number;
  tier?: WorkerTier;
  forcedTier?: WorkerTier;
  lastRetryReason?: RetryReason;
  lastPacketPath?: string;
  lastReceiptPath?: string;
  lastLogPath?: string;
  lastRejection?: string;
  artifacts: ArtifactRecord[];
  arbitrationUsed: boolean;
  failureHistory: FailureHistoryEntry[];
  updatedAt: string;
}

const LOOP_BREAKER_SIGNAL_REGEX = /loop\s*breaker\s+tripped/iu;
const BUDGET_BREAKER_SIGNAL_REGEX = /(run budget circuit breaker|budget circuit breaker|maxtotalusd)/iu;

function resolveAdapterRegistry(
  adapters: WorkerAdapterRegistry | readonly WorkerAdapter[],
): WorkerAdapterRegistry {
  if (adapters instanceof WorkerAdapterRegistry) {
    return adapters;
  }
  return new WorkerAdapterRegistry(adapters);
}

function lookupSkillPack(source: SkillPackSource, skillPackId: string): SkillPackSpec {
  let found: SkillPackSpec | undefined;
  if (typeof source === 'function') {
    found = source(skillPackId);
  } else if (source instanceof Map) {
    found = source.get(skillPackId);
  } else {
    found = (source as Readonly<Record<string, SkillPackSpec>>)[skillPackId];
  }

  if (found === undefined) {
    throw new OrchestratorError(
      `SkillPack "${skillPackId}" is not registered in orchestrator`,
      { code: 'SKILL_PACK_NOT_FOUND' },
    );
  }
  return SkillPackSpecSchema.parse(found);
}

function normalizeTaskBudget(
  defaultBudget: TaskBudget,
  skillPack: SkillPackSpec,
  node: DagTaskNode,
): TaskBudget {
  return TaskBudgetSchema.parse({
    ...defaultBudget,
    ...(skillPack.budgetOverride ?? {}),
    ...(node.budget ?? {}),
  });
}

function stageFileIntoSandbox(baseDir: string, sandboxDir: string, relPath: string): void {
  let srcResolved: { readonly absolutePath: string; readonly relativePath: string };
  let destResolved: { readonly absolutePath: string; readonly relativePath: string };
  try {
    srcResolved = resolveSafeRelativePath(baseDir, relPath);
    destResolved = resolveSafeRelativePath(sandboxDir, relPath);
  } catch {
    return;
  }
  if (!existsSync(srcResolved.absolutePath)) {
    return;
  }
  try {
    if (!statSync(srcResolved.absolutePath).isFile()) {
      return;
    }
    mkdirSync(path.dirname(destResolved.absolutePath), { recursive: true });
    copyFileSync(srcResolved.absolutePath, destResolved.absolutePath);
  } catch {
    // Best-effort input staging; missing or unreadable optional paths are caught by worker/Gate 1.
  }
}

function prepareTaskSandbox(params: {
  readonly baseWorkingDir: string;
  readonly sandboxDir: string;
  readonly inputs: readonly TaskInputRef[];
  readonly node: DagTaskNode;
}): void {
  if (existsSync(params.sandboxDir)) {
    rmSync(params.sandboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  mkdirSync(params.sandboxDir, { recursive: true });

  for (const inputRef of params.inputs) {
    stageFileIntoSandbox(params.baseWorkingDir, params.sandboxDir, inputRef.path);
  }

  // Stage any relative helper scripts referenced by task-node Gate 1 command checks (e.g., scripts/verify.mjs).
  for (const rule of params.node.scriptChecks ?? []) {
    if (rule.type === 'command') {
      for (const arg of rule.args ?? []) {
        if (!arg.startsWith('-') && !path.isAbsolute(arg)) {
          stageFileIntoSandbox(params.baseWorkingDir, params.sandboxDir, arg);
        }
      }
    }
  }
}

function promoteSandboxOutputs(params: {
  readonly sandboxDir: string;
  readonly baseWorkingDir: string;
  readonly expectedOutputs: readonly DagTaskNode['expectedOutputs'][number][];
  readonly receiptArtifacts: readonly ArtifactRecord[];
  readonly writeScope: readonly string[];
}): void {
  const candidatePaths = new Set<string>();
  for (const expected of params.expectedOutputs) {
    candidatePaths.add(expected.path);
  }
  for (const artifact of params.receiptArtifacts) {
    if (isPathInWriteScope(artifact.path, params.writeScope)) {
      candidatePaths.add(artifact.path);
    }
  }

  for (const relPath of candidatePaths) {
    const src = resolveSafeRelativePath(params.sandboxDir, relPath);
    if (!existsSync(src.absolutePath) || !statSync(src.absolutePath).isFile()) {
      continue;
    }
    const dest = resolveSafeRelativePath(params.baseWorkingDir, src.relativePath);
    mkdirSync(path.dirname(dest.absolutePath), { recursive: true });
    copyFileSync(src.absolutePath, dest.absolutePath);
  }
}

function toTaskRuntimeSnapshot(runtime: InternalTaskRuntime): TaskRuntimeState {
  return {
    taskId: runtime.node.id,
    state: runtime.fsm.state,
    attempt: runtime.attempt,
    ...(runtime.tier !== undefined ? { tier: runtime.tier } : {}),
    ...(runtime.lastPacketPath !== undefined ? { lastPacketPath: runtime.lastPacketPath } : {}),
    ...(runtime.lastReceiptPath !== undefined ? { lastReceiptPath: runtime.lastReceiptPath } : {}),
    ...(runtime.lastLogPath !== undefined ? { lastLogPath: runtime.lastLogPath } : {}),
    ...(runtime.lastRejection !== undefined ? { lastRejection: runtime.lastRejection } : {}),
    artifacts: runtime.artifacts.map((item) => ({ ...item })),
    arbitrationUsed: runtime.arbitrationUsed,
    updatedAt: runtime.updatedAt,
  };
}

function detectRunStatus(
  runtimes: ReadonlyMap<string, InternalTaskRuntime>,
  ledger: BudgetLedger,
  aborted: boolean,
): RunStatus {
  let allDone = true;
  let anyCircuitBroken = ledger.isCircuitBroken() || aborted;
  let anyFailed = false;

  for (const runtime of runtimes.values()) {
    const state = runtime.fsm.state;
    if (state !== 'DONE') {
      allDone = false;
    }
    if (state === 'CIRCUIT_BROKEN') {
      anyCircuitBroken = true;
    } else if (state === 'FAILED') {
      anyFailed = true;
    }
  }

  if (allDone) {
    return 'COMPLETED';
  }
  if (anyCircuitBroken) {
    return 'CIRCUIT_BROKEN';
  }
  if (anyFailed) {
    return 'FAILED';
  }
  return 'FAILED';
}

function isLoopBreakerSignal(summary: string, blockReason?: string): boolean {
  return (
    LOOP_BREAKER_SIGNAL_REGEX.test(summary) ||
    (blockReason !== undefined && LOOP_BREAKER_SIGNAL_REGEX.test(blockReason))
  );
}

function isRunBudgetSignal(summary: string, blockReason?: string): boolean {
  return (
    BUDGET_BREAKER_SIGNAL_REGEX.test(summary) ||
    (blockReason !== undefined && BUDGET_BREAKER_SIGNAL_REGEX.test(blockReason))
  );
}

function collectUpstreamInputs(
  node: DagTaskNode,
  runtimes: ReadonlyMap<string, InternalTaskRuntime>,
): TaskInputRef[] {
  const existingPaths = new Set(node.inputs.map((item) => item.path));
  const maxExtra = Math.max(0, 8 - node.inputs.length);
  const extraInputs: TaskInputRef[] = [];

  for (const depId of node.dependsOn) {
    if (extraInputs.length >= maxExtra) {
      break;
    }
    const depRuntime = runtimes.get(depId);
    if (depRuntime === undefined) {
      continue;
    }
    for (const artifact of depRuntime.artifacts) {
      if (extraInputs.length >= maxExtra) {
        break;
      }
      if (existingPaths.has(artifact.path)) {
        continue;
      }
      existingPaths.add(artifact.path);
      extraInputs.push({
        path: artifact.path,
        summary: truncateTextSafely(artifact.brief, 80),
        readOnly: true,
      });
    }
  }

  return extraInputs;
}

export class DeterministicOrchestrator {
  public readonly projectRoot: string;
  public readonly config: AgentBossConfig;
  public readonly router: ModelRouter;

  private readonly adapters: WorkerAdapterRegistry;
  private readonly skillPacks: SkillPackSource;
  private readonly scriptGate: ScriptGateVerifier;
  private readonly blindQa?: BlindQaVerifier;
  private readonly arbitrator?: ExceptionArbitrator;
  private readonly llmClient?: LlmClient;
  private readonly worktreeManagerFactory: (
    options: GitWorktreeManagerOptionsInput,
  ) => GitWorktreeManager;
  private readonly listeners = new Set<OrchestratorEventListener>();

  public constructor(options: DeterministicOrchestratorOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.config = AgentBossConfigSchema.parse(options.config ?? createDefaultConfig());
    this.router = options.router ?? new ModelRouter(this.config);
    this.adapters = resolveAdapterRegistry(options.adapters);
    this.skillPacks = options.skillPacks;
    this.scriptGate = options.scriptGate ?? new ScriptGateVerifier();
    if (options.llmClient !== undefined) {
      this.llmClient = options.llmClient;
    }
    if (options.blindQa !== undefined) {
      this.blindQa = options.blindQa;
    } else if (options.llmClient !== undefined) {
      this.blindQa = new BlindQaVerifier({
        llmClient: options.llmClient,
        router: this.router,
      });
    }
    if (options.arbitrator !== undefined) {
      this.arbitrator = options.arbitrator;
    } else if (options.llmClient !== undefined) {
      this.arbitrator = new ExceptionArbitrator({
        llmClient: options.llmClient,
        router: this.router,
      });
    }
    this.worktreeManagerFactory =
      options.worktreeManagerFactory ?? ((opts) => new GitWorktreeManager(opts));
    if (options.onEvent !== undefined) {
      this.listeners.add(options.onEvent);
    }
  }

  public onEvent(listener: OrchestratorEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public async runPlan(
    rawPlan: DagPlanInput | DagPlan,
    options: RunPlanOptions = {},
  ): Promise<OrchestratorRunResult> {
    const startedAt = Date.now();
    const validated = validateDagPlan(rawPlan);
    const { plan, topology } = validated;

    const runId = options.runId ?? generateRunId('run');
    const baseWorkingDir = path.resolve(options.workingDir ?? this.projectRoot);
    const maxConcurrency =
      options.maxConcurrency ?? plan.maxConcurrency ?? this.config.defaults.maxConcurrency;
    const maxTotalUsd =
      options.maxTotalUsd ?? plan.maxTotalUsd ?? this.config.budget.maxTotalUsd;

    const blackboard = RunBlackboard.open({
      projectRoot: this.projectRoot,
      runId,
      stateDir: this.config.runtime.stateDir,
    });
    blackboard.ensureLayout();

    const existingSnapshot =
      options.resumeFromSnapshot === true ? blackboard.loadState() : undefined;
    const resumed = existingSnapshot !== undefined;
    const createdAt = existingSnapshot?.createdAt ?? new Date().toISOString();

    const ledger =
      options.ledger !== undefined
        ? options.ledger
        : existingSnapshot?.budget !== undefined
          ? BudgetLedger.fromSnapshot(existingSnapshot.budget)
          : BudgetLedger.fromConfig(runId, this.config, maxTotalUsd);

    // Tier-0 0-Token deterministic accounting entry.
    ledger.recordDeterministicOp('orchestrator-start');

    const mcpPool = new McpConnectionPool();

    // Pre-validate skill packs, adapters, and initialize per-task runtime state.
    const runtimes = new Map<string, InternalTaskRuntime>();
    const preArbitratedRefs: Array<{ readonly runId: string; readonly taskId: string }> = [];

    for (const node of topology.orderedTasks) {
      const skillPack = lookupSkillPack(this.skillPacks, node.skillPack);
      const engine = node.engine ?? skillPack.defaultEngine ?? this.config.defaults.engine;
      if (!this.adapters.has(engine)) {
        throw new OrchestratorError(
          `No worker adapter registered for engine "${engine}" required by task "${node.id}"`,
          { code: 'ADAPTER_UNAVAILABLE', taskId: node.id },
        );
      }

      const blindQaEnabled =
        node.blindQaEnabled ?? (skillPack.blindQaEnabled && this.config.defaults.blindQaEnabled);
      if (blindQaEnabled && this.blindQa === undefined) {
        throw new OrchestratorError(
          `Blind QA is enabled for task "${node.id}", but neither blindQa verifier nor llmClient was configured`,
          { code: 'BLIND_QA_UNAVAILABLE', taskId: node.id },
        );
      }

      const taskBudget = normalizeTaskBudget(
        this.config.budget.defaultTaskBudget,
        skillPack,
        node,
      );
      ledger.registerTaskBudget(node.id, taskBudget);

      const savedTask = existingSnapshot?.tasks[node.id];
      let initialState: TaskState = 'PENDING';
      if (
        savedTask !== undefined &&
        (savedTask.state === 'DONE' ||
          savedTask.state === 'CIRCUIT_BROKEN' ||
          savedTask.state === 'FAILED')
      ) {
        initialState = savedTask.state;
      }

      const runtime: InternalTaskRuntime = {
        node,
        skillPack,
        taskBudget,
        fsm: new TaskFsm(node.id, initialState),
        attempt: savedTask?.attempt ?? 0,
        ...(savedTask?.tier !== undefined ? { tier: savedTask.tier } : {}),
        ...(savedTask?.lastPacketPath !== undefined
          ? { lastPacketPath: savedTask.lastPacketPath }
          : {}),
        ...(savedTask?.lastReceiptPath !== undefined
          ? { lastReceiptPath: savedTask.lastReceiptPath }
          : {}),
        ...(savedTask?.lastLogPath !== undefined ? { lastLogPath: savedTask.lastLogPath } : {}),
        ...(savedTask?.lastRejection !== undefined
          ? { lastRejection: savedTask.lastRejection }
          : {}),
        artifacts: savedTask !== undefined ? savedTask.artifacts.map((a) => ({ ...a })) : [],
        arbitrationUsed: savedTask?.arbitrationUsed ?? false,
        failureHistory: [],
        updatedAt: savedTask?.updatedAt ?? createdAt,
      };

      if (runtime.arbitrationUsed) {
        preArbitratedRefs.push({ runId, taskId: node.id });
      }
      runtimes.set(node.id, runtime);
    }

    const activeArbitrator =
      this.arbitrator ??
      (this.llmClient !== undefined
        ? new ExceptionArbitrator({
            llmClient: this.llmClient,
            router: this.router,
            initialArbitratedTasks: preArbitratedRefs,
          })
        : undefined);

    const lockManager = new WriteScopeLockManager();
    let gitRepoChecked = false;
    let gitRepoAvailable = false;
    let worktreeManager: GitWorktreeManager | undefined;

    let staleWorktreesRecovered = false;
    const ensureWorktreeManager = async (): Promise<GitWorktreeManager | undefined> => {
      if (!gitRepoChecked) {
        gitRepoChecked = true;
        gitRepoAvailable = await isGitRepository(this.projectRoot);
      }
      if (!gitRepoAvailable) {
        return undefined;
      }
      if (worktreeManager === undefined) {
        worktreeManager = this.worktreeManagerFactory({
          projectRoot: this.projectRoot,
          runId,
          stateDir: this.config.runtime.stateDir,
        });
        if (resumed && !staleWorktreesRecovered) {
          staleWorktreesRecovered = true;
          await worktreeManager.recoverStaleRunState();
        }
      }
      return worktreeManager;
    };

    const runAbortController = new AbortController();
    const onExternalAbort = (): void => {
      if (!runAbortController.signal.aborted) {
        runAbortController.abort(options.abortSignal?.reason);
      }
    };
    if (options.abortSignal !== undefined) {
      if (options.abortSignal.aborted) {
        runAbortController.abort(options.abortSignal.reason);
      } else {
        options.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let runCircuitBroken = ledger.isCircuitBroken();
    let runCircuitBreakReason: string | undefined = ledger.getCircuitBreakReason();

    const persistSnapshot = (status: RunStatus): RunStateSnapshot => {
      const taskMap: Record<string, TaskRuntimeState> = {};
      for (const [taskId, runtime] of runtimes.entries()) {
        taskMap[taskId] = toTaskRuntimeSnapshot(runtime);
      }
      return blackboard.saveState({
        schemaVersion: '1.0.0',
        runId,
        goal: plan.goal,
        status,
        createdAt,
        updatedAt: new Date().toISOString(),
        plan,
        tasks: taskMap,
        budget: ledger.getSnapshot(),
      });
    };

    const emitBudgetUpdate = (): void => {
      const snap = ledger.getSnapshot();
      this.emit({
        type: 'budget_updated',
        runId,
        spentUsd: snap.spentUsd,
        remainingUsd: snap.remainingUsd,
        totalTokens: snap.totalTokens,
        orchestratorLlmTokens: snap.orchestratorLlmTokens,
        circuitBroken: snap.circuitBroken,
        timestamp: new Date().toISOString(),
      });
    };

    const transitionTask = (
      runtime: InternalTaskRuntime,
      nextState: TaskState,
      reason: string,
    ): TaskTransitionRecord => {
      const record = runtime.fsm.transition(nextState, reason);
      runtime.updatedAt = record.timestamp;
      this.emit({
        type: 'task_state_changed',
        runId,
        taskId: runtime.node.id,
        from: record.from,
        to: record.to,
        attempt: runtime.attempt,
        ...(runtime.tier !== undefined ? { tier: runtime.tier } : {}),
        reason: record.reason,
        timestamp: record.timestamp,
      });
      persistSnapshot('RUNNING');
      return record;
    };

    const tripRunCircuitBreaker = (reason: string, taskId?: string): void => {
      if (!runCircuitBroken) {
        runCircuitBroken = true;
        runCircuitBreakReason = reason;
        this.emit({
          type: 'circuit_breaker_tripped',
          runId,
          ...(taskId !== undefined ? { taskId } : {}),
          reason,
          timestamp: new Date().toISOString(),
        });
      }
      if (!runAbortController.signal.aborted) {
        runAbortController.abort(new Error(reason));
      }
    };

    const handleTaskFailure = async (
      runtime: InternalTaskRuntime,
      params: {
        readonly stage: FailureStage;
        readonly retryReason: RetryReason;
        readonly summary: string;
        readonly defects: readonly string[];
        readonly allowArbitration: boolean;
      },
    ): Promise<void> => {
      const effectiveMaxRetries =
        runtime.node.maxRetries ??
        runtime.skillPack.maxRetries ??
        this.config.defaults.maxRetries;

      const cleanedDefects = params.defects
        .map((item) => truncateTextSafely(item, 200))
        .filter((item) => item.length > 0)
        .slice(0, 8);

      runtime.failureHistory.push({
        attempt: Math.max(1, runtime.attempt),
        tier: runtime.tier ?? 'tier-1',
        stage: params.stage,
        summary: truncateTextSafely(params.summary, 300) || `${params.stage} failed`,
        defects: cleanedDefects,
      });

      if (ledger.isCircuitBroken() || runCircuitBroken || runAbortController.signal.aborted) {
        const reason = runCircuitBreakReason ?? ledger.getCircuitBreakReason() ?? 'Run circuit breaker tripped';
        tripRunCircuitBreaker(reason, runtime.node.id);
        if (!runtime.fsm.isTerminal()) {
          transitionTask(runtime, 'CIRCUIT_BROKEN', reason);
        }
        return;
      }

      const maxStandardAttempts = 1 + effectiveMaxRetries;
      if (runtime.attempt < maxStandardAttempts) {
        runtime.lastRejection = formatRejectionSummary(
          cleanedDefects.length > 0 ? cleanedDefects : [params.summary],
          params.stage === 'gate1'
            ? 'Gate 1 rejected'
            : params.stage === 'gate2'
              ? 'Gate 2 Blind QA rejected'
              : params.stage === 'merge'
                ? 'Merge conflict'
                : 'Worker failed',
        );
        runtime.lastRetryReason = params.retryReason;
        transitionTask(
          runtime,
          'RETRY_SCHEDULED',
          `Attempt ${runtime.attempt}/${maxStandardAttempts} failed at ${params.stage}; scheduling retry`,
        );
        return;
      }

      // Retries exhausted: invoke Tier-2 Exception Arbitrator at most once if permitted.
      const canArbitrate =
        params.allowArbitration &&
        this.config.defaults.arbitratorEnabled &&
        activeArbitrator !== undefined &&
        !runtime.arbitrationUsed &&
        !activeArbitrator.hasArbitrated(runId, runtime.node.id) &&
        runtime.fsm.canTransitionTo('ARBITRATING');

      if (!canArbitrate) {
        transitionTask(
          runtime,
          'CIRCUIT_BROKEN',
          runtime.arbitrationUsed
            ? `Final arbitrated retry failed at ${params.stage}; circuit-breaking task`
            : `Retries exhausted at ${params.stage} (maxRetries=${effectiveMaxRetries}) without available arbitration`,
        );
        return;
      }

      runtime.arbitrationUsed = true;
      transitionTask(
        runtime,
        'ARBITRATING',
        `Retries exhausted after ${runtime.attempt} attempt(s); invoking Tier-2 Exception Arbitrator`,
      );

      try {
        const arbResult = await activeArbitrator.arbitrate({
          input: {
            runId,
            taskId: runtime.node.id,
            goal: runtime.node.goal,
            skillPack: runtime.node.skillPack,
            currentTier: runtime.tier ?? 'tier-1',
            attemptsCompleted: runtime.attempt,
            maxRetries: effectiveMaxRetries,
            acceptanceCriteria: [...runtime.node.acceptanceCriteria],
            writeScope: [...runtime.node.writeScope],
            failureHistory: runtime.failureHistory.slice(-10),
            remainingRunUsd: ledger.getRemainingUsd(),
          },
          router: this.router,
          ledger,
          abortSignal: runAbortController.signal,
        });

        emitBudgetUpdate();

        this.emit({
          type: 'arbitration_completed',
          runId,
          taskId: runtime.node.id,
          action: arbResult.decision.action,
          nextState: arbResult.nextState,
          ...(arbResult.recommendedTier !== undefined
            ? { recommendedTier: arbResult.recommendedTier }
            : {}),
          reason: arbResult.decision.reason,
          timestamp: new Date().toISOString(),
        });

        if (ledger.isCircuitBroken()) {
          tripRunCircuitBreaker('Run budget exceeded during arbitration', runtime.node.id);
          transitionTask(runtime, 'CIRCUIT_BROKEN', 'Run budget exceeded during arbitration');
          return;
        }

        if (arbResult.allowFinalRetry && arbResult.nextState === 'RETRY_SCHEDULED') {
          runtime.lastRejection =
            arbResult.formattedGuidance ??
            formatRejectionSummary(
              [arbResult.decision.guidance ?? arbResult.decision.reason],
              'Arbitrator final retry',
            );
          if (arbResult.recommendedTier !== undefined) {
            runtime.forcedTier = arbResult.recommendedTier;
          }
          runtime.lastRetryReason = 'arbitrator_escalated';
          transitionTask(
            runtime,
            'RETRY_SCHEDULED',
            `Arbitrator approved final retry (${arbResult.decision.action}): ${arbResult.decision.reason}`,
          );
          return;
        }

        transitionTask(
          runtime,
          'CIRCUIT_BROKEN',
          `Arbitrator aborted task (${arbResult.decision.action}): ${arbResult.decision.reason}`,
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (ledger.isCircuitBroken()) {
          tripRunCircuitBreaker(`Arbitration halted by budget: ${message}`, runtime.node.id);
        }
        transitionTask(runtime, 'CIRCUIT_BROKEN', `Arbitration error: ${message}`);
      }
    };

    const executeTaskAttempt = async (params: {
      readonly runtime: InternalTaskRuntime;
      readonly attempt: number;
      readonly tier: WorkerTier;
      readonly engine: WorkerEngine;
      readonly isolation: IsolationMode;
      readonly lease?: WriteScopeLockLease;
      readonly useWorktree: boolean;
      readonly activeWorktreeManager?: GitWorktreeManager;
    }): Promise<void> => {
      const { runtime, attempt, tier, engine, isolation, lease, useWorktree, activeWorktreeManager } =
        params;
      let worktreeHandle: GitWorktreeHandle | undefined;
      let sandboxDir: string | undefined;

      try {
        const extraInputs = collectUpstreamInputs(runtime.node, runtimes);
        const packet = sliceTaskPacketFromNode({
          node: runtime.node,
          runId,
          attempt,
          tier,
          defaultBudget: runtime.taskBudget,
          ...(runtime.lastRejection !== undefined ? { lastRejection: runtime.lastRejection } : {}),
          maxPacketTokens: this.config.defaults.maxPacketTokens,
          ...(extraInputs.length > 0 ? { extraInputs } : {}),
        });

        let taskWorkingDir = baseWorkingDir;
        if (useWorktree && activeWorktreeManager !== undefined) {
          worktreeHandle = await activeWorktreeManager.createWorktree({
            taskId: runtime.node.id,
            attempt,
          });
          taskWorkingDir = worktreeHandle.worktreePath;
        } else if (isolation === 'task-sandbox') {
          sandboxDir = blackboard.getSandboxPath(runtime.node.id, attempt);
          prepareTaskSandbox({
            baseWorkingDir,
            sandboxDir,
            inputs: packet.inputs,
            node: runtime.node,
          });
          taskWorkingDir = sandboxDir;
        }

        const writtenPacket = blackboard.writeTaskPacket(packet);
        runtime.lastPacketPath = writtenPacket.relativePath;
        persistSnapshot('RUNNING');

        this.emit({
          type: 'task_dispatched',
          runId,
          taskId: runtime.node.id,
          attempt,
          tier,
          engine,
          isolation,
          packetPath: writtenPacket.relativePath,
          estimatedTokens: packet.estimatedTokens,
          timestamp: new Date().toISOString(),
        });

        const adapter = this.adapters.require(engine);
        const modelProfile = this.router.getModelProfile(tier);

        const rawReceipt = await adapter.execute({
          packet,
          skillPack: runtime.skillPack,
          workingDir: taskWorkingDir,
          projectRoot: this.projectRoot,
          blackboard,
          abortSignal: runAbortController.signal,
          cliPreset:
            options.cliPreset ??
            runtime.skillPack.defaultCliPreset ??
            this.config.defaults.cliPreset,
          modelProfile,
          ledger,
          mcpPool,
        });

        const receipt = assertValidWorkerReceipt(rawReceipt, runtime.node.id, attempt);
        const writtenReceipt = blackboard.writeReceipt(receipt);
        runtime.lastReceiptPath = writtenReceipt.relativePath;
        if (receipt.logPath !== undefined) {
          runtime.lastLogPath = receipt.logPath;
        }

        // Avoid double-counting when ApiWorkerAdapter already debited per-turn usage in real time.
        const alreadyRecorded = ledger.getTaskAttemptUsage(runtime.node.id, attempt);
        const unrecordedInput = Math.max(
          0,
          receipt.metrics.inputTokens - (alreadyRecorded?.inputTokens ?? 0),
        );
        const unrecordedOutput = Math.max(
          0,
          receipt.metrics.outputTokens - (alreadyRecorded?.outputTokens ?? 0),
        );
        const unrecordedCostUsd = Math.max(
          0,
          Math.round((receipt.metrics.costUsd - (alreadyRecorded?.costUsd ?? 0)) * 1e9) / 1e9,
        );
        const usageResult =
          alreadyRecorded !== undefined &&
          unrecordedInput === 0 &&
          unrecordedOutput === 0 &&
          unrecordedCostUsd === 0
            ? {
                runCircuitBroken: ledger.isCircuitBroken(),
              }
            : ledger.recordReceipt(
                {
                  ...receipt,
                  metrics: {
                    ...receipt.metrics,
                    inputTokens: unrecordedInput,
                    outputTokens: unrecordedOutput,
                    costUsd: unrecordedCostUsd,
                  },
                },
                {
                  tier,
                  taskBudget: runtime.taskBudget,
                  idempotencyKey: `worker:${runId}:${runtime.node.id}:a${attempt}`,
                },
              );

        this.emit({
          type: 'task_receipt_received',
          runId,
          taskId: runtime.node.id,
          attempt,
          status: receipt.status,
          modelUsed: receipt.modelUsed,
          receiptPath: writtenReceipt.relativePath,
          metrics: receipt.metrics,
          timestamp: new Date().toISOString(),
        });
        emitBudgetUpdate();

        if (usageResult.runCircuitBroken || ledger.isCircuitBroken()) {
          const reason = `Run budget exceeded ($${ledger.getSpentUsd()} / $${ledger.getMaxTotalUsd()})`;
          tripRunCircuitBreaker(reason, runtime.node.id);
          transitionTask(runtime, 'CIRCUIT_BROKEN', reason);
          return;
        }

        if (receipt.status !== 'SUBMITTED') {
          if (isLoopBreakerSignal(receipt.summary, receipt.blockReason)) {
            transitionTask(
              runtime,
              'CIRCUIT_BROKEN',
              `LoopBreaker tripped: ${receipt.blockReason ?? receipt.summary}`,
            );
            return;
          }
          if (isRunBudgetSignal(receipt.summary, receipt.blockReason)) {
            const reason = receipt.blockReason ?? receipt.summary;
            tripRunCircuitBreaker(reason, runtime.node.id);
            transitionTask(runtime, 'CIRCUIT_BROKEN', reason);
            return;
          }

          await handleTaskFailure(runtime, {
            stage: 'worker',
            retryReason: 'worker_failed',
            summary: receipt.blockReason ?? receipt.summary,
            defects: [receipt.blockReason ?? receipt.summary],
            allowArbitration: true,
          });
          return;
        }

        // Gate 1: Deterministic 0-Token Script Verification (SPEC §8.1).
        transitionTask(runtime, 'VERIFYING_SCRIPT', 'Worker submitted artifacts for Gate 1 verification');

        // Zero-Trust Worktree WriteScope Audit: catch out-of-scope edits from run_command / external CLI before Gate 1/Merge.
        if (worktreeHandle !== undefined && activeWorktreeManager !== undefined) {
          const scopeAudit = await activeWorktreeManager.auditWorktreeWriteScope(
            worktreeHandle,
            packet.writeScope,
          );
          if (!scopeAudit.ok) {
            const violationSummary = `Gate 1 FAILED: Worktree modified file(s) outside writeScope: ${scopeAudit.outOfScopeFiles.slice(0, 5).join(', ')}`;
            this.emit({
              type: 'gate1_completed',
              runId,
              taskId: runtime.node.id,
              attempt,
              passed: false,
              skipBlindQa: true,
              summary: violationSummary,
              timestamp: new Date().toISOString(),
            });
            await handleTaskFailure(runtime, {
              stage: 'gate1',
              retryReason: 'gate1_rejected',
              summary: violationSummary,
              defects: scopeAudit.outOfScopeFiles.map(
                (file) => `Out-of-scope modification forbidden by writeScope: ${file}`,
              ),
              allowArbitration: true,
            });
            return;
          }
        }

        const gate1Report = await this.scriptGate.verify({
          workingDir: taskWorkingDir,
          packet,
          skillPack: runtime.skillPack,
          ...(runtime.node.scriptChecks !== undefined
            ? { nodeScriptChecks: runtime.node.scriptChecks }
            : {}),
          ledger,
          abortSignal: runAbortController.signal,
        });

        this.emit({
          type: 'gate1_completed',
          runId,
          taskId: runtime.node.id,
          attempt,
          passed: gate1Report.passed,
          skipBlindQa: gate1Report.skipBlindQa,
          summary: gate1Report.summary,
          timestamp: new Date().toISOString(),
        });

        if (!gate1Report.passed) {
          // Short-circuit: NEVER call Gate 2 Blind QA when Gate 1 fails (saves 100% QA tokens).
          await handleTaskFailure(runtime, {
            stage: 'gate1',
            retryReason: 'gate1_rejected',
            summary: gate1Report.rejectionSummary ?? gate1Report.summary,
            defects: gate1Report.defects,
            allowArbitration: true,
          });
          return;
        }

        // Gate 2: Independent Read-Only Blind QA (SPEC §8.2 Iron Curtain).
        const blindQaEnabled =
          runtime.node.blindQaEnabled ??
          (runtime.skillPack.blindQaEnabled && this.config.defaults.blindQaEnabled);

        if (blindQaEnabled) {
          if (this.blindQa === undefined) {
            throw new OrchestratorError(
              `Blind QA is enabled for task "${runtime.node.id}" but BlindQaVerifier is unavailable`,
              { code: 'BLIND_QA_UNAVAILABLE', taskId: runtime.node.id },
            );
          }

          transitionTask(
            runtime,
            'VERIFYING_BLIND_QA',
            'Gate 1 passed; entering read-only Blind QA audit',
          );

          let gitDiffPatch: string | undefined;
          if (worktreeHandle !== undefined && activeWorktreeManager !== undefined) {
            const diffSummary = await activeWorktreeManager.extractDiffSummary(worktreeHandle);
            if (diffSummary.hasChanges && diffSummary.patch.length > 0) {
              gitDiffPatch = diffSummary.patch;
            }
          }

          try {
            const blindQaHighRisk =
              runtime.skillPack.blindQa?.highRisk ??
              (runtime.skillPack.id === 'deep-research' ||
                runtime.skillPack.id === 'tabular-data-cleaning' ||
                tier === 'tier-2');
            const blindQaMinPassScore = runtime.skillPack.blindQa?.minPassScore;
            const blindQaModelProfile =
              runtime.skillPack.blindQa?.tier !== undefined
                ? this.router.getModelProfile(runtime.skillPack.blindQa.tier)
                : undefined;
            const receiptArtifactPaths = receipt.artifacts.map((artifact) => artifact.path);

            // Iron Curtain invariant: NEVER pass receipt.summary, receipt.logPath, or worker logs.
            const qaResult = await this.blindQa.verify({
              workingDir: taskWorkingDir,
              packet,
              skillPack: runtime.skillPack,
              gate1Report,
              highRisk: blindQaHighRisk,
              ...(blindQaMinPassScore !== undefined ? { minPassScore: blindQaMinPassScore } : {}),
              ...(blindQaModelProfile !== undefined ? { modelProfile: blindQaModelProfile } : {}),
              ...(receiptArtifactPaths.length > 0 ? { modifiedFiles: receiptArtifactPaths } : {}),
              ...(gitDiffPatch !== undefined ? { gitDiff: gitDiffPatch } : {}),
              router: this.router,
              ledger,
              abortSignal: runAbortController.signal,
            });

            this.emit({
              type: 'gate2_completed',
              runId,
              taskId: runtime.node.id,
              attempt,
              passed: qaResult.passed,
              verdict: qaResult.verdict.verdict,
              score: qaResult.verdict.score,
              summary: qaResult.verdict.summary,
              timestamp: new Date().toISOString(),
            });
            emitBudgetUpdate();

            if (ledger.isCircuitBroken()) {
              const reason = `Run budget exceeded during Blind QA ($${ledger.getSpentUsd()} / $${ledger.getMaxTotalUsd()})`;
              tripRunCircuitBreaker(reason, runtime.node.id);
              transitionTask(runtime, 'CIRCUIT_BROKEN', reason);
              return;
            }

            if (!qaResult.passed) {
              await handleTaskFailure(runtime, {
                stage: 'gate2',
                retryReason: 'gate2_rejected',
                summary: qaResult.rejectionSummary ?? qaResult.verdict.summary,
                defects: qaResult.verdict.defects,
                allowArbitration: true,
              });
              return;
            }
          } catch (error: unknown) {
            emitBudgetUpdate();
            if (error instanceof BlindQaError && error.code === 'BUDGET_EXCEEDED') {
              tripRunCircuitBreaker(error.message, runtime.node.id);
              transitionTask(runtime, 'CIRCUIT_BROKEN', error.message);
              return;
            }
            const message = error instanceof Error ? error.message : String(error);
            if (
              error instanceof BlindQaError &&
              (error.code === 'INVALID_VERDICT' || error.code === 'LLM_ERROR' || error.code === 'ABORTED')
            ) {
              // Blind QA infrastructure / verdict-format failure must NEVER penalize the Worker or trigger worker escalation.
              transitionTask(
                runtime,
                'CIRCUIT_BROKEN',
                `Blind QA verifier error (${error.code}, worker not penalized): ${message}`,
              );
              return;
            }
            await handleTaskFailure(runtime, {
              stage: 'gate2',
              retryReason: 'gate2_rejected',
              summary: `Blind QA execution error: ${message}`,
              defects: [message],
              allowArbitration: true,
            });
            return;
          }
        }

        // Serial Merge (Git Worktree mode) or direct DONE (non-worktree mode after Gate 1 / Gate 2).
        if (worktreeHandle !== undefined && activeWorktreeManager !== undefined) {
          transitionTask(
            runtime,
            'MERGING',
            blindQaEnabled
              ? 'Gate 1 & Gate 2 passed; acquiring serial merge lock'
              : 'Gate 1 passed (Blind QA disabled); acquiring serial merge lock',
          );

          // Acquire main-repo merge barrier lock so worktree merges never collide with active non-worktree tasks.
          const mergeBarrierLease = await lockManager.acquire(
            `merge:${runtime.node.id}:a${attempt}`,
            ['**'],
            { signal: runAbortController.signal },
          );
          let mergeResult;
          try {
            mergeResult = await activeWorktreeManager.mergeWorktree(worktreeHandle, {
              verification: {
                gate1Passed: true,
                ...(blindQaEnabled ? { blindQaPassed: true } : { blindQaDisabled: true }),
              },
              writeScope: packet.writeScope,
              cleanupOnFinish: true,
            });
          } finally {
            mergeBarrierLease.release();
          }

          this.emit({
            type: 'task_merged',
            runId,
            taskId: runtime.node.id,
            attempt,
            status: mergeResult.status,
            ...(mergeResult.mergeCommit !== undefined
              ? { mergeCommit: mergeResult.mergeCommit }
              : {}),
            conflictedFiles: mergeResult.conflictedFiles,
            timestamp: new Date().toISOString(),
          });

          if (!mergeResult.merged) {
            const conflictDefects =
              mergeResult.conflictedFiles.length > 0
                ? mergeResult.conflictedFiles.map((file) => `Merge conflict in ${file}`)
                : [mergeResult.reason ?? 'Merge conflict with updated base branch'];

            await handleTaskFailure(runtime, {
              stage: 'merge',
              retryReason: 'merge_conflict',
              summary: mergeResult.reason ?? 'Merge conflict rolled back cleanly',
              defects: conflictDefects,
              allowArbitration: false,
            });
            return;
          }

          runtime.artifacts = collectReceiptArtifacts({
            workingDir: this.projectRoot,
            expectedOutputs: runtime.node.expectedOutputs,
            modifiedFiles: mergeResult.filesChanged,
          });
          runtime.lastRejection = undefined;
          transitionTask(
            runtime,
            'DONE',
            mergeResult.mergeCommit !== undefined
              ? `Merged into ${mergeResult.targetBranch} (${mergeResult.mergeCommit.slice(0, 8)})`
              : 'Verified and merged cleanly',
          );
          return;
        }

        if (sandboxDir !== undefined) {
          promoteSandboxOutputs({
            sandboxDir,
            baseWorkingDir,
            expectedOutputs: runtime.node.expectedOutputs,
            receiptArtifacts: receipt.artifacts,
            writeScope: packet.writeScope,
          });
          runtime.artifacts = collectReceiptArtifacts({
            workingDir: baseWorkingDir,
            expectedOutputs: runtime.node.expectedOutputs,
            modifiedFiles: receipt.artifacts
              .map((item) => item.path)
              .filter((p) => isPathInWriteScope(p, packet.writeScope)),
          });
        } else {
          runtime.artifacts =
            receipt.artifacts.length > 0
              ? receipt.artifacts.map((item) => ({ ...item }))
              : collectReceiptArtifacts({
                  workingDir: taskWorkingDir,
                  expectedOutputs: runtime.node.expectedOutputs,
                });
        }
        runtime.lastRejection = undefined;
        transitionTask(
          runtime,
          'DONE',
          blindQaEnabled
            ? 'Passed Gate 1 and Gate 2 Blind QA verification'
            : 'Passed Gate 1 deterministic verification (Blind QA disabled)',
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (!runtime.fsm.isTerminal()) {
          if (runtime.fsm.state === 'RUNNING') {
            await handleTaskFailure(runtime, {
              stage: 'worker',
              retryReason: 'worker_failed',
              summary: `Unhandled worker error: ${message}`,
              defects: [message],
              allowArbitration: true,
            });
          } else if (
            runtime.fsm.state === 'MERGING' &&
            error instanceof GitWorktreeError &&
            error.code === 'DIRTY_MAIN_REPO'
          ) {
            await handleTaskFailure(runtime, {
              stage: 'merge',
              retryReason: 'merge_conflict',
              summary: `Transient main repo state during merge: ${message}`,
              defects: [message],
              allowArbitration: false,
            });
          } else {
            transitionTask(runtime, 'CIRCUIT_BROKEN', `Unhandled orchestration error: ${message}`);
          }
        }
      } finally {
        if (worktreeHandle !== undefined && activeWorktreeManager !== undefined && !worktreeHandle.released) {
          try {
            await activeWorktreeManager.cleanupWorktree(worktreeHandle);
          } catch {
            // Cleanup is retried in outer run finally via cleanupAll().
          }
        }
        if (sandboxDir !== undefined && existsSync(sandboxDir)) {
          try {
            rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          } catch {
            // Best-effort sandbox cleanup; outer run finally sweeps remaining sandboxes.
          }
        }
        if (lease !== undefined && !lease.released) {
          lease.release();
        }
      }
    };

    persistSnapshot('RUNNING');
    this.emit({
      type: 'run_started',
      runId,
      goal: plan.goal,
      totalTasks: topology.orderedTasks.length,
      maxConcurrency,
      maxTotalUsd,
      resumed,
      timestamp: new Date().toISOString(),
    });

    const activePromises = new Map<string, Promise<void>>();

    try {
      while (true) {
        // 1. Check run-level circuit breaker / abort signal.
        if (ledger.isCircuitBroken() || runCircuitBroken || runAbortController.signal.aborted) {
          const reason =
            runCircuitBreakReason ??
            ledger.getCircuitBreakReason() ??
            (runAbortController.signal.aborted ? 'Run aborted by caller' : 'Run budget exceeded');
          tripRunCircuitBreaker(reason);

          for (const runtime of runtimes.values()) {
            if (!runtime.fsm.isTerminal() && !activePromises.has(runtime.node.id)) {
              transitionTask(runtime, 'CIRCUIT_BROKEN', reason);
            }
          }

          if (activePromises.size > 0) {
            await Promise.allSettled(activePromises.values());
            continue;
          }
          break;
        }

        // 2. Promote PENDING tasks whose dependencies completed, or fail tasks with failed/broken upstreams.
        for (const node of topology.orderedTasks) {
          const runtime = runtimes.get(node.id);
          if (runtime === undefined || runtime.fsm.state !== 'PENDING') {
            continue;
          }

          let failedDep: { readonly id: string; readonly state: TaskState } | undefined;
          let allDepsDone = true;

          for (const depId of node.dependsOn) {
            const depState = runtimes.get(depId)?.fsm.state;
            if (depState === 'FAILED' || depState === 'CIRCUIT_BROKEN') {
              failedDep = { id: depId, state: depState };
              allDepsDone = false;
              break;
            }
            if (depState !== 'DONE') {
              allDepsDone = false;
            }
          }

          if (failedDep !== undefined) {
            transitionTask(
              runtime,
              'FAILED',
              `Upstream dependency "${failedDep.id}" terminated with ${failedDep.state}`,
            );
          } else if (allDepsDone) {
            transitionTask(runtime, 'READY', 'All upstream dependencies are DONE');
          }
        }

        // 3. Move RETRY_SCHEDULED tasks back into READY for deterministic rescheduling.
        for (const node of topology.orderedTasks) {
          const runtime = runtimes.get(node.id);
          if (runtime === undefined || runtime.fsm.state !== 'RETRY_SCHEDULED') {
            continue;
          }
          transitionTask(
            runtime,
            'READY',
            'Re-entering READY with structured defect feedback and model routing escalation',
          );
        }

        // 4. Dispatch eligible READY / LOCK_WAITING tasks up to maxConcurrency.
        for (const node of topology.orderedTasks) {
          if (activePromises.size >= maxConcurrency) {
            break;
          }
          if (ledger.isCircuitBroken() || runCircuitBroken || runAbortController.signal.aborted) {
            break;
          }

          const runtime = runtimes.get(node.id);
          if (runtime === undefined) {
            continue;
          }
          const state = runtime.fsm.state;
          if (state !== 'READY' && state !== 'LOCK_WAITING') {
            continue;
          }

          const requestedIsolation: IsolationMode =
            node.isolation ?? runtime.skillPack.isolation ?? 'task-sandbox';
          let useWorktree = false;
          let activeWorktreeManager: GitWorktreeManager | undefined;
          let effectiveIsolation: IsolationMode = requestedIsolation;

          if (requestedIsolation === 'git-worktree') {
            activeWorktreeManager = await ensureWorktreeManager();
            if (activeWorktreeManager !== undefined) {
              useWorktree = true;
            } else {
              // Safe fallback when workspace is not a Git repository.
              effectiveIsolation = 'write-scope-lock';
            }
          }

          let lease: WriteScopeLockLease | undefined;
          if (!useWorktree) {
            const lockResult = lockManager.tryAcquireFair(node.id, node.writeScope);
            if (!lockResult.acquired) {
              if (runtime.fsm.state === 'READY') {
                transitionTask(
                  runtime,
                  'LOCK_WAITING',
                  `Write scope conflicts with active/earlier task(s): ${lockResult.holderTaskIds.join(', ')}`,
                );
              }
              continue;
            }
            if (state === 'LOCK_WAITING') {
              transitionTask(runtime, 'READY', 'Conflicting writeScope lock released');
            }
            lease = lockResult.lease;
          } else if (state === 'LOCK_WAITING') {
            lockManager.cancelFairWaiter(node.id);
            transitionTask(runtime, 'READY', 'Resuming worktree-isolated task');
          }

          const nextAttempt = runtime.attempt + 1;
          const engine: WorkerEngine =
            node.engine ?? runtime.skillPack.defaultEngine ?? this.config.defaults.engine;

          const routeDecision = this.router.routeWorker({
            taskId: node.id,
            attempt: nextAttempt,
            ...(node.tier !== undefined ? { requestedTier: node.tier } : {}),
            skillPackDefaultTier: runtime.skillPack.defaultTier,
            ...(runtime.tier !== undefined ? { previousTier: runtime.tier } : {}),
            ...(runtime.lastRetryReason !== undefined
              ? { retryReason: runtime.lastRetryReason }
              : {}),
            ...(runtime.forcedTier !== undefined ? { forceTier: runtime.forcedTier } : {}),
            budgetChecker: ledger,
          });

          const dispatchBudget = ledger.checkDispatch({
            taskId: node.id,
            attempt: nextAttempt,
            estimatedMinReserveUsd: routeDecision.estimatedMinReserveUsd,
            taskBudget: runtime.taskBudget,
          });

          if (!routeDecision.allowed || !dispatchBudget.allowed) {
            lease?.release();
            const reason = !routeDecision.allowed ? routeDecision.reason : dispatchBudget.reason;
            if (
              !routeDecision.allowed ||
              dispatchBudget.code === 'RUN_BUDGET_EXCEEDED' ||
              dispatchBudget.code === 'RUN_RESERVE_INSUFFICIENT'
            ) {
              tripRunCircuitBreaker(reason, node.id);
            }
            transitionTask(runtime, 'CIRCUIT_BROKEN', reason);
            continue;
          }

          // Tier-0 0-Token dispatch accounting.
          ledger.recordDeterministicOp('orchestrator-dispatch', node.id, nextAttempt);
          runtime.attempt = nextAttempt;
          runtime.tier = routeDecision.tier;
          runtime.forcedTier = undefined;
          transitionTask(
            runtime,
            'RUNNING',
            `Dispatched attempt ${nextAttempt} on ${routeDecision.tier} (${engine}, ${effectiveIsolation})`,
          );

          const taskPromise = executeTaskAttempt({
            runtime,
            attempt: nextAttempt,
            tier: routeDecision.tier,
            engine,
            isolation: effectiveIsolation,
            ...(lease !== undefined ? { lease } : {}),
            useWorktree,
            ...(activeWorktreeManager !== undefined ? { activeWorktreeManager } : {}),
          }).finally(() => {
            activePromises.delete(node.id);
          });

          activePromises.set(node.id, taskPromise);
        }

        // 5. Check completion or await the next active task completion event.
        if (activePromises.size > 0) {
          await Promise.race(activePromises.values());
          continue;
        }

        const remainingNonTerminal = Array.from(runtimes.values()).filter(
          (runtime) => !runtime.fsm.isTerminal(),
        );
        if (remainingNonTerminal.length === 0) {
          break;
        }

        // If any task is newly READY or RETRY_SCHEDULED or PENDING with resolved deps, loop once more.
        const hasImmediatelyProgressable = remainingNonTerminal.some((runtime) => {
          const st = runtime.fsm.state;
          if (st === 'READY' || st === 'RETRY_SCHEDULED' || st === 'LOCK_WAITING') {
            return true;
          }
          if (st === 'PENDING') {
            return runtime.node.dependsOn.every((depId) => {
              const depState = runtimes.get(depId)?.fsm.state;
              return depState === 'DONE' || depState === 'FAILED' || depState === 'CIRCUIT_BROKEN';
            });
          }
          return false;
        });

        if (hasImmediatelyProgressable && !runCircuitBroken && !ledger.isCircuitBroken()) {
          continue;
        }

        // Safety fallback: prevent infinite loop if an unrecoverable deadlock occurs.
        for (const stuck of remainingNonTerminal) {
          transitionTask(
            stuck,
            'CIRCUIT_BROKEN',
            `Scheduler detected unprogressable state (${stuck.fsm.state})`,
          );
        }
        break;
      }
    } finally {
      if (activePromises.size > 0) {
        await Promise.allSettled(activePromises.values());
      }
      try {
        await mcpPool.closeAll();
      } catch {
        // Best-effort final Run-level MCP connection pool teardown.
      }
      lockManager.clear();
      if (worktreeManager !== undefined) {
        try {
          await worktreeManager.cleanupAll();
        } catch {
          // Best-effort final worktree sweep on shutdown.
        }
      }
      if (existsSync(blackboard.sandboxesDir)) {
        try {
          rmSync(blackboard.sandboxesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // Best-effort final sandbox directory cleanup.
        }
      }
      if (options.abortSignal !== undefined) {
        options.abortSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    const finalStatus = detectRunStatus(runtimes, ledger, runAbortController.signal.aborted);
    const finalSnapshot = persistSnapshot(finalStatus);
    const budgetSnapshot = ledger.getSnapshot();
    const durationMs = Math.max(0, Date.now() - startedAt);

    this.emit({
      type: 'run_completed',
      runId,
      status: finalStatus,
      durationMs,
      spentUsd: budgetSnapshot.spentUsd,
      totalTokens: budgetSnapshot.totalTokens,
      orchestratorLlmTokens: budgetSnapshot.orchestratorLlmTokens,
      timestamp: new Date().toISOString(),
    });

    const transitions: Record<string, readonly TaskTransitionRecord[]> = {};
    for (const [taskId, runtime] of runtimes.entries()) {
      transitions[taskId] = runtime.fsm.getHistory();
    }

    return {
      runId,
      goal: plan.goal,
      status: finalStatus,
      plan,
      topology,
      tasks: finalSnapshot.tasks,
      transitions,
      budget: budgetSnapshot,
      statePath: existsSync(blackboard.statePath)
        ? blackboard.toRelativePath(blackboard.statePath)
        : blackboard.statePath,
      durationMs,
      ...(runCircuitBreakReason !== undefined ? { circuitBreakReason: runCircuitBreakReason } : {}),
    };
  }

  private emit(event: OrchestratorEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
