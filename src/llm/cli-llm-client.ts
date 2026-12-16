import path from 'node:path';
import { z } from 'zod';
import { estimateTextTokens } from '../blackboard/slicer.js';
import type { EnvMap } from '../config/config.js';
import { calculateTokenCostUsd } from '../ledger/budget-ledger.js';
import { resolveWindowsCmdShim } from '../workers/cli-worker.js';
import { runGuardedProcess } from '../workers/watchdog.js';
import {
  LlmChatRequestParamsSchema,
  LlmClientError,
  extractJsonFromText,
  parseJsonFromLlmText,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
  type LlmJsonRequest,
  type LlmJsonResponse,
  type LlmMessage,
} from './client.js';

export const CLI_LLM_BACKENDS = ['claude', 'agy'] as const;
export type CliLlmBackend = (typeof CLI_LLM_BACKENDS)[number];

const CLAUDE_MODEL_NAME_REGEX = /^(?:claude-|haiku$|sonnet$|opus$)/iu;

const ClaudeCliResultSchema = z.object({
  type: z.literal('result'),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  total_cost_usd: z.number().finite().min(0).optional(),
  cost_usd: z.number().finite().min(0).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
  usage: z
    .object({
      input_tokens: z.number().int().min(0).optional(),
      output_tokens: z.number().int().min(0).optional(),
      cache_creation_input_tokens: z.number().int().min(0).optional(),
      cache_read_input_tokens: z.number().int().min(0).optional(),
      prompt_tokens: z.number().int().min(0).optional(),
      completion_tokens: z.number().int().min(0).optional(),
    })
    .optional(),
});

const AgyCliResultSchema = z.object({
  conversation_id: z.string().optional(),
  status: z.string().trim().min(1),
  response: z.string().optional(),
  duration_seconds: z.number().finite().min(0).optional(),
  num_turns: z.number().int().min(0).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  usage: z
    .object({
      input_tokens: z.number().int().min(0).optional(),
      output_tokens: z.number().int().min(0).optional(),
      thinking_tokens: z.number().int().min(0).optional(),
      cache_read_tokens: z.number().int().min(0).optional(),
      total_tokens: z.number().int().min(0).optional(),
    })
    .optional(),
});

export interface BuildClaudeReadOnlyArgsOptions {
  readonly systemPrompt?: string;
  readonly model?: string;
}

export function buildClaudeReadOnlyArgs(options: BuildClaudeReadOnlyArgsOptions = {}): string[] {
  const args: string[] = [
    '--print',
    '--output-format',
    'json',
    '--tools',
    '',
    '--no-session-persistence',
    '--safe-mode',
  ];

  const systemPrompt = options.systemPrompt?.trim();
  if (systemPrompt !== undefined && systemPrompt.length > 0) {
    args.push('--system-prompt', systemPrompt);
  }

  const model = options.model?.trim();
  if (model !== undefined && model.length > 0) {
    args.push('--model', model);
  }

  return args;
}

const AGY_STREAM_JSON_THRESHOLD_CHARS = 8_000;

const AgyStreamResultEnvelopeSchema = z.object({
  event: z.literal('result'),
  result: AgyCliResultSchema,
});

export interface BuildAgyReadOnlyArgsOptions {
  readonly prompt: string;
  readonly model?: string;
  readonly useStreamJson?: boolean;
}

export function buildAgyReadOnlyArgs(options: BuildAgyReadOnlyArgsOptions): string[] {
  const useStreamJson = options.useStreamJson === true;
  const args: string[] = useStreamJson
    ? [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--sandbox',
      ]
    : [
        '--output-format',
        'json',
        '--disable-slash-commands',
        '--sandbox',
      ];

  const model = options.model?.trim();
  if (model !== undefined && model.length > 0) {
    args.push('--model', model);
  }

  // Strictly NO `--dangerously-skip-permissions` in read-only Planner / Blind QA mode.
  args.push('--print', useStreamJson ? '' : options.prompt);
  return args;
}

export interface CliLlmClientOptions {
  readonly backend?: CliLlmBackend;
  readonly command?: string;
  readonly cwd?: string;
  readonly env?: EnvMap;
  readonly defaultModel?: string;
  readonly idleTimeoutMs?: number;
  readonly customArgsBuilder?: (context: {
    readonly systemPrompt?: string;
    readonly userPrompt?: string;
    readonly model?: string;
  }) => readonly string[];
}

function detectCliLlmBackend(command: string, explicit?: CliLlmBackend): CliLlmBackend {
  if (explicit !== undefined) {
    return explicit;
  }
  const base = path.basename(command).toLowerCase();
  if (base.includes('agy')) {
    return 'agy';
  }
  return 'claude';
}

