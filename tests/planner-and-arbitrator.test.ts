import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ARBITRATION_ACTIONS,
  ArbitrationDecisionSchema,
  ArbitrationInputSchema,
  BudgetLedger,
  ExceptionArbitrator,
  LlmClientError,
  MAX_ARBITRATIONS_PER_TASK,
  ModelRouter,
  PlannerError,
  TaskPlanner,
  UnifiedLlmClient,
  arbitrateTaskFailure,
  buildArbitratorPrompt,
  buildPlannerPrompt,
  createDefaultConfig,
  kahnTopologicalSort,
  mergeConfig,
  parseArbitrationDecision,
  planGoal,
  validateDagPlan,
  type DagPlanInput,
  type DagTaskNode,
  type LlmChatRequest,
  type LlmChatResponse,
  type PlannerSkillPackHint,
} from '../src/index.js';

function createMockRouter(overrides?: {
  readonly tier2MinReserveUsd?: number;
}): ModelRouter {
  const base = createDefaultConfig();
  const config = mergeConfig(base, {
    models: {
      'tier-1': {
        provider: 'mock',
        model: 'mock-tier1-fast',
        inputPricePer1MTokens: 0.15,
        outputPricePer1MTokens: 0.6,
        minReserveUsd: 0.005,
      },
      'tier-2': {
        provider: 'mock',
        model: 'mock-tier2-reasoning',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        minReserveUsd: overrides?.tier2MinReserveUsd ?? 0.02,
      },
    },
    routing: {
      plannerTier: 'tier-2',
      arbitratorTier: 'tier-2',
      defaultWorkerTier: 'tier-1',
      blindQaTier: 'tier-1',
      autoEscalateOnRetry: true,
    },
  });
  return new ModelRouter(config);
}

function createLlmResponse(
  content: string,
  overrides: Partial<LlmChatResponse> = {},
): LlmChatResponse {
  return {
    provider: 'mock',
    model: 'mock-tier2-reasoning',
    content,
    toolCalls: [],
    stopReason: 'stop',
    usage: {
      inputTokens: 400,
      outputTokens: 250,
      totalTokens: 650,
      costUsd: 0.00495,
      reported: true,
    },
    durationMs: 18,
    ...overrides,
  };
}

function makeTaskNode(
  id: string,
  dependsOn: readonly string[] = [],
  overrides: Partial<DagTaskNode> = {},
): DagTaskNode {
  return {
    id,
    title: `Task ${id}`,
    goal: `Deliver verified output for ${id}`,
    skillPack: 'software-engineering',
    dependsOn: [...dependsOn],
    inputs: [],
    expectedOutputs: [
      {
        path: `out/${id}.md`,
        format: 'markdown',
      },
    ],
    writeScope: [`out/${id}.md`],
    acceptanceCriteria: [`${id} output is non-empty and accurate`],
    ...overrides,
  };
}

function makeSamplePlan(tasks: readonly DagTaskNode[]): DagPlanInput {
  return {
    planId: 'plan-m14-01',
    goal: 'Build and verify a multi-stage deliverable',
    summary: 'Three-stage DAG with parallel branches and synthesis',
    tasks: [...tasks],
    maxTotalUsd: 1.5,
    maxConcurrency: 2,
  };
}

const SAMPLE_SKILL_PACKS: readonly PlannerSkillPackHint[] = [
  {
    id: 'software-engineering',
    name: 'Software Engineering',
    description: 'Write production TypeScript code and automated unit tests.',
    defaultTier: 'tier-1',
    isolation: 'git-worktree',
  },
  {
    id: 'deep-research',
    name: 'Deep Research',
    description: 'Collect verifiable facts with live source URLs.',
    defaultTier: 'tier-1',
    isolation: 'task-sandbox',
  },
];

