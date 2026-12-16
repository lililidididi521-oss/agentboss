import { z } from 'zod';
import { formatRejectionSummary } from '../blackboard/slicer.js';
import { ModelProfileSchema, type ModelProfile } from '../config/config.js';
import type { BudgetLedger } from '../ledger/budget-ledger.js';
import {
  JsonObjectSchema,
  LlmClientError,
  parseJsonFromLlmText,
  type LlmChatResponse,
  type LlmClient,
  type LlmMessage,
  type LlmUsage,
} from '../llm/client.js';
import {
  ModelRouter,
  estimateProfileMinReserveUsd,
} from '../router/model-router.js';
import {
  DagPlanSchema,
  IsolationModeSchema,
  WorkerEngineSchema,
  WorkerTierSchema,
  type DagPlan,
  type DagTaskNode,
  type WorkerTier,
} from '../types/protocol.js';

export const MAX_ARBITRATIONS_PER_TASK = 1;
export const DEFAULT_PLANNER_MAX_TASKS = 12;
export const MAX_ALLOWED_DAG_TASKS = 32;
export const DEFAULT_PLANNER_TIMEOUT_MS = 90_000;
export const DEFAULT_ARBITRATOR_TIMEOUT_MS = 60_000;
export const DEFAULT_PLANNER_TEMPERATURE = 0;
export const DEFAULT_ARBITRATOR_TEMPERATURE = 0;

export const PLANNER_ERROR_CODES = [
  'INVALID_INPUT',
  'INVALID_DAG_PLAN',
  'DAG_CYCLE_DETECTED',
  'MISSING_DEPENDENCY',
  'DUPLICATE_TASK_ID',
  'UNKNOWN_SKILL_PACK',
  'BUDGET_EXCEEDED',
  'MODEL_PROFILE_MISSING',
  'ARBITRATION_LIMIT_EXCEEDED',
  'INVALID_ARBITRATION_DECISION',
  'LLM_ERROR',
  'ABORTED',
] as const;

export const PlannerErrorCodeSchema = z.enum(PLANNER_ERROR_CODES);
export type PlannerErrorCode = z.infer<typeof PlannerErrorCodeSchema>;

export interface PlannerErrorOptions {
  readonly code: PlannerErrorCode;
  readonly taskId?: string;
  readonly cycleNodes?: readonly string[];
  readonly cause?: unknown;
}

export class PlannerError extends Error {
  public readonly code: PlannerErrorCode;
  public readonly taskId?: string;
  public readonly cycleNodes?: readonly string[];

  public constructor(message: string, options: PlannerErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PlannerError';
    this.code = options.code;
    if (options.taskId !== undefined) {
      this.taskId = options.taskId;
    }
    if (options.cycleNodes !== undefined) {
      this.cycleNodes = [...options.cycleNodes];
    }
  }
}

export const PlannerSkillPackHintSchema = z.strictObject({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(360),
  defaultTier: WorkerTierSchema.optional(),
  defaultEngine: WorkerEngineSchema.optional(),
  isolation: IsolationModeSchema.optional(),
});

export type PlannerSkillPackHint = z.infer<typeof PlannerSkillPackHintSchema>;
export type PlannerSkillPackHintInput = z.input<typeof PlannerSkillPackHintSchema>;

export const PlanGoalInputSchema = z.strictObject({
  goal: z.string().trim().min(1).max(500),
  runId: z.string().trim().min(1).max(64).optional(),
  projectSummary: z.string().trim().min(1).max(1_000).optional(),
  constraints: z.array(z.string().trim().min(1).max(160)).max(10).readonly().default([]),
  availableSkillPacks: z.array(PlannerSkillPackHintSchema).max(32).readonly().default([]),
  maxTasks: z
    .number()
    .int()
    .min(1)
    .max(MAX_ALLOWED_DAG_TASKS)
    .default(DEFAULT_PLANNER_MAX_TASKS),
  maxTotalUsd: z.number().finite().gt(0).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
  defaultSkillPack: z.string().trim().min(1).max(64).optional(),
});

export type PlanGoalInput = z.input<typeof PlanGoalInputSchema>;
export type ValidatedPlanGoalInput = z.infer<typeof PlanGoalInputSchema>;

export const ARBITRATION_ACTIONS = [
  'ESCALATE_RETRY',
  'GUIDED_RETRY',
  'ABORT_CIRCUIT_BREAK',
] as const;

export const ArbitrationActionSchema = z.enum(ARBITRATION_ACTIONS);
export type ArbitrationAction = z.infer<typeof ArbitrationActionSchema>;

export const FAILURE_STAGES = [
  'worker',
  'gate1',
  'gate2',
  'merge',
  'watchdog',
  'loop_breaker',
] as const;

export const FailureStageSchema = z.enum(FAILURE_STAGES);
export type FailureStage = z.infer<typeof FailureStageSchema>;

export const FailureHistoryEntrySchema = z.strictObject({
  attempt: z.number().int().min(1).max(10),
  tier: WorkerTierSchema,
  stage: FailureStageSchema,
  summary: z.string().trim().min(1).max(300),
  defects: z.array(z.string().trim().min(1).max(200)).max(8).readonly().default([]),
});

