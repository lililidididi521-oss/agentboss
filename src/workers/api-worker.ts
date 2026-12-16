import path from 'node:path';
import { z } from 'zod';
import { computeBufferSha256 } from '../blackboard/workspace.js';
import { truncateTextSafely } from '../blackboard/slicer.js';
import { ModelProfileSchema, type ModelProfile } from '../config/config.js';
import {
  nanoUsdToUsd,
  usdToNanoUsd,
  type BudgetLedger,
} from '../ledger/budget-ledger.js';
import {
  LlmClientError,
  extractJsonFromText,
  type JsonObject,
  type LlmChatResponse,
  type LlmClient,
  type LlmMessage,
  type LlmToolCall,
} from '../llm/client.js';
import {
  estimateProfileMinReserveUsd,
  type ModelRouter,
} from '../router/model-router.js';
import {
  ReceiptSchema,
  TaskPacketSchema,
  type Receipt,
  type ReceiptStatus,
  type TaskPacket,
  type WorkerTier,
} from '../types/protocol.js';
import {
  SkillPackSpecSchema,
  assertValidWorkerReceipt,
  collectReceiptArtifacts,
  truncateReceiptBlockReason,
  truncateReceiptSummary,
  type SkillPackSpec,
  type WorkerAdapter,
  type WorkerAdapterHealth,
  type WorkerExecutionContext,
} from './adapter.js';
import {
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  McpClientManager,
  type McpServerConfig,
} from './mcp-client.js';
import {
  DEFAULT_COMMAND_IDLE_TIMEOUT_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  WorkerToolbox,
  type WebSearchHandler,
} from './tools.js';
import { LoopBreaker } from './watchdog.js';

export const DEFAULT_API_WORKER_ID = 'api-worker';
export const DEFAULT_API_WORKER_MAX_TURNS = 24;
export const DEFAULT_API_WORKER_MAX_TOOL_OUTPUT_CHARS = 8_000;

const ApiWorkerConfigSchema = z.strictObject({
  workerId: z.string().trim().min(1).max(64).default(DEFAULT_API_WORKER_ID),
  maxTurns: z.number().int().min(1).max(100).default(DEFAULT_API_WORKER_MAX_TURNS),
  maxToolOutputChars: z
    .number()
    .int()
    .min(256)
    .max(64_000)
    .default(DEFAULT_API_WORKER_MAX_TOOL_OUTPUT_CHARS),
  allowPrivateNetworks: z.boolean().default(true),
  mcpRequestTimeoutMs: z
    .number()
    .int()
    .min(50)
    .max(300_000)
    .default(DEFAULT_MCP_REQUEST_TIMEOUT_MS),
});

type ApiWorkerConfig = z.infer<typeof ApiWorkerConfigSchema>;

const FinalWorkerConclusionSchema = z.object({
  status: z.string().min(1).optional(),
  summary: z.string().optional(),
  blockReason: z.string().optional(),
});

export interface ApiWorkerAdapterOptions {
  readonly llmClient: LlmClient;
  readonly modelRouter?: ModelRouter;
  readonly models?: Readonly<Record<WorkerTier, ModelProfile>>;
  readonly workerId?: string;
  readonly maxTurns?: number;
  readonly maxToolOutputChars?: number;
  readonly ledger?: BudgetLedger;
  readonly commandEnv?: Readonly<Record<string, string | undefined>>;
  readonly webSearchHandler?: WebSearchHandler;
  readonly fetchImpl?: typeof fetch;
  readonly allowPrivateNetworks?: boolean;
  readonly mcpRequestTimeoutMs?: number;
}

interface ParsedConclusion {
  readonly status: ReceiptStatus;
  readonly summary: string;
  readonly blockReason?: string;
}

const RECENT_UNFOLDED_TURN_WINDOW = 2;
const DEHYDRATE_ARG_MIN_CHARS = 256;
const FOLD_TOOL_RESULT_MIN_CHARS = 240;

interface TurnTaggedMessage {
  readonly turn: number;
  readonly message: LlmMessage;
}

