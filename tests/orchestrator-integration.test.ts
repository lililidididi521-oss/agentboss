import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BudgetLedger,
  BlindQaVerifier,
  DeterministicOrchestrator,
  ExceptionArbitrator,
  GitWorktreeManager,
  InvalidStateTransitionError,
  MockWorkerAdapter,
  ModelRouter,
  RunBlackboard,
  ScriptGateVerifier,
  SkillPackSpecSchema,
  TASK_STATE_TRANSITIONS,
  TERMINAL_TASK_STATES,
  TaskFsm,
  UnifiedLlmClient,
  WorkerAdapterRegistry,
  assertValidTaskTransition,
  canTransitionTaskState,
  createDefaultConfig,
  getAllowedNextTaskStates,
  isTerminalTaskState,
  mergeConfig,
  type AgentBossConfig,
  type DagPlanInput,
  type LlmChatRequest,
  type LlmChatResponse,
  type OrchestratorEvent,
  type SkillPackSpec,
  type TaskState,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTestConfig(overrides?: {
  readonly maxTotalUsd?: number;
  readonly maxConcurrency?: number;
  readonly maxRetries?: number;
  readonly blindQaEnabled?: boolean;
  readonly arbitratorEnabled?: boolean;
  readonly autoEscalateOnRetry?: boolean;
  readonly tier1MinReserveUsd?: number;
  readonly tier2MinReserveUsd?: number;
}): AgentBossConfig {
  const base = createDefaultConfig();
  return mergeConfig(base, {
    defaults: {
      engine: 'mock',
      maxConcurrency: overrides?.maxConcurrency ?? 3,
      maxRetries: overrides?.maxRetries ?? 2,
      blindQaEnabled: overrides?.blindQaEnabled ?? true,
      arbitratorEnabled: overrides?.arbitratorEnabled ?? true,
    },
    budget: {
      maxTotalUsd: overrides?.maxTotalUsd ?? 2.0,
      defaultTaskBudget: {
        maxTokens: 16_000,
        maxUsd: 0.5,
        timeoutSec: 60,
        idleTimeoutSec: 30,
        maxRepeatedErrors: 3,
      },
    },
    routing: {
      autoEscalateOnRetry: overrides?.autoEscalateOnRetry ?? true,
      defaultWorkerTier: 'tier-1',
      plannerTier: 'tier-2',
      arbitratorTier: 'tier-2',
      blindQaTier: 'tier-1',
    },
    models: {
      'tier-1': {
        provider: 'mock',
        model: 'mock-tier1-fast',
        inputPricePer1MTokens: 0.15,
        outputPricePer1MTokens: 0.6,
        minReserveUsd: overrides?.tier1MinReserveUsd ?? 0.001,
      },
      'tier-2': {
        provider: 'mock',
        model: 'mock-tier2-pro',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        minReserveUsd: overrides?.tier2MinReserveUsd ?? 0.005,
      },
    },
  });
}

function createSkillPack(overrides: Partial<SkillPackSpec> = {}): SkillPackSpec {
  return SkillPackSpecSchema.parse({
    id: overrides.id ?? 'generic-pack',
    name: overrides.name ?? 'Generic Pack',
    description: overrides.description ?? 'Test skill pack for orchestrator integration',
    defaultTier: overrides.defaultTier ?? 'tier-1',
    defaultEngine: overrides.defaultEngine ?? 'mock',
    isolation: overrides.isolation ?? 'write-scope-lock',
    allowedTools: overrides.allowedTools ?? ['read_file', 'write_file'],
    scriptChecks: overrides.scriptChecks ?? [],
    blindQaChecklist: overrides.blindQaChecklist ?? ['Deliver complete artifact without stubs'],
    maxRetries: overrides.maxRetries ?? 2,
    blindQaEnabled: overrides.blindQaEnabled ?? true,
    instructions: overrides.instructions ?? 'Produce clean verified outputs.',
  });
}

function makeMockLlmResponse(
  content: string,
  model = 'mock-tier1-fast',
  costUsd = 0.001,
): LlmChatResponse {
  return {
    provider: 'mock',
    model,
    content,
    toolCalls: [],
    stopReason: 'stop',
    usage: {
      inputTokens: 120,
      outputTokens: 60,
      totalTokens: 180,
      costUsd,
      reported: true,
    },
    durationMs: 5,
  };
}