export type FailureHistoryEntry = z.infer<typeof FailureHistoryEntrySchema>;
export type FailureHistoryEntryInput = z.input<typeof FailureHistoryEntrySchema>;

export const ArbitrationInputSchema = z.strictObject({
  runId: z.string().trim().min(1).max(64),
  taskId: z.string().trim().min(1).max(64),
  goal: z.string().trim().min(1).max(360),
  skillPack: z.string().trim().min(1).max(64),
  currentTier: WorkerTierSchema,
  attemptsCompleted: z.number().int().min(1).max(10),
  maxRetries: z.number().int().min(0).max(5),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(120)).max(6).readonly().default([]),
  writeScope: z.array(z.string().trim().min(1)).min(1).readonly(),
  failureHistory: z.array(FailureHistoryEntrySchema).min(1).max(10).readonly(),
  remainingRunUsd: z.number().finite().min(0).optional(),
});

export type ArbitrationInput = z.infer<typeof ArbitrationInputSchema>;
export type ArbitrationInputData = z.input<typeof ArbitrationInputSchema>;

export const ArbitrationDecisionSchema = z
  .strictObject({
    action: ArbitrationActionSchema,
    targetTier: WorkerTierSchema.optional(),
    guidance: z.string().trim().min(1).max(300).optional(),
    reason: z.string().trim().min(1).max(320),
    confidence: z.number().int().min(0).max(100).optional(),
  })
  .superRefine((decision, ctx) => {
    if (decision.action === 'ESCALATE_RETRY') {
      if (decision.targetTier !== undefined && decision.targetTier !== 'tier-2') {
        ctx.addIssue({
          code: 'custom',
          path: ['targetTier'],
          message: 'ESCALATE_RETRY must target tier-2',
        });
      }
      if (decision.guidance === undefined || decision.guidance.trim().length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['guidance'],
          message: 'ESCALATE_RETRY must include actionable guidance for the final retry',
        });
      }
    }

    if (decision.action === 'GUIDED_RETRY') {
      if (decision.guidance === undefined || decision.guidance.trim().length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['guidance'],
          message: 'GUIDED_RETRY must include concrete corrective guidance',
        });
      }
    }
  });

export type ArbitrationDecision = z.infer<typeof ArbitrationDecisionSchema>;

export function parseArbitrationDecision(input: unknown): ArbitrationDecision {
  return ArbitrationDecisionSchema.parse(input);
}

export interface TopologicalSortResult {
  readonly orderedTaskIds: readonly string[];
  readonly orderedTasks: readonly DagTaskNode[];
  readonly waves: readonly (readonly string[])[];
  readonly dependencyMap: Readonly<Record<string, readonly string[]>>;
  readonly dependentMap: Readonly<Record<string, readonly string[]>>;
}

export interface ValidateDagPlanOptions {
  readonly allowedSkillPacks?: readonly string[];
  readonly maxTasks?: number;
}

export interface ValidatedDagPlan {
  readonly plan: DagPlan;
  readonly topology: TopologicalSortResult;
}

export interface BuiltLlmPrompt {
  readonly messages: readonly LlmMessage[];
  readonly system: string;
  readonly user: string;
}

export interface TaskPlannerOptions {
  readonly llmClient: LlmClient;
  readonly router?: ModelRouter;
  readonly defaultModelProfile?: ModelProfile;
  readonly timeoutMs?: number;
  readonly temperature?: number;
}

export interface PlanGoalOptions {
  readonly input: PlanGoalInput;
  readonly llmClient: LlmClient;
  readonly router?: ModelRouter;
  readonly modelProfile?: ModelProfile;
  readonly ledger?: BudgetLedger;
  readonly allowedSkillPacks?: readonly string[];
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly abortSignal?: AbortSignal;
}

export type TaskPlannerRunOptions = Omit<PlanGoalOptions, 'llmClient' | 'router'> & {
  readonly llmClient?: LlmClient;
  readonly router?: ModelRouter;
};

export interface PlanGoalExecutionResult {
  readonly plan: DagPlan;
  readonly topology: TopologicalSortResult;
  readonly modelUsed: string;
  readonly tier?: WorkerTier;
  readonly usage: LlmUsage;
  readonly durationMs: number;
  readonly rawJson: string;
}

export interface ArbitratedTaskRef {
  readonly runId: string;
  readonly taskId: string;
}

export interface ExceptionArbitratorOptions {
  readonly llmClient: LlmClient;
  readonly router?: ModelRouter;
  readonly defaultModelProfile?: ModelProfile;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly initialArbitratedTasks?: readonly ArbitratedTaskRef[];
}

export interface ArbitrateTaskFailureOptions {
  readonly input: ArbitrationInputData;
  readonly llmClient: LlmClient;
  readonly router?: ModelRouter;
  readonly modelProfile?: ModelProfile;
  readonly ledger?: BudgetLedger;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly abortSignal?: AbortSignal;
}

export type ExceptionArbitratorRunOptions = Omit<
  ArbitrateTaskFailureOptions,
  'llmClient' | 'router'