function buildSystemPrompt(skillPack: SkillPackSpec): string {
  const lines: string[] = [
    `You are an AgentBoss micro-agent worker for Skill Pack "${skillPack.name}" (${skillPack.id}).`,
    `Role: ${skillPack.description}`,
  ];
  if (skillPack.instructions.trim().length > 0) {
    lines.push(`Instructions:\n${skillPack.instructions.trim()}`);
  }
  lines.push(
    'Rules:',
    '- Write/edit files strictly within packet.writeScope.',
    '- Never declare DONE; downstream Gate 1 and Gate 2 verify outputs.',
    '- Finish without tool calls using JSON: {"status":"SUBMITTED"|"BLOCKED"|"FAILED","summary":"...","blockReason":"optional"}.',
  );
  return lines.join('\n');
}

function buildUserPrompt(packet: TaskPacket): string {
  // Strictly serialize only task-relevant fields from the <500-token sliced TaskPacket
  // (omitting scheduler-only metadata: runId, estimatedTokens, budget, readOnly).
  const slimPayload: Record<string, unknown> = {
    taskId: packet.taskId,
    attempt: packet.attempt,
    goal: packet.goal,
    inputs: packet.inputs.map((inp) => ({ path: inp.path, summary: inp.summary })),
    expectedOutputs: packet.expectedOutputs,
    writeScope: packet.writeScope,
    acceptanceCriteria: packet.acceptanceCriteria,
    ...(packet.lastRejection !== undefined ? { lastRejection: packet.lastRejection } : {}),
  };
  return `Execute this TaskPacket and produce all expectedOutputs:\n${JSON.stringify(slimPayload)}`;
}

function dehydrateLargeString(value: string, label: string): string {
  const digest = computeBufferSha256(value).slice(0, 8);
  return `[dehydrated ${label}: ${value.length} chars, sha256=${digest}, persisted on disk]`;
}

function dehydrateToolCallForHistory(call: LlmToolCall): LlmToolCall {
  if (call.name !== 'write_file' && call.name !== 'edit_file') {
    return call;
  }
  let changed = false;
  const nextArgs: JsonObject = { ...call.arguments };
  for (const field of ['content', 'replacement', 'target'] as const) {
    const val = nextArgs[field];
    if (typeof val === 'string' && val.length > DEHYDRATE_ARG_MIN_CHARS) {
      nextArgs[field] = dehydrateLargeString(val, `${call.name}.${field}`);
      changed = true;
    }
  }
  if (!changed) {
    return call;
  }
  return {
    id: call.id,
    name: call.name,
    arguments: nextArgs,
  };
}

function foldHistoricalToolMessage(msg: Extract<LlmMessage, { readonly role: 'tool' }>): LlmMessage {
  if (msg.content.length <= FOLD_TOOL_RESULT_MIN_CHARS) {
    return msg;
  }
  const toolLabel = msg.name ?? 'tool';
  try {
    const parsed: unknown = JSON.parse(msg.content);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (toolLabel === 'read_file' && typeof rec['path'] === 'string') {
        const linesInfo =
          typeof rec['startLine'] === 'number' && typeof rec['endLine'] === 'number'
            ? `lines ${rec['startLine']}-${rec['endLine']}/${String(rec['totalLines'] ?? '?')}`
            : '';
        const bytesInfo = typeof rec['totalBytes'] === 'number' ? `, ${rec['totalBytes']}B` : '';
        const digest =
          typeof rec['content'] === 'string' ? `, sha256=${computeBufferSha256(rec['content']).slice(0, 8)}` : '';
        return {
          ...msg,
          content: `[folded read_file ${rec['path']}: ${linesInfo}${bytesInfo}${digest}]`,
        };
      }
      if ((toolLabel === 'write_file' || toolLabel === 'edit_file') && typeof rec['path'] === 'string') {
        return {
          ...msg,
          content: `[folded ${toolLabel} ${rec['path']}: ${String(rec['bytes'] ?? '?')}B, sha256=${String(rec['sha256'] ?? '').slice(0, 8)}]`,
        };
      }
      if (toolLabel === 'list_dir' && typeof rec['path'] === 'string' && Array.isArray(rec['entries'])) {
        return {
          ...msg,
          content: `[folded list_dir ${rec['path']}: ${rec['entries'].length} entries]`,
        };
      }
      if (toolLabel === 'run_command') {
        return {
          ...msg,
          content: `[folded run_command: exitCode=${String(rec['exitCode'] ?? '?')}, ${String(rec['durationMs'] ?? '?')}ms]`,
        };
      }
    }
  } catch {
    // Non-JSON tool output; fall through to generic compact 1-line fold.
  }

  const firstLine = msg.content.replace(/\s+/gu, ' ').trim().slice(0, 120);
  return {
    ...msg,
    content: `[folded ${toolLabel} (${msg.content.length} chars): ${firstLine}]`,
  };
}

