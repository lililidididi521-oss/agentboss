import { z } from 'zod';
import {
  WorkerTierSchema,
  type WorkerTier,
} from '../types/protocol.js';
import {
  AgentBossConfigSchema,
  type AgentBossConfig,
  type ModelProfile,
} from '../config/config.js';

export const DEFAULT_MIN_RESERVE_INPUT_TOKENS = 500;
export const DEFAULT_MIN_RESERVE_OUTPUT_TOKENS = 500;

export const RETRY_REASONS = [
  'worker_failed',
  'gate1_rejected',
  'gate2_rejected',
  'merge_conflict',
  'arbitrator_escalated',
] as const;

export const RetryReasonSchema = z.enum(RETRY_REASONS);
export type RetryReason = z.infer<typeof RetryReasonSchema>;

export const WorkerRouteRequestSchema = z.strictObject({
  taskId: z.string().min(1).max(64),
  attempt: z.number().int().min(1).max(10),
  requestedTier: WorkerTierSchema.optional(),
  skillPackDefaultTier: WorkerTierSchema.optional(),
  previousTier: WorkerTierSchema.optional(),
  retryReason: RetryReasonSchema.optional(),
  forceTier: WorkerTierSchema.optional(),
});

export type WorkerRouteRequestData = z.infer<typeof WorkerRouteRequestSchema>;

export interface RouteBudgetChecker {
  canAfford(estimatedMinReserveUsd: number): boolean;
}

export interface WorkerRouteRequest extends WorkerRouteRequestData {
  readonly budgetChecker?: RouteBudgetChecker;
}

export interface BlindQaRouteRequest {
  readonly attempt?: number;
  readonly highRisk?: boolean;
  readonly budgetChecker?: RouteBudgetChecker;
}

export interface ControlRoleRouteOptions {
  readonly budgetChecker?: RouteBudgetChecker;
}

export interface Tier0RouteDecision {
  readonly tier: 'tier-0';
  readonly role: 'control-plane';
  readonly operation: string;
  readonly usesLlm: false;
  readonly allowed: true;
  readonly estimatedMinReserveUsd: 0;
  readonly modelProfile: null;
  readonly reason: string;
}

export type LlmRouteRole = 'worker' | 'planner' | 'arbitrator' | 'blind-qa';

export type RouteCircuitBreakReason = 'BUDGET_INSUFFICIENT_FOR_ROUTE';

export interface LlmRouteDecision {
  readonly tier: WorkerTier;
  readonly role: LlmRouteRole;
  readonly usesLlm: true;
  readonly allowed: boolean;
  readonly escalated: boolean;
  readonly previousTier?: WorkerTier;
  readonly estimatedMinReserveUsd: number;
  readonly modelProfile: ModelProfile;
  readonly reason: string;
  readonly circuitBreakReason?: RouteCircuitBreakReason;
}

const TokenCountSchema = z.number().int().min(0);
const OperationNameSchema = z.string().min(1).max(120);
const BlindQaAttemptSchema = z.number().int().min(1).max(10);

function roundUsd(amount: number): number {
  return Math.round(amount * 1e8) / 1e8;
}

export function estimateTokenCostUsd(
  profile: ModelProfile,
  inputTokens: number,
  outputTokens: number,
): number {
  const validInput = TokenCountSchema.parse(inputTokens);
  const validOutput = TokenCountSchema.parse(outputTokens);
  const totalMicroDollars =
    validInput * profile.inputPricePer1MTokens +
    validOutput * profile.outputPricePer1MTokens;
  return roundUsd(totalMicroDollars / 1_000_000);
}

export function estimateProfileMinReserveUsd(profile: ModelProfile): number {
  if (profile.minReserveUsd !== undefined) {
    return roundUsd(profile.minReserveUsd);
  }
  return estimateTokenCostUsd(
    profile,
    DEFAULT_MIN_RESERVE_INPUT_TOKENS,
    DEFAULT_MIN_RESERVE_OUTPUT_TOKENS,
  );
}

export class ModelRouter {
  private readonly config: AgentBossConfig;

  public constructor(config: AgentBossConfig) {
    this.config = AgentBossConfigSchema.parse(config);
  }

  public getModelProfile(tier: WorkerTier): ModelProfile {
    const validTier = WorkerTierSchema.parse(tier);
    return this.config.models[validTier];
  }

  public estimateCostUsd(
    tier: WorkerTier,
    inputTokens: number,
    outputTokens: number,
  ): number {
    return estimateTokenCostUsd(this.getModelProfile(tier), inputTokens, outputTokens);
  }

  public estimateMinReserveUsd(tier: WorkerTier): number {
    return estimateProfileMinReserveUsd(this.getModelProfile(tier));
  }

  public routeDeterministic(operation: string): Tier0RouteDecision {
    const validOperation = OperationNameSchema.parse(operation);
    return {
      tier: 'tier-0',
      role: 'control-plane',
      operation: validOperation,
      usesLlm: false,
      allowed: true,
      estimatedMinReserveUsd: 0,
      modelProfile: null,
      reason: `Deterministic Tier-0 execution for "${validOperation}" (0 tokens, $0)`,
    };
  }