> & {
  readonly llmClient?: LlmClient;
  readonly router?: ModelRouter;
};

export interface ArbitrationExecutionResult {
  readonly runId: string;
  readonly taskId: string;
  readonly decision: ArbitrationDecision;
  readonly nextState: 'RETRY_SCHEDULED' | 'CIRCUIT_BROKEN';
  readonly allowFinalRetry: boolean;
  readonly recommendedTier?: WorkerTier;
  readonly formattedGuidance?: string;
  readonly modelUsed: string;
  readonly tier?: WorkerTier;
  readonly usage: LlmUsage;
  readonly durationMs: number;
}

function makeArbitrationKey(runId: string, taskId: string): string {
  return `${runId}::${taskId}`;
}

function extractCycleFromRemaining(
  remainingIds: readonly string[],
  dependencyMap: ReadonlyMap<string, readonly string[]>,
): string[] {
  const remainingSet = new Set(remainingIds);
  // 0 = unvisited, 1 = visiting (on active stack), 2 = fully explored
  const state = new Map<string, number>();
  const stack: string[] = [];
  const stackIndex = new Map<string, number>();

  const dfs = (nodeId: string): string[] | undefined => {
    state.set(nodeId, 1);
    stackIndex.set(nodeId, stack.length);
    stack.push(nodeId);

    const deps = dependencyMap.get(nodeId) ?? [];
    for (const depId of deps) {
      if (!remainingSet.has(depId)) {
        continue;
      }
      const depState = state.get(depId) ?? 0;
      if (depState === 1) {
        const cycleStart = stackIndex.get(depId) ?? 0;
        return stack.slice(cycleStart);
      }
      if (depState === 0) {
        const found = dfs(depId);
        if (found !== undefined) {
          return found;
        }
      }
    }

    stack.pop();
    stackIndex.delete(nodeId);
    state.set(nodeId, 2);
    return undefined;
  };

  for (const id of remainingIds) {
    if ((state.get(id) ?? 0) === 0) {
      const cycle = dfs(id);
      if (cycle !== undefined && cycle.length > 0) {
        return cycle;
      }
    }
  }

  return [...remainingIds];
}

/**
 * Deterministic Tier-0 Kahn topological sort for DAG tasks.
 * Rejects duplicate IDs, self-loops, missing dependencies, and multi-node cycles,
 * and returns deterministic execution waves preserving declaration order.
 */
export function kahnTopologicalSort(tasks: readonly DagTaskNode[]): TopologicalSortResult {
  if (tasks.length === 0) {
    throw new PlannerError('DAG must contain at least one task node', {
      code: 'INVALID_DAG_PLAN',
    });
  }

  const indexById = new Map<string, number>();
  const nodeById = new Map<string, DagTaskNode>();
  const inDegree = new Map<string, number>();
  const dependencyMap = new Map<string, string[]>();
  const dependentMap = new Map<string, string[]>();

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (task === undefined) {
      continue;
    }
    if (nodeById.has(task.id)) {
      throw new PlannerError(`Duplicate task ID "${task.id}" detected in DAG`, {
        code: 'DUPLICATE_TASK_ID',
        taskId: task.id,
      });
    }
    indexById.set(task.id, i);
    nodeById.set(task.id, task);
    inDegree.set(task.id, 0);
    dependencyMap.set(task.id, []);
    dependentMap.set(task.id, []);
  }

  for (const task of tasks) {
    const seenDeps = new Set<string>();
    const taskDeps = dependencyMap.get(task.id);
    if (taskDeps === undefined) {
      continue;
    }

    for (const depId of task.dependsOn) {
      if (depId === task.id) {
        throw new PlannerError(
          `DAG cycle detected: task "${task.id}" cannot depend on itself`,
          {
            code: 'DAG_CYCLE_DETECTED',
            taskId: task.id,
            cycleNodes: [task.id],
          },
        );
      }
      if (!nodeById.has(depId)) {
        throw new PlannerError(
          `Task "${task.id}" depends on unknown task "${depId}"`,
          {
            code: 'MISSING_DEPENDENCY',
            taskId: task.id,
          },
        );
      }
      if (seenDeps.has(depId)) {
        continue;
      }
      seenDeps.add(depId);
      taskDeps.push(depId);

      const depDependents = dependentMap.get(depId);
      if (depDependents !== undefined) {
        depDependents.push(task.id);
      }
      inDegree.set(task.id, (inDegree.get(task.id) ?? 0) + 1);
    }
  }

  let currentWave: string[] = [];
  for (const task of tasks) {
    if ((inDegree.get(task.id) ?? 0) === 0) {
      currentWave.push(task.id);
    }
  }

  const orderedTaskIds: string[] = [];
  const waves: string[][] = [];

  while (currentWave.length > 0) {
    waves.push(currentWave);
    const nextWave: string[] = [];

    for (const taskId of currentWave) {
      orderedTaskIds.push(taskId);
      const dependents = dependentMap.get(taskId) ?? [];
      for (const dependentId of dependents) {
        const nextDegree = (inDegree.get(dependentId) ?? 0) - 1;
        inDegree.set(dependentId, nextDegree);
        if (nextDegree === 0) {
          nextWave.push(dependentId);
        }
      }
    }

    nextWave.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    currentWave = nextWave;
  }

  if (orderedTaskIds.length !== tasks.length) {
    const remainingIds = tasks
      .map((task) => task.id)
      .filter((id) => (inDegree.get(id) ?? 0) > 0);
    const cycleNodes = extractCycleFromRemaining(remainingIds, dependencyMap);
    const firstCycleNode = cycleNodes[0];
    const cycleChain =
      firstCycleNode !== undefined
        ? [...cycleNodes, firstCycleNode].join(' -> ')
        : remainingIds.join(', ');

    throw new PlannerError(`DAG cycle detected involving tasks: ${cycleChain}`, {
      code: 'DAG_CYCLE_DETECTED',
      ...(firstCycleNode !== undefined ? { taskId: firstCycleNode } : {}),
      cycleNodes,
    });
  }

  const orderedTasks: DagTaskNode[] = [];
  for (const id of orderedTaskIds) {
    const node = nodeById.get(id);
    if (node !== undefined) {
      orderedTasks.push(node);
    }
  }

  const dependencyRecord: Record<string, readonly string[]> = {};
  const dependentRecord: Record<string, readonly string[]> = {};
  for (const task of tasks) {
    dependencyRecord[task.id] = [...(dependencyMap.get(task.id) ?? [])];
    dependentRecord[task.id] = [...(dependentMap.get(task.id) ?? [])];
  }

  return {
    orderedTaskIds,
    orderedTasks,
    waves,
    dependencyMap: dependencyRecord,
    dependentMap: dependentRecord,
  };
}