function buildCompactedMessagesForTurn(
  history: readonly TurnTaggedMessage[],
  currentTurn: number,
): LlmMessage[] {
  const foldCutoffTurn = currentTurn - RECENT_UNFOLDED_TURN_WINDOW;
  return history.map((entry) => {
    const { turn, message } = entry;
    if (turn <= 0 || turn > foldCutoffTurn) {
      return message;
    }
    if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      return {
        ...message,
        toolCalls: message.toolCalls.map(dehydrateToolCallForHistory),
      };
    }
    if (message.role === 'tool') {
      return foldHistoricalToolMessage(message);
    }
    return message;
  });
}

function truncateHeadAndTail(
  text: string,
  maxChars: number,
  headChars = 500,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const marker = '\n...[middle truncated]...\n';
  if (maxChars <= marker.length + 20) {
    return text.slice(0, Math.max(0, maxChars));
  }
  const available = maxChars - marker.length;
  const headLen = Math.min(headChars, Math.floor(available * 0.35));
  const tailLen = Math.max(0, available - headLen);
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

function extractDiagnosticDetailFromOutput(output: string): string {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return '';
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const stdout = typeof record['stdout'] === 'string' ? record['stdout'].trim() : '';
      const stderr = typeof record['stderr'] === 'string' ? record['stderr'].trim() : '';
      if (stdout.length > 0 || stderr.length > 0) {
        const sections: string[] = [];
        if (stdout.length > 0) {
          sections.push(`stdout:\n${stdout}`);
        }
        if (stderr.length > 0) {
          sections.push(`stderr:\n${stderr}`);
        }
        return sections.join('\n\n');
      }

      const content = typeof record['content'] === 'string' ? record['content'].trim() : '';
      if (content.length > 0) {
        const status = typeof record['status'] === 'number' ? `HTTP ${record['status']} ` : '';
        return `${status}body:\n${content}`;
      }
    }
  } catch {
    // Non-JSON tool error output; return raw text directly.
  }

  return trimmed;
}

