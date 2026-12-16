import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApiWorkerAdapter,
  BudgetLedger,
  LlmClientError,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  ModelRouter,
  MockWorkerAdapter,
  ReceiptSchema,
  RunBlackboard,
  SkillPackSpecSchema,
  UnifiedLlmClient,
  WorkerAdapterRegistry,
  WorkerAdapterRegistryError,
  assertValidWorkerReceipt,
  computeBufferSha256,
  createDefaultConfig,
  isProcessAlive,
  sliceTaskPacket,
  type LlmChatRequest,
  type LlmChatResponse,
  type ModelProfile,
  type SkillPackSpec,
  type SkillPackSpecInput,
  type TaskPacket,
  type WorkerExecutionContext,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m11-${prefix}-`));
}

function createMockProfile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    provider: 'mock',
    model: 'mock-tier-1',
    baseUrl: 'https://mock.agentboss.local/v1',
    inputPricePer1MTokens: 1.0,
    outputPricePer1MTokens: 2.0,
    temperature: 0.1,
    maxOutputTokens: 2048,
    timeoutMs: 15_000,
    ...overrides,
  };
}

function createSkillPack(overrides: Partial<SkillPackSpecInput> = {}): SkillPackSpec {
  return SkillPackSpecSchema.parse({
    id: 'software-engineering',
    name: 'Software Engineering',
    description: 'Write and update source files cleanly within writeScope.',
    defaultTier: 'tier-1',
    defaultEngine: 'api',
    isolation: 'task-sandbox',
    allowedTools: ['read_file', 'write_file', 'edit_file', 'list_dir'],
    mcpServers: [],
    scriptChecks: [],
    blindQaChecklist: ['No unfinished stubs or skipped checks'],
    maxRetries: 2,
    instructions: 'Read inputs, edit files strictly inside writeScope, and submit concisely.',
    ...overrides,
  });
}

function createPacket(overrides: Partial<Parameters<typeof sliceTaskPacket>[0]> = {}): TaskPacket {
  return sliceTaskPacket({
    taskId: 'task-alpha',
    runId: 'run-m11-001',
    attempt: 1,
    skillPack: 'software-engineering',
    tier: 'tier-1',
    goal: 'Create output summary file based on input notes.',
    inputs: [
      {
        path: 'inputs/notes.txt',
        summary: 'Input specification notes',
        readOnly: true,
      },
    ],
    expectedOutputs: [
      {
        path: 'out/result.txt',
        format: 'text',
        description: 'Processed result output',
      },
    ],
    writeScope: ['out/**'],
    acceptanceCriteria: ['out/result.txt exists and contains processed data'],
    budget: {
      maxTokens: 16_000,
      maxUsd: 0.25,
      timeoutSec: 30,
      idleTimeoutSec: 15,
      maxRepeatedErrors: 3,
    },
    ...overrides,
  });
}

function makeLlmResponse(
  partial: Partial<LlmChatResponse> & {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly costUsd?: number;
  } = {},
): LlmChatResponse {
  const inputTokens = partial.inputTokens ?? 100;
  const outputTokens = partial.outputTokens ?? 50;
  const costUsd = partial.costUsd ?? 0.0002;
  return {
    provider: partial.provider ?? 'mock',
    model: partial.model ?? 'mock-tier-1',
    content: partial.content ?? '',
    toolCalls: partial.toolCalls ?? [],
    stopReason: partial.stopReason ?? (partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    usage: partial.usage ?? {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd,
      reported: true,
    },
    durationMs: partial.durationMs ?? 5,
  };
}

function createContext(options: {
  readonly rootDir: string;
  readonly workingDir?: string;
  readonly packet?: TaskPacket;
  readonly skillPack?: SkillPackSpec;
  readonly abortController?: AbortController;
  readonly ledger?: BudgetLedger;
  readonly modelProfile?: ModelProfile;
}): {
  readonly ctx: WorkerExecutionContext;
  readonly blackboard: RunBlackboard;
  readonly abortController: AbortController;
} {
  const packet = options.packet ?? createPacket();
  const skillPack = options.skillPack ?? createSkillPack();
  const blackboard = new RunBlackboard({
    projectRoot: options.rootDir,
    runId: packet.runId,
  });
  blackboard.ensureLayout();
  const abortController = options.abortController ?? new AbortController();
  const ctx: WorkerExecutionContext = {
    packet,
    skillPack,
    workingDir: options.workingDir ?? options.rootDir,
    projectRoot: options.rootDir,
    blackboard,
    abortSignal: abortController.signal,
    ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
    ...(options.modelProfile !== undefined ? { modelProfile: options.modelProfile } : {}),
  };
  return { ctx, blackboard, abortController };
}

function writeMockMcpServerScript(scriptPath: string, pidFilePath: string): void {
  const code = `
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

writeFileSync(${JSON.stringify(pidFilePath)}, String(process.pid), 'utf8');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (typeof msg.id !== 'number') return;

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-calc-mcp', version: '1.0.0' }
      }
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'add',
            description: 'Add two numbers and return their sum',
            inputSchema: {
              type: 'object',
              required: ['a', 'b'],
              properties: {
                a: { type: 'number' },
                b: { type: 'number' }
              }
            }
          }
        ]
      }
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const toolName = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (toolName === 'add') {
      const sum = Number(args.a) + Number(args.b);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: String(sum) }]
        }
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Unknown tool: ' + String(toolName) }
    }) + '\\n');
  }
});