function classifyDagSchemaFailure(error: z.ZodError): PlannerError {
  const hasNonCustomIssue = error.issues.some((issue) => issue.code !== 'custom');
  if (!hasNonCustomIssue) {
    for (const issue of error.issues) {
      const duplicateMatch = /^Duplicate task ID "([^"]+)"/u.exec(issue.message);
      if (duplicateMatch !== null && duplicateMatch[1] !== undefined) {
        return new PlannerError(issue.message, {
          code: 'DUPLICATE_TASK_ID',
          taskId: duplicateMatch[1],
          cause: error,
        });
      }

      const missingDepMatch = /^Task "([^"]+)" references unknown dependency "([^"]+)"/u.exec(
        issue.message,
      );
      if (missingDepMatch !== null && missingDepMatch[1] !== undefined) {
        return new PlannerError(issue.message, {
          code: 'MISSING_DEPENDENCY',
          taskId: missingDepMatch[1],
          cause: error,
        });
      }

      const selfLoopMatch = /^Task "([^"]+)" cannot depend on itself/u.exec(issue.message);
      if (selfLoopMatch !== null && selfLoopMatch[1] !== undefined) {
        return new PlannerError(`DAG cycle detected: ${issue.message}`, {
          code: 'DAG_CYCLE_DETECTED',
          taskId: selfLoopMatch[1],
          cycleNodes: [selfLoopMatch[1]],
          cause: error,
        });
      }
    }
  }

  const summary = error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');

  return new PlannerError(`Invalid DagPlan: ${summary}`, {
    code: 'INVALID_DAG_PLAN',
    cause: error,
  });
}

/**
 * Validates a raw DagPlan against DagPlanSchema, checks optional skillPack and maxTasks
 * constraints, and executes Tier-0 Kahn topological sort to guarantee acyclicity.
 */
export function validateDagPlan(
  rawPlan: unknown,
  options: ValidateDagPlanOptions = {},
): ValidatedDagPlan {
  const parsed = DagPlanSchema.safeParse(rawPlan);
  if (!parsed.success) {
    throw classifyDagSchemaFailure(parsed.error);
  }

  const plan = parsed.data;
  const maxTasks = options.maxTasks ?? MAX_ALLOWED_DAG_TASKS;
  if (plan.tasks.length > maxTasks) {
    throw new PlannerError(
      `DagPlan contains ${plan.tasks.length} tasks, exceeding maxTasks limit of ${maxTasks}`,
      {
        code: 'INVALID_DAG_PLAN',
      },
    );
  }

  if (options.allowedSkillPacks !== undefined && options.allowedSkillPacks.length > 0) {
    const allowedSet = new Set(options.allowedSkillPacks);
    for (const task of plan.tasks) {
      if (!allowedSet.has(task.skillPack)) {
        throw new PlannerError(
          `Task "${task.id}" references unknown skillPack "${task.skillPack}" (allowed: ${options.allowedSkillPacks.join(', ')})`,
          {
            code: 'UNKNOWN_SKILL_PACK',
            taskId: task.id,
          },
        );
      }
    }
  }

  const topology = kahnTopologicalSort(plan.tasks);
  return {
    plan,
    topology,
  };
}

/**
 * Pure Tier-0 prompt builder for one-shot Tier-2 goal decomposition.
 */