function splitMessagesForCli(messages: readonly LlmMessage[]): {
  readonly systemPrompt?: string;
  readonly userPrompt: string;
} {
  const systemParts: string[] = [];
  const transcriptParts: string[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim().length > 0) {
        systemParts.push(msg.content.trim());
      }
      continue;
    }
    if (msg.role === 'user') {
      transcriptParts.push(msg.content);
      continue;
    }
    if (msg.role === 'assistant') {
      transcriptParts.push(`[Assistant]\n${msg.content}`);
      continue;
    }
    transcriptParts.push(`[Tool:${msg.name ?? 'tool'}]\n${msg.content}`);
  }

  const systemPrompt = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
  const userPrompt = transcriptParts.join('\n\n').trim();
  return {
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    userPrompt,
  };
}

function buildAgyCombinedPrompt(systemPrompt: string | undefined, userPrompt: string): string {
  const parts: string[] = [
    'CRITICAL READ-ONLY MODE: Reply directly in a single turn with ONLY the requested text/JSON. Do NOT invoke any tools, file writes, or shell commands.',
  ];
  if (systemPrompt !== undefined && systemPrompt.length > 0) {
    parts.push(`[SYSTEM INSTRUCTIONS]\n${systemPrompt}`);
  }
  parts.push(`[USER REQUEST]\n${userPrompt}`);
  return parts.join('\n\n');
}

/**
 * Strictly read-only, zero-tool LlmClient backed by local CLI (`claude --tools ""` or `agy --sandbox`).
 * Designed for Tier-2 Planner, Gate 2 Blind QA (Iron Curtain), and Exception Arbitrator
 * when running without a separate HTTP LLM API key.
 */
export class CliLlmClient implements LlmClient {
  private readonly backend: CliLlmBackend;
  private readonly command: string;
  private readonly cwd: string;
  private readonly env: EnvMap | undefined;
  private readonly defaultModel: string | undefined;
  private readonly idleTimeoutMs: number;
  private readonly customArgsBuilder: CliLlmClientOptions['customArgsBuilder'];

  public constructor(options: CliLlmClientOptions = {}) {
    this.command = options.command?.trim() || (options.backend === 'agy' ? 'agy' : 'claude');
    this.backend = detectCliLlmBackend(this.command, options.backend);
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env;
    this.defaultModel = options.defaultModel?.trim();
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
    this.customArgsBuilder = options.customArgsBuilder;
  }

  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (request.tools !== undefined && request.tools.length > 0) {
      throw new LlmClientError(
        'CliLlmClient is strictly read-only and forbids tool calling; use ApiWorkerAdapter or CliWorkerAdapter for tool-enabled workers.',
        {
          code: 'UNSUPPORTED_PROVIDER',
          provider: request.profile.provider,
          retryable: false,
        },
      );
    }

    const validated = LlmChatRequestParamsSchema.parse({
      profile: request.profile,
      messages: request.messages,
      temperature: request.temperature,
      maxOutputTokens: request.maxOutputTokens,
      timeoutMs: request.timeoutMs,
      jsonMode: request.jsonMode,
      promptCaching: request.promptCaching,
      headers: request.headers,
    });

    const { systemPrompt, userPrompt } = splitMessagesForCli(validated.messages);
    const requestedModel = validated.profile.model.trim();
    const resolvedModel =
      this.backend === 'agy'
        ? requestedModel.length > 0 && !requestedModel.toLowerCase().startsWith('mock')
          ? requestedModel
          : this.defaultModel
        : CLAUDE_MODEL_NAME_REGEX.test(requestedModel)
          ? requestedModel
          : this.defaultModel;

    const agyCombinedPrompt =
      this.backend === 'agy' ? buildAgyCombinedPrompt(systemPrompt, userPrompt) : undefined;
    const agyUseStreamJson =
      this.backend === 'agy' &&
      this.customArgsBuilder === undefined &&
      agyCombinedPrompt !== undefined &&
      agyCombinedPrompt.length > AGY_STREAM_JSON_THRESHOLD_CHARS;

    const rawArgs =
      this.customArgsBuilder !== undefined
        ? [
            ...this.customArgsBuilder({
              ...(systemPrompt !== undefined ? { systemPrompt } : {}),
              userPrompt: agyCombinedPrompt ?? userPrompt,
              ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
            }),
          ]
        : this.backend === 'agy'
          ? buildAgyReadOnlyArgs({
              prompt: agyCombinedPrompt ?? userPrompt,
              ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
              useStreamJson: agyUseStreamJson,
            })
          : buildClaudeReadOnlyArgs({
              ...(systemPrompt !== undefined ? { systemPrompt } : {}),
              ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
            });

