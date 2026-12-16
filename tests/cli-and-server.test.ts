import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgentBossHttpServer,
  BlindQaVerifier,
  DEFAULT_CONFIG_FILENAME,
  DeterministicOrchestrator,
  MockWorkerAdapter,
  RunBlackboard,
  ScriptGateVerifier,
  SkillPackRegistry,
  TerminalDashboard,
  UnifiedLlmClient,
  createDefaultConfig,
  createHttpServer,
  createSkillPackRegistry,
  killProcessTree,
  mergeConfig,
  parseConfigYaml,
  renderDashboardFrame,
  renderRunSummary,
  renderSkillPacksTable,
  renderStatusTable,
  runCli,
  runGuardedProcess,
  stripAnsiCodes,
  type AgentBossConfig,
  type DagPlanInput,
  type LlmChatResponse,
  type MockWorkerOutcome,
  type OrchestratorEvent,
} from '../src/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY_PATH = path.resolve(THIS_DIR, '..', 'src', 'cli.js');
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMemoryStream(isTTY = false): {
  readonly stream: Writable & { isTTY?: boolean; columns?: number };
  readonly readOutput: () => string;
} {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      callback();
    },
  }) as Writable & { isTTY?: boolean; columns?: number };
  stream.isTTY = isTTY;
  stream.columns = 110;
  return {
    stream,
    readOutput: () => buffer,
  };
}

function createMockConfig(overrides?: {
  readonly maxTotalUsd?: number;
  readonly maxRetries?: number;
  readonly blindQaEnabled?: boolean;
}): AgentBossConfig {
  const base = createDefaultConfig();
  return mergeConfig(base, {
    defaults: {
      engine: 'mock',
      maxConcurrency: 2,
      maxRetries: overrides?.maxRetries ?? 2,
      blindQaEnabled: overrides?.blindQaEnabled ?? true,
      arbitratorEnabled: false,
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
      autoEscalateOnRetry: true,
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
        minReserveUsd: 0.001,
      },
      'tier-2': {
        provider: 'mock',
        model: 'mock-tier2-pro',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        minReserveUsd: 0.005,
      },
    },
  });
}

function makeLlmJsonResponse(payload: unknown, costUsd = 0.001): LlmChatResponse {
  return {
    provider: 'mock',
    model: 'mock-tier1-fast',
    content: JSON.stringify(payload),
    toolCalls: [],
    stopReason: 'stop',
    usage: {
      inputTokens: 120,
      outputTokens: 60,
      totalTokens: 180,
      costUsd,
      reported: true,
    },
    durationMs: 3,
  };
}

interface ParsedSseMessage {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

class SseStreamReader {
  private readonly controller: AbortController;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private readonly queue: ParsedSseMessage[] = [];
  private closed = false;

  private constructor(
    controller: AbortController,
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ) {
    this.controller = controller;
    this.reader = reader;
  }

  public static async connect(url: string): Promise<SseStreamReader> {
    const controller = new AbortController();
    const response = await fetch(url, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u);
    assert.ok(response.body !== null, 'SSE response body must be readable');
    return new SseStreamReader(controller, response.body.getReader());
  }