export function buildPlannerPrompt(input: PlanGoalInput): BuiltLlmPrompt {
  const validated = PlanGoalInputSchema.parse(input);

  const system = [
    'You are the one-shot Tier-2 Task Planner for AgentBoss.',
    'Decompose the user goal into a minimal, strictly acyclic DAG of independent, verifiable tasks.',
    'Rules:',
    '1. Return ONLY a strict JSON object matching DagPlanSchema (no markdown commentary outside JSON).',
    '2. Every task id must be unique and match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.',
    '3. dependsOn MUST form a valid DAG with zero cycles, zero self-dependencies, and zero unknown task IDs.',
    '4. Default routine tasks to tier "tier-1"; reserve "tier-2" strictly for complex core tasks.',
    '5. Assign disjoint writeScope patterns for tasks that can run in parallel.',
    '6. Every task must declare concrete expectedOutputs (1..8) and objective acceptanceCriteria (1..6, <= 120 chars each).',
    '7. Keep each task goal concise (<= 360 chars) so downstream TaskPackets stay under 500 tokens.',
  ].join('\n');

  const lines: string[] = [
    '# Goal Decomposition Request',
    `- Goal: ${validated.goal}`,
    `- Max Tasks: ${validated.maxTasks}`,
  ];

  if (validated.runId !== undefined) {
    lines.push(`- Run ID: ${validated.runId}`);
  }
  if (validated.maxTotalUsd !== undefined) {
    lines.push(`- Max Total USD: $${validated.maxTotalUsd}`);
  }
  if (validated.maxConcurrency !== undefined) {
    lines.push(`- Max Concurrency: ${validated.maxConcurrency}`);
  }
  if (validated.defaultSkillPack !== undefined) {
    lines.push(`- Default Skill Pack: ${validated.defaultSkillPack}`);
  }
  if (validated.projectSummary !== undefined) {
    lines.push('', '## Project Summary', validated.projectSummary);
  }
  if (validated.constraints.length > 0) {
    lines.push('', '## Constraints');
    for (const constraint of validated.constraints) {
      lines.push(`- ${constraint}`);
    }
  }

  if (validated.availableSkillPacks.length > 0) {
    lines.push('', '## Available Skill Packs');
    for (const pack of validated.availableSkillPacks) {
      const metaParts = [
        pack.defaultTier !== undefined ? `tier=${pack.defaultTier}` : undefined,
        pack.isolation !== undefined ? `isolation=${pack.isolation}` : undefined,
        pack.defaultEngine !== undefined ? `engine=${pack.defaultEngine}` : undefined,
      ].filter((part): part is string => part !== undefined);
      const suffix = metaParts.length > 0 ? ` [${metaParts.join(', ')}]` : '';
      lines.push(`- ${pack.id} (${pack.name})${suffix}: ${pack.description}`);
    }
  }

  lines.push(
    '',
    '## Required JSON Output Schema (STRICT — no extra unknown keys)',
    '- `inputs` MUST be an array of objects `{"path":"rel/path","summary":"<=80 char summary","readOnly":true}` (NEVER plain strings!) or `[]`.',
    '- `expectedOutputs` MUST be 1..8 objects `{"path":"rel/path","format":"code"|"markdown"|"json"|"csv"|"text"|"any","description":"optional <=100 chars"}`.',
    '- `acceptanceCriteria` MUST be 1..6 strings (each <=120 chars). `goal` MUST be <=360 chars.',
    '- Include deterministic Gate 1 `scriptChecks` whenever possible (supports `file_exists`, `min_bytes`, `json_valid`, `csv_schema`, `regex_match`, `command`, `urls_alive` with literal `path` or dynamic `target` like `"@expectedOutputs"` / `"@format:code"` / `"@format:csv"`).',
    '{"planId":"optional-id","goal":"overall goal","summary":"optional concise summary","tasks":[{"id":"task-1","title":"Short title","goal":"<=360 chars","skillPack":"pack-id","dependsOn":[],"tier":"tier-1","inputs":[{"path":"in/file.txt","summary":"<=80 char summary","readOnly":true}],"expectedOutputs":[{"path":"out/file.md","format":"markdown"}],"writeScope":["out/file.md"],"acceptanceCriteria":["verifiable criterion <=120 chars"],"scriptChecks":[{"type":"min_bytes","target":"@format:markdown","minBytes":120}]}]}',
  );

  const user = lines.join('\n');
  const messages: readonly LlmMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  return { messages, system, user };
}

/**
 * Pure Tier-0 prompt builder for Tier-2 Exception Arbitration.
 * Accepts ONLY structured failure summaries and defects (never raw stdout/stderr logs or chat histories).
 */