    const initialStdin =
      this.backend === 'claude'
        ? userPrompt
        : agyUseStreamJson && agyCombinedPrompt !== undefined
          ? `${JSON.stringify({ event: 'user', message: { content: agyCombinedPrompt } })}\n`
          : undefined;

    const mergedEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(this.env ?? {}),
    };
    const resolvedShim =
      process.platform === 'win32'
        ? resolveWindowsCmdShim(this.command, mergedEnv)
        : { command: this.command, prefixArgs: [] as readonly string[], resolvedFromShim: false };

    const timeoutMs = validated.timeoutMs ?? validated.profile.timeoutMs;
    const idleTimeoutMs = Math.min(timeoutMs, this.idleTimeoutMs);

    const startedAt = Date.now();
    const procResult = await runGuardedProcess({
      command: resolvedShim.command,
      args: [...resolvedShim.prefixArgs, ...rawArgs],
      cwd: this.cwd,
      env: mergedEnv,
      ...(initialStdin !== undefined ? { initialStdin } : {}),
      timeoutMs,
      idleTimeoutMs,
      shell: false,
      detectInteractivePrompts: true,
      ...(request.abortSignal !== undefined ? { abortSignal: request.abortSignal } : {}),
    });

    const durationMs = Math.max(procResult.durationMs, Date.now() - startedAt);

    if (procResult.terminationReason === 'ABORTED') {
      throw new LlmClientError('CLI LLM request aborted', {
        code: 'ABORTED',
        provider: validated.profile.provider,
        retryable: false,
      });
    }
    if (
      procResult.terminationReason === 'HARD_TIMEOUT' ||
      procResult.terminationReason === 'IDLE_TIMEOUT'
    ) {
      throw new LlmClientError(`CLI LLM timed out (${procResult.terminationReason})`, {
        code: 'TIMEOUT',
        provider: validated.profile.provider,
        retryable: true,
      });
    }
    if (!procResult.ok) {
      const detail = (
        procResult.stderr ||
        procResult.stdout ||
        procResult.spawnError ||
        'CLI exited with error'
      ).trim();
      throw new LlmClientError(
        `CLI LLM failed (exit=${String(procResult.exitCode)}): ${detail.slice(0, 300)}`,
        {
          code: 'NETWORK_ERROR',
          provider: validated.profile.provider,
          retryable: false,
          rawBody: detail.slice(0, 500),
        },
      );
    }

    const stdout = procResult.stdout.trim();
    if (stdout.length === 0) {
      throw new LlmClientError('CLI LLM returned empty stdout', {
        code: 'INVALID_RESPONSE',
        provider: validated.profile.provider,
        retryable: false,
      });
    }

    let extractedValue: unknown;
    // Support NDJSON stream-json output from agy (look for the final {"event":"result","result":{...}} line first)
    const lines = stdout.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidateLine = lines[i];
      if (candidateLine === undefined || !candidateLine.startsWith('{')) {
        continue;
      }
      try {
        const parsedLine: unknown = JSON.parse(candidateLine);
        const streamEnvelope = AgyStreamResultEnvelopeSchema.safeParse(parsedLine);
        if (streamEnvelope.success) {
          extractedValue = streamEnvelope.data.result;
          break;
        }
      } catch {
        // Non-JSON line in stream output; continue searching earlier lines.
      }
    }

    if (extractedValue === undefined) {
      try {
        extractedValue = extractJsonFromText(stdout).value;
      } catch {
        const inputTokens = Math.max(1, estimateTextTokens(`${systemPrompt ?? ''}\n${userPrompt}`));
        const outputTokens = Math.max(1, estimateTextTokens(stdout));
        const costUsd = calculateTokenCostUsd(
          inputTokens,
          outputTokens,
          validated.profile.inputPricePer1MTokens,
          validated.profile.outputPricePer1MTokens,
        );
        return {
          provider: validated.profile.provider,
          model: resolvedModel ?? validated.profile.model,
          content: stdout,
          toolCalls: [],
          stopReason: 'stop',
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            costUsd,
            reported: false,
          },
          durationMs,
        };
      }
    }

    // 1. Parse Claude Code JSON envelope.
    const claudeParsed = ClaudeCliResultSchema.safeParse(extractedValue);
    if (claudeParsed.success) {
      const data = claudeParsed.data;
      if (data.is_error === true) {
        throw new LlmClientError(
          `CLI LLM returned error result: ${(data.result ?? 'unknown error').slice(0, 300)}`,
          {
            code: 'HTTP_ERROR',
            provider: validated.profile.provider,
            retryable: false,
            rawBody: (data.result ?? '').slice(0, 500),
          },
        );
      }

      const content = data.result ?? '';
      const rawInput =
        (data.usage?.input_tokens ?? data.usage?.prompt_tokens ?? 0) +
        (data.usage?.cache_creation_input_tokens ?? 0) +
        (data.usage?.cache_read_input_tokens ?? 0);
      const rawOutput = data.usage?.output_tokens ?? data.usage?.completion_tokens ?? 0;
      const reportedUsage = rawInput > 0 || rawOutput > 0;
      const inputTokens = reportedUsage
        ? rawInput
        : Math.max(1, estimateTextTokens(`${systemPrompt ?? ''}\n${userPrompt}`));
      const outputTokens = reportedUsage ? rawOutput : Math.max(1, estimateTextTokens(content));
      const reportedCost = data.total_cost_usd ?? data.cost_usd;
      const costUsd =
        reportedCost !== undefined
          ? reportedCost
          : calculateTokenCostUsd(
              inputTokens,
              outputTokens,
              validated.profile.inputPricePer1MTokens,
              validated.profile.outputPricePer1MTokens,
            );
      const detectedModel =
        data.model ??
        (data.modelUsage !== undefined ? Object.keys(data.modelUsage)[0]?.trim() : undefined) ??
        resolvedModel ??
        validated.profile.model;

      return {
        provider: validated.profile.provider,
        model: detectedModel,
        content,
        toolCalls: [],
        stopReason: 'stop',
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          costUsd,
          reported: reportedUsage,
        },
        durationMs,
      };
    }

    // 2. Parse Agy CLI JSON envelope.
    const agyParsed = AgyCliResultSchema.safeParse(extractedValue);
    if (
      agyParsed.success &&
      (agyParsed.data.conversation_id !== undefined ||
        agyParsed.data.response !== undefined ||
        agyParsed.data.usage !== undefined)
    ) {
      const data = agyParsed.data;
      const normalizedStatus = data.status.trim().toUpperCase();
      if (normalizedStatus !== 'SUCCESS' && normalizedStatus !== 'OK') {
        throw new LlmClientError(
          `Agy CLI LLM returned status "${data.status}": ${(data.response ?? 'unknown error').slice(0, 300)}`,
          {
            code: 'HTTP_ERROR',
            provider: validated.profile.provider,
            retryable: false,
            rawBody: (data.response ?? '').slice(0, 500),
          },
        );
      }

      const content = data.response ?? '';
      const rawInput = data.usage?.input_tokens ?? 0;
      const rawOutput = (data.usage?.output_tokens ?? 0) + (data.usage?.thinking_tokens ?? 0);
      const reportedUsage = rawInput > 0 || rawOutput > 0;
      const inputTokens = reportedUsage
        ? rawInput
        : Math.max(1, estimateTextTokens(`${systemPrompt ?? ''}\n${userPrompt}`));
      const outputTokens = reportedUsage ? rawOutput : Math.max(1, estimateTextTokens(content));
      const costUsd = calculateTokenCostUsd(
        inputTokens,
        outputTokens,
        validated.profile.inputPricePer1MTokens,
        validated.profile.outputPricePer1MTokens,
      );

      return {
        provider: validated.profile.provider,
        model: data.model ?? resolvedModel ?? validated.profile.model,
        content,
        toolCalls: [],
        stopReason: 'stop',
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          costUsd,
          reported: reportedUsage,
        },
        durationMs,
      };
    }

    // 3. Fallback: raw JSON/text stdout without CLI wrapper envelope.
    const inputTokens = Math.max(1, estimateTextTokens(`${systemPrompt ?? ''}\n${userPrompt}`));
    const outputTokens = Math.max(1, estimateTextTokens(stdout));
    const costUsd = calculateTokenCostUsd(
      inputTokens,
      outputTokens,
      validated.profile.inputPricePer1MTokens,
      validated.profile.outputPricePer1MTokens,
    );
    return {
      provider: validated.profile.provider,
      model: resolvedModel ?? validated.profile.model,
      content: stdout,
      toolCalls: [],
      stopReason: 'stop',
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        costUsd,
        reported: false,
      },
      durationMs,
    };
  }

  public async chatJson<T>(request: LlmJsonRequest<T>): Promise<LlmJsonResponse<T>> {
    const response = await this.chat(request);
    const parsed = parseJsonFromLlmText(response.content, request.schema);
    return {
      ...response,
      data: parsed.data,
      rawJson: parsed.rawJson,
    };
  }
}