describe('Milestone 14: Tier-0 Kahn Topological Sort & DAG Validation', () => {
  it('sorts a valid parallel diamond DAG into deterministic execution waves', () => {
    const plan = makeSamplePlan([
      makeTaskNode('collect-a', []),
      makeTaskNode('collect-b', []),
      makeTaskNode('synthesize', ['collect-a', 'collect-b'], {
        skillPack: 'deep-research',
      }),
      makeTaskNode('finalize', ['synthesize']),
    ]);

    const validated = validateDagPlan(plan, {
      allowedSkillPacks: ['software-engineering', 'deep-research'],
    });

    assert.equal(validated.plan.tasks.length, 4);
    assert.deepEqual(validated.topology.orderedTaskIds, [
      'collect-a',
      'collect-b',
      'synthesize',
      'finalize',
    ]);
    assert.deepEqual(validated.topology.waves, [
      ['collect-a', 'collect-b'],
      ['synthesize'],
      ['finalize'],
    ]);
    assert.deepEqual(validated.topology.dependencyMap['synthesize'], ['collect-a', 'collect-b']);
    assert.deepEqual(validated.topology.dependentMap['collect-a'], ['synthesize']);
    assert.deepEqual(validated.topology.dependentMap['finalize'], []);
  });

  it('detects self-loops via both validateDagPlan and kahnTopologicalSort', () => {
    const selfLoopTask = makeTaskNode('self-node', ['self-node']);
    const plan = makeSamplePlan([selfLoopTask]);

    assert.throws(
      () => validateDagPlan(plan),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'DAG_CYCLE_DETECTED');
        assert.ok(error.cycleNodes?.includes('self-node'));
        return true;
      },
    );

    assert.throws(
      () => kahnTopologicalSort([selfLoopTask]),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'DAG_CYCLE_DETECTED');
        assert.ok(error.cycleNodes?.includes('self-node'));
        return true;
      },
    );
  });

  it('detects 2-node and 3-node cycles (ignoring acyclic prefix nodes) via Kahn algorithm', () => {
    const twoNodePlan = makeSamplePlan([
      makeTaskNode('alpha', ['beta']),
      makeTaskNode('beta', ['alpha']),
    ]);

    assert.throws(
      () => validateDagPlan(twoNodePlan),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'DAG_CYCLE_DETECTED');
        assert.ok(error.cycleNodes?.includes('alpha'));
        assert.ok(error.cycleNodes?.includes('beta'));
        return true;
      },
    );

    const threeNodeWithPrefix = makeSamplePlan([
      makeTaskNode('setup', []),
      makeTaskNode('node-a', ['setup', 'node-c']),
      makeTaskNode('node-b', ['node-a']),
      makeTaskNode('node-c', ['node-b']),
    ]);

    assert.throws(
      () => validateDagPlan(threeNodeWithPrefix),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'DAG_CYCLE_DETECTED');
        assert.ok(error.cycleNodes !== undefined);
        assert.equal(error.cycleNodes.includes('setup'), false);
        assert.ok(error.cycleNodes.includes('node-a'));
        assert.ok(error.cycleNodes.includes('node-b'));
        assert.ok(error.cycleNodes.includes('node-c'));
        return true;
      },
    );
  });

  it('rejects missing dependencies, duplicate task IDs, unknown skill packs, and oversized plans', () => {
    const missingDepPlan = makeSamplePlan([
      makeTaskNode('task-1', []),
      makeTaskNode('task-2', ['ghost-task']),
    ]);
    assert.throws(
      () => validateDagPlan(missingDepPlan),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'MISSING_DEPENDENCY');
        return true;
      },
    );

    const duplicateIdPlan = makeSamplePlan([
      makeTaskNode('dup-task', []),
      makeTaskNode('dup-task', []),
    ]);
    assert.throws(
      () => validateDagPlan(duplicateIdPlan),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'DUPLICATE_TASK_ID');
        return true;
      },
    );

    const unknownPackPlan = makeSamplePlan([
      makeTaskNode('task-1', [], { skillPack: 'nonexistent-pack' }),
    ]);
    assert.throws(
      () =>
        validateDagPlan(unknownPackPlan, {
          allowedSkillPacks: ['software-engineering'],
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'UNKNOWN_SKILL_PACK');
        assert.equal(error.taskId, 'task-1');
        return true;
      },
    );

    const tooManyTasksPlan = makeSamplePlan([
      makeTaskNode('t1', []),
      makeTaskNode('t2', ['t1']),
      makeTaskNode('t3', ['t2']),
    ]);
    assert.throws(
      () => validateDagPlan(tooManyTasksPlan, { maxTasks: 2 }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'INVALID_DAG_PLAN');
        return true;
      },
    );
  });
});