export function buildArbitratorPrompt(input: ArbitrationInputData): BuiltLlmPrompt {
  const validated = ArbitrationInputSchema.parse(input);

  const system = [
    'You are the Tier-2 Exception Arbitrator for AgentBoss.',
    'A task has exhausted its automatic retry budget. You may be invoked AT MOST ONCE for this task.',
    'Evaluate the structured failure history and issue exactly ONE final ruling:',
    '- "ESCALATE_RETRY": Approve ONE final retry escalated to tier-2 with concise actionable guidance (<= 300 chars).',
    '- "GUIDED_RETRY": Approve ONE final retry with concise corrective guidance (<= 300 chars) without forcing tier escalation.',
    '- "ABORT_CIRCUIT_BREAK": Stop immediately and circuit-break the task if retrying is futile or unsafe.',
    'Return ONLY a strict JSON object matching:',
    '{"action":"ESCALATE_RETRY"|"GUIDED_RETRY"|"ABORT_CIRCUIT_BREAK","targetTier":"tier-1"|"tier-2 (optional)","guidance":"required for retry actions, <=300 chars","reason":"objective rationale <=320 chars","confidence":0-100}',
  ].join('\n');

  const lines: string[] = [
    '# Exception Arbitration Request',
    `- Run ID: ${validated.runId}`,
    `- Task ID: ${validated.taskId}`,
    `- Skill Pack: ${validated.skillPack}`,
    `- Current Tier: ${validated.currentTier}`,
    `- Attempts Completed: ${validated.attemptsCompleted} (maxRetries=${validated.maxRetries})`,
    `- Goal: ${validated.goal}`,
    `- Write Scope: ${validated.writeScope.join(', ')}`,
  ];

  if (validated.remainingRunUsd !== undefined) {
    lines.push(`- Remaining Run Budget USD: $${validated.remainingRunUsd}`);
  }

  lines.push('', '## Acceptance Criteria');
  if (validated.acceptanceCriteria.length === 0) {
    lines.push('- (None specified)');
  } else {
    for (const criterion of validated.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }

  lines.push('', '## Structured Failure History');
  for (const entry of validated.failureHistory) {
    lines.push(
      `- Attempt ${entry.attempt} [${entry.tier} / ${entry.stage}]: ${entry.summary}`,
    );
    for (const defect of entry.defects) {
      lines.push(`  * Defect: ${defect}`);
    }
  }

  const user = lines.join('\n');
  const messages: readonly LlmMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  return { messages, system, user };
}

function resolveControlPlaneModel(options: {
  readonly role: 'planner' | 'arbitrator';
  readonly explicitProfile?: ModelProfile;
  readonly defaultProfile?: ModelProfile;
  readonly router?: ModelRouter;
  readonly ledger?: BudgetLedger;
  readonly taskId?: string;
}): { readonly profile: ModelProfile; readonly tier?: WorkerTier } {
  const directProfile = options.explicitProfile ?? options.defaultProfile;
  if (directProfile !== undefined) {
    const validProfile = ModelProfileSchema.parse(directProfile);
    if (options.ledger !== undefined) {
      const reserve = estimateProfileMinReserveUsd(validProfile);
      if (!options.ledger.canAfford(reserve)) {
        throw new PlannerError(
          `Insufficient remaining run budget for ${options.role} reserve ($${reserve})`,
          {
            code: 'BUDGET_EXCEEDED',
            ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
          },
        );
      }
    }
    return { profile: validProfile };
  }

  if (options.router !== undefined) {
    const decision =
      options.role === 'planner'
        ? options.router.routePlanner(
            options.ledger !== undefined ? { budgetChecker: options.ledger } : {},
          )
        : options.router.routeArbitrator(
            options.ledger !== undefined ? { budgetChecker: options.ledger } : {},
          );

    if (!decision.allowed) {
      throw new PlannerError(decision.reason, {
        code: 'BUDGET_EXCEEDED',
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      });
    }
    return {
      profile: decision.modelProfile,
      tier: decision.tier,
    };
  }

  throw new PlannerError(
    `${options.role === 'planner' ? 'Planner' : 'Arbitrator'} requires either a ModelRouter or an explicit ModelProfile`,
    {
      code: 'MODEL_PROFILE_MISSING',
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    },
  );
}

function mapLlmFailureToPlannerError(
  error: unknown,
  roleLabel: string,
  taskId?: string,
): PlannerError {
  if (error instanceof LlmClientError) {
    if (error.code === 'ABORTED') {
      return new PlannerError(`${roleLabel} aborted: ${error.message}`, {
        code: 'ABORTED',
        ...(taskId !== undefined ? { taskId } : {}),
        cause: error,
      });
    }
    return new PlannerError(`${roleLabel} LLM call failed: ${error.message}`, {
      code: 'LLM_ERROR',
      ...(taskId !== undefined ? { taskId } : {}),
      cause: error,
    });
  }
  return new PlannerError(
    `${roleLabel} execution failed: ${error instanceof Error ? error.message : String(error)}`,
    {
      code: 'LLM_ERROR',
      ...(taskId !== undefined ? { taskId } : {}),
      cause: error,
    },
  );
}

export class TaskPlanner {
  private readonly llmClient: LlmClient;
  private readonly router?: ModelRouter;
  private readonly defaultModelProfile?: ModelProfile;
  private readonly timeoutMs: number;
  private readonly temperature: number;

  public constructor(options: TaskPlannerOptions) {
    this.llmClient = options.llmClient;
    if (options.router !== undefined) {
      this.router = options.router;
    }
    if (options.defaultModelProfile !== undefined) {
      this.defaultModelProfile = ModelProfileSchema.parse(options.defaultModelProfile);
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PLANNER_TIMEOUT_MS;
    this.temperature = options.temperature ?? DEFAULT_PLANNER_TEMPERATURE;
  }

  public async plan(options: TaskPlannerRunOptions): Promise<PlanGoalExecutionResult> {
    const startedAt = Date.now();
    let validatedInput: ValidatedPlanGoalInput;
    try {
      validatedInput = PlanGoalInputSchema.parse(options.input);
    } catch (error: unknown) {
      throw new PlannerError(
        `Invalid Planner input: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'INVALID_INPUT', cause: error },
      );
    }

    if (options.abortSignal?.aborted === true) {
      throw new PlannerError('Planner aborted before execution', { code: 'ABORTED' });
    }

    const llmClient = options.llmClient ?? this.llmClient;
    const router = options.router ?? this.router;

    const resolvedModel = resolveControlPlaneModel({
      role: 'planner',
      ...(options.modelProfile !== undefined ? { explicitProfile: options.modelProfile } : {}),
      ...(this.defaultModelProfile !== undefined
        ? { defaultProfile: this.defaultModelProfile }
        : {}),
      ...(router !== undefined ? { router } : {}),
      ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
    });

    const prompt = buildPlannerPrompt(validatedInput);

    let llmResponse: LlmChatResponse;
    try {
      // Planner runs strictly without workspace tools.
      llmResponse = await llmClient.chat({
        profile: resolvedModel.profile,
        messages: prompt.messages,
        jsonMode: true,
        temperature: options.temperature ?? this.temperature,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
      });
    } catch (error: unknown) {
      throw mapLlmFailureToPlannerError(error, 'Planner');
    }

    // Always record actual LLM spend before validating the payload so failed parses are billed honestly.
    if (options.ledger !== undefined) {
      options.ledger.recordUsage({
        category: 'planner',
        modelUsed: llmResponse.model,
        ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
        operation: 'planner-decompose',
        inputTokens: llmResponse.usage.inputTokens,
        outputTokens: llmResponse.usage.outputTokens,
        costUsd: llmResponse.usage.costUsd,
        durationMs: llmResponse.durationMs,
        toolCalls: 0,
      });
    }

    let extractedJson: { readonly data: Record<string, unknown>; readonly rawJson: string };
    try {
      extractedJson = parseJsonFromLlmText(llmResponse.content, JsonObjectSchema);
    } catch (error: unknown) {
      throw new PlannerError(
        `Planner returned non-JSON or malformed payload: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: 'INVALID_DAG_PLAN',
          cause: error,
        },
      );
    }

    const allowedSkillPacks =
      options.allowedSkillPacks !== undefined
        ? options.allowedSkillPacks
        : validatedInput.availableSkillPacks.length > 0
          ? validatedInput.availableSkillPacks.map((pack) => pack.id)
          : undefined;

    const validatedPlan = validateDagPlan(extractedJson.data, {
      ...(allowedSkillPacks !== undefined ? { allowedSkillPacks } : {}),
      maxTasks: validatedInput.maxTasks,
    });

    return {
      plan: validatedPlan.plan,
      topology: validatedPlan.topology,
      modelUsed: llmResponse.model,
      ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
      usage: llmResponse.usage,
      durationMs: Math.max(0, Date.now() - startedAt),
      rawJson: extractedJson.rawJson,
    };
  }
}

export async function planGoal(options: PlanGoalOptions): Promise<PlanGoalExecutionResult> {
  const planner = new TaskPlanner({
    llmClient: options.llmClient,
    ...(options.router !== undefined ? { router: options.router } : {}),
    ...(options.modelProfile !== undefined ? { defaultModelProfile: options.modelProfile } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  });
  return planner.plan(options);
}

export class ExceptionArbitrator {
  private readonly llmClient: LlmClient;
  private readonly router?: ModelRouter;
  private readonly defaultModelProfile?: ModelProfile;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly claimedTasks = new Set<string>();

  public constructor(options: ExceptionArbitratorOptions) {
    this.llmClient = options.llmClient;
    if (options.router !== undefined) {
      this.router = options.router;
    }
    if (options.defaultModelProfile !== undefined) {
      this.defaultModelProfile = ModelProfileSchema.parse(options.defaultModelProfile);
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ARBITRATOR_TIMEOUT_MS;
    this.temperature = options.temperature ?? DEFAULT_ARBITRATOR_TEMPERATURE;

    if (options.initialArbitratedTasks !== undefined) {
      for (const ref of options.initialArbitratedTasks) {
        this.claimedTasks.add(makeArbitrationKey(ref.runId, ref.taskId));
      }
    }
  }

  public hasArbitrated(runId: string, taskId: string): boolean {
    return this.claimedTasks.has(makeArbitrationKey(runId, taskId));
  }

  public getArbitrationCount(runId: string, taskId: string): number {
    return this.hasArbitrated(runId, taskId) ? MAX_ARBITRATIONS_PER_TASK : 0;
  }

  public getArbitratedTaskKeys(): string[] {
    return Array.from(this.claimedTasks.values());
  }

  public async arbitrate(
    options: ExceptionArbitratorRunOptions,
  ): Promise<ArbitrationExecutionResult> {
    const startedAt = Date.now();
    let validatedInput: ArbitrationInput;
    try {
      validatedInput = ArbitrationInputSchema.parse(options.input);
    } catch (error: unknown) {
      throw new PlannerError(
        `Invalid Arbitrator input: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'INVALID_INPUT', cause: error },
      );
    }

    const key = makeArbitrationKey(validatedInput.runId, validatedInput.taskId);
    if (this.claimedTasks.has(key)) {
      throw new PlannerError(
        `Task "${validatedInput.taskId}" in run "${validatedInput.runId}" has already exhausted its maximum of ${MAX_ARBITRATIONS_PER_TASK} arbitration`,
        {
          code: 'ARBITRATION_LIMIT_EXCEEDED',
          taskId: validatedInput.taskId,
        },
      );
    }

    if (options.abortSignal?.aborted === true) {
      throw new PlannerError('Arbitrator aborted before execution', {
        code: 'ABORTED',
        taskId: validatedInput.taskId,
      });
    }

    const llmClient = options.llmClient ?? this.llmClient;
    const router = options.router ?? this.router;

    const resolvedModel = resolveControlPlaneModel({
      role: 'arbitrator',
      taskId: validatedInput.taskId,
      ...(options.modelProfile !== undefined ? { explicitProfile: options.modelProfile } : {}),
      ...(this.defaultModelProfile !== undefined
        ? { defaultProfile: this.defaultModelProfile }
        : {}),
      ...(router !== undefined ? { router } : {}),
      ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
    });

    // Claim the task's single allowed arbitration slot synchronously before awaiting the LLM.
    // This prevents concurrent double-arbitration and enforces SPEC §3 (ARBITRATING -> CIRCUIT_BROKEN on error).
    this.claimedTasks.add(key);

    const prompt = buildArbitratorPrompt(validatedInput);

    let llmResponse: LlmChatResponse;
    try {
      llmResponse = await llmClient.chat({
        profile: resolvedModel.profile,
        messages: prompt.messages,
        jsonMode: true,
        temperature: options.temperature ?? this.temperature,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
      });
    } catch (error: unknown) {
      throw mapLlmFailureToPlannerError(error, 'Arbitrator', validatedInput.taskId);
    }

    if (options.ledger !== undefined) {
      options.ledger.recordUsage({
        category: 'arbitrator',
        taskId: validatedInput.taskId,
        attempt: validatedInput.attemptsCompleted,
        modelUsed: llmResponse.model,
        ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
        operation: 'arbitrator-decide',
        inputTokens: llmResponse.usage.inputTokens,
        outputTokens: llmResponse.usage.outputTokens,
        costUsd: llmResponse.usage.costUsd,
        durationMs: llmResponse.durationMs,
        toolCalls: 0,
      });
    }

    let decision: ArbitrationDecision;
    try {
      decision = parseJsonFromLlmText(llmResponse.content, ArbitrationDecisionSchema).data;
    } catch (error: unknown) {
      throw new PlannerError(
        `Arbitrator returned invalid decision payload: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: 'INVALID_ARBITRATION_DECISION',
          taskId: validatedInput.taskId,
          cause: error,
        },
      );
    }

    const durationMs = Math.max(0, Date.now() - startedAt);

    if (decision.action === 'ABORT_CIRCUIT_BREAK') {
      return {
        runId: validatedInput.runId,
        taskId: validatedInput.taskId,
        decision,
        nextState: 'CIRCUIT_BROKEN',
        allowFinalRetry: false,
        modelUsed: llmResponse.model,
        ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
        usage: llmResponse.usage,
        durationMs,
      };
    }

    if (decision.action === 'ESCALATE_RETRY') {
      const formattedGuidance = formatRejectionSummary(
        [decision.guidance ?? decision.reason],
        'Arbitrator escalated retry',
      );
      return {
        runId: validatedInput.runId,
        taskId: validatedInput.taskId,
        decision,
        nextState: 'RETRY_SCHEDULED',
        allowFinalRetry: true,
        recommendedTier: 'tier-2',
        formattedGuidance,
        modelUsed: llmResponse.model,
        ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
        usage: llmResponse.usage,
        durationMs,
      };
    }

    const recommendedTier: WorkerTier = decision.targetTier ?? validatedInput.currentTier;
    const formattedGuidance = formatRejectionSummary(
      [decision.guidance ?? decision.reason],
      'Arbitrator guided retry',
    );
    return {
      runId: validatedInput.runId,
      taskId: validatedInput.taskId,
      decision,
      nextState: 'RETRY_SCHEDULED',
      allowFinalRetry: true,
      recommendedTier,
      formattedGuidance,
      modelUsed: llmResponse.model,
      ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
      usage: llmResponse.usage,
      durationMs,
    };
  }
}

export async function arbitrateTaskFailure(
  options: ArbitrateTaskFailureOptions,
): Promise<ArbitrationExecutionResult> {
  const arbitrator = new ExceptionArbitrator({
    llmClient: options.llmClient,
    ...(options.router !== undefined ? { router: options.router } : {}),
    ...(options.modelProfile !== undefined ? { defaultModelProfile: options.modelProfile } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  });
  return arbitrator.arbitrate(options);
}
