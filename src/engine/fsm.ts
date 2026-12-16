import { z } from 'zod';
import { TaskStateSchema, type TaskState } from '../types/protocol.js';

export const TERMINAL_TASK_STATES = ['DONE', 'CIRCUIT_BROKEN', 'FAILED'] as const;
export type TerminalTaskState = (typeof TERMINAL_TASK_STATES)[number];

const TERMINAL_TASK_STATE_SET: ReadonlySet<TaskState> = new Set<TaskState>(TERMINAL_TASK_STATES);

export const FSM_ERROR_CODES = [
  'FORBIDDEN_DIRECT_DONE',
  'TERMINAL_STATE_LOCKED',
  'SELF_TRANSITION',
  'INVALID_STATE_TRANSITION',
] as const;

export const FsmErrorCodeSchema = z.enum(FSM_ERROR_CODES);
export type FsmErrorCode = z.infer<typeof FsmErrorCodeSchema>;

/**
 * Authoritative Tier-0 FSM transition table (SPEC §3).
 *
 * Architectural invariant:
 * - RUNNING -> DONE is strictly forbidden; workers can NEVER declare DONE.
 * - Workers must submit via RUNNING -> VERIFYING_SCRIPT (Gate 1) before reaching
 *   VERIFYING_BLIND_QA (Gate 2), MERGING, or DONE.
 * - Any non-terminal state may transition to CIRCUIT_BROKEN on run-level budget or
 *   safety circuit-breaker trips (SPEC §7).
 */
export const TASK_STATE_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> =
  Object.freeze({
    PENDING: Object.freeze(['READY', 'FAILED', 'CIRCUIT_BROKEN'] as const),
    READY: Object.freeze(['LOCK_WAITING', 'RUNNING', 'CIRCUIT_BROKEN'] as const),
    LOCK_WAITING: Object.freeze(['READY', 'CIRCUIT_BROKEN'] as const),
    RUNNING: Object.freeze([
      'VERIFYING_SCRIPT',
      'RETRY_SCHEDULED',
      'ARBITRATING',
      'CIRCUIT_BROKEN',
    ] as const),
    VERIFYING_SCRIPT: Object.freeze([
      'VERIFYING_BLIND_QA',
      'MERGING',
      'DONE',
      'RETRY_SCHEDULED',
      'ARBITRATING',
      'CIRCUIT_BROKEN',
    ] as const),
    VERIFYING_BLIND_QA: Object.freeze([
      'MERGING',
      'DONE',
      'RETRY_SCHEDULED',
      'ARBITRATING',
      'CIRCUIT_BROKEN',
    ] as const),
    MERGING: Object.freeze(['DONE', 'RETRY_SCHEDULED', 'CIRCUIT_BROKEN'] as const),
    ARBITRATING: Object.freeze(['RETRY_SCHEDULED', 'CIRCUIT_BROKEN'] as const),
    RETRY_SCHEDULED: Object.freeze(['READY', 'CIRCUIT_BROKEN'] as const),
    DONE: Object.freeze([] as const),
    CIRCUIT_BROKEN: Object.freeze([] as const),
    FAILED: Object.freeze([] as const),
  });

export const TaskTransitionRecordSchema = z.strictObject({
  seq: z.number().int().min(1),
  taskId: z.string().min(1).max(64),
  from: TaskStateSchema,
  to: TaskStateSchema,
  reason: z.string().min(1).max(320),
  timestamp: z.string().min(1),
});

export type TaskTransitionRecord = z.infer<typeof TaskTransitionRecordSchema>;

export interface InvalidStateTransitionErrorOptions {
  readonly code: FsmErrorCode;
  readonly from: TaskState;
  readonly to: TaskState;
  readonly allowedTargets: readonly TaskState[];
  readonly taskId?: string;
}

export class InvalidStateTransitionError extends Error {
  public readonly code: FsmErrorCode;
  public readonly from: TaskState;
  public readonly to: TaskState;
  public readonly allowedTargets: readonly TaskState[];
  public readonly taskId?: string;

  public constructor(message: string, options: InvalidStateTransitionErrorOptions) {
    super(message);
    this.name = 'InvalidStateTransitionError';
    this.code = options.code;
    this.from = options.from;
    this.to = options.to;
    this.allowedTargets = [...options.allowedTargets];
    if (options.taskId !== undefined) {
      this.taskId = options.taskId;
    }
  }
}

export function isTerminalTaskState(state: TaskState): state is TerminalTaskState {
  return TERMINAL_TASK_STATE_SET.has(state);
}