describe('Milestone 14: One-Shot Goal Planner (Tier-2)', () => {
  it('builds deterministic prompts with skill pack hints and rejects extraneous input fields', () => {
    const prompt = buildPlannerPrompt({
      goal: 'Implement CSV normalizer and write full unit tests',
      projectSummary: 'TypeScript ESM workspace with src/ and tests/',
      constraints: ['Keep worker write scopes disjoint', 'Prefer tier-1 for boilerplate'],
      availableSkillPacks: SAMPLE_SKILL_PACKS,
      maxTasks: 6,
    });

    assert.equal(prompt.messages.length, 2);
    assert.ok(prompt.user.includes('Implement CSV normalizer'));
    assert.ok(prompt.user.includes('software-engineering'));
    assert.ok(prompt.user.includes('deep-research'));
    assert.ok(prompt.user.includes('Keep worker write scopes disjoint'));

    assert.throws(() =>
      buildPlannerPrompt({
        goal: 'Valid goal',
        // @ts-expect-error verifying strictObject rejects raw chat history injection
        chatHistory: ['forbidden raw transcript'],
      }),
    );
  });

  it('parses a fenced JSON DAG from Tier-2 LLM, validates topology, and records planner budget only', async () => {
    const capturedRequests: LlmChatRequest[] = [];
    const validPlanPayload = makeSamplePlan([
      makeTaskNode('research-spec', [], { skillPack: 'deep-research' }),
      makeTaskNode('implement-core', ['research-spec'], {
        skillPack: 'software-engineering',
        tier: 'tier-1',
      }),
      makeTaskNode('write-tests', ['implement-core'], {
        skillPack: 'software-engineering',
        tier: 'tier-1',
      }),
    ]);

    const llmClient = new UnifiedLlmClient({
      mockResponder: (req) => {
        capturedRequests.push(req);
        return createLlmResponse(
          `Here is the decomposed DAG:\n\`\`\`json\n${JSON.stringify(validPlanPayload, null, 2)}\n\`\`\``,
        );
      },
    });

    const router = createMockRouter();
    const ledger = new BudgetLedger({ runId: 'run-plan-ok', maxTotalUsd: 1.0 });

    const result = await planGoal({
      input: {
        runId: 'run-plan-ok',
        goal: 'Research requirements, implement core module, and test it',
        availableSkillPacks: SAMPLE_SKILL_PACKS,
      },
      llmClient,
      router,
      ledger,
    });

    assert.equal(capturedRequests.length, 1);
    const firstReq = capturedRequests[0];
    assert.ok(firstReq !== undefined);
    assert.equal(firstReq.profile.model, 'mock-tier2-reasoning');
    assert.equal(firstReq.tools, undefined);
    assert.equal(firstReq.jsonMode, true);

    assert.equal(result.tier, 'tier-2');
    assert.equal(result.modelUsed, 'mock-tier2-reasoning');
    assert.deepEqual(result.topology.orderedTaskIds, [
      'research-spec',
      'implement-core',
      'write-tests',
    ]);
    assert.deepEqual(result.topology.waves, [
      ['research-spec'],
      ['implement-core'],
      ['write-tests'],
    ]);

    const snapshot = ledger.getSnapshot();
    assert.equal(snapshot.planner.calls, 1);
    assert.equal(snapshot.planner.totalTokens, 650);
    assert.equal(snapshot.orchestratorLlmTokens, 0);
    assert.equal(snapshot.workerTokens, 0);
  });

  it('rejects cyclic or broken DAG returned by LLM while still recording actual LLM cost', async () => {
    const cyclicPayload = makeSamplePlan([
      makeTaskNode('step-1', ['step-2']),
      makeTaskNode('step-2', ['step-1']),
    ]);

    const llmClient = new UnifiedLlmClient({
      mockResponder: () => createLlmResponse(JSON.stringify(cyclicPayload)),
    });
    const router = createMockRouter();
    const ledger = new BudgetLedger({ runId: 'run-plan-cycle', maxTotalUsd: 1.0 });

    await assert.rejects(
      () =>
        planGoal({
          input: {
            runId: 'run-plan-cycle',
            goal: 'Trigger cyclic plan',
          },
          llmClient,
          router,
          ledger,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'DAG_CYCLE_DETECTED');
        return true;
      },
    );

    // Spent tokens must still be recorded honestly in the ledger.
    assert.equal(ledger.getSnapshot().planner.calls, 1);
    assert.equal(ledger.getSnapshot().planner.totalTokens, 650);
  });

  it('blocks planning before calling LLM when run budget cannot afford Tier-2 reserve or signal aborted', async () => {
    let calls = 0;
    const llmClient = new UnifiedLlmClient({
      mockResponder: () => {
        calls += 1;
        return createLlmResponse('{}');
      },
    });
    const router = createMockRouter({ tier2MinReserveUsd: 0.05 });
    const exhaustedLedger = new BudgetLedger({ runId: 'run-poor', maxTotalUsd: 0.04 });

    await assert.rejects(
      () =>
        planGoal({
          input: {
            runId: 'run-poor',
            goal: 'Should be blocked by budget gate',
          },
          llmClient,
          router,
          ledger: exhaustedLedger,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'BUDGET_EXCEEDED');
        return true;
      },
    );
    assert.equal(calls, 0);

    const abortController = new AbortController();
    abortController.abort();
    const planner = new TaskPlanner({ llmClient, router });
    await assert.rejects(
      () =>
        planner.plan({
          input: { goal: 'Aborted before launch' },
          abortSignal: abortController.signal,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'ABORTED');
        return true;
      },
    );
    assert.equal(calls, 0);

    const noModelPlanner = new TaskPlanner({ llmClient });
    await assert.rejects(
      () => noModelPlanner.plan({ input: { goal: 'Missing router and profile' } }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'MODEL_PROFILE_MISSING');
        return true;
      },
    );
  });

  it('wraps LLM transport failures as PlannerError(LLM_ERROR) and invalid prose as INVALID_DAG_PLAN', async () => {
    const failingClient = new UnifiedLlmClient({
      mockResponder: () => {
        throw new LlmClientError('Upstream 503', { code: 'HTTP_ERROR', statusCode: 503 });
      },
    });
    const router = createMockRouter();

    await assert.rejects(
      () =>
        planGoal({
          input: { goal: 'Trigger network failure' },
          llmClient: failingClient,
          router,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'LLM_ERROR');
        return true;
      },
    );

    const proseClient = new UnifiedLlmClient({
      mockResponder: () => createLlmResponse('Sorry, I cannot produce JSON right now.'),
    });

    await assert.rejects(
      () =>
        planGoal({
          input: { goal: 'Trigger non-JSON response' },
          llmClient: proseClient,
          router,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'INVALID_DAG_PLAN');
        return true;
      },
    );
  });
});