rl.on('close', () => {
  process.exit(0);
});
`;
  writeFileSync(scriptPath, code.trimStart(), 'utf8');
}

describe('Milestone 11: WorkerAdapterRegistry & SkillPackSpecSchema', () => {
  it('validates SkillPackSpec defaults and enforces <= 800 char instructions limit', () => {
    const parsed = SkillPackSpecSchema.parse({
      id: 'deep-research',
      name: 'Deep Research',
      description: 'Gather verified sources and write cited research reports.',
    });

    assert.equal(parsed.id, 'deep-research');
    assert.equal(parsed.defaultTier, 'tier-1');
    assert.equal(parsed.defaultEngine, 'api');
    assert.equal(parsed.isolation, 'task-sandbox');
    assert.deepEqual(parsed.allowedTools, []);
    assert.equal(parsed.maxRetries, 2);
    assert.equal(parsed.blindQaEnabled, true);

    assert.throws(() => {
      SkillPackSpecSchema.parse({
        id: 'oversized-pack',
        name: 'Too Long',
        description: 'Should fail on oversized SKILL.md',
        instructions: 'x'.repeat(MAX_SKILL_INSTRUCTIONS_CHARS + 1),
      });
    });

    assert.throws(() => {
      SkillPackSpecSchema.parse({
        id: '../escape',
        name: 'Bad Id',
        description: 'Invalid identifier',
      });
    });
  });

  it('manages adapter registration, lookup, overwrite, unregister, and healthCheckAll', async () => {
    const mockAdapter = new MockWorkerAdapter();
    const llmClient = new UnifiedLlmClient({
      mockResponder: () => makeLlmResponse({ content: '{"status":"SUBMITTED","summary":"ok"}' }),
    });
    const apiAdapter = new ApiWorkerAdapter({
      llmClient,
      models: {
        'tier-1': createMockProfile({ model: 'mock-t1' }),
        'tier-2': createMockProfile({ model: 'mock-t2' }),
      },
    });

    const registry = new WorkerAdapterRegistry([mockAdapter]);
    assert.equal(registry.has('mock'), true);
    assert.equal(registry.has('api'), false);
    assert.equal(registry.require('mock'), mockAdapter);

    assert.throws(
      () => registry.require('cli'),
      (error: unknown) =>
        error instanceof WorkerAdapterRegistryError && error.code === 'ADAPTER_NOT_FOUND',
    );

    assert.throws(
      () => registry.register(new MockWorkerAdapter()),
      (error: unknown) =>
        error instanceof WorkerAdapterRegistryError && error.code === 'DUPLICATE_ADAPTER',
    );

    registry.register(apiAdapter);
    registry.register(new MockWorkerAdapter({ workerId: 'mock-v2' }), { overwrite: true });
    assert.deepEqual(registry.listEngines().sort(), ['api', 'mock']);

    const health = await registry.healthCheckAll();
    assert.equal(health['api']?.ok, true);
    assert.equal(health['mock']?.ok, true);

    assert.equal(registry.unregister('mock'), true);
    assert.equal(registry.has('mock'), false);
    assert.equal(registry.unregister('mock'), false);
  });

  it('rejects DONE status and taskId/attempt mismatch via assertValidWorkerReceipt', () => {
    assert.throws(() => {
      assertValidWorkerReceipt(
        {
          taskId: 'task-alpha',
          attempt: 1,
          workerId: 'mock-worker',
          modelUsed: 'mock-tier-1',
          status: 'DONE',
          artifacts: [],
          summary: 'Illegal completion claim',
          metrics: {
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 1,
            toolCalls: 0,
          },
        },
        'task-alpha',
        1,
      );
    });

    assert.throws(() => {
      assertValidWorkerReceipt(
        {
          taskId: 'wrong-task',
          attempt: 1,
          workerId: 'mock-worker',
          modelUsed: 'mock-tier-1',
          status: 'SUBMITTED',
          artifacts: [],
          summary: 'Mismatched task id',
          metrics: {
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 1,
            toolCalls: 0,
          },
        },
        'task-alpha',
        1,
      );
    });
  });
});

describe('Milestone 11: ApiWorkerAdapter', () => {
  it('executes a full multi-turn tool loop, loads minimal skill-pack tools, persists logs, and returns a valid Receipt', async () => {
    const tempDir = createTempDir('multi-turn');
    try {
      mkdirSync(path.join(tempDir, 'inputs'), { recursive: true });
      writeFileSync(path.join(tempDir, 'inputs', 'notes.txt'), 'secret-token=ALPHA-42\n', 'utf8');

      const seenRequests: LlmChatRequest[] = [];
      let turn = 0;

      const llmClient = new UnifiedLlmClient({
        mockResponder: (request) => {
          seenRequests.push(request);
          turn += 1;

          if (turn === 1) {
            return makeLlmResponse({
              model: 'mock-tier-1',
              toolCalls: [
                { id: 'call_1', name: 'list_dir', arguments: { path: 'inputs' } },
                { id: 'call_2', name: 'read_file', arguments: { path: 'inputs/notes.txt' } },
              ],
              inputTokens: 200,
              outputTokens: 60,
              costUsd: 0.0005,
            });
          }

          if (turn === 2) {
            return makeLlmResponse({
              model: 'mock-tier-1',
              toolCalls: [
                {
                  id: 'call_3',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: 'DRAFT: ALPHA-42\n' },
                },
                {
                  id: 'call_4',
                  name: 'edit_file',
                  arguments: {
                    path: 'out/result.txt',
                    target: 'DRAFT:',
                    replacement: 'FINAL:',
                  },
                },
              ],
              inputTokens: 320,
              outputTokens: 90,
              costUsd: 0.0008,
            });
          }

          return makeLlmResponse({
            model: 'mock-tier-1',
            content: JSON.stringify({
              status: 'SUBMITTED',
              summary: 'Generated out/result.txt from inputs/notes.txt.',
            }),
            inputTokens: 380,
            outputTokens: 40,
            costUsd: 0.0006,
          });
        },
      });

      const config = createDefaultConfig({
        models: {
          'tier-1': createMockProfile({ model: 'mock-tier-1' }),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });
      const adapter = new ApiWorkerAdapter({
        llmClient,
        modelRouter: new ModelRouter(config),
      });

      const { ctx, blackboard } = createContext({ rootDir: tempDir });
      const receipt = await adapter.execute(ctx);

      const validated = ReceiptSchema.parse(receipt);
      assert.equal(validated.status, 'SUBMITTED');
      assert.equal(validated.taskId, 'task-alpha');
      assert.equal(validated.attempt, 1);
      assert.equal(validated.modelUsed, 'mock-tier-1');
      assert.equal(validated.metrics.inputTokens, 900);
      assert.equal(validated.metrics.outputTokens, 190);
      assert.equal(validated.metrics.toolCalls, 4);
      assert.equal(validated.metrics.costUsd, 0.0019);

      // Verify minimal tool set exposed to LLM (only the 4 tools in skillPack.allowedTools).
      const exposedToolNames = (seenRequests[0]?.tools ?? []).map((t) => t.name).sort();
      assert.deepEqual(exposedToolNames, ['edit_file', 'list_dir', 'read_file', 'write_file']);

      // Verify real output content and SHA-256 artifact record.
      const expectedContent = 'FINAL: ALPHA-42\n';
      assert.equal(readFileSync(path.join(tempDir, 'out', 'result.txt'), 'utf8'), expectedContent);
      assert.equal(validated.artifacts.length, 1);
      assert.equal(validated.artifacts[0]?.path, 'out/result.txt');
      assert.equal(validated.artifacts[0]?.sha256, computeBufferSha256(expectedContent));
      assert.equal(validated.artifacts[0]?.bytes, Buffer.byteLength(expectedContent, 'utf8'));

      // Verify log file was persisted on disk inside blackboard logs dir.
      assert.ok(validated.logPath !== undefined);
      const diskLog = blackboard.readLog('task-alpha', 1);
      assert.ok(diskLog !== undefined && diskLog.includes('tool:write_file'));
      assert.ok(diskLog.includes('status=SUBMITTED'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('never allows LLM to self-declare DONE and maps attempted DONE response to SUBMITTED', async () => {
    const tempDir = createTempDir('no-done');
    try {
      let turn = 0;
      const llmClient = new UnifiedLlmClient({
        mockResponder: () => {
          turn += 1;
          if (turn === 1) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'w1',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: 'ready\n' },
                },
              ],
            });
          }
          return makeLlmResponse({
            content: '{"status":"DONE","summary":"I declare myself completely done!"}',
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const { ctx } = createContext({ rootDir: tempDir });
      const receipt = await adapter.execute(ctx);
      assert.equal(receipt.status, 'SUBMITTED');
      assert.equal(ReceiptSchema.parse(receipt).status, 'SUBMITTED');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports honest BLOCKED reporting with structured blockReason', async () => {
    const tempDir = createTempDir('blocked');
    try {
      const llmClient = new UnifiedLlmClient({
        mockResponder: () =>
          makeLlmResponse({
            content: JSON.stringify({
              status: 'BLOCKED',
              summary: 'Missing required credentials file.',
              blockReason: 'inputs/notes.txt does not contain target endpoint URL',
            }),
          }),
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const { ctx } = createContext({ rootDir: tempDir });
      const receipt = await adapter.execute(ctx);
      assert.equal(receipt.status, 'BLOCKED');
      assert.equal(receipt.blockReason, 'inputs/notes.txt does not contain target endpoint URL');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('intercepts unauthorized tool calls and write-scope violations while allowing recovery', async () => {
    const tempDir = createTempDir('tool-security');
    try {
      const toolFeedbacks: Array<{ readonly content: string; readonly isError?: boolean }> = [];
      let turn = 0;

      const llmClient = new UnifiedLlmClient({
        mockResponder: (request) => {
          turn += 1;
          for (const msg of request.messages) {
            if (msg.role === 'tool') {
              toolFeedbacks.push({
                content: msg.content,
                ...(msg.isError !== undefined ? { isError: msg.isError } : {}),
              });
            }
          }

          if (turn === 1) {
            // Attempt forbidden tool (run_command not in allowedTools) AND out-of-scope write.
            return makeLlmResponse({
              toolCalls: [
                { id: 'c1', name: 'run_command', arguments: { command: 'echo', args: ['hi'] } },
                {
                  id: 'c2',
                  name: 'write_file',
                  arguments: { path: 'forbidden/hack.txt', content: 'nope' },
                },
              ],
            });
          }

          if (turn === 2) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'c3',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: 'safe output\n' },
                },
              ],
            });
          }

          return makeLlmResponse({
            content: '{"status":"SUBMITTED","summary":"Recovered within writeScope."}',
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const { ctx } = createContext({
        rootDir: tempDir,
        skillPack: createSkillPack({ allowedTools: ['read_file', 'write_file'] }),
      });

      const receipt = await adapter.execute(ctx);
      assert.equal(receipt.status, 'SUBMITTED');
      assert.equal(existsSync(path.join(tempDir, 'forbidden', 'hack.txt')), false);
      assert.equal(readFileSync(path.join(tempDir, 'out', 'result.txt'), 'utf8'), 'safe output\n');
      assert.ok(
        toolFeedbacks.some((entry) => entry.isError === true && entry.content.includes('TOOL_NOT_ALLOWED')),
      );
      assert.ok(
        toolFeedbacks.some(
          (entry) => entry.isError === true && entry.content.includes('WRITE_SCOPE_VIOLATION'),
        ),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('aborts worker loop immediately when single-task token budget is exceeded', async () => {
    const tempDir = createTempDir('token-budget');
    try {
      let llmCalls = 0;
      const llmClient = new UnifiedLlmClient({
        mockResponder: () => {
          llmCalls += 1;
          return makeLlmResponse({
            toolCalls: [{ id: `t_${llmCalls}`, name: 'list_dir', arguments: { path: '.' } }],
            inputTokens: 400,
            outputTokens: 200,
            costUsd: 0.001,
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const packet = createPacket({
        budget: {
          maxTokens: 500,
          maxUsd: 0.25,
          timeoutSec: 30,
          idleTimeoutSec: 15,
          maxRepeatedErrors: 3,
        },
      });
      const { ctx } = createContext({ rootDir: tempDir, packet });
      const receipt = await adapter.execute(ctx);

      assert.equal(receipt.status, 'FAILED');
      assert.equal(llmCalls, 1);
      assert.match(receipt.summary, /token budget/iu);
      assert.equal(receipt.metrics.inputTokens + receipt.metrics.outputTokens, 600);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('aborts worker loop immediately when single-task USD budget or run BudgetLedger is exceeded', async () => {
    const tempDir = createTempDir('usd-budget');
    try {
      // Case A: single-task maxUsd exceeded on turn 1.
      let callsA = 0;
      const llmClientA = new UnifiedLlmClient({
        mockResponder: () => {
          callsA += 1;
          return makeLlmResponse({
            toolCalls: [{ id: `u_${callsA}`, name: 'list_dir', arguments: { path: '.' } }],
            inputTokens: 200,
            outputTokens: 100,
            costUsd: 0.06,
          });
        },
      });

      const adapterA = new ApiWorkerAdapter({
        llmClient: llmClientA,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const packetA = createPacket({
        budget: {
          maxTokens: 16_000,
          maxUsd: 0.05,
          timeoutSec: 30,
          idleTimeoutSec: 15,
          maxRepeatedErrors: 3,
        },
      });
      const { ctx: ctxA } = createContext({ rootDir: tempDir, packet: packetA });
      const receiptA = await adapterA.execute(ctxA);
      assert.equal(receiptA.status, 'FAILED');
      assert.equal(callsA, 1);
      assert.match(receiptA.summary, /USD budget/iu);

      // Case B: run-level BudgetLedger exceeded (pre-spent $0.95 of $1.00 maxTotalUsd).
      const ledger = new BudgetLedger({
        runId: 'run-m11-001',
        maxTotalUsd: 1.0,
      });
      ledger.recordUsage({
        category: 'worker',
        taskId: 'prior-task',
        attempt: 1,
        modelUsed: 'mock-tier-1',
        inputTokens: 1000,
        outputTokens: 1000,
        costUsd: 0.95,
      });

      let callsB = 0;
      const llmClientB = new UnifiedLlmClient({
        mockResponder: () => {
          callsB += 1;
          return makeLlmResponse({
            toolCalls: [{ id: `r_${callsB}`, name: 'list_dir', arguments: { path: '.' } }],
            inputTokens: 150,
            outputTokens: 50,
            costUsd: 0.08,
          });
        },
      });

      const adapterB = new ApiWorkerAdapter({
        llmClient: llmClientB,
        ledger,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const { ctx: ctxB } = createContext({ rootDir: tempDir, ledger });
      const receiptB = await adapterB.execute(ctxB);
      assert.equal(receiptB.status, 'FAILED');
      assert.equal(callsB, 1);
      assert.match(receiptB.summary, /budget/iu);
      // Real-time per-turn ledger debit immediately reflects the $0.08 turn ($0.95 + $0.08 = $1.03)
      // and trips the run circuit breaker so concurrent tasks cannot collectively blow past maxTotalUsd.
      assert.equal(ledger.getSpentUsd(), 1.03);
      assert.equal(ledger.isCircuitBroken(), true);

      // Case C: pre-tripped run-level BudgetLedger prevents even Turn 1 LLM invocation.
      const brokenLedger = new BudgetLedger({
        runId: 'run-m11-001',
        maxTotalUsd: 0.5,
      });
      brokenLedger.recordUsage({
        category: 'worker',
        taskId: 'prior-task',
        attempt: 1,
        modelUsed: 'mock-tier-1',
        inputTokens: 500,
        outputTokens: 500,
        costUsd: 0.5,
      });
      assert.equal(brokenLedger.isCircuitBroken(), true);

      let callsC = 0;
      const llmClientC = new UnifiedLlmClient({
        mockResponder: () => {
          callsC += 1;
          return makeLlmResponse({ content: 'should not be called' });
        },
      });
      const adapterC = new ApiWorkerAdapter({
        llmClient: llmClientC,
        ledger: brokenLedger,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });
      const { ctx: ctxC } = createContext({
        rootDir: tempDir,
        packet: createPacket({ attempt: 2 }),
        ledger: brokenLedger,
      });
      const receiptC = await adapterC.execute(ctxC);
      assert.equal(receiptC.status, 'FAILED');
      assert.equal(callsC, 0);
      assert.match(receiptC.summary, /circuit breaker/iu);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('trips LoopBreaker after maxRepeatedErrors consecutive identical tool errors and resets on success', async () => {
    const tempDir = createTempDir('loop-breaker');
    try {
      let llmCalls = 0;
      const llmClient = new UnifiedLlmClient({
        mockResponder: () => {
          llmCalls += 1;
          return makeLlmResponse({
            toolCalls: [
              {
                id: `err_${llmCalls}`,
                name: 'write_file',
                arguments: { path: 'outside/fail.txt', content: 'boom' },
              },
            ],
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const packet = createPacket({
        budget: {
          maxTokens: 16_000,
          maxUsd: 0.25,
          timeoutSec: 30,
          idleTimeoutSec: 15,
          maxRepeatedErrors: 3,
        },
      });
      const { ctx, blackboard } = createContext({ rootDir: tempDir, packet });
      const receipt = await adapter.execute(ctx);

      assert.equal(receipt.status, 'FAILED');
      assert.equal(llmCalls, 3);
      assert.equal(receipt.metrics.toolCalls, 3);
      assert.match(receipt.summary, /LoopBreaker tripped/u);

      const logContent = blackboard.readLog('task-alpha', 1);
      assert.ok(logContent !== undefined && logContent.includes('LoopBreaker tripped'));

      // Now verify an intervening successful tool call resets consecutive count.
      let resetTurn = 0;
      const resetClient = new UnifiedLlmClient({
        mockResponder: () => {
          resetTurn += 1;
          if (resetTurn === 1 || resetTurn === 2 || resetTurn === 4 || resetTurn === 5) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: `rerr_${resetTurn}`,
                  name: 'write_file',
                  arguments: { path: 'outside/fail.txt', content: 'boom' },
                },
              ],
            });
          }
          if (resetTurn === 3) {
            return makeLlmResponse({
              toolCalls: [{ id: 'ok_3', name: 'list_dir', arguments: { path: '.' } }],
            });
          }
          if (resetTurn === 6) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'ok_6',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: 'recovered\n' },
                },
              ],
            });
          }
          return makeLlmResponse({
            content: '{"status":"SUBMITTED","summary":"Recovered without tripping LoopBreaker"}',
          });
        },
      });

      const resetAdapter = new ApiWorkerAdapter({
        llmClient: resetClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });
      const packet2 = createPacket({ attempt: 2 });
      const { ctx: ctx2 } = createContext({ rootDir: tempDir, packet: packet2 });
      const receipt2 = await resetAdapter.execute(ctx2);
      assert.equal(receipt2.status, 'SUBMITTED');
      assert.equal(resetTurn, 7);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('handles AbortSignal cancellation and maxTurns exhaustion cleanly', async () => {
    const tempDir = createTempDir('abort-and-turns');
    try {
      // Pre-aborted signal returns FAILED without calling LLM.
      let abortCalls = 0;
      const abortClient = new UnifiedLlmClient({
        mockResponder: () => {
          abortCalls += 1;
          return makeLlmResponse({ content: 'unreachable' });
        },
      });
      const abortAdapter = new ApiWorkerAdapter({
        llmClient: abortClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });
      const abortController = new AbortController();
      abortController.abort();
      const { ctx: abortedCtx } = createContext({ rootDir: tempDir, abortController });
      const abortedReceipt = await abortAdapter.execute(abortedCtx);
      assert.equal(abortedReceipt.status, 'FAILED');
      assert.equal(abortCalls, 0);
      assert.match(abortedReceipt.summary, /abort/iu);

      // maxTurns exhaustion terminates cleanly.
      let turnCalls = 0;
      const loopClient = new UnifiedLlmClient({
        mockResponder: () => {
          turnCalls += 1;
          return makeLlmResponse({
            toolCalls: [{ id: `l_${turnCalls}`, name: 'list_dir', arguments: { path: '.' } }],
          });
        },
      });
      const cappedAdapter = new ApiWorkerAdapter({
        llmClient: loopClient,
        maxTurns: 2,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });
      const { ctx: cappedCtx } = createContext({
        rootDir: tempDir,
        packet: createPacket({ attempt: 2 }),
      });
      const cappedReceipt = await cappedAdapter.execute(cappedCtx);
      assert.equal(cappedReceipt.status, 'FAILED');
      assert.equal(turnCalls, 2);
      assert.match(cappedReceipt.summary, /max.*turn/iu);

      // Mid-flight AbortSignal cancels an in-progress LLM call cleanly without leaking timers.
      const midAbortController = new AbortController();
      const slowLlmClient = new UnifiedLlmClient({
        mockResponder: (request) =>
          new Promise<LlmChatResponse>((_resolve, reject) => {
            const onAbort = (): void => {
              clearTimeout(slowTimer);
              reject(new Error('Request aborted mid-flight'));
            };
            const slowTimer = setTimeout(() => {
              request.abortSignal?.removeEventListener('abort', onAbort);
              reject(new Error('Slow timer elapsed unexpectedly'));
            }, 5_000);
            if (request.abortSignal?.aborted === true) {
              onAbort();
            } else {
              request.abortSignal?.addEventListener('abort', onAbort, { once: true });
            }
          }),
      });
      const midAbortAdapter = new ApiWorkerAdapter({
        llmClient: slowLlmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });
      const { ctx: midCtx } = createContext({
        rootDir: tempDir,
        packet: createPacket({ attempt: 3 }),
        abortController: midAbortController,
      });
      const midTimer = setTimeout(() => midAbortController.abort(), 35);
      try {
        const started = Date.now();
        const midReceipt = await midAbortAdapter.execute(midCtx);
        const elapsed = Date.now() - started;
        assert.equal(midReceipt.status, 'FAILED');
        assert.ok(elapsed < 2_000, `Expected fast mid-flight abort, took ${elapsed}ms`);
        assert.match(midReceipt.summary, /abort/iu);
      } finally {
        clearTimeout(midTimer);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('returns a structured FAILED receipt with persisted logs when LLM provider throws LlmClientError', async () => {
    const tempDir = createTempDir('llm-error');
    try {
      const llmClient = new UnifiedLlmClient({
        mockResponder: () => {
          throw new LlmClientError('Upstream gateway returned HTTP 503', {
            code: 'HTTP_ERROR',
            provider: 'openai-compatible',
            statusCode: 503,
            retryable: true,
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const { ctx, blackboard } = createContext({ rootDir: tempDir });
      const receipt = await adapter.execute(ctx);

      assert.equal(receipt.status, 'FAILED');
      assert.match(receipt.summary, /HTTP_ERROR/u);
      assert.match(receipt.summary, /503/u);
      const logContent = blackboard.readLog('task-alpha', 1);
      assert.ok(logContent !== undefined && logContent.includes('HTTP_ERROR'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('connects SkillPack MCP server on demand, invokes MCP tool, and kills MCP subprocess in finally', async () => {
    const tempDir = createTempDir('mcp-integration');
    try {
      const mcpScriptPath = path.join(tempDir, 'mock-mcp-server.mjs');
      const pidFilePath = path.join(tempDir, 'mcp.pid');
      writeMockMcpServerScript(mcpScriptPath, pidFilePath);

      let turn = 0;
      let observedMcpResult = '';
      let sawMcpToolDef = false;

      const llmClient = new UnifiedLlmClient({
        mockResponder: (request) => {
          turn += 1;
          if (turn === 1) {
            sawMcpToolDef = (request.tools ?? []).some((tool) => tool.name === 'mcp__calc__add');
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'mcp_1',
                  name: 'mcp__calc__add',
                  arguments: { a: 19, b: 23 },
                },
              ],
            });
          }
          if (turn === 2) {
            const toolMsg = request.messages.find((m) => m.role === 'tool' && m.toolCallId === 'mcp_1');
            observedMcpResult = toolMsg?.role === 'tool' ? toolMsg.content.trim() : '';
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'w_1',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: `sum=${observedMcpResult}\n` },
                },
              ],
            });
          }
          return makeLlmResponse({
            content: '{"status":"SUBMITTED","summary":"Computed sum via MCP calc server."}',
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
      });

      const skillPack = createSkillPack({
        allowedTools: ['write_file'],
        mcpServers: [
          {
            name: 'calc',
            command: process.execPath,
            args: [mcpScriptPath],
          },
        ],
      });

      const { ctx } = createContext({ rootDir: tempDir, skillPack });
      const receipt = await adapter.execute(ctx);

      assert.equal(sawMcpToolDef, true);
      assert.equal(observedMcpResult, '42');
      assert.equal(receipt.status, 'SUBMITTED');
      assert.equal(readFileSync(path.join(tempDir, 'out', 'result.txt'), 'utf8'), 'sum=42\n');

      // Verify MCP subprocess was cleanly terminated in finally (zero process leak).
      assert.equal(existsSync(pidFilePath), true);
      const mcpPid = Number.parseInt(readFileSync(pidFilePath, 'utf8').trim(), 10);
      assert.ok(Number.isInteger(mcpPid) && mcpPid > 0);
      assert.equal(isProcessAlive(mcpPid), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 11: MockWorkerAdapter', () => {
  it('auto-generates valid format-matched outputs, computes SHA-256, and records call history', async () => {
    const tempDir = createTempDir('mock-default');
    try {
      const adapter = new MockWorkerAdapter();
      const packet = createPacket({
        expectedOutputs: [
          { path: 'out/data.json', format: 'json' },
          { path: 'out/table.csv', format: 'csv' },
          { path: 'out/report.md', format: 'markdown' },
        ],
        writeScope: ['out/**'],
      });
      const { ctx, blackboard } = createContext({ rootDir: tempDir, packet });
      const receipt = await adapter.execute(ctx);

      const validated = ReceiptSchema.parse(receipt);
      assert.equal(validated.status, 'SUBMITTED');
      assert.equal(validated.artifacts.length, 3);

      const jsonObj: unknown = JSON.parse(
        readFileSync(path.join(tempDir, 'out', 'data.json'), 'utf8'),
      );
      assert.equal(typeof jsonObj, 'object');
      assert.ok(jsonObj !== null);

      const csvText = readFileSync(path.join(tempDir, 'out', 'table.csv'), 'utf8');
      assert.ok(csvText.split(/\r?\n/u).filter((line) => line.length > 0).length >= 2);

      const logText = blackboard.readLog(packet.taskId, packet.attempt);
      assert.ok(logText !== undefined && logText.includes('mock-worker'));

      assert.equal(adapter.getCalls().length, 1);
      assert.equal(adapter.getCalls()[0]?.taskId, packet.taskId);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports scripted multi-attempt retries, write-scope guard, and AbortSignal cancellation', async () => {
    const tempDir = createTempDir('mock-scripted');
    try {
      const adapter = new MockWorkerAdapter({
        scripts: {
          'task-alpha': [
            {
              status: 'FAILED',
              summary: 'Simulated transient error on attempt 1',
              metrics: { inputTokens: 120, outputTokens: 30, costUsd: 0.002, toolCalls: 1 },
            },
            {
              status: 'SUBMITTED',
              files: { 'out/result.txt': 'Fixed on attempt 2\n' },
              summary: 'Succeeded on escalated attempt 2',
              metrics: { inputTokens: 250, outputTokens: 80, costUsd: 0.015, toolCalls: 2 },
            },
          ],
          'task-illegal-write': {
            status: 'SUBMITTED',
            files: { 'outside/bad.txt': 'forbidden' },
            summary: 'Should be blocked by writeScope',
          },
          'task-slow': {
            status: 'SUBMITTED',
            delayMs: 5_000,
            summary: 'Slow task',
          },
        },
      });

      const { ctx: ctx1 } = createContext({
        rootDir: tempDir,
        packet: createPacket({ attempt: 1, tier: 'tier-1' }),
      });
      const r1 = await adapter.execute(ctx1);
      assert.equal(r1.status, 'FAILED');
      assert.equal(r1.metrics.costUsd, 0.002);

      const { ctx: ctx2 } = createContext({
        rootDir: tempDir,
        packet: createPacket({
          attempt: 2,
          tier: 'tier-2',
          lastRejection: 'Attempt 1 failed transiently',
        }),
      });
      const r2 = await adapter.execute(ctx2);
      assert.equal(r2.status, 'SUBMITTED');
      assert.equal(r2.metrics.costUsd, 0.015);
      assert.equal(readFileSync(path.join(tempDir, 'out', 'result.txt'), 'utf8'), 'Fixed on attempt 2\n');

      // Out-of-scope write in MockWorkerAdapter must fail safely without writing file.
      const { ctx: ctxBad } = createContext({
        rootDir: tempDir,
        packet: createPacket({ taskId: 'task-illegal-write' }),
      });
      const rBad = await adapter.execute(ctxBad);
      assert.equal(rBad.status, 'FAILED');
      assert.equal(existsSync(path.join(tempDir, 'outside', 'bad.txt')), false);

      // Abort during delayMs cancels promptly with zero leaked timers.
      const abortController = new AbortController();
      const { ctx: ctxSlow } = createContext({
        rootDir: tempDir,
        packet: createPacket({ taskId: 'task-slow' }),
        abortController,
      });
      const abortTimer = setTimeout(() => abortController.abort(), 40);
      try {
        const started = Date.now();
        const rSlow = await adapter.execute(ctxSlow);
        const elapsed = Date.now() - started;
        assert.equal(rSlow.status, 'FAILED');
        assert.ok(elapsed < 2_000, `Expected quick abort, took ${elapsed}ms`);
        assert.match(rSlow.summary, /abort/iu);
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Audit Hardening #2: ApiWorkerAdapter error diagnostic preservation', () => {
  it('preserves run_command stderr/stdout stack traces (head + tail) and web_fetch error body when tools fail', async () => {
    const tempDir = createTempDir('error-diagnostics');
    try {
      const seenToolMessages: string[] = [];
      let turn = 0;

      const llmClient = new UnifiedLlmClient({
        mockResponder: (req: LlmChatRequest) => {
          turn += 1;
          for (const msg of req.messages) {
            if (msg.role === 'tool' && !seenToolMessages.includes(msg.content)) {
              seenToolMessages.push(msg.content);
            }
          }
          if (turn === 1) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'call-cmd-fail',
                  name: 'run_command',
                  arguments: {
                    command: process.execPath,
                    args: [
                      '-e',
                      'process.stdout.write("HEAD_CONTEXT_MARKER\\n" + "x".repeat(4500) + "\\n"); process.stderr.write("TypeError: Cannot read properties of undefined at src/app.ts:42:9\\n"); process.exit(1);',
                    ],
                  },
                },
              ],
            });
          }
          if (turn === 2) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'call-fetch-fail',
                  name: 'web_fetch',
                  arguments: { url: 'https://api.example.test/fail' },
                },
              ],
            });
          }
          if (turn === 3) {
            return makeLlmResponse({
              toolCalls: [
                {
                  id: 'call-write',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: 'recovered after seeing stack\n' },
                },
              ],
            });
          }
          return makeLlmResponse({
            content: JSON.stringify({ status: 'SUBMITTED', summary: 'Fixed after inspecting stderr.' }),
          });
        },
      });

      const fakeFetch: typeof fetch = async () =>
        new Response('{"error":"upstream rate limit exceeded"}', {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
        fetchImpl: fakeFetch,
      });

      const { ctx } = createContext({
        rootDir: tempDir,
        skillPack: createSkillPack({
          allowedTools: ['read_file', 'write_file', 'run_command', 'web_fetch'],
        }),
      });

      const receipt = await adapter.execute(ctx);
      assert.equal(receipt.status, 'SUBMITTED');

      const cmdErrorMsg = seenToolMessages.find((m) => m.includes('[ERROR:COMMAND_FAILED]'));
      assert.ok(cmdErrorMsg !== undefined, 'Expected COMMAND_FAILED tool message');
      assert.match(cmdErrorMsg, /TypeError: Cannot read properties of undefined at src\/app\.ts:42:9/u);
      assert.match(cmdErrorMsg, /HEAD_CONTEXT_MARKER/u);

      const fetchErrorMsg = seenToolMessages.find((m) => m.includes('[ERROR:NETWORK_ERROR]'));
      assert.ok(fetchErrorMsg !== undefined, 'Expected NETWORK_ERROR tool message');
      assert.match(fetchErrorMsg, /upstream rate limit exceeded/u);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('folds historical tool outputs (>2 turns old), dehydrates large write_file args, slims user prompt, and debits BudgetLedger in real time per turn', async () => {
    const tempDir = createTempDir('token-compaction-realtime-ledger');
    try {
      mkdirSync(path.join(tempDir, 'inputs'), { recursive: true });
      writeFileSync(path.join(tempDir, 'inputs', 'large.txt'), `${'LINE_CONTENT_0123456789\n'.repeat(180)}`, 'utf8');

      const hugeWrittenCode = `export const payload = "${'A'.repeat(6_000)}";\n`;
      const ledger = new BudgetLedger({ runId: 'run-m11-001', maxTotalUsd: 0.05 });
      const capturedTurnMessages: LlmChatRequest['messages'][] = [];
      let turn = 0;

      const llmClient = new UnifiedLlmClient({
        mockResponder: (req: LlmChatRequest) => {
          turn += 1;
          capturedTurnMessages.push(req.messages.map((m) => ({ ...m })));

          // Verify real-time ledger debit occurred immediately after prior turns!
          if (turn === 2) {
            assert.equal(ledger.getSpentUsd(), 0.01);
          } else if (turn === 3) {
            assert.equal(ledger.getSpentUsd(), 0.02);
          } else if (turn === 4) {
            assert.equal(ledger.getSpentUsd(), 0.03);
          }

          if (turn === 1) {
            return makeLlmResponse({
              costUsd: 0.01,
              toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'inputs/large.txt' } }],
            });
          }
          if (turn === 2) {
            return makeLlmResponse({
              costUsd: 0.01,
              toolCalls: [
                {
                  id: 'c2',
                  name: 'write_file',
                  arguments: { path: 'out/result.txt', content: hugeWrittenCode },
                },
              ],
            });
          }
          if (turn === 3) {
            return makeLlmResponse({
              costUsd: 0.01,
              toolCalls: [{ id: 'c3', name: 'list_dir', arguments: { path: 'out' } }],
            });
          }
          if (turn === 4) {
            return makeLlmResponse({
              costUsd: 0.01,
              toolCalls: [{ id: 'c4', name: 'list_dir', arguments: { path: 'inputs' } }],
            });
          }
          return makeLlmResponse({
            costUsd: 0.005,
            content: JSON.stringify({ status: 'SUBMITTED', summary: 'Compacted execution done.' }),
          });
        },
      });

      const adapter = new ApiWorkerAdapter({
        llmClient,
        models: {
          'tier-1': createMockProfile(),
          'tier-2': createMockProfile({ model: 'mock-tier-2' }),
        },
        ledger,
      });

      const { ctx } = createContext({
        rootDir: tempDir,
        ledger,
      });

      const receipt = await adapter.execute(ctx);
      assert.equal(receipt.status, 'SUBMITTED');
      assert.equal(ledger.getSpentUsd(), 0.045);

      // 1. User prompt strips scheduler-only fields (runId, estimatedTokens, budget, readOnly).
      const turn1User = capturedTurnMessages[0]?.find((m) => m.role === 'user')?.content ?? '';
      assert.equal(turn1User.includes('"estimatedTokens"'), false);
      assert.equal(turn1User.includes('"maxRepeatedErrors"'), false);
      assert.equal(turn1User.includes('"readOnly"'), false);

      // 2. By turn 5 (after turn 1 & turn 2 are > 2 turns old):
      //    - Turn 1 read_file output must be folded to a 1-line summary (NOT 4KB raw lines).
      //    - Turn 2 write_file content argument must be dehydrated (NOT 6KB raw 'AAAA...').
      const turn5Messages = capturedTurnMessages[4] ?? [];
      const turn1ToolMsg = turn5Messages.find((m) => m.role === 'tool' && m.toolCallId === 'c1');
      assert.ok(turn1ToolMsg !== undefined);
      assert.ok(turn1ToolMsg.content.length < 300, `Expected folded turn 1 read_file, got ${turn1ToolMsg.content.length} chars`);
      assert.match(turn1ToolMsg.content, /folded/iu);

      const turn2AssistantMsg = turn5Messages.find(
        (m): m is Extract<LlmChatRequest['messages'][number], { readonly role: 'assistant' }> =>
          m.role === 'assistant' && m.toolCalls?.some((tc) => tc.id === 'c2') === true,
      );
      assert.ok(turn2AssistantMsg !== undefined);
      const serializedTurn2Args = JSON.stringify(turn2AssistantMsg.toolCalls?.[0]?.arguments ?? {});
      assert.ok(
        serializedTurn2Args.length < 400,
        `Expected dehydrated write_file content arg, got ${serializedTurn2Args.length} chars`,
      );
      assert.match(serializedTurn2Args, /dehydrated/iu);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