  public routeWorker(request: WorkerRouteRequest): LlmRouteDecision {
    const { budgetChecker, ...rawData } = request;
    const parsed = WorkerRouteRequestSchema.parse(rawData);

    const baseTier: WorkerTier =
      parsed.requestedTier ??
      parsed.skillPackDefaultTier ??
      this.config.routing.defaultWorkerTier;

    let targetTier: WorkerTier = baseTier;
    let escalated = false;
    let previousTier: WorkerTier | undefined = parsed.previousTier;
    let reason: string;

    if (parsed.forceTier !== undefined) {
      const originTier = parsed.previousTier ?? baseTier;
      targetTier = parsed.forceTier;
      escalated = originTier === 'tier-1' && targetTier === 'tier-2';
      previousTier = originTier;
      reason = escalated
        ? `Force-escalated task "${parsed.taskId}" from tier-1 to tier-2 (${parsed.retryReason ?? 'forced'})`
        : `Forced task "${parsed.taskId}" to ${targetTier}`;
    } else if (parsed.attempt > 1) {
      const originTier = parsed.previousTier ?? baseTier;
      previousTier = originTier;
      if (this.config.routing.autoEscalateOnRetry && originTier === 'tier-1') {
        targetTier = 'tier-2';
        escalated = true;
        reason = `Auto-escalated task "${parsed.taskId}" from tier-1 to tier-2 on attempt ${parsed.attempt} (${parsed.retryReason ?? 'retry'})`;
      } else {
        targetTier = originTier;
        escalated = false;
        reason =
          originTier === 'tier-2'
            ? `Retrying task "${parsed.taskId}" on tier-2 (already at top tier)`
            : `Retrying task "${parsed.taskId}" on tier-1 (autoEscalateOnRetry is disabled)`;
      }
    } else {
      targetTier = baseTier;
      escalated = false;
      reason = `Initial attempt for task "${parsed.taskId}" routed to ${targetTier}`;
    }

    return this.buildLlmDecision({
      tier: targetTier,
      role: 'worker',
      escalated,
      previousTier,
      reason,
      budgetChecker,
    });
  }

  public routePlanner(options: ControlRoleRouteOptions = {}): LlmRouteDecision {
    const targetTier = this.config.routing.plannerTier;
    return this.buildLlmDecision({
      tier: targetTier,
      role: 'planner',
      escalated: false,
      reason: `One-shot DAG Planner routed to ${targetTier}`,
      budgetChecker: options.budgetChecker,
    });
  }

  public routeArbitrator(options: ControlRoleRouteOptions = {}): LlmRouteDecision {
    const targetTier = this.config.routing.arbitratorTier;
    return this.buildLlmDecision({
      tier: targetTier,
      role: 'arbitrator',
      escalated: false,
      reason: `Exception Arbitrator routed to ${targetTier}`,
      budgetChecker: options.budgetChecker,
    });
  }

  public routeBlindQa(options: BlindQaRouteRequest = {}): LlmRouteDecision {
    const attempt = BlindQaAttemptSchema.parse(options.attempt ?? 1);
    const baseTier = this.config.routing.blindQaTier;

    let targetTier: WorkerTier = baseTier;
    let escalated = false;
    let previousTier: WorkerTier | undefined;
    let reason: string;

    if (options.highRisk === true) {
      targetTier = 'tier-2';
      reason = 'High-risk Blind QA routed directly to tier-2';
    } else if (
      attempt > 1 &&
      this.config.routing.autoEscalateOnRetry &&
      baseTier === 'tier-1'
    ) {
      targetTier = 'tier-2';
      escalated = true;
      previousTier = 'tier-1';
      reason = `Blind QA auto-escalated from tier-1 to tier-2 on attempt ${attempt}`;
    } else {
      reason = `Blind QA routed to ${targetTier} for attempt ${attempt}`;
    }

    return this.buildLlmDecision({
      tier: targetTier,
      role: 'blind-qa',
      escalated,
      previousTier,
      reason,
      budgetChecker: options.budgetChecker,
    });
  }

  private buildLlmDecision(params: {
    readonly tier: WorkerTier;
    readonly role: LlmRouteRole;
    readonly escalated: boolean;
    readonly previousTier?: WorkerTier;
    readonly reason: string;
    readonly budgetChecker?: RouteBudgetChecker;
  }): LlmRouteDecision {
    const modelProfile = this.getModelProfile(params.tier);
    const estimatedMinReserveUsd = estimateProfileMinReserveUsd(modelProfile);
    const affordable =
      params.budgetChecker !== undefined
        ? params.budgetChecker.canAfford(estimatedMinReserveUsd)
        : true;

    const baseDecision = {
      tier: params.tier,
      role: params.role,
      usesLlm: true as const,
      allowed: affordable,
      escalated: params.escalated,
      ...(params.previousTier !== undefined ? { previousTier: params.previousTier } : {}),
      estimatedMinReserveUsd,
      modelProfile,
      reason: affordable
        ? params.reason
        : `${params.reason} [blocked: insufficient budget for $${estimatedMinReserveUsd} reserve]`,
      ...(!affordable ? { circuitBreakReason: 'BUDGET_INSUFFICIENT_FOR_ROUTE' as const } : {}),
    };

    return baseDecision;
  }
}