export function getAllowedNextTaskStates(state: TaskState): readonly TaskState[] {
  const validState = TaskStateSchema.parse(state);
  return TASK_STATE_TRANSITIONS[validState];
}

export function canTransitionTaskState(from: TaskState, to: TaskState): boolean {
  const validFrom = TaskStateSchema.parse(from);
  const validTo = TaskStateSchema.parse(to);
  if (validFrom === validTo) {
    return false;
  }
  return TASK_STATE_TRANSITIONS[validFrom].includes(validTo);
}

export function assertValidTaskTransition(
  from: TaskState,
  to: TaskState,
  taskId?: string,
  reason?: string,
): void {
  const validFrom = TaskStateSchema.parse(from);
  const validTo = TaskStateSchema.parse(to);
  const allowed = TASK_STATE_TRANSITIONS[validFrom];
  const taskLabel = taskId !== undefined ? ` for task "${taskId}"` : '';
  const reasonSuffix = reason !== undefined && reason.trim().length > 0 ? ` (${reason.trim()})` : '';

  if (validFrom === validTo) {
    throw new InvalidStateTransitionError(
      `Illegal self-transition ${validFrom} -> ${validTo}${taskLabel}${reasonSuffix}`,
      {
        code: 'SELF_TRANSITION',
        from: validFrom,
        to: validTo,
        allowedTargets: allowed,
        ...(taskId !== undefined ? { taskId } : {}),
      },
    );
  }

  if (validFrom === 'RUNNING' && validTo === 'DONE') {
    throw new InvalidStateTransitionError(
      `Architectural violation: direct RUNNING -> DONE transition is strictly forbidden${taskLabel}; tasks must pass Gate 1 verification${reasonSuffix}`,
      {
        code: 'FORBIDDEN_DIRECT_DONE',
        from: validFrom,
        to: validTo,
        allowedTargets: allowed,
        ...(taskId !== undefined ? { taskId } : {}),
      },
    );
  }

  if (isTerminalTaskState(validFrom)) {
    throw new InvalidStateTransitionError(
      `Cannot transition out of terminal state ${validFrom} -> ${validTo}${taskLabel}${reasonSuffix}`,
      {
        code: 'TERMINAL_STATE_LOCKED',
        from: validFrom,
        to: validTo,
        allowedTargets: allowed,
        ...(taskId !== undefined ? { taskId } : {}),
      },
    );
  }

  if (!allowed.includes(validTo)) {
    throw new InvalidStateTransitionError(
      `Invalid task state transition ${validFrom} -> ${validTo}${taskLabel}; allowed targets: [${allowed.join(', ')}]${reasonSuffix}`,
      {
        code: 'INVALID_STATE_TRANSITION',
        from: validFrom,
        to: validTo,
        allowedTargets: allowed,
        ...(taskId !== undefined ? { taskId } : {}),
      },
    );
  }
}

export class TaskFsm {
  public readonly taskId: string;
  private currentState: TaskState;
  private readonly history: TaskTransitionRecord[] = [];

  public constructor(taskId: string, initialState: TaskState = 'PENDING') {
    this.taskId = z.string().trim().min(1).max(64).parse(taskId);
    this.currentState = TaskStateSchema.parse(initialState);
  }

  public get state(): TaskState {
    return this.currentState;
  }

  public isTerminal(): boolean {
    return isTerminalTaskState(this.currentState);
  }

  public canTransitionTo(nextState: TaskState): boolean {
    return canTransitionTaskState(this.currentState, nextState);
  }

  public transition(nextState: TaskState, reason = 'State transition'): TaskTransitionRecord {
    const validNext = TaskStateSchema.parse(nextState);
    const cleanedReason = reason.replace(/\s+/gu, ' ').trim().slice(0, 320) || 'State transition';
    assertValidTaskTransition(this.currentState, validNext, this.taskId, cleanedReason);

    const record: TaskTransitionRecord = {
      seq: this.history.length + 1,
      taskId: this.taskId,
      from: this.currentState,
      to: validNext,
      reason: cleanedReason,
      timestamp: new Date().toISOString(),
    };

    this.currentState = validNext;
    this.history.push(record);
    return record;
  }

  public getHistory(): readonly TaskTransitionRecord[] {
    return this.history.map((entry) => ({ ...entry }));
  }

  public getLastTransition(): TaskTransitionRecord | undefined {
    const last = this.history[this.history.length - 1];
    return last !== undefined ? { ...last } : undefined;
  }
}