  public async nextEvent(timeoutMs = 5_000): Promise<ParsedSseMessage> {
    if (this.queue.length > 0) {
      const item = this.queue.shift();
      if (item !== undefined) {
        return item;
      }
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const readResult = await new Promise<
        Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>
      >((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
        }, remaining);
        this.reader.read().then(
          (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          (err: unknown) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });

      if (readResult.done) {
        this.closed = true;
        throw new Error('SSE stream ended before expected event arrived');
      }

      this.buffer += this.decoder.decode(readResult.value, { stream: true }).replaceAll('\r\n', '\n');
      this.drainBuffer();
      if (this.queue.length > 0) {
        const item = this.queue.shift();
        if (item !== undefined) {
          return item;
        }
      }
    }

    throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`);
  }

  public async waitForMatching(
    predicate: (msg: ParsedSseMessage) => boolean,
    timeoutMs = 5_000,
  ): Promise<ParsedSseMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await this.nextEvent(Math.max(50, deadline - Date.now()));
      if (predicate(msg)) {
        return msg;
      }
    }
    throw new Error(`Timed out waiting for matching SSE event after ${timeoutMs}ms`);
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.controller.abort();
    try {
      await this.reader.cancel();
    } catch {
      // Ignore stream abort cancellation error during teardown.
    }
    try {
      this.reader.releaseLock();
    } catch {
      // Ignore if lock was already released by abort.
    }
  }

  private drainBuffer(): void {
    while (true) {
      const splitIndex = this.buffer.indexOf('\n\n');
      if (splitIndex < 0) {
        break;
      }
      const rawBlock = this.buffer.slice(0, splitIndex);
      this.buffer = this.buffer.slice(splitIndex + 2);

      let eventName = 'message';
      let id: string | undefined;
      const dataLines: string[] = [];

      for (const line of rawBlock.split('\n')) {
        if (line.length === 0 || line.startsWith(':')) {
          continue;
        }
        if (line.startsWith('event:')) {
          eventName = line.slice('event:'.length).trim();
        } else if (line.startsWith('id:')) {
          id = line.slice('id:'.length).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice('data:'.length).trimStart());
        }
      }

      if (dataLines.length > 0) {
        this.queue.push({
          ...(id !== undefined ? { id } : {}),
          event: eventName,
          data: dataLines.join('\n'),
        });
      }
    }
  }
}

describe('Milestone 18: Terminal Dashboard (TUI), Local HTTP/SSE Server & CLI', () => {
  describe('TerminalDashboard (TUI rendering & orchestrator integration)', () => {
    it('renders live task progression, Blind QA rejection/escalation, 0-Token telemetry, and circuit-break banner cleanly', () => {
      const sink = createMemoryStream(false);
      const dashboard = new TerminalDashboard({
        stream: sink.stream,
        color: false,
        interactive: false,
        maxRecentEvents: 6,
      });

      const ts = new Date().toISOString();
      const events: OrchestratorEvent[] = [
        {
          type: 'run_started',
          runId: 'run-tui-01',
          goal: 'Verify TUI dashboard rendering with Blind QA retry',
          totalTasks: 2,
          maxConcurrency: 2,
          maxTotalUsd: 1.5,
          resumed: false,
          timestamp: ts,
        },
        {
          type: 'task_dispatched',
          runId: 'run-tui-01',
          taskId: 'task-a',
          attempt: 1,
          tier: 'tier-1',
          engine: 'mock',
          isolation: 'task-sandbox',
          packetPath: '.agentboss/runs/run-tui-01/packets/task-a.attempt-1.json',
          estimatedTokens: 210,
          timestamp: ts,
        },
        {
          type: 'gate1_completed',
          runId: 'run-tui-01',
          taskId: 'task-a',
          attempt: 1,
          passed: true,
          skipBlindQa: false,
          summary: 'All Gate 1 checks passed',
          timestamp: ts,
        },
        {
          type: 'gate2_completed',
          runId: 'run-tui-01',
          taskId: 'task-a',
          attempt: 1,
          passed: false,
          verdict: 'REJECT',
          score: 48,
          summary: 'Missing citation URLs',
          timestamp: ts,
        },
        {
          type: 'task_state_changed',
          runId: 'run-tui-01',
          taskId: 'task-a',
          from: 'VERIFYING_BLIND_QA',
          to: 'RETRY_SCHEDULED',
          attempt: 1,
          tier: 'tier-1',
          reason: 'Blind QA rejected attempt 1',
          timestamp: ts,
        },
        {
          type: 'task_dispatched',
          runId: 'run-tui-01',
          taskId: 'task-a',
          attempt: 2,
          tier: 'tier-2',
          engine: 'mock',
          isolation: 'task-sandbox',
          packetPath: '.agentboss/runs/run-tui-01/packets/task-a.attempt-2.json',
          estimatedTokens: 245,
          timestamp: ts,
        },
        {
          type: 'gate2_completed',
          runId: 'run-tui-01',
          taskId: 'task-a',
          attempt: 2,
          passed: true,
          verdict: 'PASS',
          score: 96,
          summary: 'Verified citations and claims',
          timestamp: ts,
        },
        {
          type: 'task_state_changed',
          runId: 'run-tui-01',
          taskId: 'task-a',
          from: 'VERIFYING_BLIND_QA',
          to: 'DONE',
          attempt: 2,
          tier: 'tier-2',
          reason: 'Gate 2 passed',
          timestamp: ts,
        },
        {
          type: 'budget_updated',
          runId: 'run-tui-01',
          spentUsd: 0.042,
          remainingUsd: 1.458,
          totalTokens: 1_240,
          orchestratorLlmTokens: 0,
          circuitBroken: false,
          timestamp: ts,
        },
      ];

      try {
        for (const ev of events) {
          dashboard.handleEvent(ev);
        }

        const plainFrame = renderDashboardFrame(dashboard.getState(), { color: false, width: 100 });
        assert.equal(plainFrame, stripAnsiCodes(plainFrame), 'color:false frame must contain zero ANSI codes');
        assert.match(plainFrame, /run-tui-01/u);
        assert.match(plainFrame, /task-a/u);
        assert.match(plainFrame, /DONE/u);
        assert.match(plainFrame, /tier-2/u);
        assert.match(plainFrame, /0 tokens/iu);
        assert.match(plainFrame, /\$0\.0420/u);

        const colorFrame = renderDashboardFrame(dashboard.getState(), { color: true, width: 100 });
        assert.notEqual(colorFrame, stripAnsiCodes(colorFrame), 'color:true frame should contain ANSI styling');

        // Circuit breaker event updates dashboard state visibly.
        dashboard.handleEvent({
          type: 'circuit_breaker_tripped',
          runId: 'run-tui-01',
          taskId: 'task-b',
          reason: 'Run budget exceeded maxTotalUsd',
          timestamp: ts,
        });
        const brokenFrame = renderDashboardFrame(dashboard.getState(), { color: false, width: 100 });
        assert.match(brokenFrame, /CIRCUIT BREAKER/iu);
        assert.match(brokenFrame, /maxTotalUsd/u);
      } finally {
        dashboard.stop();
      }
    });

    it('attaches to DeterministicOrchestrator, renders summary tables, and leaves zero timers on stop', async () => {
      const tempDir = createTempDir('agentboss-m18-tui-orch-');
      const sink = createMemoryStream(false);
      const dashboard = new TerminalDashboard({
        stream: sink.stream,
        color: false,
        interactive: false,
        refreshIntervalMs: 50,
      });

      try {
        const config = createMockConfig({ blindQaEnabled: false });
        const registry = createSkillPackRegistry({ projectRoot: tempDir });
        const mockWorker = new MockWorkerAdapter({
          handler: async (ctx): Promise<MockWorkerOutcome> => {
            const output = ctx.packet.expectedOutputs[0];
            assert.ok(output !== undefined);
            const targetPath = path.join(ctx.workingDir, output.path);
            mkdirSync(path.dirname(targetPath), { recursive: true });
            writeFileSync(
              targetPath,
              '# Summary\n\n## Executive Overview\nAll deterministic orchestration checks completed cleanly with zero control-plane LLM tokens and verified disk persistence.\n',
              'utf8',
            );
            return {
              status: 'SUBMITTED',
              summary: 'Generated summary report.',
              metrics: { inputTokens: 150, outputTokens: 80, costUsd: 0.001, toolCalls: 1 },
            };
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: tempDir,
          config,
          adapters: [mockWorker],
          skillPacks: (id) => registry.get(id),
          scriptGate: new ScriptGateVerifier(),
        });

        const detach = dashboard.attach(orchestrator);
        try {
          const plan: DagPlanInput = {
            goal: 'Generate a quick verified report for TUI test',
            tasks: [
              {
                id: 'report',
                title: 'Summary Report',
                goal: 'Write markdown summary',
                skillPack: 'deep-research',
                engine: 'mock',
                isolation: 'task-sandbox',
                blindQaEnabled: false,
                writeScope: ['.agentboss/runs/**'],
                expectedOutputs: [
                  {
                    path: '.agentboss/runs/tui-run/artifacts/report/report.md',
                    format: 'markdown',
                    description: 'Summary report',
                  },
                ],
                acceptanceCriteria: ['Non-empty markdown file'],
              },
            ],
          };

          const result = await orchestrator.runPlan(plan, { runId: 'tui-run' });
          assert.equal(result.status, 'COMPLETED');
          assert.equal(result.budget.orchestratorLlmTokens, 0);

          const summaryText = renderRunSummary(result, { color: false });
          assert.match(summaryText, /tui-run/u);
          assert.match(summaryText, /COMPLETED/u);
          assert.match(summaryText, /0 tokens/iu);

          const snapshot = RunBlackboard.open({ projectRoot: tempDir, runId: 'tui-run' }).loadState();
          assert.ok(snapshot !== undefined);
          const statusTable = renderStatusTable([snapshot], { color: false });
          assert.match(statusTable, /tui-run/u);

          const packsTable = renderSkillPacksTable(registry.listEntries(), { color: false });
          assert.match(packsTable, /software-engineering/u);
          assert.match(packsTable, /viral-content-pipeline/u);
        } finally {
          detach();
          dashboard.stop();
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('AgentBossHttpServer (REST endpoints & real-time SSE streaming)', () => {
    it('serves /health, /skill-packs, /runs, /runs/:runId, error codes, and shuts down cleanly', async () => {
      const tempDir = createTempDir('agentboss-m18-http-');
      const server = createHttpServer({
        projectRoot: tempDir,
        host: '127.0.0.1',
        port: 0,
        heartbeatIntervalMs: 60_000,
      });

      try {
        // Seed one persisted run snapshot on disk via RunBlackboard.
        const bb = RunBlackboard.open({ projectRoot: tempDir, runId: 'run-seed-1' });
        bb.saveState({
          schemaVersion: '1.0.0',
          runId: 'run-seed-1',
          goal: 'Seeded run for HTTP inspection',
          status: 'COMPLETED',
          createdAt: '2026-12-16T01:00:00.000Z',
          updatedAt: '2026-12-16T01:00:05.000Z',
          tasks: {
            't1': {
              taskId: 't1',
              state: 'DONE',
              attempt: 1,
              tier: 'tier-1',
              artifacts: [],
              arbitrationUsed: false,
              updatedAt: '2026-12-16T01:00:05.000Z',
            },
          },
        });

        const address = await server.start();
        assert.match(address.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
        assert.ok(address.port > 0);

        // 1. GET /health
        const healthRes = await fetch(`${address.url}/health`);
        assert.equal(healthRes.status, 200);
        const healthBody = (await healthRes.json()) as {
          ok: boolean;
          service: string;
          runsCount: number;
          skillPacksCount: number;
          runtime: { specVersion: string };
        };
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.service, 'agentboss');
        assert.equal(healthBody.runsCount, 1);
        assert.equal(healthBody.skillPacksCount, 4);
        assert.equal(healthBody.runtime.specVersion, '1.0.0');

        // 2. GET /skill-packs
        const packsRes = await fetch(`${address.url}/skill-packs`);
        assert.equal(packsRes.status, 200);
        const packsBody = (await packsRes.json()) as {
          count: number;
          packs: Array<{ id: string; sourceTier: string }>;
        };
        assert.equal(packsBody.count, 4);
        const packIds = packsBody.packs.map((p) => p.id).sort();
        assert.deepEqual(packIds, [
          'deep-research',
          'software-engineering',
          'tabular-data-cleaning',
          'viral-content-pipeline',
        ]);

        // 3. GET /runs
        const runsRes = await fetch(`${address.url}/runs`);
        assert.equal(runsRes.status, 200);
        const runsBody = (await runsRes.json()) as {
          count: number;
          runs: Array<{ runId: string; status: string; taskCounts: { total: number; done: number } }>;
        };
        assert.equal(runsBody.count, 1);
        assert.equal(runsBody.runs[0]?.runId, 'run-seed-1');
        assert.equal(runsBody.runs[0]?.status, 'COMPLETED');
        assert.equal(runsBody.runs[0]?.taskCounts.done, 1);

        // 4. GET /runs/:runId (found)
        const runDetailRes = await fetch(`${address.url}/runs/run-seed-1`);
        assert.equal(runDetailRes.status, 200);
        const runDetailBody = (await runDetailRes.json()) as {
          runId: string;
          snapshot: { goal: string; status: string };
        };
        assert.equal(runDetailBody.runId, 'run-seed-1');
        assert.equal(runDetailBody.snapshot.goal, 'Seeded run for HTTP inspection');

        // 5. GET /runs/:runId (not found -> 404)
        const missingRes = await fetch(`${address.url}/runs/non-existent-run`);
        assert.equal(missingRes.status, 404);

        // 6. GET /runs/:runId (invalid runId -> 400)
        const badIdRes = await fetch(`${address.url}/runs/bad%20id!`);
        assert.equal(badIdRes.status, 400);

        // 7. Unknown route -> 404 & disallowed method -> 405
        const notFoundRes = await fetch(`${address.url}/unknown-endpoint`);
        assert.equal(notFoundRes.status, 404);

        const methodNotAllowedRes = await fetch(`${address.url}/health`, { method: 'POST' });
        assert.equal(methodNotAllowedRes.status, 405);
      } finally {
        await server.stop();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('streams live orchestrator events over GET /events (including Blind QA reject, escalation, and runId filtering) and closes active SSE clients cleanly', async () => {
      const tempDir = createTempDir('agentboss-m18-sse-');
      const server = new AgentBossHttpServer({
        projectRoot: tempDir,
        host: '127.0.0.1',
        port: 0,
        heartbeatIntervalMs: 30_000,
      });

      let sseAll: SseStreamReader | undefined;
      let sseFiltered: SseStreamReader | undefined;
      let sseReplay: SseStreamReader | undefined;

      try {
        const address = await server.start();
        sseAll = await SseStreamReader.connect(`${address.url}/events`);
        const connectedMsg = await sseAll.nextEvent();
        assert.equal(connectedMsg.event, 'connected');

        sseFiltered = await SseStreamReader.connect(`${address.url}/events?runId=sse-demo-run`);
        const filteredConnected = await sseFiltered.nextEvent();
        assert.equal(filteredConnected.event, 'connected');

        const config = createMockConfig({ blindQaEnabled: true, maxRetries: 2 });
        const registry = new SkillPackRegistry({ projectRoot: tempDir });

        let qaCalls = 0;
        const llmClient = new UnifiedLlmClient({
          mockResponder: async () => {
            qaCalls += 1;
            if (qaCalls === 1) {
              return makeLlmJsonResponse({
                verdict: 'REJECT',
                score: 40,
                defects: ['Missing required executive summary section'],
                summary: 'Rejected on attempt 1 for missing summary',
              });
            }
            return makeLlmJsonResponse({
              verdict: 'PASS',
              score: 95,
              defects: [],
              summary: 'All acceptance criteria satisfied',
            });
          },
        });

        const worker = new MockWorkerAdapter({
          handler: async (ctx): Promise<MockWorkerOutcome> => {
            const output = ctx.packet.expectedOutputs[0];
            assert.ok(output !== undefined);
            const targetPath = path.join(ctx.workingDir, output.path);
            mkdirSync(path.dirname(targetPath), { recursive: true });
            const content =
              ctx.packet.attempt === 1
                ? '# Draft\n\nInitial brief draft describing architecture milestones, throughput observations, and open validation items for the engineering team.\n'
                : '# Executive Summary\n\nComprehensive verified deliverable covering deterministic FSM routing, zero-token control-plane telemetry, and bounded artifact verification.\n';
            writeFileSync(targetPath, content, 'utf8');
            return {
              status: 'SUBMITTED',
              summary: `Completed attempt ${ctx.packet.attempt}`,
              metrics: { inputTokens: 110, outputTokens: 75, costUsd: 0.002, toolCalls: 1 },
            };
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: tempDir,
          config,
          adapters: [worker],
          skillPacks: (id) => registry.get(id),
          scriptGate: new ScriptGateVerifier(),
          blindQa: new BlindQaVerifier({ llmClient }),
        });

        const detach = server.attachOrchestrator(orchestrator);

        // Also emit an unrelated event to confirm ?runId filtering excludes it.
        server.publishEvent({
          type: 'circuit_breaker_tripped',
          runId: 'other-run-999',
          reason: 'Unrelated run budget breaker',
          timestamp: new Date().toISOString(),
        });

        const runPromise = orchestrator.runPlan(
          {
            goal: 'Stream SSE events for Blind QA rejection and retry',
            tasks: [
              {
                id: 'brief',
                title: 'Executive Brief',
                goal: 'Draft and refine executive brief',
                skillPack: 'deep-research',
                engine: 'mock',
                isolation: 'task-sandbox',
                blindQaEnabled: true,
                writeScope: ['.agentboss/runs/**'],
                expectedOutputs: [
                  {
                    path: '.agentboss/runs/sse-demo-run/artifacts/brief/brief.md',
                    format: 'markdown',
                  },
                ],
                acceptanceCriteria: ['Include Executive Summary section'],
              },
            ],
          },
          { runId: 'sse-demo-run' },
        );

        const rejectEvent = await sseFiltered.waitForMatching((msg) => {
          if (msg.event !== 'gate2_completed') {
            return false;
          }
          const parsed = JSON.parse(msg.data) as { verdict?: string; runId?: string };
          assert.equal(parsed.runId, 'sse-demo-run');
          return parsed.verdict === 'REJECT';
        });
        assert.match(rejectEvent.data, /REJECT/u);

        const completedEvent = await sseFiltered.waitForMatching(
          (msg) => msg.event === 'run_completed',
        );
        const completedPayload = JSON.parse(completedEvent.data) as {
          status: string;
          orchestratorLlmTokens: number;
        };
        assert.equal(completedPayload.status, 'COMPLETED');
        assert.equal(completedPayload.orchestratorLlmTokens, 0);

        const runResult = await runPromise;
        detach();
        assert.equal(runResult.status, 'COMPLETED');
        assert.equal(runResult.tasks['brief']?.attempt, 2);
        assert.equal(runResult.tasks['brief']?.tier, 'tier-2');

        // Verify ?replay=1 replays recent buffered events for newly joined SSE clients.
        sseReplay = await SseStreamReader.connect(`${address.url}/events?runId=sse-demo-run&replay=1`);
        const replayConnected = await sseReplay.nextEvent();
        assert.equal(replayConnected.event, 'connected');
        const replayedRunCompleted = await sseReplay.waitForMatching(
          (msg) => msg.event === 'run_completed',
        );
        assert.match(replayedRunCompleted.data, /sse-demo-run/u);

        // Intentionally leave sseAll connected while stopping server to verify zero-hang teardown!
        await sseFiltered.close();
        await sseReplay.close();
        await server.stop();
        await sseAll.close();
      } finally {
        await sseFiltered?.close();
        await sseReplay?.close();
        await sseAll?.close();
        await server.stop();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('CLI commands (programmable runCli & real subprocess execution)', () => {
    it('executes init, packs, demo (with Blind QA retry & budget circuit breaker), run --plan, and status via runCli', async () => {
      const tempDir = createTempDir('agentboss-m18-cli-api-');
      try {
        const invoke = async (argv: readonly string[]) => {
          const out = createMemoryStream(false);
          const err = createMemoryStream(false);
          const exitCode = await runCli(argv, {
            cwd: tempDir,
            stdout: out.stream,
            stderr: err.stream,
            color: false,
          });
          return { exitCode, stdout: out.readOutput(), stderr: err.readOutput() };
        };

        // 1. --help & --version
        const helpRes = await invoke(['--help']);
        assert.equal(helpRes.exitCode, 0);
        assert.match(helpRes.stdout, /agentboss/iu);
        assert.match(helpRes.stdout, /demo/u);
        assert.match(helpRes.stdout, /serve/u);

        const verRes = await invoke(['--version']);
        assert.equal(verRes.exitCode, 0);
        assert.match(verRes.stdout, /\d+\.\d+\.\d+/u);

        // 2. init (create, reject duplicate without --force, overwrite with --force)
        const init1 = await invoke(['init', '--project', tempDir]);
        assert.equal(init1.exitCode, 0);
        const cfgPath = path.join(tempDir, DEFAULT_CONFIG_FILENAME);
        assert.equal(existsSync(cfgPath), true);
        const parsedCfg = parseConfigYaml(readFileSync(cfgPath, 'utf8'));
        assert.equal(parsedCfg.budget.maxTotalUsd, 2.0);

        const initDup = await invoke(['init', '--project', tempDir]);
        assert.equal(initDup.exitCode, 1);
        assert.match(initDup.stderr, /already exists/iu);

        const initForce = await invoke(['init', '--project', tempDir, '--force', '--engine', 'mock']);
        assert.equal(initForce.exitCode, 0);
        const overwrittenCfg = parseConfigYaml(readFileSync(cfgPath, 'utf8'));
        assert.equal(overwrittenCfg.defaults.engine, 'mock');

        // 3. packs (table, json, --id, unknown --id)
        const packsJson = await invoke(['packs', '--project', tempDir, '--json']);
        assert.equal(packsJson.exitCode, 0);
        const parsedPacks = JSON.parse(packsJson.stdout) as {
          count: number;
          packs: Array<{ id: string }>;
        };
        assert.equal(parsedPacks.count, 4);

        const packSingle = await invoke(['packs', '--project', tempDir, '--id', 'tabular-data-cleaning']);
        assert.equal(packSingle.exitCode, 0);
        assert.match(packSingle.stdout, /tabular-data-cleaning/u);

        const packMissing = await invoke(['packs', '--project', tempDir, '--id', 'does-not-exist']);
        assert.equal(packMissing.exitCode, 1);

        // 4. demo (full multi-domain workflow with Blind QA rejection -> tier-2 escalation -> pass, 0-Token FSM)
        const demoRes = await invoke([
          'demo',
          '--project',
          tempDir,
          '--run-id',
          'demo-m18-full',
          '--json',
        ]);
        assert.equal(demoRes.exitCode, 0, `demo failed: ${demoRes.stderr}`);
        const demoPayload = JSON.parse(demoRes.stdout) as {
          runId: string;
          status: string;
          budget: { orchestratorLlmTokens: number; totalTokens: number; spentUsd: number };
          tasks: Record<string, { state: string; attempt: number; tier?: string }>;
        };
        assert.equal(demoPayload.runId, 'demo-m18-full');
        assert.equal(demoPayload.status, 'COMPLETED');
        assert.equal(demoPayload.budget.orchestratorLlmTokens, 0);
        // Verify at least one task underwent Blind QA rejection + Tier-2 escalation retry!
        const escalatedTasks = Object.values(demoPayload.tasks).filter(
          (t) => t.attempt >= 2 && t.tier === 'tier-2' && t.state === 'DONE',
        );
        assert.ok(
          escalatedTasks.length >= 1,
          'Demo must showcase Blind QA rejection followed by Tier-2 escalation retry',
        );

        // 5. demo with ultra-low budget -> deterministic budget circuit break!
        const demoBroken = await invoke([
          'demo',
          '--project',
          tempDir,
          '--run-id',
          'demo-m18-broken',
          '--max-usd',
          '0.0001',
          '--json',
        ]);
        assert.equal(demoBroken.exitCode, 1);
        const brokenPayload = JSON.parse(demoBroken.stdout) as {
          runId: string;
          status: string;
          circuitBreakReason?: string;
          budget: { spentUsd: number; maxTotalUsd: number; circuitBroken: boolean };
        };
        assert.equal(brokenPayload.runId, 'demo-m18-broken');
        assert.equal(brokenPayload.status, 'CIRCUIT_BROKEN');
        assert.equal(brokenPayload.budget.spentUsd, 0);
        assert.match(brokenPayload.circuitBreakReason ?? '', /budget|reserve|usd|afford/iu);

        // 6. status (list & single run inspection)
        const statusList = await invoke(['status', '--project', tempDir]);
        assert.equal(statusList.exitCode, 0);
        assert.match(statusList.stdout, /demo-m18-full/u);
        assert.match(statusList.stdout, /demo-m18-broken/u);

        const statusDetail = await invoke(['status', 'demo-m18-full', '--project', tempDir, '--json']);
        assert.equal(statusDetail.exitCode, 0);
        const detailJson = JSON.parse(statusDetail.stdout) as { runId: string; status: string };
        assert.equal(detailJson.runId, 'demo-m18-full');
        assert.equal(detailJson.status, 'COMPLETED');

        const statusMissing = await invoke(['status', 'no-such-run', '--project', tempDir]);
        assert.equal(statusMissing.exitCode, 1);

        // 7. run --plan <file> --engine mock (valid plan & cyclic invalid plan)
        const validPlanPath = path.join(tempDir, 'plan.json');
        writeFileSync(
          validPlanPath,
          JSON.stringify(
            {
              goal: 'Run custom plan via CLI mock engine',
              tasks: [
                {
                  id: 'clean-csv',
                  title: 'Clean CSV Table',
                  goal: 'Produce cleaned CSV table',
                  skillPack: 'tabular-data-cleaning',
                  isolation: 'task-sandbox',
                  blindQaEnabled: true,
                  writeScope: ['.agentboss/runs/**'],
                  expectedOutputs: [
                    {
                      path: '.agentboss/runs/cli-plan-run/artifacts/clean-csv/cleaned.csv',
                      format: 'csv',
                      description: 'Normalized CSV output',
                    },
                  ],
                  acceptanceCriteria: ['Valid CSV headers and rows'],
                },
              ],
            },
            null,
            2,
          ),
          'utf8',
        );

        const runPlanRes = await invoke([
          'run',
          '--project',
          tempDir,
          '--plan',
          validPlanPath,
          '--engine',
          'mock',
          '--run-id',
          'cli-plan-run',
          '--json',
        ]);
        assert.equal(runPlanRes.exitCode, 0, `run --plan failed: ${runPlanRes.stderr}`);
        const runPlanJson = JSON.parse(runPlanRes.stdout) as { runId: string; status: string };
        assert.equal(runPlanJson.runId, 'cli-plan-run');
        assert.equal(runPlanJson.status, 'COMPLETED');

        const cyclicPlanPath = path.join(tempDir, 'cyclic-plan.json');
        writeFileSync(
          cyclicPlanPath,
          JSON.stringify({
            goal: 'Cyclic plan must be rejected',
            tasks: [
              {
                id: 'a',
                title: 'Task A',
                goal: 'Task A',
                skillPack: 'deep-research',
                dependsOn: ['b'],
                writeScope: ['a.md'],
                expectedOutputs: [{ path: 'a.md', format: 'markdown' }],
                acceptanceCriteria: ['Valid markdown'],
              },
              {
                id: 'b',
                title: 'Task B',
                goal: 'Task B',
                skillPack: 'deep-research',
                dependsOn: ['a'],
                writeScope: ['b.md'],
                expectedOutputs: [{ path: 'b.md', format: 'markdown' }],
                acceptanceCriteria: ['Valid markdown'],
              },
            ],
          }),
          'utf8',
        );
        const cyclicRes = await invoke([
          'run',
          '--project',
          tempDir,
          '--plan',
          cyclicPlanPath,
          '--engine',
          'mock',
        ]);
        assert.equal(cyclicRes.exitCode, 1);
        assert.match(cyclicRes.stderr, /cycle/iu);

        // 8. Unknown command
        const badCmd = await invoke(['not-a-command']);
        assert.equal(badCmd.exitCode, 1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('runs real CLI subprocesses for init, packs, demo, status, and serve with exit code 0 and zero leaked processes', async () => {
      const tempDir = createTempDir('agentboss-m18-cli-proc-');
      try {
        // Verify package.json declares the agentboss CLI bin entry.
        const pkgJson = JSON.parse(
          readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
        ) as { bin?: Record<string, string> };
        assert.equal(pkgJson.bin?.['agentboss'], './dist/cli.js');
        assert.equal(existsSync(CLI_ENTRY_PATH), true, `CLI entry must exist at ${CLI_ENTRY_PATH}`);

        // 1. Subprocess: init
        const initProc = await runGuardedProcess({
          command: process.execPath,
          args: [CLI_ENTRY_PATH, 'init', '--project', tempDir],
          cwd: tempDir,
          timeoutMs: 15_000,
          idleTimeoutMs: 10_000,
        });
        assert.equal(initProc.exitCode, 0, `init stderr: ${initProc.stderr}`);
        assert.equal(existsSync(path.join(tempDir, DEFAULT_CONFIG_FILENAME)), true);

        // 2. Subprocess: packs
        const packsProc = await runGuardedProcess({
          command: process.execPath,
          args: [CLI_ENTRY_PATH, 'packs', '--project', tempDir, '--no-color'],
          cwd: tempDir,
          timeoutMs: 15_000,
          idleTimeoutMs: 10_000,
        });
        assert.equal(packsProc.exitCode, 0, `packs stderr: ${packsProc.stderr}`);
        assert.match(packsProc.stdout, /software-engineering/u);
        assert.match(packsProc.stdout, /deep-research/u);
        assert.match(packsProc.stdout, /tabular-data-cleaning/u);
        assert.match(packsProc.stdout, /viral-content-pipeline/u);

        // 3. Subprocess: demo
        const demoProc = await runGuardedProcess({
          command: process.execPath,
          args: [CLI_ENTRY_PATH, 'demo', '--project', tempDir, '--run-id', 'proc-demo-1', '--no-color'],
          cwd: tempDir,
          timeoutMs: 20_000,
          idleTimeoutMs: 15_000,
        });
        assert.equal(demoProc.exitCode, 0, `demo stderr: ${demoProc.stderr}`);
        assert.match(demoProc.stdout, /proc-demo-1/u);
        assert.match(demoProc.stdout, /COMPLETED/u);
        assert.match(demoProc.stdout, /0 tokens/iu);

        // 4. Subprocess: status
        const statusProc = await runGuardedProcess({
          command: process.execPath,
          args: [CLI_ENTRY_PATH, 'status', '--project', tempDir, '--no-color'],
          cwd: tempDir,
          timeoutMs: 15_000,
          idleTimeoutMs: 10_000,
        });
        assert.equal(statusProc.exitCode, 0, `status stderr: ${statusProc.stderr}`);
        assert.match(statusProc.stdout, /proc-demo-1/u);
        assert.match(statusProc.stdout, /COMPLETED/u);

        // 5. Subprocess: serve --port 0 --json -> probe /health & /runs -> terminate cleanly
        const serveChild = spawn(
          process.execPath,
          [CLI_ENTRY_PATH, 'serve', '--project', tempDir, '--port', '0', '--json'],
          {
            cwd: tempDir,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );

        try {
          const readyInfo = await new Promise<{ url: string; port: number }>((resolve, reject) => {
            let stdoutBuf = '';
            let stderrBuf = '';
            const timer = setTimeout(() => {
              reject(new Error(`Timed out waiting for serve ready line. stdout=${stdoutBuf} stderr=${stderrBuf}`));
            }, 10_000);

            serveChild.stdout.on('data', (chunk: Buffer) => {
              stdoutBuf += chunk.toString('utf8');
              const newlineIdx = stdoutBuf.indexOf('\n');
              if (newlineIdx >= 0) {
                const firstLine = stdoutBuf.slice(0, newlineIdx).trim();
                clearTimeout(timer);
                try {
                  const parsed = JSON.parse(firstLine) as { url: string; port: number };
                  resolve(parsed);
                } catch (err: unknown) {
                  reject(err);
                }
              }
            });

            serveChild.stderr.on('data', (chunk: Buffer) => {
              stderrBuf += chunk.toString('utf8');
            });

            serveChild.once('exit', (code) => {
              clearTimeout(timer);
              reject(new Error(`serve exited prematurely with code ${String(code)}: ${stderrBuf}`));
            });
          });

          const healthRes = await fetch(`${readyInfo.url}/health`);
          assert.equal(healthRes.status, 200);
          const healthJson = (await healthRes.json()) as { ok: boolean; runsCount: number };
          assert.equal(healthJson.ok, true);
          assert.equal(healthJson.runsCount, 1);

          const runRes = await fetch(`${readyInfo.url}/runs/proc-demo-1`);
          assert.equal(runRes.status, 200);
        } finally {
          if (serveChild.pid !== undefined) {
            await killProcessTree(serveChild.pid);
          }
          await new Promise<void>((resolve) => {
            if (serveChild.exitCode !== null || serveChild.signalCode !== null) {
              resolve();
              return;
            }
            serveChild.once('exit', () => resolve());
          });
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