function runGit(cwd: string, args: readonly string[]): string {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function initTempGitRepo(prefix: string): string {
  const dir = createTempDir(prefix);
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  runGit(dir, ['config', 'user.name', 'AgentBoss Test']);
  runGit(dir, ['config', 'user.email', 'test@agentboss.local']);
  writeFileSync(path.join(dir, '.gitignore'), '.agentboss/\n', 'utf8');
  writeFileSync(path.join(dir, 'README.md'), '# Initial Repo\n', 'utf8');
  writeFileSync(path.join(dir, 'shared.txt'), 'line-1: base\nline-2: keep\n', 'utf8');
  runGit(dir, ['add', '.gitignore', 'README.md', 'shared.txt']);
  runGit(dir, ['commit', '-m', 'chore: initial commit']);
  return dir;
}

describe('Milestone 15: 0-Token Deterministic FSM (src/engine/fsm.ts)', () => {
  it('enforces the exact SPEC §3 transition table and forbids RUNNING -> DONE', () => {
    assert.equal(canTransitionTaskState('PENDING', 'READY'), true);
    assert.equal(canTransitionTaskState('READY', 'LOCK_WAITING'), true);
    assert.equal(canTransitionTaskState('LOCK_WAITING', 'READY'), true);
    assert.equal(canTransitionTaskState('READY', 'RUNNING'), true);
    assert.equal(canTransitionTaskState('RUNNING', 'VERIFYING_SCRIPT'), true);
    assert.equal(canTransitionTaskState('VERIFYING_SCRIPT', 'VERIFYING_BLIND_QA'), true);
    assert.equal(canTransitionTaskState('VERIFYING_SCRIPT', 'MERGING'), true);
    assert.equal(canTransitionTaskState('VERIFYING_SCRIPT', 'DONE'), true);
    assert.equal(canTransitionTaskState('VERIFYING_BLIND_QA', 'MERGING'), true);
    assert.equal(canTransitionTaskState('VERIFYING_BLIND_QA', 'DONE'), true);
    assert.equal(canTransitionTaskState('MERGING', 'DONE'), true);
    assert.equal(canTransitionTaskState('ARBITRATING', 'RETRY_SCHEDULED'), true);
    assert.equal(canTransitionTaskState('ARBITRATING', 'CIRCUIT_BROKEN'), true);
    assert.equal(canTransitionTaskState('RETRY_SCHEDULED', 'READY'), true);

    // Architectural invariant: workers can NEVER jump straight to DONE or bypass Gate 1.
    assert.equal(canTransitionTaskState('RUNNING', 'DONE'), false);
    assert.equal(canTransitionTaskState('RUNNING', 'VERIFYING_BLIND_QA'), false);
    assert.equal(canTransitionTaskState('RUNNING', 'MERGING'), false);
    assert.equal(canTransitionTaskState('PENDING', 'DONE'), false);
    assert.equal(canTransitionTaskState('READY', 'DONE'), false);
    assert.equal(canTransitionTaskState('LOCK_WAITING', 'DONE'), false);

    assert.throws(
      () => assertValidTaskTransition('RUNNING', 'DONE', 'task-1'),
      (error: unknown) => {
        assert.ok(error instanceof InvalidStateTransitionError);
        assert.equal(error.code, 'FORBIDDEN_DIRECT_DONE');
        assert.equal(error.from, 'RUNNING');
        assert.equal(error.to, 'DONE');
        assert.equal(error.taskId, 'task-1');
        return true;
      },
    );

    // Self-transitions and transitions out of terminal states are strictly forbidden.
    assert.throws(
      () => assertValidTaskTransition('READY', 'READY', 'task-2'),
      InvalidStateTransitionError,
    );
    for (const terminal of TERMINAL_TASK_STATES) {
      assert.equal(isTerminalTaskState(terminal), true);
      assert.deepEqual(getAllowedNextTaskStates(terminal), []);
      assert.throws(
        () => assertValidTaskTransition(terminal, 'READY', 'task-term'),
        InvalidStateTransitionError,
      );
    }

    assert.equal(Object.keys(TASK_STATE_TRANSITIONS).length, 12);
  });

  it('tracks full transition history in TaskFsm and blocks invalid jumps', () => {
    const fsm = new TaskFsm('t-alpha');
    assert.equal(fsm.state, 'PENDING');
    assert.equal(fsm.isTerminal(), false);

    fsm.transition('READY', 'Dependencies satisfied');
    fsm.transition('RUNNING', 'Worker dispatched');

    assert.throws(() => fsm.transition('DONE', 'Worker claims done'), InvalidStateTransitionError);
    assert.equal(fsm.state, 'RUNNING');

    fsm.transition('VERIFYING_SCRIPT', 'Receipt SUBMITTED');
    fsm.transition('VERIFYING_BLIND_QA', 'Gate 1 passed');
    fsm.transition('DONE', 'Blind QA passed');

    assert.equal(fsm.isTerminal(), true);
    assert.equal(fsm.getHistory().length, 5);
    assert.deepEqual(
      fsm.getHistory().map((record) => `${record.from}->${record.to}`),
      [
        'PENDING->READY',
        'READY->RUNNING',
        'RUNNING->VERIFYING_SCRIPT',
        'VERIFYING_SCRIPT->VERIFYING_BLIND_QA',
        'VERIFYING_BLIND_QA->DONE',
      ],
    );
  });
});

describe('Milestone 15: 0-Token DAG Parallel Orchestrator Integration', () => {
  it('runs independent DAG nodes in parallel with 0 orchestrator LLM tokens and passes upstream file pointers', async () => {
    const tmpDir = createTempDir('agentboss-orch-dag-');
    try {
      const config = createTestConfig({ blindQaEnabled: false, maxConcurrency: 3 });
      const activeAtPeak = { current: 0, max: 0 };

      const mockWorker = new MockWorkerAdapter({
        handler: async (ctx) => {
          activeAtPeak.current += 1;
          activeAtPeak.max = Math.max(activeAtPeak.max, activeAtPeak.current);
          try {
            if (ctx.packet.taskId === 'fetch-a' || ctx.packet.taskId === 'fetch-b') {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 60);
              });
            }
            return {
              status: 'SUBMITTED',
              files: {
                [ctx.packet.expectedOutputs[0]!.path]: JSON.stringify({
                  taskId: ctx.packet.taskId,
                  inputsReceived: ctx.packet.inputs.map((item) => item.path),
                }),
              },
              metrics: {
                inputTokens: 100,
                outputTokens: 50,
                costUsd: 0.002,
              },
            };
          } finally {
            activeAtPeak.current -= 1;
          }
        },
      });

      const events: OrchestratorEvent[] = [];
      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        adapters: new WorkerAdapterRegistry([mockWorker]),
        skillPacks: {
          'generic-pack': createSkillPack({ blindQaEnabled: false }),
        },
        onEvent: (event) => {
          events.push(event);
        },
      });

      const plan: DagPlanInput = {
        goal: 'Run parallel fan-out and merge into final summary',
        tasks: [
          {
            id: 'fetch-a',
            title: 'Fetch A',
            goal: 'Produce dataset A JSON',
            skillPack: 'generic-pack',
            dependsOn: [],
            expectedOutputs: [{ path: 'out/a.json', format: 'json', description: 'Dataset A' }],
            writeScope: ['out/a.json'],
            acceptanceCriteria: ['Valid JSON output in out/a.json'],
          },
          {
            id: 'fetch-b',
            title: 'Fetch B',
            goal: 'Produce dataset B JSON',
            skillPack: 'generic-pack',
            dependsOn: [],
            expectedOutputs: [{ path: 'out/b.json', format: 'json', description: 'Dataset B' }],
            writeScope: ['out/b.json'],
            acceptanceCriteria: ['Valid JSON output in out/b.json'],
          },
          {
            id: 'merge-c',
            title: 'Merge C',
            goal: 'Combine datasets A and B into final summary',
            skillPack: 'generic-pack',
            dependsOn: ['fetch-a', 'fetch-b'],
            expectedOutputs: [{ path: 'out/final.json', format: 'json', description: 'Final JSON' }],
            writeScope: ['out/final.json'],
            acceptanceCriteria: ['Valid merged JSON output'],
          },
        ],
      };

      const result = await orchestrator.runPlan(plan, { runId: 'run-dag-parallel' });

      assert.equal(result.status, 'COMPLETED');
      assert.equal(activeAtPeak.max, 2, 'fetch-a and fetch-b must execute concurrently');
      assert.equal(result.budget.orchestratorLlmTokens, 0);
      assert.equal(result.budget.orchestratorLlmUsd, 0);
      assert.equal(result.tasks['fetch-a']?.state, 'DONE');
      assert.equal(result.tasks['fetch-b']?.state, 'DONE');
      assert.equal(result.tasks['merge-c']?.state, 'DONE');

      const mergeCall = mockWorker.getCalls().find((call) => call.taskId === 'merge-c');
      assert.ok(mergeCall !== undefined);
      assert.ok(mergeCall.packet.estimatedTokens <= 500);
      const mergeInputPaths = mergeCall.packet.inputs.map((item) => item.path).sort();
      assert.deepEqual(mergeInputPaths, ['out/a.json', 'out/b.json']);
      assert.ok(mergeCall.packet.inputs.every((item) => item.readOnly === true));

      const blackboard = RunBlackboard.open({ projectRoot: tmpDir, runId: 'run-dag-parallel' });
      const persisted = blackboard.loadState();
      assert.ok(persisted !== undefined);
      assert.equal(persisted.status, 'COMPLETED');
      assert.equal(persisted.tasks['merge-c']?.state, 'DONE');
      assert.ok(events.some((event) => event.type === 'run_started'));
      assert.ok(events.some((event) => event.type === 'run_completed'));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('short-circuits Gate 1 rejection without invoking Gate 2 Blind QA, then auto-escalates and succeeds', async () => {
    const tmpDir = createTempDir('agentboss-orch-gate1-');
    try {
      const config = createTestConfig({ blindQaEnabled: true, autoEscalateOnRetry: true });
      const router = new ModelRouter(config);

      let blindQaCalls = 0;
      const llmClient = new UnifiedLlmClient({
        mockResponder: async (): Promise<LlmChatResponse> => {
          blindQaCalls += 1;
          return makeMockLlmResponse(
            JSON.stringify({
              verdict: 'PASS',
              score: 96,
              defects: [],
              summary: 'Valid JSON payload meets acceptance criteria.',
            }),
          );
        },
      });

      const mockWorker = new MockWorkerAdapter({
        scripts: {
          'json-task': [
            {
              status: 'SUBMITTED',
              files: { 'out/data.json': '{ malformed json !!!' },
              metrics: { inputTokens: 80, outputTokens: 40, costUsd: 0.001 },
            },
            {
              status: 'SUBMITTED',
              files: { 'out/data.json': '{"ok":true,"count":42}\n' },
              metrics: { inputTokens: 90, outputTokens: 45, costUsd: 0.004 },
            },
          ],
        },
      });

      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        router,
        adapters: [mockWorker],
        blindQa: new BlindQaVerifier({ llmClient, router }),
        skillPacks: {
          'json-pack': createSkillPack({
            id: 'json-pack',
            blindQaEnabled: true,
            scriptChecks: [{ type: 'json_valid', path: 'out/data.json', requiredKeys: ['ok', 'count'] }],
          }),
        },
      });

      const result = await orchestrator.runPlan(
        {
          goal: 'Generate valid JSON report',
          tasks: [
            {
              id: 'json-task',
              title: 'Generate JSON',
              goal: 'Write valid JSON with ok and count fields',
              skillPack: 'json-pack',
              expectedOutputs: [{ path: 'out/data.json', format: 'json' }],
              writeScope: ['out/data.json'],
              acceptanceCriteria: ['Valid JSON with ok and count'],
            },
          ],
        },
        { runId: 'run-gate1-skip-qa' },
      );

      assert.equal(result.status, 'COMPLETED');
      assert.equal(result.tasks['json-task']?.state, 'DONE');
      assert.equal(result.tasks['json-task']?.attempt, 2);
      assert.equal(result.tasks['json-task']?.tier, 'tier-2');
      // Blind QA MUST only have been called once (on attempt 2), NEVER on attempt 1!
      assert.equal(blindQaCalls, 1);

      const calls = mockWorker.getCalls();
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.tier, 'tier-1');
      assert.equal(calls[1]?.tier, 'tier-2');
      assert.ok(calls[1]?.packet.lastRejection?.includes('Gate 1 rejected'));
      assert.equal(result.budget.orchestratorLlmTokens, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects via Gate 2 Blind QA behind the Iron Curtain, auto-escalates tier-1 -> tier-2, and passes on retry', async () => {
    const tmpDir = createTempDir('agentboss-orch-gate2-');
    try {
      const config = createTestConfig({ blindQaEnabled: true, autoEscalateOnRetry: true });
      const router = new ModelRouter(config);

      const secretExcuse = 'SECRET_WORKER_EXCUSE_DO_NOT_LEAK_TO_BLIND_QA';
      const secretLogLine = 'INTERNAL_WORKER_CHAIN_OF_THOUGHT_99999';
      const capturedQaPrompts: string[] = [];

      let qaAttempt = 0;
      const llmClient = new UnifiedLlmClient({
        mockResponder: async (request: LlmChatRequest): Promise<LlmChatResponse> => {
          qaAttempt += 1;
          const fullPrompt = request.messages
            .map((msg) => (typeof msg.content === 'string' ? msg.content : ''))
            .join('\n');
          capturedQaPrompts.push(fullPrompt);

          if (qaAttempt === 1) {
            return makeMockLlmResponse(
              JSON.stringify({
                verdict: 'REJECT',
                score: 35,
                defects: ['Draft contains unverified claims and lacks concrete metrics'],
                summary: 'Insufficient evidence in draft.',
              }),
              request.profile.model,
              0.001,
            );
          }

          return makeMockLlmResponse(
            JSON.stringify({
              verdict: 'PASS',
              score: 94,
              defects: [],
              summary: 'Revised document satisfies all acceptance criteria.',
            }),
            request.profile.model,
            0.003,
          );
        },
      });

      const mockWorker = new MockWorkerAdapter({
        scripts: {
          'write-doc': [
            {
              status: 'SUBMITTED',
              files: { 'docs/spec.md': '# Draft\n\nSome vague claims.\n' },
              summary: `Worker says: ${secretExcuse}`,
              logContent: secretLogLine,
              metrics: { inputTokens: 100, outputTokens: 60, costUsd: 0.001 },
            },
            {
              status: 'SUBMITTED',
              files: { 'docs/spec.md': '# Verified Spec\n\nLatency: 12ms p99, Throughput: 5000 rps.\n' },
              summary: 'Updated with concrete metrics.',
              metrics: { inputTokens: 140, outputTokens: 80, costUsd: 0.006 },
            },
          ],
        },
      });

      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        router,
        adapters: [mockWorker],
        blindQa: new BlindQaVerifier({ llmClient, router }),
        skillPacks: {
          'doc-pack': createSkillPack({ id: 'doc-pack', blindQaEnabled: true }),
        },
      });

      const result = await orchestrator.runPlan(
        {
          goal: 'Produce verified technical spec',
          tasks: [
            {
              id: 'write-doc',
              title: 'Write Spec',
              goal: 'Write a concrete technical spec with benchmarks',
              skillPack: 'doc-pack',
              expectedOutputs: [{ path: 'docs/spec.md', format: 'markdown' }],
              writeScope: ['docs/spec.md'],
              acceptanceCriteria: ['Include concrete latency and throughput numbers'],
            },
          ],
        },
        { runId: 'run-gate2-escalate' },
      );

      assert.equal(result.status, 'COMPLETED');
      assert.equal(qaAttempt, 2);
      assert.equal(capturedQaPrompts.length, 2);
      for (const prompt of capturedQaPrompts) {
        assert.equal(prompt.includes(secretExcuse), false, 'Blind QA must never see worker summary/excuse');
        assert.equal(prompt.includes(secretLogLine), false, 'Blind QA must never see raw worker logs');
      }

      const calls = mockWorker.getCalls();
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.tier, 'tier-1');
      assert.equal(calls[1]?.tier, 'tier-2');
      assert.ok(calls[1]?.packet.lastRejection?.includes('unverified claims'));
      assert.equal(result.budget.orchestratorLlmTokens, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serializes overlapping writeScopes via LOCK_WAITING while running disjoint tasks in parallel', async () => {
    const tmpDir = createTempDir('agentboss-orch-lock-');
    try {
      const config = createTestConfig({ blindQaEnabled: false, maxConcurrency: 4 });
      const windows = new Map<string, { start: number; end: number }>();

      const mockWorker = new MockWorkerAdapter({
        handler: async (ctx) => {
          const start = Date.now();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 75);
          });
          const end = Date.now();
          windows.set(ctx.packet.taskId, { start, end });
          return {
            status: 'SUBMITTED',
            files: {
              [ctx.packet.expectedOutputs[0]!.path]: `written by ${ctx.packet.taskId}\n`,
            },
          };
        },
      });

      const stateTransitions: Array<{ taskId: string; from: TaskState; to: TaskState }> = [];
      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        adapters: [mockWorker],
        skillPacks: {
          'lock-pack': createSkillPack({
            id: 'lock-pack',
            isolation: 'write-scope-lock',
            blindQaEnabled: false,
          }),
        },
        onEvent: (event) => {
          if (event.type === 'task_state_changed') {
            stateTransitions.push({
              taskId: event.taskId,
              from: event.from,
              to: event.to,
            });
          }
        },
      });

      const result = await orchestrator.runPlan(
        {
          goal: 'Verify writeScope serialization and disjoint concurrency',
          tasks: [
            {
              id: 'shared-1',
              title: 'Shared Writer 1',
              goal: 'Write shared/a.txt',
              skillPack: 'lock-pack',
              expectedOutputs: [{ path: 'shared/a.txt', format: 'text' }],
              writeScope: ['shared/**'],
              acceptanceCriteria: ['shared/a.txt exists'],
            },
            {
              id: 'shared-2',
              title: 'Shared Writer 2',
              goal: 'Write shared/b.txt',
              skillPack: 'lock-pack',
              expectedOutputs: [{ path: 'shared/b.txt', format: 'text' }],
              writeScope: ['shared/b.txt'],
              acceptanceCriteria: ['shared/b.txt exists'],
            },
            {
              id: 'disjoint-3',
              title: 'Disjoint Writer 3',
              goal: 'Write isolated/c.txt',
              skillPack: 'lock-pack',
              expectedOutputs: [{ path: 'isolated/c.txt', format: 'text' }],
              writeScope: ['isolated/c.txt'],
              acceptanceCriteria: ['isolated/c.txt exists'],
            },
          ],
        },
        { runId: 'run-lock-serialize' },
      );

      assert.equal(result.status, 'COMPLETED');
      const w1 = windows.get('shared-1');
      const w2 = windows.get('shared-2');
      const w3 = windows.get('disjoint-3');
      assert.ok(w1 !== undefined && w2 !== undefined && w3 !== undefined);

      // shared-1 and shared-2 have overlapping scopes ('shared/**' vs 'shared/b.txt') -> strictly serialized.
      assert.ok(
        w2.start >= w1.end - 5 || w1.start >= w2.end - 5,
        `Overlapping tasks must not run concurrently: w1=${JSON.stringify(w1)}, w2=${JSON.stringify(w2)}`,
      );
      // disjoint-3 overlaps with neither -> must overlap in wall-clock time with shared-1.
      assert.ok(
        w3.start < w1.end && w1.start < w3.end,
        `Disjoint task should run concurrently with shared-1: w1=${JSON.stringify(w1)}, w3=${JSON.stringify(w3)}`,
      );

      // shared-2 must have passed through LOCK_WAITING -> READY.
      const lockWaitEvents = stateTransitions.filter(
        (tr) => tr.taskId === 'shared-2' && tr.to === 'LOCK_WAITING',
      );
      assert.ok(lockWaitEvents.length >= 1, 'Expected shared-2 to enter LOCK_WAITING');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('trips circuit breaker immediately when run maxTotalUsd is exceeded and prevents downstream dispatch', async () => {
    const tmpDir = createTempDir('agentboss-orch-budget-');
    try {
      const config = createTestConfig({
        maxTotalUsd: 0.1,
        blindQaEnabled: false,
        maxConcurrency: 1,
      });

      const mockWorker = new MockWorkerAdapter({
        scripts: {
          'expensive-1': {
            status: 'SUBMITTED',
            files: { 'out/step1.txt': 'expensive output\n' },
            metrics: { inputTokens: 5000, outputTokens: 2000, costUsd: 0.12 },
          },
          'never-run-2': {
            status: 'SUBMITTED',
            files: { 'out/step2.txt': 'should never be created\n' },
            metrics: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
          },
        },
      });

      const circuitBreakEvents: OrchestratorEvent[] = [];
      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        adapters: [mockWorker],
        skillPacks: {
          'budget-pack': createSkillPack({ id: 'budget-pack', blindQaEnabled: false }),
        },
        onEvent: (event) => {
          if (event.type === 'circuit_breaker_tripped') {
            circuitBreakEvents.push(event);
          }
        },
      });

      const result = await orchestrator.runPlan(
        {
          goal: 'Verify hard run budget circuit breaker',
          tasks: [
            {
              id: 'expensive-1',
              title: 'Expensive Step',
              goal: 'Spend over maxTotalUsd',
              skillPack: 'budget-pack',
              expectedOutputs: [{ path: 'out/step1.txt', format: 'text' }],
              writeScope: ['out/step1.txt'],
              acceptanceCriteria: ['step1 created'],
            },
            {
              id: 'never-run-2',
              title: 'Downstream Step',
              goal: 'Should be halted by circuit breaker',
              skillPack: 'budget-pack',
              dependsOn: ['expensive-1'],
              expectedOutputs: [{ path: 'out/step2.txt', format: 'text' }],
              writeScope: ['out/step2.txt'],
              acceptanceCriteria: ['step2 created'],
            },
          ],
        },
        { runId: 'run-budget-break' },
      );

      assert.equal(result.status, 'CIRCUIT_BROKEN');
      assert.equal(result.budget.circuitBroken, true);
      assert.equal(result.tasks['expensive-1']?.state, 'CIRCUIT_BROKEN');
      assert.equal(result.tasks['never-run-2']?.state, 'CIRCUIT_BROKEN');
      assert.equal(mockWorker.getCalls().length, 1);
      assert.equal(existsSync(path.join(tmpDir, 'out/step2.txt')), false);
      assert.ok(circuitBreakEvents.length >= 1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('triggers Tier-2 Arbitrator at most once when retries exhaust: approves final retry or terminates with CIRCUIT_BROKEN', async () => {
    const tmpDir = createTempDir('agentboss-orch-arb-');
    try {
      const config = createTestConfig({
        maxRetries: 1,
        blindQaEnabled: false,
        arbitratorEnabled: true,
        autoEscalateOnRetry: false,
      });
      const router = new ModelRouter(config);

      // Sub-scenario A: Arbitrator grants ESCALATE_RETRY, attempt 3 succeeds on tier-2!
      let arbCallsA = 0;
      const llmClientA = new UnifiedLlmClient({
        mockResponder: async (): Promise<LlmChatResponse> => {
          arbCallsA += 1;
          return makeMockLlmResponse(
            JSON.stringify({
              action: 'ESCALATE_RETRY',
              targetTier: 'tier-2',
              guidance: 'Write valid JSON object with status=fixed',
              reason: 'Tier-1 failed twice on JSON syntax; one escalated attempt is worthwhile.',
              confidence: 88,
            }),
            'mock-tier2-pro',
            0.005,
          );
        },
      });

      const workerA = new MockWorkerAdapter({
        scripts: {
          'flaky-task': [
            { status: 'SUBMITTED', files: { 'out/a.json': 'not-json-1' } },
            { status: 'SUBMITTED', files: { 'out/a.json': 'not-json-2' } },
            { status: 'SUBMITTED', files: { 'out/a.json': '{"status":"fixed"}\n' } },
          ],
        },
      });

      const orchA = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        router,
        adapters: [workerA],
        arbitrator: new ExceptionArbitrator({ llmClient: llmClientA, router }),
        skillPacks: {
          'arb-pack': createSkillPack({ id: 'arb-pack', maxRetries: 1, blindQaEnabled: false }),
        },
      });

      const resA = await orchA.runPlan(
        {
          goal: 'Recover flaky task via single arbitration',
          tasks: [
            {
              id: 'flaky-task',
              title: 'Flaky JSON Task',
              goal: 'Output valid JSON',
              skillPack: 'arb-pack',
              expectedOutputs: [{ path: 'out/a.json', format: 'json' }],
              writeScope: ['out/a.json'],
              acceptanceCriteria: ['Valid JSON file'],
            },
          ],
        },
        { runId: 'run-arb-recover' },
      );

      assert.equal(resA.status, 'COMPLETED');
      assert.equal(arbCallsA, 1);
      assert.equal(resA.tasks['flaky-task']?.state, 'DONE');
      assert.equal(resA.tasks['flaky-task']?.arbitrationUsed, true);
      assert.equal(workerA.getCalls().length, 3);
      assert.equal(workerA.getCalls()[2]?.tier, 'tier-2');
      assert.ok(workerA.getCalls()[2]?.packet.lastRejection?.includes('status=fixed'));

      // Sub-scenario B: Arbitrator grants final retry, attempt 3 STILL fails -> NO 2nd arbitration, CIRCUIT_BROKEN, downstream FAILED.
      let arbCallsB = 0;
      const llmClientB = new UnifiedLlmClient({
        mockResponder: async (): Promise<LlmChatResponse> => {
          arbCallsB += 1;
          return makeMockLlmResponse(
            JSON.stringify({
              action: 'GUIDED_RETRY',
              guidance: 'Try one last time with clean JSON',
              reason: 'Allow single final guided retry',
            }),
            'mock-tier2-pro',
            0.005,
          );
        },
      });

      const workerB = new MockWorkerAdapter({
        scripts: {
          'doomed-task': { status: 'FAILED', summary: 'Persistent execution failure' },
        },
      });

      const orchB = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        router,
        adapters: [workerB],
        arbitrator: new ExceptionArbitrator({ llmClient: llmClientB, router }),
        skillPacks: {
          'arb-pack': createSkillPack({ id: 'arb-pack', maxRetries: 1, blindQaEnabled: false }),
        },
      });

      const resB = await orchB.runPlan(
        {
          goal: 'Verify arbitration strictly capped at 1 and downstream marks FAILED',
          tasks: [
            {
              id: 'doomed-task',
              title: 'Doomed Task',
              goal: 'Always fails',
              skillPack: 'arb-pack',
              expectedOutputs: [{ path: 'out/b.json', format: 'json' }],
              writeScope: ['out/b.json'],
              acceptanceCriteria: ['Valid JSON'],
            },
            {
              id: 'downstream-task',
              title: 'Downstream Task',
              goal: 'Depends on doomed task',
              skillPack: 'arb-pack',
              dependsOn: ['doomed-task'],
              expectedOutputs: [{ path: 'out/c.json', format: 'json' }],
              writeScope: ['out/c.json'],
              acceptanceCriteria: ['Valid JSON'],
            },
          ],
        },
        { runId: 'run-arb-exhausted' },
      );

      assert.equal(resB.status, 'CIRCUIT_BROKEN');
      assert.equal(arbCallsB, 1, 'Arbitrator must be invoked at most once per task');
      assert.equal(workerB.getCalls().length, 3);
      assert.equal(resB.tasks['doomed-task']?.state, 'CIRCUIT_BROKEN');
      assert.equal(resB.tasks['downstream-task']?.state, 'FAILED');

      // Sub-scenario C: Arbitrator rules ABORT_CIRCUIT_BREAK -> no final retry dispatched.
      let arbCallsC = 0;
      const llmClientC = new UnifiedLlmClient({
        mockResponder: async (): Promise<LlmChatResponse> => {
          arbCallsC += 1;
          return makeMockLlmResponse(
            JSON.stringify({
              action: 'ABORT_CIRCUIT_BREAK',
              reason: 'Unrecoverable external dependency outage; aborting immediately.',
            }),
            'mock-tier2-pro',
            0.005,
          );
        },
      });

      const workerC = new MockWorkerAdapter({
        scripts: {
          'abort-task': { status: 'BLOCKED', blockReason: 'Upstream service permanently unavailable' },
        },
      });

      const orchC = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        router,
        adapters: [workerC],
        arbitrator: new ExceptionArbitrator({ llmClient: llmClientC, router }),
        skillPacks: {
          'arb-pack': createSkillPack({ id: 'arb-pack', maxRetries: 0, blindQaEnabled: false }),
        },
      });

      const resC = await orchC.runPlan(
        {
          goal: 'Abort immediately when Arbitrator returns ABORT_CIRCUIT_BREAK',
          tasks: [
            {
              id: 'abort-task',
              title: 'Aborted Task',
              goal: 'Blocked permanently',
              skillPack: 'arb-pack',
              expectedOutputs: [{ path: 'out/d.json', format: 'json' }],
              writeScope: ['out/d.json'],
              acceptanceCriteria: ['Valid JSON'],
            },
          ],
        },
        { runId: 'run-arb-abort' },
      );

      assert.equal(resC.status, 'CIRCUIT_BROKEN');
      assert.equal(arbCallsC, 1);
      assert.equal(workerC.getCalls().length, 1);
      assert.equal(resC.tasks['abort-task']?.state, 'CIRCUIT_BROKEN');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('isolates parallel code tasks with real Git Worktrees, handles merge conflicts cleanly, and leaves zero stray worktrees/branches', async () => {
    const repoDir = initTempGitRepo('agentboss-orch-wt-');
    try {
      const config = createTestConfig({
        blindQaEnabled: false,
        maxConcurrency: 2,
        maxRetries: 2,
      });

      // Scenario 1: Two tasks edit different files concurrently in separate worktrees and merge cleanly.
      const cleanWorker = new MockWorkerAdapter({
        handler: async (ctx) => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 40);
          });
          const files: Record<string, string> =
            ctx.packet.taskId === 'feat-alpha'
              ? { 'src/alpha.ts': 'export const alpha = 1;\n' }
              : { 'src/beta.ts': 'export const beta = 2;\n' };
          return {
            status: 'SUBMITTED',
            files,
          };
        },
      });

      const orchClean = new DeterministicOrchestrator({
        projectRoot: repoDir,
        config,
        adapters: [cleanWorker],
        skillPacks: {
          'code-pack': createSkillPack({
            id: 'code-pack',
            isolation: 'git-worktree',
            blindQaEnabled: false,
          }),
        },
      });

      const cleanRes = await orchClean.runPlan(
        {
          goal: 'Merge two parallel worktree features cleanly',
          tasks: [
            {
              id: 'feat-alpha',
              title: 'Alpha Feature',
              goal: 'Add src/alpha.ts',
              skillPack: 'code-pack',
              expectedOutputs: [{ path: 'src/alpha.ts', format: 'code' }],
              writeScope: ['src/alpha.ts'],
              acceptanceCriteria: ['src/alpha.ts exports alpha'],
            },
            {
              id: 'feat-beta',
              title: 'Beta Feature',
              goal: 'Add src/beta.ts',
              skillPack: 'code-pack',
              expectedOutputs: [{ path: 'src/beta.ts', format: 'code' }],
              writeScope: ['src/beta.ts'],
              acceptanceCriteria: ['src/beta.ts exports beta'],
            },
          ],
        },
        { runId: 'run-wt-clean' },
      );

      assert.equal(cleanRes.status, 'COMPLETED');
      assert.equal(readFileSync(path.join(repoDir, 'src/alpha.ts'), 'utf8'), 'export const alpha = 1;\n');
      assert.equal(readFileSync(path.join(repoDir, 'src/beta.ts'), 'utf8'), 'export const beta = 2;\n');

      const wtCheckClean = new GitWorktreeManager({ projectRoot: repoDir, runId: 'run-wt-clean' });
      assert.deepEqual(await wtCheckClean.listRunBranches(), []);
      assert.equal((await wtCheckClean.listRegisteredWorktrees()).length, 1);

      // Scenario 2: Two tasks concurrently edit the same line of shared.txt -> second hits MERGING conflict,
      // aborts merge cleanly, retries on top of updated HEAD, and merges successfully!
      let conflictWorkerStarted = 0;
      let releaseBoth: (() => void) | undefined;
      const bothStarted = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });

      const conflictWorker = new MockWorkerAdapter({
        handler: async (ctx) => {
          if (ctx.packet.attempt === 1) {
            conflictWorkerStarted += 1;
            if (conflictWorkerStarted === 2) {
              releaseBoth?.();
            }
            // Wait briefly so both attempt-1 worktrees branch off the same base commit.
            await Promise.race([
              bothStarted,
              new Promise<void>((resolve) => {
                setTimeout(resolve, 250);
              }),
            ]);
            if (ctx.packet.taskId === 'edit-two') {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 50);
              });
            }
            return {
              status: 'SUBMITTED',
              files: {
                'shared.txt': `line-1: modified by ${ctx.packet.taskId}\nline-2: keep\n`,
              },
            };
          }

          // Attempt 2 (after merge conflict): preserve existing line-1 from updated HEAD and append line-3!
          const currentContent = readFileSync(path.join(ctx.workingDir, 'shared.txt'), 'utf8');
          return {
            status: 'SUBMITTED',
            files: {
              'shared.txt': `${currentContent}line-3: rebased by ${ctx.packet.taskId}\n`,
            },
          };
        },
      });

      const orchConflict = new DeterministicOrchestrator({
        projectRoot: repoDir,
        config,
        adapters: [conflictWorker],
        skillPacks: {
          'code-pack': createSkillPack({
            id: 'code-pack',
            isolation: 'git-worktree',
            blindQaEnabled: false,
          }),
        },
      });

      const conflictRes = await orchConflict.runPlan(
        {
          goal: 'Recover from parallel worktree merge conflict via automatic rollback & retry',
          tasks: [
            {
              id: 'edit-one',
              title: 'Edit One',
              goal: 'Update shared.txt line 1',
              skillPack: 'code-pack',
              expectedOutputs: [{ path: 'shared.txt', format: 'text' }],
              writeScope: ['shared.txt'],
              acceptanceCriteria: ['shared.txt updated'],
            },
            {
              id: 'edit-two',
              title: 'Edit Two',
              goal: 'Update shared.txt cleanly',
              skillPack: 'code-pack',
              expectedOutputs: [{ path: 'shared.txt', format: 'text' }],
              writeScope: ['shared.txt'],
              acceptanceCriteria: ['shared.txt updated'],
            },
          ],
        },
        { runId: 'run-wt-conflict' },
      );

      assert.equal(conflictRes.status, 'COMPLETED');
      const finalShared = readFileSync(path.join(repoDir, 'shared.txt'), 'utf8');
      assert.ok(finalShared.includes('modified by'));
      assert.ok(finalShared.includes('rebased by'));

      const wtCheckConflict = new GitWorktreeManager({
        projectRoot: repoDir,
        runId: 'run-wt-conflict',
      });
      assert.deepEqual(await wtCheckConflict.listRunBranches(), []);
      assert.equal((await wtCheckConflict.listRegisteredWorktrees()).length, 1);
      const repoStatus = await wtCheckConflict.verifyRepository();
      assert.equal(repoStatus.isTrackedClean, true);
      assert.equal(repoStatus.hasMergeHead, false);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('circuit-breaks immediately on LoopBreaker tripped and supports resuming from persisted state.json', async () => {
    const tmpDir = createTempDir('agentboss-orch-resume-');
    try {
      const config = createTestConfig({ blindQaEnabled: false, arbitratorEnabled: false });

      // Part 1: LoopBreaker tripped -> immediate CIRCUIT_BROKEN without retrying.
      const loopWorker = new MockWorkerAdapter({
        scripts: {
          'loop-task': {
            status: 'FAILED',
            summary: 'LoopBreaker tripped: repeated identical tool error 3 times',
            blockReason: 'LoopBreaker tripped',
          },
        },
      });

      const loopOrch = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        adapters: [loopWorker],
        skillPacks: {
          'generic-pack': createSkillPack({ blindQaEnabled: false }),
        },
      });

      const loopRes = await loopOrch.runPlan(
        {
          goal: 'Halt immediately on LoopBreaker tripped',
          tasks: [
            {
              id: 'loop-task',
              title: 'Looping Task',
              goal: 'Trigger loop breaker',
              skillPack: 'generic-pack',
              expectedOutputs: [{ path: 'out/loop.txt', format: 'text' }],
              writeScope: ['out/loop.txt'],
              acceptanceCriteria: ['Output exists'],
            },
          ],
        },
        { runId: 'run-loop-break' },
      );

      assert.equal(loopRes.status, 'CIRCUIT_BROKEN');
      assert.equal(loopRes.tasks['loop-task']?.state, 'CIRCUIT_BROKEN');
      assert.equal(loopWorker.getCalls().length, 1);

      // Part 2: Resume from persisted state.json where step-1 is already DONE and step-2 was interrupted in RUNNING.
      const resumeRunId = 'run-resume-demo';
      mkdirSync(path.join(tmpDir, 'out'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'out/step1.txt'), 'already done content\n', 'utf8');

      const blackboard = RunBlackboard.open({ projectRoot: tmpDir, runId: resumeRunId });
      const step1Artifact = blackboard.recordArtifact('out/step1.txt', 'Step 1 done');
      const seededLedger = BudgetLedger.fromConfig(resumeRunId, config);
      seededLedger.recordDeterministicOp('orchestrator-start');

      const resumePlan: DagPlanInput = {
        goal: 'Resume interrupted run without redoing completed tasks',
        tasks: [
          {
            id: 'step-1',
            title: 'Step 1',
            goal: 'Produce step1.txt',
            skillPack: 'generic-pack',
            expectedOutputs: [{ path: 'out/step1.txt', format: 'text' }],
            writeScope: ['out/step1.txt'],
            acceptanceCriteria: ['step1.txt exists'],
          },
          {
            id: 'step-2',
            title: 'Step 2',
            goal: 'Produce step2.txt from step1',
            skillPack: 'generic-pack',
            dependsOn: ['step-1'],
            expectedOutputs: [{ path: 'out/step2.txt', format: 'text' }],
            writeScope: ['out/step2.txt'],
            acceptanceCriteria: ['step2.txt exists'],
          },
        ],
      };

      const now = new Date().toISOString();
      blackboard.saveState({
        runId: resumeRunId,
        goal: resumePlan.goal,
        status: 'RUNNING',
        createdAt: now,
        updatedAt: now,
        tasks: {
          'step-1': {
            taskId: 'step-1',
            state: 'DONE',
            attempt: 1,
            tier: 'tier-1',
            artifacts: [step1Artifact],
            arbitrationUsed: false,
            updatedAt: now,
          },
          'step-2': {
            taskId: 'step-2',
            state: 'RUNNING',
            attempt: 1,
            tier: 'tier-1',
            artifacts: [],
            arbitrationUsed: false,
            updatedAt: now,
          },
        },
        budget: seededLedger.getSnapshot(),
      });

      const resumeWorker = new MockWorkerAdapter();
      const resumeOrch = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        adapters: [resumeWorker],
        scriptGate: new ScriptGateVerifier(),
        skillPacks: {
          'generic-pack': createSkillPack({ blindQaEnabled: false }),
        },
      });

      const resumeRes = await resumeOrch.runPlan(resumePlan, {
        runId: resumeRunId,
        resumeFromSnapshot: true,
      });

      assert.equal(resumeRes.status, 'COMPLETED');
      assert.equal(resumeRes.tasks['step-1']?.state, 'DONE');
      assert.equal(resumeRes.tasks['step-2']?.state, 'DONE');
      // step-1 MUST NOT be re-executed; only step-2 runs!
      assert.deepEqual(
        resumeWorker.getCalls().map((call) => call.taskId),
        ['step-2'],
      );
      assert.deepEqual(
        resumeWorker.getCalls()[0]?.packet.inputs.map((item) => item.path),
        ['out/step1.txt'],
      );
      assert.equal(resumeRes.budget.orchestratorLlmTokens, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Audit Hardening #3: physically isolates task-sandbox workers, keeps failed attempts out of projectRoot, promotes verified outputs, and cleans sandbox dirs', async () => {
    const tmpDir = createTempDir('audit-task-sandbox');
    try {
      mkdirSync(path.join(tmpDir, 'inputs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'inputs', 'source.txt'), 'original-input-data\n', 'utf8');

      const config = createTestConfig({ blindQaEnabled: false, maxRetries: 1 });
      const observedWorkingDirs: string[] = [];

      const worker = new MockWorkerAdapter({
        handler: async (ctx) => {
          observedWorkingDirs.push(ctx.workingDir);
          // Sandbox workingDir must be isolated inside .agentboss/runs/<runId>/sandboxes/ and NOT projectRoot!
          assert.notEqual(path.resolve(ctx.workingDir), path.resolve(tmpDir));
          assert.match(ctx.workingDir.replaceAll('\\', '/'), /\/sandboxes\//u);
          // Staged input file must be readable inside the sandbox!
          assert.equal(
            readFileSync(path.join(ctx.workingDir, 'inputs', 'source.txt'), 'utf8'),
            'original-input-data\n',
          );

          if (ctx.packet.attempt === 1) {
            // Attempt 1 writes an empty file -> Gate 1 fails; projectRoot must remain untouched!
            return {
              status: 'SUBMITTED',
              files: { 'out/sandbox-result.txt': '   ' },
              summary: 'Blank attempt 1',
            };
          }

          return {
            status: 'SUBMITTED',
            files: { 'out/sandbox-result.txt': 'verified-sandbox-output\n' },
            summary: 'Clean attempt 2',
          };
        },
      });

      const orchestrator = new DeterministicOrchestrator({
        projectRoot: tmpDir,
        config,
        adapters: [worker],
        scriptGate: new ScriptGateVerifier(),
        skillPacks: {
          'sandbox-pack': createSkillPack({
            id: 'sandbox-pack',
            isolation: 'task-sandbox',
            blindQaEnabled: false,
          }),
        },
      });

      const plan: DagPlanInput = {
        goal: 'Verify real physical task-sandbox isolation',
        tasks: [
          {
            id: 'isolated-task',
            title: 'Isolated Sandbox Task',
            goal: 'Process input inside sandbox and emit verified output',
            skillPack: 'sandbox-pack',
            engine: 'mock',
            isolation: 'task-sandbox',
            inputs: [{ path: 'inputs/source.txt', summary: 'Source input', readOnly: true }],
            expectedOutputs: [{ path: 'out/sandbox-result.txt', format: 'text' }],
            writeScope: ['out/**'],
            acceptanceCriteria: ['out/sandbox-result.txt contains verified output'],
          },
        ],
      };

      const result = await orchestrator.runPlan(plan, { runId: 'run-sandbox-iso' });
      assert.equal(result.status, 'COMPLETED');
      assert.equal(observedWorkingDirs.length, 2);
      assert.equal(
        readFileSync(path.join(tmpDir, 'out', 'sandbox-result.txt'), 'utf8'),
        'verified-sandbox-output\n',
      );
      // All sandbox directories must be completely cleaned up in finally!
      for (const dir of observedWorkingDirs) {
        assert.equal(existsSync(dir), false, `Sandbox dir leaked: ${dir}`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
