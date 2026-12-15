import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BudgetLedger,
  BudgetLedgerSnapshotSchema,
  ModelRouter,
  calculateTokenCostUsd,
  createDefaultConfig,
  nanoUsdToUsd,
  usdToNanoUsd,
  type Receipt,
  type TaskBudget,
} from '../src/index.js';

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

describe('Milestone 4: Token budget ledger and real-time cost tracker', () => {
  it('eliminates floating-point drift across nano-USD conversions and thousands of micro-charges', () => {
    assert.equal(usdToNanoUsd(0), 0n);
    assert.equal(usdToNanoUsd(0.1), 100_000_000n);
    assert.equal(usdToNanoUsd(0.2), 200_000_000n);
    assert.equal(nanoUsdToUsd(usdToNanoUsd(0.1) + usdToNanoUsd(0.2)), 0.3);

    const ledger = new BudgetLedger({
      runId: 'run-float-precision',
      maxTotalUsd: 2.0,
    });

    // Classic JS trap: 0.1 + 0.2 === 0.30000000000000004
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-a',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.1,
    });
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-a',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.2,
    });

    assert.equal(ledger.getSpentUsd(), 0.3);
    assert.equal(ledger.getRemainingUsd(), 1.7);

    // 1700 charges of $0.001 should hit EXACTLY $2.00 on charge #1700 (no float drift)
    for (let i = 1; i <= 1699; i += 1) {
      const result = ledger.recordUsage({
        category: 'worker',
        taskId: 'task-micro',
        attempt: 1,
        modelUsed: 'gpt-4o-mini',
        inputTokens: 1,
        outputTokens: 0,
        costUsd: 0.001,
      });
      assert.equal(result.runCircuitBroken, false);
    }

    assert.equal(ledger.getSpentUsd(), 1.999);
    assert.equal(ledger.getRemainingUsd(), 0.001);
    assert.equal(ledger.isCircuitBroken(), false);
    assert.equal(ledger.canAfford(0.001), true);
    assert.equal(ledger.canAfford(0.0011), false);

    // Charge #1700 brings total to EXACTLY $2.00 -> trips circuit breaker (SPEC §7: >= maxTotalUsd)
    const finalCharge = ledger.recordUsage({
      category: 'worker',
      taskId: 'task-micro',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      inputTokens: 1,
      outputTokens: 0,
      costUsd: 0.001,
    });

    assert.equal(finalCharge.runCircuitBroken, true);
    assert.equal(ledger.getSpentUsd(), 2.0);
    assert.equal(ledger.getRemainingUsd(), 0);
    assert.equal(ledger.isCircuitBroken(), true);
    assert.equal(ledger.getCircuitBreakReason(), 'RUN_BUDGET_EXCEEDED');
    assert.equal(ledger.canAfford(0), false);
    assert.equal(ledger.canAfford(0.0001), false);

    // Exact token pricing calculation without drift
    // 100k input @ $3/1M ($0.30) + 50k output @ $15/1M ($0.75) = $1.05
    assert.equal(calculateTokenCostUsd(100_000, 50_000, 3.0, 15.0), 1.05);
    // 1000 input @ $0.15/1M ($0.00015) + 1000 output @ $0.60/1M ($0.00060) = $0.00075
    assert.equal(calculateTokenCostUsd(1_000, 1_000, 0.15, 0.6), 0.00075);
  });

  it('tracks Worker, Orchestrator (0-Token), Planner, Blind QA, and Arbitrator usage independently', () => {
    const ledger = new BudgetLedger({
      runId: 'run-category-split',
      maxTotalUsd: 5.0,
    });

    // Deterministic Tier-0 FSM operations must record 0 tokens and $0
    ledger.recordDeterministicOp('fsm.transition:PENDING->READY', 'task-1');
    ledger.recordDeterministicOp('gate1.script_check', 'task-1');

    // One-shot Tier-2 Planner
    ledger.recordUsage({
      category: 'planner',
      modelUsed: 'claude-sonnet-4-20250514',
      tier: 'tier-2',
      inputTokens: 800,
      outputTokens: 400,
      costUsd: 0.0084,
    });

    // Tier-1 Worker
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-1',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      tier: 'tier-1',
      inputTokens: 1_200,
      outputTokens: 600,
      costUsd: 0.00054,
      durationMs: 1_200,
      toolCalls: 3,
    });

    // Gate 2 Blind QA
    ledger.recordUsage({
      category: 'blind-qa',
      taskId: 'task-1',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      tier: 'tier-1',
      inputTokens: 700,
      outputTokens: 150,
      costUsd: 0.000195,
    });

    // Tier-2 Arbitrator
    ledger.recordUsage({
      category: 'arbitrator',
      taskId: 'task-1',
      attempt: 3,
      modelUsed: 'claude-sonnet-4-20250514',
      tier: 'tier-2',
      inputTokens: 600,
      outputTokens: 200,
      costUsd: 0.0048,
    });

    const snapshot = ledger.getSnapshot();
    assert.deepEqual(BudgetLedgerSnapshotSchema.parse(snapshot), snapshot);

    // Orchestrator FSM loop consumed strictly 0 LLM tokens and $0
    assert.equal(snapshot.orchestratorLlmTokens, 0);
    assert.equal(snapshot.orchestratorLlmUsd, 0);
    assert.equal(snapshot.orchestrator.calls, 2);
    assert.equal(snapshot.orchestrator.totalTokens, 0);
    assert.equal(snapshot.orchestrator.costUsd, 0);

    // Worker stats strictly reflect worker calls only
    assert.equal(snapshot.workerTokens, 1_800);
    assert.equal(snapshot.workerUsd, 0.00054);
    assert.equal(snapshot.worker.inputTokens, 1_200);
    assert.equal(snapshot.worker.outputTokens, 600);
    assert.equal(snapshot.worker.toolCalls, 3);
    assert.equal(snapshot.worker.durationMs, 1_200);

    // Non-worker LLM roles tracked accurately
    assert.equal(snapshot.planner.totalTokens, 1_200);
    assert.equal(snapshot.planner.costUsd, 0.0084);
    assert.equal(snapshot.blindQa.totalTokens, 850);
    assert.equal(snapshot.blindQa.costUsd, 0.000195);
    assert.equal(snapshot.arbitrator.totalTokens, 800);
    assert.equal(snapshot.arbitrator.costUsd, 0.0048);

    // Control LLM aggregate = orchestrator + planner + arbitrator
    assert.equal(snapshot.controlLlmTokens, 2_000);
    assert.equal(snapshot.controlLlmUsd, 0.0132);

    // Grand total = exact sum with zero drift: 0.0084 + 0.00054 + 0.000195 + 0.0048 = 0.013935
    assert.equal(snapshot.totalTokens, 4_650);
    assert.equal(snapshot.spentUsd, 0.013935);
    assert.equal(snapshot.remainingUsd, 4.986065);

    // Verify orchestrator counter is NOT fake/hardcoded: charging LLM tokens to 'orchestrator' increments it
    ledger.recordUsage({
      category: 'orchestrator',
      modelUsed: 'unexpected-llm',
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.0001,
    });
    assert.equal(ledger.getSnapshot().orchestratorLlmTokens, 15);
    assert.equal(ledger.getSnapshot().orchestratorLlmUsd, 0.0001);
  });

  it('intercepts single-task Token and USD overruns per attempt while allowing clean retry attempts', () => {
    const ledger = new BudgetLedger({
      runId: 'run-task-limits',
      maxTotalUsd: 2.0,
      defaultTaskBudget: createTaskBudget({ maxTokens: 1_000, maxUsd: 0.25 }),
    });

    // Attempt 1 hits token limit (maxTokens = 1000) before USD limit
    const turn1 = ledger.recordUsage({
      category: 'worker',
      taskId: 'task-token-heavy',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      inputTokens: 400,
      outputTokens: 200,
      costUsd: 0.01,
    });
    assert.equal(turn1.taskBudgetExceeded, false);
    assert.equal(turn1.runCircuitBroken, false);

    const beforeTurn2 = ledger.checkTaskAttemptBudget({
      taskId: 'task-token-heavy',
      attempt: 1,
    });
    assert.equal(beforeTurn2.allowed, true);
    assert.equal(beforeTurn2.remainingTaskTokens, 400);
    assert.equal(beforeTurn2.remainingTaskUsd, 0.24);

    // Projected tokens exceeding remaining budget must be blocked before calling LLM
    const projectedTooLarge = ledger.checkTaskAttemptBudget({
      taskId: 'task-token-heavy',
      attempt: 1,
      projectedTokens: 450,
    });
    assert.equal(projectedTooLarge.allowed, false);
    assert.equal(projectedTooLarge.code, 'TASK_TOKEN_BUDGET_EXCEEDED');

    // Actual turn 2 pushes attempt 1 to 1050 tokens -> trips task token budget
    const turn2 = ledger.recordUsage({
      category: 'worker',
      taskId: 'task-token-heavy',
      attempt: 1,
      modelUsed: 'gpt-4o-mini',
      inputTokens: 250,
      outputTokens: 200,
      costUsd: 0.01,
    });
    assert.equal(turn2.taskBudgetExceeded, true);
    assert.equal(turn2.taskBudgetReason, 'TASK_TOKEN_BUDGET_EXCEEDED');

    const afterTurn2 = ledger.checkTaskAttemptBudget({
      taskId: 'task-token-heavy',
      attempt: 1,
    });
    assert.equal(afterTurn2.allowed, false);
    assert.equal(afterTurn2.code, 'TASK_TOKEN_BUDGET_EXCEEDED');

    // Attempt 2 starts with a fresh per-attempt quota while run total preserves attempt 1 spend
    const attempt2Dispatch = ledger.checkDispatch({
      taskId: 'task-token-heavy',
      attempt: 2,
      estimatedMinReserveUsd: 0.01,
    });
    assert.equal(attempt2Dispatch.allowed, true);

    // Second task hits USD limit ($0.25) before token limit (16,000)
    const usdTightBudget = createTaskBudget({ maxTokens: 16_000, maxUsd: 0.25 });
    ledger.registerTaskBudget('task-usd-heavy', usdTightBudget);

    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-usd-heavy',
      attempt: 1,
      modelUsed: 'claude-sonnet-4-20250514',
      inputTokens: 500,
      outputTokens: 300,
      costUsd: 0.1,
    });
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-usd-heavy',
      attempt: 1,
      modelUsed: 'claude-sonnet-4-20250514',
      inputTokens: 500,
      outputTokens: 300,
      costUsd: 0.1,
    });
    const thirdTurn = ledger.recordUsage({
      category: 'worker',
      taskId: 'task-usd-heavy',
      attempt: 1,
      modelUsed: 'claude-sonnet-4-20250514',
      inputTokens: 200,
      outputTokens: 100,
      costUsd: 0.05,
    });

    assert.equal(thirdTurn.taskBudgetExceeded, true);
    assert.equal(thirdTurn.taskBudgetReason, 'TASK_USD_BUDGET_EXCEEDED');

    const blockedUsdCheck = ledger.checkTaskAttemptBudget({
      taskId: 'task-usd-heavy',
      attempt: 1,
    });
    assert.equal(blockedUsdCheck.allowed, false);
    assert.equal(blockedUsdCheck.code, 'TASK_USD_BUDGET_EXCEEDED');
    assert.equal(blockedUsdCheck.remainingTaskUsd, 0);

    // Task cumulative summary tracks all attempts accurately
    const taskSummary = ledger.getTaskSummary('task-token-heavy');
    assert.ok(taskSummary !== undefined);
    assert.equal(taskSummary.total.totalTokens, 1_050);
    assert.equal(taskSummary.total.costUsd, 0.02);
    assert.equal(taskSummary.attempts[1]?.totalTokens, 1_050);
  });

  it('enforces pre-dispatch reserve checks for run budget, task budget, and $0 local models', () => {
    const ledger = new BudgetLedger({
      runId: 'run-dispatch-check',
      maxTotalUsd: 0.1,
      defaultTaskBudget: createTaskBudget({ maxUsd: 0.05 }),
    });

    // Reserve exceeding task maxUsd is rejected
    const taskReserveTooHigh = ledger.checkDispatch({
      taskId: 'task-1',
      attempt: 1,
      estimatedMinReserveUsd: 0.06,
    });
    assert.equal(taskReserveTooHigh.allowed, false);
    assert.equal(taskReserveTooHigh.code, 'TASK_USD_BUDGET_EXCEEDED');

    // Reserve within both task and run budgets is allowed
    const validDispatch = ledger.checkDispatch({
      taskId: 'task-1',
      attempt: 1,
      estimatedMinReserveUsd: 0.04,
    });
    assert.equal(validDispatch.allowed, true);

    // Spend $0.08 -> remaining $0.02
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-1',
      attempt: 1,
      modelUsed: 'tier-2',
      inputTokens: 1_000,
      outputTokens: 500,
      costUsd: 0.08,
    });

    // Reserve $0.03 exceeds remaining run budget ($0.02) without mutating circuitBroken state
    const insufficientRunReserve = ledger.checkDispatch({
      taskId: 'task-2',
      attempt: 1,
      estimatedMinReserveUsd: 0.03,
    });
    assert.equal(insufficientRunReserve.allowed, false);
    assert.equal(insufficientRunReserve.code, 'RUN_RESERVE_INSUFFICIENT');
    assert.equal(ledger.isCircuitBroken(), false);

    // $0 local model reserve still passes while run is not exhausted
    const localDispatch = ledger.checkDispatch({
      taskId: 'task-local',
      attempt: 1,
      estimatedMinReserveUsd: 0,
    });
    assert.equal(localDispatch.allowed, true);

    // Exhaust run budget ($0.08 + $0.02 = $0.10)
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-2',
      attempt: 1,
      modelUsed: 'tier-1',
      inputTokens: 500,
      outputTokens: 200,
      costUsd: 0.02,
    });

    // Even $0 local model dispatch is blocked after run circuit break
    const blockedLocalAfterBreak = ledger.checkDispatch({
      taskId: 'task-local-2',
      attempt: 1,
      estimatedMinReserveUsd: 0,
    });
    assert.equal(blockedLocalAfterBreak.allowed, false);
    assert.equal(blockedLocalAfterBreak.code, 'RUN_BUDGET_EXCEEDED');
  });

  it('ingests validated Receipts, prevents double-counting via idempotencyKey, and round-trips snapshots losslessly', () => {
    const config = createDefaultConfig({
      budget: {
        maxTotalUsd: 1.5,
      },
    });
    const ledger = BudgetLedger.fromConfig('run-receipt-test', config);

    const receipt: Receipt = {
      taskId: 'task-r1',
      attempt: 1,
      workerId: 'mock-worker-1',
      modelUsed: 'gpt-4o-mini',
      status: 'SUBMITTED',
      artifacts: [],
      summary: 'Produced clean output artifact',
      metrics: {
        inputTokens: 900,
        outputTokens: 350,
        costUsd: 0.000345,
        durationMs: 420,
        toolCalls: 2,
      },
    };

    const first = ledger.recordReceipt(receipt, { idempotencyKey: 'receipt:task-r1:a1' });
    const duplicate = ledger.recordReceipt(receipt, { idempotencyKey: 'receipt:task-r1:a1' });

    assert.equal(first.deduplicated, false);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(ledger.getSnapshot().workerTokens, 1_250);
    assert.equal(ledger.getSpentUsd(), 0.000345);
    assert.equal(ledger.getSnapshot().entries.length, 1);

    // Invalid receipt declaring DONE must be rejected by Zod
    assert.throws(() =>
      ledger.recordReceipt({
        ...receipt,
        // @ts-expect-error Intentionally verify ReceiptSchema rejects DONE status
        status: 'DONE',
      }),
    );

    // Snapshot round-trip restores exact state with zero drift
    const snapshot = ledger.getSnapshot();
    const restored = BudgetLedger.fromSnapshot(snapshot);
    assert.deepEqual(restored.getSnapshot(), snapshot);
    assert.equal(restored.getSpentUsd(), 0.000345);
    assert.equal(restored.getRemainingUsd(), 1.499655);

    // Restored ledger also remembers idempotency keys from entries
    const afterRestoreDup = restored.recordReceipt(receipt, {
      idempotencyKey: 'receipt:task-r1:a1',
    });
    assert.equal(afterRestoreDup.deduplicated, true);
    assert.equal(restored.getSnapshot().entries.length, 1);
  });

  it('rejects invalid runtime inputs via Zod validation', () => {
    assert.throws(() => new BudgetLedger({ runId: '', maxTotalUsd: 1.0 }));
    assert.throws(() => new BudgetLedger({ runId: 'run-1', maxTotalUsd: 0 }));
    assert.throws(() => new BudgetLedger({ runId: 'run-1', maxTotalUsd: -2 }));

    const ledger = new BudgetLedger({ runId: 'run-invalid', maxTotalUsd: 1.0 });

    assert.throws(() =>
      ledger.recordUsage({
        category: 'worker',
        modelUsed: 'gpt-4o-mini',
        inputTokens: -1,
        outputTokens: 0,
        costUsd: 0,
      }),
    );

    assert.throws(() =>
      ledger.recordUsage({
        category: 'worker',
        modelUsed: 'gpt-4o-mini',
        inputTokens: 10.5,
        outputTokens: 0,
        costUsd: 0,
      }),
    );

    assert.throws(() =>
      ledger.recordUsage({
        category: 'worker',
        modelUsed: 'gpt-4o-mini',
        inputTokens: 10,
        outputTokens: 10,
        costUsd: -0.01,
      }),
    );

    assert.throws(() => ledger.canAfford(-0.1));
    assert.throws(() => ledger.canAfford(Number.NaN));
  });

  it('integrates with ModelRouter and deterministic Mock Worker to enforce escalation hard-lock and run circuit breaking', () => {
    const config = createDefaultConfig({
      budget: {
        maxTotalUsd: 0.05,
        defaultTaskBudget: createTaskBudget({
          maxTokens: 2_000,
          maxUsd: 0.03,
        }),
      },
      models: {
        'tier-1': {
          minReserveUsd: 0.005,
        },
        'tier-2': {
          minReserveUsd: 0.02,
        },
      },
    });

    const router = new ModelRouter(config);
    const ledger = BudgetLedger.fromConfig('run-mock-integration', config);

    // Step 1: Deterministic Tier-0 scheduling ticks (0 tokens)
    const t0Route = router.routeDeterministic('fsm.schedule');
    assert.equal(t0Route.usesLlm, false);
    ledger.recordDeterministicOp(t0Route.operation);

    // Step 2: Planner runs once on Tier-2 (approved by ledger as RouteBudgetChecker)
    const plannerRoute = router.routePlanner({ budgetChecker: ledger });
    assert.equal(plannerRoute.allowed, true);
    ledger.recordUsage({
      category: 'planner',
      modelUsed: plannerRoute.modelProfile.model,
      tier: plannerRoute.tier,
      inputTokens: 500,
      outputTokens: 200,
      costUsd: 0.01,
    });

    // Step 3: Task 1 runs on Tier-1 -> rejected -> escalates to Tier-2 -> succeeds
    const task1Attempt1 = router.routeWorker({
      taskId: 'task-1',
      attempt: 1,
      budgetChecker: ledger,
    });
    assert.equal(task1Attempt1.allowed, true);
    assert.equal(task1Attempt1.tier, 'tier-1');
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-1',
      attempt: 1,
      modelUsed: task1Attempt1.modelProfile.model,
      tier: task1Attempt1.tier,
      inputTokens: 600,
      outputTokens: 300,
      costUsd: 0.005,
    });

    // Remaining run budget is $0.035 >= Tier-2 reserve $0.02 -> escalation approved
    const task1Attempt2 = router.routeWorker({
      taskId: 'task-1',
      attempt: 2,
      previousTier: 'tier-1',
      retryReason: 'gate2_rejected',
      budgetChecker: ledger,
    });
    assert.equal(task1Attempt2.allowed, true);
    assert.equal(task1Attempt2.tier, 'tier-2');
    assert.equal(task1Attempt2.escalated, true);
    ledger.recordUsage({
      category: 'worker',
      taskId: 'task-1',
      attempt: 2,
      modelUsed: task1Attempt2.modelProfile.model,
      tier: task1Attempt2.tier,
      inputTokens: 800,
      outputTokens: 400,
      costUsd: 0.02,
    });

    // Remaining run budget is now $0.015 ($0.05 - $0.035)
    assert.equal(ledger.getSpentUsd(), 0.035);
    assert.equal(ledger.getRemainingUsd(), 0.015);

    // Step 4: Task 2 attempts to escalate to Tier-2 ($0.02 reserve > $0.015 remaining) -> BLOCKED!
    const blockedEscalation = router.routeWorker({
      taskId: 'task-2',
      attempt: 2,
      previousTier: 'tier-1',
      retryReason: 'gate1_rejected',
      budgetChecker: ledger,
    });
    assert.equal(blockedEscalation.allowed, false);
    assert.equal(blockedEscalation.circuitBreakReason, 'BUDGET_INSUFFICIENT_FOR_ROUTE');

    // Step 5: Task 2 runs a Tier-1 mock loop ($0.005 reserve <= $0.015 remaining) until run budget trips
    const task2Tier1 = router.routeWorker({
      taskId: 'task-2',
      attempt: 1,
      budgetChecker: ledger,
    });
    assert.equal(task2Tier1.allowed, true);

    let executedTurns = 0;
    let abortedReason: string | undefined;
    for (let turn = 1; turn <= 5; turn += 1) {
      const check = ledger.checkTaskAttemptBudget({
        taskId: 'task-2',
        attempt: 1,
      });
      if (!check.allowed) {
        abortedReason = check.code;
        break;
      }
      executedTurns += 1;
      ledger.recordUsage({
        category: 'worker',
        taskId: 'task-2',
        attempt: 1,
        modelUsed: task2Tier1.modelProfile.model,
        tier: 'tier-1',
        inputTokens: 300,
        outputTokens: 200,
        costUsd: 0.005,
      });
    }

    // 3 turns x $0.005 = $0.015 -> brings total to exact $0.050 -> turn 4 blocked by RUN_BUDGET_EXCEEDED
    assert.equal(executedTurns, 3);
    assert.equal(abortedReason, 'RUN_BUDGET_EXCEEDED');
    assert.equal(ledger.isCircuitBroken(), true);

    // Step 6: Task 3 cannot even be dispatched
    const task3Dispatch = ledger.checkDispatch({
      taskId: 'task-3',
      attempt: 1,
      estimatedMinReserveUsd: 0.005,
    });
    assert.equal(task3Dispatch.allowed, false);
    assert.equal(task3Dispatch.code, 'RUN_BUDGET_EXCEEDED');

    const finalSnapshot = ledger.getSnapshot();
    assert.equal(finalSnapshot.orchestratorLlmTokens, 0);
    assert.equal(finalSnapshot.orchestratorLlmUsd, 0);
    assert.equal(finalSnapshot.planner.totalTokens, 700);
    assert.equal(finalSnapshot.workerTokens, 3_600);
    assert.equal(finalSnapshot.spentUsd, 0.05);
    assert.equal(finalSnapshot.remainingUsd, 0);
  });
});