describe('Milestone 14: Tier-2 Exception Arbitrator (Max 1x Per Task)', () => {
  function makeArbitrationInput(
    overrides: Partial<Parameters<typeof ArbitrationInputSchema.parse>[0]> = {},
  ) {
    return {
      runId: 'run-arb-001',
      taskId: 'task-flaky-01',
      goal: 'Implement strict CSV parser with header validation',
      skillPack: 'tabular-data-cleaning',
      currentTier: 'tier-1' as const,
      attemptsCompleted: 3,
      maxRetries: 2,
      acceptanceCriteria: ['Reject malformed rows', 'Preserve UTF-8 values'],
      writeScope: ['out/clean.csv'],
      failureHistory: [
        {
          attempt: 1,
          tier: 'tier-1' as const,
          stage: 'gate1' as const,
          summary: 'Gate 1 CSV schema check failed on row 42',
          defects: ['Missing column "email" on row 42'],
        },
        {
          attempt: 2,
          tier: 'tier-2' as const,
          stage: 'gate2' as const,
          summary: 'Blind QA rejected due to silent drop of 15 valid rows',
          defects: ['Output dropped 15 valid rows without explanation'],
        },
        {
          attempt: 3,
          tier: 'tier-2' as const,
          stage: 'gate1' as const,
          summary: 'CSV column mismatch remained',
          defects: ['Quoted commas unescaped'],
        },
      ],
      remainingRunUsd: 0.75,
      ...overrides,
    };
  }

  it('exposes the three arbitration verdicts and rejects raw log fields in prompt input', () => {
    assert.deepEqual(ARBITRATION_ACTIONS, [
      'ESCALATE_RETRY',
      'GUIDED_RETRY',
      'ABORT_CIRCUIT_BREAK',
    ]);
    assert.equal(MAX_ARBITRATIONS_PER_TASK, 1);

    const prompt = buildArbitratorPrompt(makeArbitrationInput());
    assert.equal(prompt.messages.length, 2);
    assert.ok(prompt.user.includes('task-flaky-01'));
    assert.ok(prompt.user.includes('Quoted commas unescaped'));

    assert.throws(() =>
      buildArbitratorPrompt({
        ...makeArbitrationInput(),
        // @ts-expect-error verifying strictObject blocks raw stdout/log leakage
        rawLogs: 'giant stderr dump',
      }),
    );
  });

  it('parses all three arbitration verdicts: ESCALATE_RETRY, GUIDED_RETRY, and ABORT_CIRCUIT_BREAK', async () => {
    const router = createMockRouter();

    // 1. ESCALATE_RETRY
    const escalateLedger = new BudgetLedger({ runId: 'run-arb-001', maxTotalUsd: 1.0 });
    const escalateClient = new UnifiedLlmClient({
      mockResponder: (req) => {
        assert.equal(req.profile.model, 'mock-tier2-reasoning');
        assert.equal(req.tools, undefined);
        return createLlmResponse(
          JSON.stringify({
            action: 'ESCALATE_RETRY',
            guidance: 'Use RFC-4180 quote-aware CSV parsing instead of naive comma splitting.',
            reason: 'Tier-1 parser failed on quoted commas; one escalated Tier-2 attempt can fix it.',
            confidence: 88,
          }),
        );
      },
    });

    const escalateRes = await arbitrateTaskFailure({
      input: makeArbitrationInput({ taskId: 'task-escalate' }),
      llmClient: escalateClient,
      router,
      ledger: escalateLedger,
    });

    assert.equal(escalateRes.decision.action, 'ESCALATE_RETRY');
    assert.equal(escalateRes.nextState, 'RETRY_SCHEDULED');
    assert.equal(escalateRes.allowFinalRetry, true);
    assert.equal(escalateRes.recommendedTier, 'tier-2');
    assert.ok(escalateRes.formattedGuidance !== undefined);
    assert.ok(escalateRes.formattedGuidance.includes('RFC-4180'));
    assert.ok(escalateRes.formattedGuidance.length <= 300);
    assert.equal(escalateLedger.getSnapshot().arbitrator.calls, 1);
    assert.equal(escalateLedger.getSnapshot().orchestratorLlmTokens, 0);

    // 2. GUIDED_RETRY
    const guidedClient = new UnifiedLlmClient({
      mockResponder: () =>
        createLlmResponse(
          '```json\n' +
            JSON.stringify({
              action: 'GUIDED_RETRY',
              guidance: 'Write header row "id,name,email" and trim trailing whitespace before saving.',
              reason: 'Simple formatting mismatch solvable at current tier with explicit instructions.',
              confidence: 91,
            }) +
            '\n```',
        ),
    });

    const guidedRes = await arbitrateTaskFailure({
      input: makeArbitrationInput({ taskId: 'task-guided', currentTier: 'tier-1' }),
      llmClient: guidedClient,
      router,
    });

    assert.equal(guidedRes.decision.action, 'GUIDED_RETRY');
    assert.equal(guidedRes.nextState, 'RETRY_SCHEDULED');
    assert.equal(guidedRes.allowFinalRetry, true);
    assert.equal(guidedRes.recommendedTier, 'tier-1');
    assert.ok(guidedRes.formattedGuidance?.includes('id,name,email'));

    // 3. ABORT_CIRCUIT_BREAK
    const abortClient = new UnifiedLlmClient({
      mockResponder: () =>
        createLlmResponse(
          JSON.stringify({
            action: 'ABORT_CIRCUIT_BREAK',
            reason: 'Required external source file is permanently unavailable; further retries will waste budget.',
            confidence: 95,
          }),
        ),
    });

    const abortRes = await arbitrateTaskFailure({
      input: makeArbitrationInput({ taskId: 'task-abort' }),
      llmClient: abortClient,
      router,
    });

    assert.equal(abortRes.decision.action, 'ABORT_CIRCUIT_BREAK');
    assert.equal(abortRes.nextState, 'CIRCUIT_BROKEN');
    assert.equal(abortRes.allowFinalRetry, false);
    assert.equal(abortRes.recommendedTier, undefined);
    assert.equal(abortRes.formattedGuidance, undefined);
  });

  it('rejects malformed or contradictory arbitration verdicts', async () => {
    // Schema-level checks
    assert.throws(() =>
      parseArbitrationDecision({
        action: 'ESCALATE_RETRY',
        targetTier: 'tier-1',
        guidance: 'Contradictory downgrade',
        reason: 'Invalid',
      }),
    );
    assert.throws(() =>
      ArbitrationDecisionSchema.parse({
        action: 'GUIDED_RETRY',
        reason: 'Missing guidance field',
      }),
    );
    assert.throws(() =>
      parseArbitrationDecision({
        action: 'FORCE_DONE',
        reason: 'Forbidden action',
      }),
    );

    const badClient = new UnifiedLlmClient({
      mockResponder: () =>
        createLlmResponse(
          JSON.stringify({
            action: 'GUIDED_RETRY',
            reason: 'Forgot guidance',
          }),
        ),
    });
    const router = createMockRouter();

    await assert.rejects(
      () =>
        arbitrateTaskFailure({
          input: makeArbitrationInput({ taskId: 'task-bad-verdict' }),
          llmClient: badClient,
          router,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'INVALID_ARBITRATION_DECISION');
        return true;
      },
    );
  });

  it('strictly enforces at-most-once arbitration per (runId, taskId), including concurrent and post-failure calls', async () => {
    let llmCalls = 0;
    const delayedClient = new UnifiedLlmClient({
      mockResponder: async () => {
        llmCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return createLlmResponse(
          JSON.stringify({
            action: 'ABORT_CIRCUIT_BREAK',
            reason: 'Unrecoverable conflict',
          }),
        );
      },
    });
    const router = createMockRouter();
    const arbitrator = new ExceptionArbitrator({ llmClient: delayedClient, router });

    // Concurrent calls for the exact same (runId, taskId): only 1 may invoke the LLM.
    const [first, second] = await Promise.allSettled([
      arbitrator.arbitrate({ input: makeArbitrationInput({ taskId: 'task-once' }) }),
      arbitrator.arbitrate({ input: makeArbitrationInput({ taskId: 'task-once' }) }),
    ]);

    assert.equal(llmCalls, 1);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.ok(second.reason instanceof PlannerError);
    assert.equal(second.reason.code, 'ARBITRATION_LIMIT_EXCEEDED');
    assert.equal(arbitrator.hasArbitrated('run-arb-001', 'task-once'), true);
    assert.equal(arbitrator.getArbitrationCount('run-arb-001', 'task-once'), 1);

    // Sequential repeat call is also blocked.
    await assert.rejects(
      () => arbitrator.arbitrate({ input: makeArbitrationInput({ taskId: 'task-once' }) }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'ARBITRATION_LIMIT_EXCEEDED');
        return true;
      },
    );
    assert.equal(llmCalls, 1);

    // Different taskId in the same run IS allowed.
    const otherTaskRes = await arbitrator.arbitrate({
      input: makeArbitrationInput({ taskId: 'task-second' }),
    });
    assert.equal(otherTaskRes.decision.action, 'ABORT_CIRCUIT_BREAK');
    assert.equal(llmCalls, 2);

    // Restored arbitrator initialized with persisted arbitrated tasks blocks replay.
    const restoredArbitrator = new ExceptionArbitrator({
      llmClient: delayedClient,
      router,
      initialArbitratedTasks: [{ runId: 'run-arb-001', taskId: 'task-persisted' }],
    });
    await assert.rejects(
      () =>
        restoredArbitrator.arbitrate({
          input: makeArbitrationInput({ taskId: 'task-persisted' }),
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'ARBITRATION_LIMIT_EXCEEDED');
        return true;
      },
    );
    assert.equal(llmCalls, 2);

    // Even when an arbitration LLM call errors out, the task's single slot is consumed.
    let failingCalls = 0;
    const erroringClient = new UnifiedLlmClient({
      mockResponder: () => {
        failingCalls += 1;
        throw new LlmClientError('Upstream timeout', { code: 'TIMEOUT' });
      },
    });
    const errorArbitrator = new ExceptionArbitrator({ llmClient: erroringClient, router });
    await assert.rejects(
      () => errorArbitrator.arbitrate({ input: makeArbitrationInput({ taskId: 'task-err' }) }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'LLM_ERROR');
        return true;
      },
    );
    await assert.rejects(
      () => errorArbitrator.arbitrate({ input: makeArbitrationInput({ taskId: 'task-err' }) }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'ARBITRATION_LIMIT_EXCEEDED');
        return true;
      },
    );
    assert.equal(failingCalls, 1);
  });

  it('blocks arbitration when run budget is insufficient or abortSignal is already aborted', async () => {
    let calls = 0;
    const llmClient = new UnifiedLlmClient({
      mockResponder: () => {
        calls += 1;
        return createLlmResponse('{}');
      },
    });
    const router = createMockRouter({ tier2MinReserveUsd: 0.05 });
    const exhaustedLedger = new BudgetLedger({ runId: 'run-arb-001', maxTotalUsd: 0.02 });
    const arbitrator = new ExceptionArbitrator({ llmClient, router });

    await assert.rejects(
      () =>
        arbitrator.arbitrate({
          input: makeArbitrationInput({ taskId: 'task-budget-blocked' }),
          ledger: exhaustedLedger,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'BUDGET_EXCEEDED');
        return true;
      },
    );
    assert.equal(calls, 0);

    const abortController = new AbortController();
    abortController.abort();
    await assert.rejects(
      () =>
        arbitrator.arbitrate({
          input: makeArbitrationInput({ taskId: 'task-aborted' }),
          abortSignal: abortController.signal,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlannerError);
        assert.equal(error.code, 'ABORTED');
        return true;
      },
    );
    assert.equal(calls, 0);
  });
});
