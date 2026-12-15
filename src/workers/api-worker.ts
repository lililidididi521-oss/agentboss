import path from 'node:path';
import { z } from 'zod';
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
  type LlmChatResponse,
  type LlmClient,
  type LlmMessage,
} from '../llm/client.js';
import type { ModelRouter } from '../router/model-router.js';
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

function buildSystemPrompt(skillPack: SkillPackSpec, packet: TaskPacket): string {
  const lines: string[] = [
    `You are an AgentBoss micro-agent worker executing a single sliced TaskPacket for Skill Pack "${skillPack.name}" (${skillPack.id}).`,
    `Skill Pack description: ${skillPack.description}`,
  ];
  if (skillPack.instructions.trim().length > 0) {
    lines.push(`Skill instructions:\n${skillPack.instructions.trim()}`);
  }
  lines.push(
    'Rules:',
    `- Write or edit files strictly within writeScope: ${packet.writeScope.join(', ')}.`,
    '- Do not attempt to declare the task DONE; downstream Gate 1 and Gate 2 verify all artifacts.',
    '- When finished, reply without tool calls using a concise JSON object: {"status":"SUBMITTED"|"BLOCKED"|"FAILED","summary":"...","blockReason":"optional when BLOCKED"}.',
  );
  return lines.join('\n');
}

function buildUserPrompt(packet: TaskPacket): string {
  // Strictly serialize only the <500-token sliced TaskPacket (SPEC §4.1 & AGENTS.md redline #2).
  return `Execute this TaskPacket and produce all expectedOutputs:\n${JSON.stringify(packet)}`;
}

function formatToolOutputForModel(
  output: string,
  errorCode: string | undefined,
  errorMessage: string | undefined,
  isError: boolean,
  maxChars: number,
): string {
  const baseText = isError
    ? `[ERROR:${errorCode ?? 'EXECUTION_ERROR'}] ${errorMessage ?? output}`
    : output;
  if (baseText.length <= maxChars) {
    return baseText;
  }
  const suffix = `\n...[truncated to ${maxChars} chars]`;
  return `${baseText.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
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
        const ledgerCheck = activeLedger.checkTaskAttemptBudget({
          taskId: packet.taskId,
          attempt: packet.attempt,
          taskBudget: packet.budget,
          projectedTokens: totalTokens,
          projectedUsd: spentUsd,
          estimatedMinReserveUsd: mode === 'before-turn' ? (profile.minReserveUsd ?? 0) : 0,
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
        // 1. Lazily connect SkillPack MCP servers if declared.
        if (skillPack.mcpServers.length > 0) {
          const remainingMs = Math.max(50, deadlineMs - Date.now());
          const mcpConfigs = resolveMcpConfigsForWorkingDir(
            skillPack.mcpServers,
            ctx.workingDir,
            Math.min(this.config.mcpRequestTimeoutMs, remainingMs),
          );
          mcpManager = new McpClientManager(mcpConfigs);
          const bindings = await mcpManager.connectAll({
            timeoutMs: Math.min(this.config.mcpRequestTimeoutMs, remainingMs),
            abortSignal: taskAbortController.signal,
          });
          appendLog(
            `mcp connected servers=[${mcpManager.listConnectedServers().join(',')}] tools=${bindings.length}`,
          );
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
          closeMcpOnClose: true,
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

        const messages: LlmMessage[] = [
          { role: 'system', content: buildSystemPrompt(skillPack, packet) },
          { role: 'user', content: buildUserPrompt(packet) },
        ];

        let completedLoop = false;

        for (let turn = 1; turn <= this.config.maxTurns; turn += 1) {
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

          appendLog(`turn=${turn} llm.chat request messages=${messages.length}`);

          let response: LlmChatResponse;
          try {
            response = await this.llmClient.chat({
              profile,
              messages,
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

          messages.push({
            role: 'assistant',
            content: response.content,
            toolCalls: [...response.toolCalls],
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

            messages.push({
              role: 'tool',
              toolCallId: call.id,
              name: call.name,
              content: formattedOutput,
              isError: toolResult.isError,
            });
          }

          if (trippedFailure) {
            completedLoop = true;
            break;
          }
        }

        if (!completedLoop) {
          status = 'FAILED';
          summary = `Exceeded maximum API worker turns (${this.config.maxTurns}) without submitting final response.`;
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