export function formatToolOutputForModel(
  output: string,
  errorCode: string | undefined,
  errorMessage: string | undefined,
  isError: boolean,
  maxChars: number,
): string {
  if (isError) {
    const header = `[ERROR:${errorCode ?? 'EXECUTION_ERROR'}] ${errorMessage ?? 'Tool execution failed'}`;
    const detail = extractDiagnosticDetailFromOutput(output);
    const hasDistinctDetail =
      detail.length > 0 &&
      (errorMessage === undefined || detail !== errorMessage.trim());

    if (!hasDistinctDetail) {
      return truncateHeadAndTail(header, maxChars, 500);
    }

    const maxDetailChars = Math.max(200, Math.min(3_000, maxChars - header.length - 1));
    const boundedDetail = truncateHeadAndTail(detail, maxDetailChars, 500);
    const combined = `${header}\n${boundedDetail}`;
    return truncateHeadAndTail(combined, maxChars, 500);
  }

  if (output.length <= maxChars) {
    return output;
  }
  const suffix = `\n...[truncated to ${maxChars} chars]`;
  return `${output.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

function parseFinalConclusion(rawContent: string): ParsedConclusion {
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    return {
      status: 'SUBMITTED',
      summary: 'Completed execution and submitted artifacts for verification.',
    };
  }

  try {
    const extracted = extractJsonFromText(trimmed);
    const parsed = FinalWorkerConclusionSchema.safeParse(extracted.value);
    if (parsed.success) {
      const normalizedStatus = parsed.data.status?.trim().toUpperCase();
      // Security invariant (SPEC §4.2): Worker can NEVER declare DONE; any attempted DONE maps to SUBMITTED.
      let status: ReceiptStatus = 'SUBMITTED';
      if (normalizedStatus === 'BLOCKED') {
        status = 'BLOCKED';
      } else if (normalizedStatus === 'FAILED') {
        status = 'FAILED';
      }

      const summary = truncateReceiptSummary(
        parsed.data.summary ?? trimmed,
        status === 'BLOCKED'
          ? 'Worker reported task blocked.'
          : status === 'FAILED'
            ? 'Worker reported task failed.'
            : 'Completed execution and submitted artifacts for verification.',
      );
      const blockReason =
        status === 'BLOCKED'
          ? truncateReceiptBlockReason(parsed.data.blockReason ?? parsed.data.summary)
          : undefined;
      return {
        status,
        summary,
        ...(blockReason !== undefined ? { blockReason } : {}),
      };
    }
  } catch {
    // Plain-text conclusion without embedded JSON is valid; treat as SUBMITTED summary.
  }

  return {
    status: 'SUBMITTED',
    summary: truncateReceiptSummary(
      trimmed,
      'Completed execution and submitted artifacts for verification.',
    ),
  };
}

function resolveMcpConfigsForWorkingDir(
  mcpServers: readonly McpServerConfig[],
  workingDir: string,
  defaultTimeoutMs: number,
): McpServerConfig[] {
  return mcpServers.map((server) => ({
    ...server,
    cwd:
      server.cwd !== undefined
        ? path.resolve(workingDir, server.cwd)
        : path.resolve(workingDir),
    requestTimeoutMs: Math.min(server.requestTimeoutMs, defaultTimeoutMs),
  }));
}

interface BudgetGuardOutcome {
  readonly ok: boolean;
  readonly reason?: string;
}

export class ApiWorkerAdapter implements WorkerAdapter {
  public readonly engine = 'api' as const;

  private readonly llmClient: LlmClient;
  private readonly modelRouter: ModelRouter | undefined;
  private readonly models: Readonly<Record<WorkerTier, ModelProfile>> | undefined;
  private readonly config: ApiWorkerConfig;
  private readonly ledger: BudgetLedger | undefined;
  private readonly commandEnv: Readonly<Record<string, string | undefined>> | undefined;
  private readonly webSearchHandler: WebSearchHandler | undefined;
  private readonly fetchImpl: typeof fetch | undefined;

  public constructor(options: ApiWorkerAdapterOptions) {
    this.llmClient = options.llmClient;
    this.modelRouter = options.modelRouter;
    if (options.models !== undefined) {
      this.models = {
        'tier-1': ModelProfileSchema.parse(options.models['tier-1']),
        'tier-2': ModelProfileSchema.parse(options.models['tier-2']),
      };
    }
    this.config = ApiWorkerConfigSchema.parse({
      workerId: options.workerId,
      maxTurns: options.maxTurns,
      maxToolOutputChars: options.maxToolOutputChars,
      allowPrivateNetworks: options.allowPrivateNetworks,
      mcpRequestTimeoutMs: options.mcpRequestTimeoutMs,
    });
    this.ledger = options.ledger;
    this.commandEnv = options.commandEnv;
    this.webSearchHandler = options.webSearchHandler;
    this.fetchImpl = options.fetchImpl;
  }

  public async healthCheck(): Promise<WorkerAdapterHealth> {
    const hasModelSource = this.modelRouter !== undefined || this.models !== undefined;
    return {
      ok: true,
      detail: hasModelSource
        ? `ApiWorkerAdapter (${this.config.workerId}) ready with configured model routing`
        : `ApiWorkerAdapter (${this.config.workerId}) ready (requires ctx.modelProfile per task)`,
    };
  }

  public async execute(ctx: WorkerExecutionContext): Promise<Receipt> {
    const startedAt = Date.now();
    const packet = TaskPacketSchema.parse(ctx.packet);
    const skillPack = SkillPackSpecSchema.parse(ctx.skillPack);
    const profile = this.resolveModelProfile(packet.tier, ctx.modelProfile);
    const activeLedger = ctx.ledger ?? this.ledger;

    const logLines: string[] = [];
    const appendLog = (message: string): void => {
      logLines.push(`[${new Date().toISOString()}] ${message}`);
    };

    appendLog(
      `start taskId=${packet.taskId} runId=${packet.runId} attempt=${packet.attempt} tier=${packet.tier} model=${profile.model} skillPack=${skillPack.id}`,
    );

    const maxTaskNanoUsd = usdToNanoUsd(packet.budget.maxUsd);
    const hardTimeoutMs = packet.budget.timeoutSec * 1_000;
    const deadlineMs = startedAt + hardTimeoutMs;

    let inputTokens = 0;
    let outputTokens = 0;
    let costNanoUsd = 0n;
    let toolCalls = 0;
    let modelUsed = profile.model;
    let status: ReceiptStatus = 'FAILED';
    let summary = 'Worker execution did not complete.';
    let blockReason: string | undefined;

    const taskAbortController = new AbortController();
    let hardTimedOut = false;

    const onExternalAbort = (): void => {
      if (!taskAbortController.signal.aborted) {
        taskAbortController.abort();
      }
    };

    if (ctx.abortSignal.aborted) {
      taskAbortController.abort();
    } else {
      ctx.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const hardTimeoutHandle = setTimeout(() => {
      hardTimedOut = true;
      if (!taskAbortController.signal.aborted) {
        taskAbortController.abort();
      }
    }, hardTimeoutMs);

    let mcpManager: McpClientManager | undefined;
    let toolbox: WorkerToolbox | undefined;

    const checkBudgetGuard = (mode: 'before-turn' | 'after-turn'): BudgetGuardOutcome => {
      const totalTokens = inputTokens + outputTokens;
      const spentUsd = nanoUsdToUsd(costNanoUsd);

      if (mode === 'after-turn') {
        if (totalTokens > packet.budget.maxTokens) {
          return {
            ok: false,
            reason: `Single-task token budget exceeded (${totalTokens} / ${packet.budget.maxTokens})`,
          };
        }
        if (costNanoUsd > maxTaskNanoUsd) {
          return {
            ok: false,
            reason: `Single-task USD budget exceeded ($${spentUsd} / $${packet.budget.maxUsd})`,
          };
        }
      } else {
        if (totalTokens >= packet.budget.maxTokens) {
          return {
            ok: false,
            reason: `Single-task token budget exhausted before next turn (${totalTokens} / ${packet.budget.maxTokens})`,
          };
        }
        if (costNanoUsd >= maxTaskNanoUsd) {
          return {
            ok: false,
            reason: `Single-task USD budget exhausted before next turn ($${spentUsd} / $${packet.budget.maxUsd})`,
          };
        }
      }

      if (activeLedger !== undefined) {
        if (activeLedger.isCircuitBroken()) {
          return {
            ok: false,
            reason: `Run budget circuit breaker already tripped ($${activeLedger.getSpentUsd()} / $${activeLedger.getMaxTotalUsd()})`,
          };
        }
        const estimatedReserveUsd = estimateProfileMinReserveUsd(profile);
        const ledgerCheck = activeLedger.checkTaskAttemptBudget({
          taskId: packet.taskId,
          attempt: packet.attempt,
          taskBudget: packet.budget,
          // Usage is debited into activeLedger in real time after every turn, so projected delta is 0.
          projectedTokens: 0,
          projectedUsd: 0,
          estimatedMinReserveUsd: mode === 'before-turn' ? estimatedReserveUsd : 0,
        });
        if (!ledgerCheck.allowed) {
          return {
            ok: false,
            reason: ledgerCheck.reason,
          };
        }
      }

      return { ok: true };
    };

    try {
      if (ctx.abortSignal.aborted) {
        status = 'FAILED';
        summary = 'Task execution aborted before start.';
        appendLog(`abort reason=${summary}`);
      } else {
        // 1. Lazily connect SkillPack MCP servers (reusing Run-level McpConnectionPool when provided).
        const usingPooledMcp = ctx.mcpPool !== undefined;
        if (skillPack.mcpServers.length > 0) {
          const remainingMs = Math.max(50, deadlineMs - Date.now());
          const fallbackMcpCwd = usingPooledMcp ? ctx.projectRoot : ctx.workingDir;
          const mcpConfigs = resolveMcpConfigsForWorkingDir(
            skillPack.mcpServers,
            fallbackMcpCwd,
            Math.min(this.config.mcpRequestTimeoutMs, remainingMs),
          );
          if (ctx.mcpPool !== undefined) {
            mcpManager = await ctx.mcpPool.acquireManager(mcpConfigs, {
              timeoutMs: Math.min(this.config.mcpRequestTimeoutMs, remainingMs),
              abortSignal: taskAbortController.signal,
            });
            appendLog(
              `mcp acquired from pool servers=[${mcpManager.listConnectedServers().join(',')}] tools=${mcpManager.getToolDefinitions().length}`,
            );
          } else {
            mcpManager = new McpClientManager(mcpConfigs);
            const bindings = await mcpManager.connectAll({
              timeoutMs: Math.min(this.config.mcpRequestTimeoutMs, remainingMs),
              abortSignal: taskAbortController.signal,
            });
            appendLog(
              `mcp connected servers=[${mcpManager.listConnectedServers().join(',')}] tools=${bindings.length}`,
            );
          }
        }

        // 2. Construct minimal WorkerToolbox scoped strictly to SkillPack.allowedTools & packet.writeScope.
        toolbox = new WorkerToolbox({
          workingDir: ctx.workingDir,
          allowedTools: skillPack.allowedTools,
          writeScope: packet.writeScope,
          commandTimeoutMs: Math.max(
            50,
            Math.min(DEFAULT_COMMAND_TIMEOUT_MS, hardTimeoutMs),
          ),
          commandIdleTimeoutMs: Math.max(
            50,
            Math.min(DEFAULT_COMMAND_IDLE_TIMEOUT_MS, packet.budget.idleTimeoutSec * 1_000),
          ),
          allowPrivateNetworks: this.config.allowPrivateNetworks,
          closeMcpOnClose: !usingPooledMcp,
          ...(this.commandEnv !== undefined ? { commandEnv: this.commandEnv } : {}),
          ...(this.webSearchHandler !== undefined
            ? { webSearchHandler: this.webSearchHandler }
            : {}),
          ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
          ...(mcpManager !== undefined ? { mcpManager } : {}),
        });

        const toolDefinitions = toolbox.getToolDefinitions();
        appendLog(
          `toolbox ready tools=[${toolDefinitions.map((tool) => tool.name).join(',')}]`,
        );

        const loopBreaker = new LoopBreaker({
          maxRepeatedErrors: packet.budget.maxRepeatedErrors,
        });

        const history: TurnTaggedMessage[] = [
          { turn: 0, message: { role: 'system', content: buildSystemPrompt(skillPack) } },
          { turn: 0, message: { role: 'user', content: buildUserPrompt(packet) } },
        ];

        const effectiveMaxTurns = Math.min(
          100,
          Math.max(1, skillPack.maxTurns ?? this.config.maxTurns),
        );

        let completedLoop = false;

        for (let turn = 1; turn <= effectiveMaxTurns; turn += 1) {
          if (taskAbortController.signal.aborted) {
            status = 'FAILED';
            summary = hardTimedOut
              ? `Hard timeout exceeded after ${packet.budget.timeoutSec}s.`
              : 'Task execution aborted.';
            appendLog(`turn=${turn} halted reason=${summary}`);
            completedLoop = true;
            break;
          }

          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            hardTimedOut = true;
            status = 'FAILED';
            summary = `Hard timeout exceeded after ${packet.budget.timeoutSec}s.`;
            appendLog(`turn=${turn} halted reason=${summary}`);
            completedLoop = true;
            break;
          }

          const preBudget = checkBudgetGuard('before-turn');
          if (!preBudget.ok) {
            status = 'FAILED';
            summary = truncateReceiptSummary(preBudget.reason ?? 'Budget exceeded before turn.');
            appendLog(`turn=${turn} budget_blocked reason=${summary}`);
            completedLoop = true;
            break;
          }

          const compactedMessages = buildCompactedMessagesForTurn(history, turn);
          appendLog(`turn=${turn} llm.chat request messages=${compactedMessages.length}`);

          let response: LlmChatResponse;
          try {
            response = await this.llmClient.chat({
              profile,
              messages: compactedMessages,
              promptCaching: true,
              ...(toolDefinitions.length > 0
                ? { tools: toolDefinitions, toolChoice: 'auto' as const }
                : {}),
              timeoutMs: Math.max(10, Math.min(profile.timeoutMs, remainingMs)),
              abortSignal: taskAbortController.signal,
            });
          } catch (error: unknown) {
            if (hardTimedOut) {
              status = 'FAILED';
              summary = `Hard timeout exceeded after ${packet.budget.timeoutSec}s during LLM call.`;
            } else if (ctx.abortSignal.aborted) {
              status = 'FAILED';
              summary = 'Task execution aborted during LLM call.';
            } else if (error instanceof LlmClientError) {
              status = 'FAILED';
              summary = truncateReceiptSummary(
                `LLM error (${error.code}): ${error.message}`,
                'LLM invocation failed.',
              );
            } else {
              status = 'FAILED';
              summary = truncateReceiptSummary(
                `Unexpected LLM error: ${error instanceof Error ? error.message : String(error)}`,
                'Unexpected LLM error.',
              );
            }
            appendLog(`turn=${turn} llm.chat error=${summary}`);
            completedLoop = true;
            break;
          }

          modelUsed = response.model.slice(0, 100);
          inputTokens += response.usage.inputTokens;
          outputTokens += response.usage.outputTokens;
          costNanoUsd += usdToNanoUsd(response.usage.costUsd);

          // Real-time per-turn ledger debit so concurrent tasks immediately see in-flight spend.
          if (activeLedger !== undefined) {
            activeLedger.recordUsage({
              category: 'worker',
              taskId: packet.taskId,
              attempt: packet.attempt,
              modelUsed,
              tier: packet.tier,
              operation: `api-worker-turn-${turn}`,
              inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens,
              costUsd: response.usage.costUsd,
              durationMs: response.durationMs,
              toolCalls: response.toolCalls.length,
              idempotencyKey: `worker:${packet.runId}:${packet.taskId}:a${packet.attempt}:t${turn}`,
            });
          }

          appendLog(
            `turn=${turn} llm.chat ok model=${response.model} stop=${response.stopReason} in=${response.usage.inputTokens} out=${response.usage.outputTokens} usd=${response.usage.costUsd} toolCalls=${response.toolCalls.length}`,
          );

          const postBudget = checkBudgetGuard('after-turn');
          if (!postBudget.ok) {
            status = 'FAILED';
            summary = truncateReceiptSummary(postBudget.reason ?? 'Budget exceeded after turn.');
            appendLog(`turn=${turn} budget_exceeded reason=${summary}`);
            completedLoop = true;
            break;
          }

          if (response.toolCalls.length === 0) {
            const conclusion = parseFinalConclusion(response.content);
            status = conclusion.status;
            summary = conclusion.summary;
            blockReason = conclusion.blockReason;
            appendLog(`turn=${turn} final status=${status} summary=${summary}`);
            completedLoop = true;
            break;
          }

          history.push({
            turn,
            message: {
              role: 'assistant',
              content: response.content,
              toolCalls: [...response.toolCalls],
            },
          });

          let trippedFailure = false;
          for (const call of response.toolCalls) {
            if (taskAbortController.signal.aborted || Date.now() >= deadlineMs) {
              status = 'FAILED';
              summary = hardTimedOut || Date.now() >= deadlineMs
                ? `Hard timeout exceeded after ${packet.budget.timeoutSec}s before tool "${call.name}".`
                : `Task execution aborted before tool "${call.name}".`;
              appendLog(`turn=${turn} tool:${call.name} skipped reason=${summary}`);
              trippedFailure = true;
              break;
            }

            toolCalls += 1;
            const toolResult = await toolbox.execute(call.name, call.arguments, {
              abortSignal: taskAbortController.signal,
            });

            appendLog(
              `turn=${turn} tool:${call.name} ok=${toolResult.ok} durationMs=${toolResult.durationMs}${
                toolResult.errorCode !== undefined ? ` errorCode=${toolResult.errorCode}` : ''
              }`,
            );

            if (toolResult.isError || !toolResult.ok) {
              const errorText = `${toolResult.errorCode ?? 'EXECUTION_ERROR'}: ${
                toolResult.errorMessage ?? toolResult.output
              }`;
              const breaker = loopBreaker.recordError({
                op: `tool:${call.name}`,
                args: call.arguments,
                error: errorText,
              });
              appendLog(
                `turn=${turn} tool:${call.name} error="${truncateTextSafely(errorText, 240)}" consecutive=${breaker.consecutiveCount}/${breaker.maxRepeatedErrors}`,
              );

              if (breaker.tripped) {
                status = 'FAILED';
                summary = truncateReceiptSummary(
                  breaker.reason ?? 'LoopBreaker tripped on repeated identical tool errors.',
                );
                appendLog(`turn=${turn} loop_breaker tripped reason=${summary}`);
                trippedFailure = true;
                break;
              }
            } else {
              loopBreaker.recordSuccess();
            }

            const formattedOutput = formatToolOutputForModel(
              toolResult.output,
              toolResult.errorCode,
              toolResult.errorMessage,
              toolResult.isError,
              this.config.maxToolOutputChars,
            );

            history.push({
              turn,
              message: {
                role: 'tool',
                toolCallId: call.id,
                name: call.name,
                content: formattedOutput,
                isError: toolResult.isError,
              },
            });
          }

          if (trippedFailure) {
            completedLoop = true;
            break;
          }
        }

        if (!completedLoop) {
          status = 'FAILED';
          summary = `Exceeded maximum API worker turns (${effectiveMaxTurns}) without submitting final response.`;
          appendLog(`halted reason=${summary}`);
        }
      }
    } catch (error: unknown) {
      status = 'FAILED';
      summary = truncateReceiptSummary(
        `ApiWorkerAdapter execution error: ${error instanceof Error ? error.message : String(error)}`,
        'ApiWorkerAdapter execution error.',
      );
      appendLog(`fatal error=${summary}`);
    } finally {
      clearTimeout(hardTimeoutHandle);
      ctx.abortSignal.removeEventListener('abort', onExternalAbort);

      if (toolbox !== undefined) {
        try {
          await toolbox.close();
        } catch {
          // Ensure MCP cleanup errors never mask the task receipt or leave resources dangling.
        }
      } else if (mcpManager !== undefined) {
        try {
          await mcpManager.closeAll();
        } catch {
          // Ensure MCP cleanup errors never mask the task receipt.
        }
      }
    }

    const artifacts = collectReceiptArtifacts({
      workingDir: ctx.workingDir,
      expectedOutputs: packet.expectedOutputs,
      ...(toolbox !== undefined ? { modifiedFiles: toolbox.modifiedFiles } : {}),
    });

    appendLog(
      `finish status=${status} artifacts=${artifacts.length} inputTokens=${inputTokens} outputTokens=${outputTokens} costUsd=${nanoUsdToUsd(costNanoUsd)} toolCalls=${toolCalls}`,
    );

    const writtenLog = ctx.blackboard.writeLog(
      packet.taskId,
      packet.attempt,
      `${logLines.join('\n')}\n`,
    );

    const receipt: Receipt = ReceiptSchema.parse({
      taskId: packet.taskId,
      attempt: packet.attempt,
      workerId: this.config.workerId,
      modelUsed: modelUsed.slice(0, 100),
      status,
      artifacts,
      summary: truncateReceiptSummary(summary),
      ...(blockReason !== undefined ? { blockReason } : {}),
      logPath: writtenLog.relativePath,
      metrics: {
        inputTokens,
        outputTokens,
        costUsd: nanoUsdToUsd(costNanoUsd),
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCalls,
      },
    });

    return assertValidWorkerReceipt(receipt, packet.taskId, packet.attempt);
  }

  private resolveModelProfile(
    tier: WorkerTier,
    overrideProfile: ModelProfile | undefined,
  ): ModelProfile {
    if (overrideProfile !== undefined) {
      return ModelProfileSchema.parse(overrideProfile);
    }
    if (this.modelRouter !== undefined) {
      return this.modelRouter.getModelProfile(tier);
    }
    if (this.models !== undefined) {
      return this.models[tier];
    }
    throw new Error(
      `ApiWorkerAdapter cannot resolve ModelProfile for tier "${tier}": provide modelRouter, models, or ctx.modelProfile`,
    );
  }
}
