import { z } from 'zod';
import {
  ModelProfileSchema,
  resolveModelApiKey,
  type EnvMap,
  type ModelProfile,
  type ModelProvider,
} from '../config/config.js';
import { calculateTokenCostUsd } from '../ledger/budget-ledger.js';

export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const MAX_ERROR_BODY_CHARS = 500;

export const LLM_CLIENT_ERROR_CODES = [
  'MISSING_API_KEY',
  'UNSUPPORTED_PROVIDER',
  'HTTP_ERROR',
  'NETWORK_ERROR',
  'TIMEOUT',
  'ABORTED',
  'INVALID_RESPONSE',
  'JSON_EXTRACTION_FAILED',
  'SCHEMA_VALIDATION_FAILED',
] as const;

export const LlmClientErrorCodeSchema = z.enum(LLM_CLIENT_ERROR_CODES);
export type LlmClientErrorCode = z.infer<typeof LlmClientErrorCodeSchema>;

export interface LlmClientErrorOptions {
  readonly code: LlmClientErrorCode;
  readonly provider?: ModelProvider;
  readonly statusCode?: number;
  readonly retryable?: boolean;
  readonly rawBody?: string;
  readonly cause?: unknown;
}

export class LlmClientError extends Error {
  public readonly code: LlmClientErrorCode;
  public readonly provider?: ModelProvider;
  public readonly statusCode?: number;
  public readonly retryable: boolean;
  public readonly rawBody?: string;

  public constructor(message: string, options: LlmClientErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LlmClientError';
    this.code = options.code;
    if (options.provider !== undefined) {
      this.provider = options.provider;
    }
    if (options.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
    this.retryable = options.retryable ?? false;
    if (options.rawBody !== undefined) {
      this.rawBody = options.rawBody;
    }
  }
}

export const JsonObjectSchema = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObjectSchema>;

export const LlmToolDefinitionSchema = z.strictObject({
  name: z.string().min(1).max(128),
  description: z.string().min(1).max(2_000),
  inputSchema: JsonObjectSchema,
});
export type LlmToolDefinition = z.infer<typeof LlmToolDefinitionSchema>;

export const LlmToolCallSchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  arguments: JsonObjectSchema,
  rawArguments: z.string().optional(),
});
export type LlmToolCall = z.infer<typeof LlmToolCallSchema>;

export const LlmImageAttachmentSchema = z.strictObject({
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  base64Data: z.string().min(1),
  label: z.string().max(200).optional(),
});
export type LlmImageAttachment = z.infer<typeof LlmImageAttachmentSchema>;

export const LlmSystemMessageSchema = z.strictObject({
  role: z.literal('system'),
  content: z.string(),
});

export const LlmUserMessageSchema = z.strictObject({
  role: z.literal('user'),
  content: z.string(),
  images: z.array(LlmImageAttachmentSchema).optional(),
});

export const LlmAssistantMessageSchema = z.strictObject({
  role: z.literal('assistant'),
  content: z.string(),
  toolCalls: z.array(LlmToolCallSchema).optional(),
});

export const LlmToolMessageSchema = z.strictObject({
  role: z.literal('tool'),
  toolCallId: z.string().min(1).max(128),
  name: z.string().min(1).max(128).optional(),
  content: z.string(),
  isError: z.boolean().optional(),
});

export const LlmMessageSchema = z.discriminatedUnion('role', [
  LlmSystemMessageSchema,
  LlmUserMessageSchema,
  LlmAssistantMessageSchema,
  LlmToolMessageSchema,
]);
export type LlmMessage = z.infer<typeof LlmMessageSchema>;

export const LlmToolChoiceSchema = z.union([
  z.enum(['auto', 'none', 'required']),
  z.strictObject({
    type: z.literal('tool'),
    name: z.string().min(1).max(128),
  }),
]);
export type LlmToolChoice = z.infer<typeof LlmToolChoiceSchema>;

export const LLM_STOP_REASONS = [
  'stop',
  'tool_calls',
  'length',
  'content_filter',
  'unknown',
] as const;
export const LlmStopReasonSchema = z.enum(LLM_STOP_REASONS);
export type LlmStopReason = z.infer<typeof LlmStopReasonSchema>;

export const LlmUsageSchema = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  costUsd: z.number().finite().min(0),
  reported: z.boolean(),
});
export type LlmUsage = z.infer<typeof LlmUsageSchema>;

export const LlmChatRequestParamsSchema = z.strictObject({
  profile: ModelProfileSchema,
  messages: z.array(LlmMessageSchema).min(1),
  tools: z.array(LlmToolDefinitionSchema).optional(),
  toolChoice: LlmToolChoiceSchema.optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(128_000).optional(),
  timeoutMs: z.number().int().min(10).max(600_000).optional(),
  jsonMode: z.boolean().optional(),
  promptCaching: z.boolean().optional(),
  headers: z.record(z.string().min(1), z.string()).optional(),
});

export interface LlmChatRequest {
  readonly profile: ModelProfile;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly LlmToolDefinition[];
  readonly toolChoice?: LlmToolChoice;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
  readonly jsonMode?: boolean;
  readonly promptCaching?: boolean;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface LlmChatResponse {
  readonly provider: ModelProvider;
  readonly model: string;
  readonly content: string;
  readonly toolCalls: readonly LlmToolCall[];
  readonly stopReason: LlmStopReason;
  readonly usage: LlmUsage;
  readonly durationMs: number;
  readonly rawId?: string;
}

export interface LlmJsonRequest<T> extends LlmChatRequest {
  readonly schema: z.ZodType<T>;
}

export interface LlmJsonResponse<T> extends LlmChatResponse {
  readonly data: T;
  readonly rawJson: string;
}

export interface LlmClient {
  chat(request: LlmChatRequest): Promise<LlmChatResponse>;
  chatJson<T>(request: LlmJsonRequest<T>): Promise<LlmJsonResponse<T>>;
}

export type MockLlmResponder = (
  request: LlmChatRequest,
) => Promise<LlmChatResponse> | LlmChatResponse;

export interface UnifiedLlmClientOptions {
  readonly env?: EnvMap;
  readonly fetchImpl?: typeof fetch;
  readonly anthropicVersion?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly mockResponder?: MockLlmResponder;
}

export interface ExtractedJsonResult {
  readonly value: unknown;
  readonly rawJson: string;
}

export interface ParsedLlmJsonResult<T> {
  readonly data: T;
  readonly rawJson: string;
}

// --- External Provider Response Schemas (strict runtime validation) ---

const OpenAiTextPartSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});

const OpenAiToolCallResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function').optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.union([z.string(), JsonObjectSchema]).optional(),
  }),
});

const OpenAiChoiceSchema = z.object({
  index: z.number().int().min(0).optional(),
  finish_reason: z.string().nullable().optional(),
  message: z.object({
    role: z.string().optional(),
    content: z.union([z.string(), z.array(OpenAiTextPartSchema), z.null()]).optional(),
    tool_calls: z.array(OpenAiToolCallResponseSchema).nullable().optional(),
  }),
});

const OpenAiUsageSchema = z.object({
  prompt_tokens: z.number().int().min(0),
  completion_tokens: z.number().int().min(0),
  total_tokens: z.number().int().min(0).optional(),
});

const OpenAiChatCompletionResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z.array(OpenAiChoiceSchema).min(1),
  usage: OpenAiUsageSchema.optional(),
});

const AnthropicContentBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string(),
  }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string().min(1),
    name: z.string().min(1),
    input: JsonObjectSchema,
  }),
  z.object({
    type: z.literal('thinking'),
    thinking: z.string().optional(),
  }),
]);

const AnthropicUsageSchema = z.object({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  cache_creation_input_tokens: z.number().int().min(0).optional(),
  cache_read_input_tokens: z.number().int().min(0).optional(),
});

const AnthropicMessageResponseSchema = z.object({
  id: z.string().optional(),
  type: z.literal('message').optional(),
  role: z.literal('assistant').optional(),
  model: z.string().optional(),
  stop_reason: z.string().nullable().optional(),
  content: z.array(AnthropicContentBlockSchema),
  usage: AnthropicUsageSchema,
});

const ProviderErrorBodySchema = z.object({
  error: z
    .union([
      z.string(),
      z.object({
        message: z.string().optional(),
        type: z.string().optional(),
        code: z.union([z.string(), z.number()]).optional(),
      }),
    ])
    .optional(),
  message: z.string().optional(),
});

// --- URL Resolution Helpers ---

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/u, '');
}

export function resolveOpenAiChatCompletionsUrl(baseUrl: string): string {
  const normalized = stripTrailingSlashes(baseUrl.trim());
  if (normalized.endsWith('/chat/completions')) {
    return normalized;
  }
  return `${normalized}/chat/completions`;
}

export function resolveAnthropicMessagesUrl(baseUrl: string): string {
  const normalized = stripTrailingSlashes(baseUrl.trim());
  if (normalized.endsWith('/v1/messages') || normalized.endsWith('/messages')) {
    return normalized;
  }
  if (normalized.endsWith('/v1')) {
    return `${normalized}/messages`;
  }
  return `${normalized}/v1/messages`;
}

// --- Strict JSON Extraction Helpers ---

const FENCED_BLOCK_REGEX = /```([A-Za-z0-9_-]*)\s*\r?\n([\s\S]*?)```/gu;

function tryParseJsonCandidate(candidate: string): ExtractedJsonResult | undefined {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const firstChar = trimmed[0];
  if (firstChar !== '{' && firstChar !== '[') {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    if (value !== null && typeof value === 'object') {
      return { value, rawJson: trimmed };
    }
    return undefined;
  } catch {
    // Candidate is not valid JSON; caller will try remaining candidates.
    return undefined;
  }
}

function scanBalancedJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  let index = 0;

  while (index < text.length) {
    const ch = text[index];
    if (ch !== '{' && ch !== '[') {
      index += 1;
      continue;
    }

    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let cursor = index + 1;

    while (cursor < text.length && stack.length > 0) {
      const current = text[cursor];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (current === '\\') {
          escaped = true;
        } else if (current === '"') {
          inString = false;
        }
      } else if (current === '"') {
        inString = true;
      } else if (current === '{') {
        stack.push('}');
      } else if (current === '[') {
        stack.push(']');
      } else if (current === '}' || current === ']') {
        const expected = stack[stack.length - 1];
        if (current === expected) {
          stack.pop();
        } else {
          // Mismatched delimiter; abandon this start index.
          break;
        }
      }
      cursor += 1;
    }

    if (stack.length === 0) {
      candidates.push(text.slice(index, cursor));
      index = cursor;
    } else {
      index += 1;
    }
  }

  return candidates;
}

function collectJsonCandidates(text: string): ExtractedJsonResult[] {
  const results: ExtractedJsonResult[] = [];
  const seen = new Set<string>();

  const pushIfValid = (raw: string): void => {
    const parsed = tryParseJsonCandidate(raw);
    if (parsed !== undefined && !seen.has(parsed.rawJson)) {
      seen.add(parsed.rawJson);
      results.push(parsed);
    }
  };

  // 1. Direct raw JSON payload (fastest path).
  pushIfValid(text);

  // 2. Markdown fenced code blocks (prefer explicit ```json blocks first).
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  FENCED_BLOCK_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = FENCED_BLOCK_REGEX.exec(text);
  while (match !== null) {
    const lang = (match[1] ?? '').trim().toLowerCase();
    const body = match[2] ?? '';
    if (lang === 'json' || lang === 'jsonc') {
      jsonFences.push(body);
    } else {
      otherFences.push(body);
    }
    match = FENCED_BLOCK_REGEX.exec(text);
  }

  for (const block of jsonFences) {
    pushIfValid(block);
  }
  for (const block of otherFences) {
    pushIfValid(block);
  }

  // 3. Balanced JSON object/array slices embedded inside prose.
  for (const slice of scanBalancedJsonCandidates(text)) {
    pushIfValid(slice);
  }

  return results;
}

export function extractJsonFromText(text: string): ExtractedJsonResult {
  const candidates = collectJsonCandidates(text);
  const first = candidates[0];
  if (first === undefined) {
    throw new LlmClientError('Failed to extract a valid JSON object or array from LLM output', {
      code: 'JSON_EXTRACTION_FAILED',
      retryable: false,
      rawBody: text.slice(0, MAX_ERROR_BODY_CHARS),
    });
  }
  return first;
}

export function parseJsonFromLlmText<T>(
  text: string,
  schema: z.ZodType<T>,
): ParsedLlmJsonResult<T> {
  const candidates = collectJsonCandidates(text);
  if (candidates.length === 0) {
    throw new LlmClientError('Failed to extract a valid JSON object or array from LLM output', {
      code: 'JSON_EXTRACTION_FAILED',
      retryable: false,
      rawBody: text.slice(0, MAX_ERROR_BODY_CHARS),
    });
  }

  let firstError: z.ZodError | undefined;
  let firstRawJson = '';

  for (const candidate of candidates) {
    const validated = schema.safeParse(candidate.value);
    if (validated.success) {
      return {
        data: validated.data,
        rawJson: candidate.rawJson,
      };
    }
    if (firstError === undefined) {
      firstError = validated.error;
      firstRawJson = candidate.rawJson;
    }
  }

  const issueSummary =
    firstError?.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ') ?? 'Unknown schema error';

  throw new LlmClientError(`LLM JSON output failed schema validation: ${issueSummary}`, {
    code: 'SCHEMA_VALIDATION_FAILED',
    retryable: false,
    rawBody: firstRawJson.slice(0, MAX_ERROR_BODY_CHARS),
    cause: firstError,
  });
}

// --- Internal Wire Helpers ---

function truncateRawBody(raw: string): string {
  if (raw.length <= MAX_ERROR_BODY_CHARS) {
    return raw;
  }
  return `${raw.slice(0, MAX_ERROR_BODY_CHARS)}...[truncated]`;
}

function extractProviderErrorMessage(rawBody: string, status: number): string {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return `HTTP ${status} (empty error body)`;
  }
  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    const parsed = ProviderErrorBodySchema.safeParse(parsedJson);
    if (parsed.success) {
      if (typeof parsed.data.error === 'string' && parsed.data.error.length > 0) {
        return parsed.data.error;
      }
      if (
        typeof parsed.data.error === 'object' &&
        parsed.data.error !== null &&
        typeof parsed.data.error.message === 'string' &&
        parsed.data.error.message.length > 0
      ) {
        return parsed.data.error.message;
      }
      if (typeof parsed.data.message === 'string' && parsed.data.message.length > 0) {
        return parsed.data.message;
      }
    }
  } catch {
    // Plain-text error body; fall back to truncated raw response text below.
  }
  return truncateRawBody(trimmed);
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function mapOpenAiStopReason(finishReason: string | null | undefined): LlmStopReason {
  switch (finishReason) {
    case 'stop':
      return 'stop';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function mapAnthropicStopReason(stopReason: string | null | undefined): LlmStopReason {
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function parseOpenAiToolArguments(
  rawArguments: string | JsonObject | undefined,
  toolName: string,
): { argumentsObj: JsonObject; rawArguments: string } {
  if (rawArguments === undefined) {
    return { argumentsObj: {}, rawArguments: '' };
  }
  if (typeof rawArguments === 'object') {
    return {
      argumentsObj: JsonObjectSchema.parse(rawArguments),
      rawArguments: JSON.stringify(rawArguments),
    };
  }
  const trimmed = rawArguments.trim();
  if (trimmed.length === 0) {
    return { argumentsObj: {}, rawArguments };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new LlmClientError(
      `OpenAI-compatible tool call "${toolName}" returned invalid JSON arguments`,
      {
        code: 'INVALID_RESPONSE',
        provider: 'openai-compatible',
        retryable: false,
        rawBody: truncateRawBody(rawArguments),
        cause: error,
      },
    );
  }
  const validated = JsonObjectSchema.safeParse(parsed);
  if (!validated.success) {
    throw new LlmClientError(
      `OpenAI-compatible tool call "${toolName}" arguments must decode to a JSON object`,
      {
        code: 'INVALID_RESPONSE',
        provider: 'openai-compatible',
        retryable: false,
        rawBody: truncateRawBody(rawArguments),
      },
    );
  }
  return {
    argumentsObj: validated.data,
    rawArguments,
  };
}

function buildOpenAiPayload(
  profile: ModelProfile,
  messages: readonly LlmMessage[],
  options: {
    readonly tools?: readonly LlmToolDefinition[];
    readonly toolChoice?: LlmToolChoice;
    readonly temperature?: number;
    readonly maxOutputTokens?: number;
    readonly jsonMode?: boolean;
  },
): Record<string, unknown> {
  const wireMessages = messages.map((msg) => {
    switch (msg.role) {
      case 'system':
        return { role: 'system', content: msg.content };
      case 'user':
        if (msg.images !== undefined && msg.images.length > 0) {
          return {
            role: 'user',
            content: [
              { type: 'text', text: msg.content },
              ...msg.images.map((image) => ({
                type: 'image_url',
                image_url: { url: `data:${image.mimeType};base64,${image.base64Data}` },
              })),
            ],
          };
        }
        return { role: 'user', content: msg.content };
      case 'assistant': {
        if (msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
          return {
            role: 'assistant',
            content: msg.content.length > 0 ? msg.content : null,
            tool_calls: msg.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
            })),
          };
        }
        return { role: 'assistant', content: msg.content };
      }
      case 'tool':
        return {
          role: 'tool',
          tool_call_id: msg.toolCallId,
          ...(msg.name !== undefined ? { name: msg.name } : {}),
          content: msg.content,
        };
    }
  });

  const payload: Record<string, unknown> = {
    model: profile.model,
    temperature: options.temperature ?? profile.temperature,
    max_tokens: options.maxOutputTokens ?? profile.maxOutputTokens,
    messages: wireMessages,
  };

  if (options.tools !== undefined && options.tools.length > 0) {
    payload['tools'] = options.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));

    if (options.toolChoice !== undefined) {
      if (typeof options.toolChoice === 'string') {
        payload['tool_choice'] = options.toolChoice;
      } else {
        payload['tool_choice'] = {
          type: 'function',
          function: { name: options.toolChoice.name },
        };
      }
    }
  }

  if (options.jsonMode === true) {
    payload['response_format'] = { type: 'json_object' };
  }

  return payload;
}

interface AnthropicCacheControl {
  readonly type: 'ephemeral';
}

type AnthropicWireBlock =
  | { readonly type: 'text'; readonly text: string; cache_control?: AnthropicCacheControl }
  | {
      readonly type: 'image';
      readonly source: {
        readonly type: 'base64';
        readonly media_type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
        readonly data: string;
      };
      cache_control?: AnthropicCacheControl;
    }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: JsonObject;
      cache_control?: AnthropicCacheControl;
    }
  | {
      readonly type: 'tool_result';
      readonly tool_use_id: string;
      readonly content: string;
      readonly is_error?: boolean;
      cache_control?: AnthropicCacheControl;
    };

interface AnthropicWireMessage {
  readonly role: 'user' | 'assistant';
  content: string | AnthropicWireBlock[];
}

function attachCacheControlToMessage(msg: AnthropicWireMessage): void {
  if (typeof msg.content === 'string') {
    if (msg.content.length > 0) {
      msg.content = [
        {
          type: 'text',
          text: msg.content,
          cache_control: { type: 'ephemeral' },
        },
      ];
    }
    return;
  }
  const lastBlock = msg.content[msg.content.length - 1];
  if (lastBlock !== undefined) {
    lastBlock.cache_control = { type: 'ephemeral' };
  }
}

function appendAnthropicBlock(
  target: AnthropicWireMessage,
  block: AnthropicWireBlock,
): void {
  if (typeof target.content === 'string') {
    const existingBlocks: AnthropicWireBlock[] =
      target.content.length > 0 ? [{ type: 'text', text: target.content }] : [];
    target.content = [...existingBlocks, block];
    return;
  }
  target.content.push(block);
}

function buildAnthropicPayload(
  profile: ModelProfile,
  messages: readonly LlmMessage[],
  options: {
    readonly tools?: readonly LlmToolDefinition[];
    readonly toolChoice?: LlmToolChoice;
    readonly temperature?: number;
    readonly maxOutputTokens?: number;
    readonly promptCaching?: boolean;
  },
): Record<string, unknown> {
  const systemParts: string[] = [];
  const wireMessages: AnthropicWireMessage[] = [];
  const enableCache = options.promptCaching === true;

  for (const msg of messages) {
    switch (msg.role) {
      case 'system': {
        if (msg.content.trim().length > 0) {
          systemParts.push(msg.content);
        }
        break;
      }
      case 'user': {
        const previous = wireMessages[wireMessages.length - 1];
        const imageBlocks: AnthropicWireBlock[] =
          msg.images !== undefined && msg.images.length > 0
            ? msg.images.map((image) => ({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: image.mimeType,
                  data: image.base64Data,
                },
              }))
            : [];
        if (previous !== undefined && previous.role === 'user') {
          appendAnthropicBlock(previous, { type: 'text', text: msg.content });
          for (const imgBlock of imageBlocks) {
            appendAnthropicBlock(previous, imgBlock);
          }
        } else if (imageBlocks.length > 0) {
          wireMessages.push({
            role: 'user',
            content: [{ type: 'text', text: msg.content }, ...imageBlocks],
          });
        } else {
          wireMessages.push({ role: 'user', content: msg.content });
        }
        break;
      }
      case 'assistant': {
        const blocks: AnthropicWireBlock[] = [];
        if (msg.content.length > 0) {
          blocks.push({ type: 'text', text: msg.content });
        }
        if (msg.toolCalls !== undefined) {
          for (const call of msg.toolCalls) {
            blocks.push({
              type: 'tool_use',
              id: call.id,
              name: call.name,
              input: call.arguments,
            });
          }
        }
        if (blocks.length === 0) {
          wireMessages.push({ role: 'assistant', content: '' });
        } else if (
          msg.toolCalls === undefined ||
          msg.toolCalls.length === 0
        ) {
          wireMessages.push({ role: 'assistant', content: msg.content });
        } else {
          wireMessages.push({ role: 'assistant', content: blocks });
        }
        break;
      }
      case 'tool': {
        const toolResultBlock: AnthropicWireBlock = {
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content: msg.content,
          ...(msg.isError === true ? { is_error: true } : {}),
        };
        const previous = wireMessages[wireMessages.length - 1];
        if (previous !== undefined && previous.role === 'user') {
          appendAnthropicBlock(previous, toolResultBlock);
        } else {
          wireMessages.push({ role: 'user', content: [toolResultBlock] });
        }
        break;
      }
    }
  }

  if (enableCache && wireMessages.length >= 2) {
    const penultimate = wireMessages[wireMessages.length - 2];
    if (penultimate !== undefined) {
      attachCacheControlToMessage(penultimate);
    }
  }

  const systemField =
    systemParts.length === 0
      ? undefined
      : enableCache
        ? [
            {
              type: 'text',
              text: systemParts.join('\n\n'),
              cache_control: { type: 'ephemeral' },
            },
          ]
        : systemParts.join('\n\n');

  const payload: Record<string, unknown> = {
    model: profile.model,
    max_tokens: options.maxOutputTokens ?? profile.maxOutputTokens,
    temperature: options.temperature ?? profile.temperature,
    ...(systemField !== undefined ? { system: systemField } : {}),
    messages: wireMessages,
  };

  if (options.tools !== undefined && options.tools.length > 0) {
    const wireTools: Array<Record<string, unknown>> = options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
    if (enableCache && wireTools.length > 0) {
      const lastTool = wireTools[wireTools.length - 1];
      if (lastTool !== undefined) {
        lastTool['cache_control'] = { type: 'ephemeral' };
      }
    }
    payload['tools'] = wireTools;

    if (options.toolChoice !== undefined) {
      if (options.toolChoice === 'auto') {
        payload['tool_choice'] = { type: 'auto' };
      } else if (options.toolChoice === 'none') {
        payload['tool_choice'] = { type: 'none' };
      } else if (options.toolChoice === 'required') {
        payload['tool_choice'] = { type: 'any' };
      } else {
        payload['tool_choice'] = { type: 'tool', name: options.toolChoice.name };
      }
    }
  }

  return payload;
}

// --- Unified LLM Client ---

export class UnifiedLlmClient implements LlmClient {
  private readonly env: EnvMap;
  private readonly fetchImpl: typeof fetch;
  private readonly anthropicVersion: string;
  private readonly defaultHeaders: Readonly<Record<string, string>>;
  private readonly mockResponder?: MockLlmResponder;

  public constructor(options: UnifiedLlmClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.defaultHeaders = options.defaultHeaders ?? {};
    if (options.mockResponder !== undefined) {
      this.mockResponder = options.mockResponder;
    }
  }

  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const { abortSignal, ...rawParams } = request;
    const validated = LlmChatRequestParamsSchema.parse(rawParams);
    const { profile } = validated;

    if (abortSignal?.aborted === true) {
      throw new LlmClientError(`LLM request aborted before dispatch (${profile.model})`, {
        code: 'ABORTED',
        provider: profile.provider,
        retryable: false,
        cause: abortSignal.reason,
      });
    }

    switch (profile.provider) {
      case 'openai-compatible':
        return this.executeOpenAiCompatible(validated, abortSignal);
      case 'anthropic':
        return this.executeAnthropic(validated, abortSignal);
      case 'mock': {
        if (this.mockResponder === undefined) {
          throw new LlmClientError(
            `Model profile "${profile.model}" uses provider "mock", but no mockResponder was configured`,
            {
              code: 'UNSUPPORTED_PROVIDER',
              provider: 'mock',
              retryable: false,
            },
          );
        }
        const normalizedRequest: LlmChatRequest = {
          profile: validated.profile,
          messages: validated.messages,
          ...(validated.tools !== undefined ? { tools: validated.tools } : {}),
          ...(validated.toolChoice !== undefined ? { toolChoice: validated.toolChoice } : {}),
          ...(validated.temperature !== undefined ? { temperature: validated.temperature } : {}),
          ...(validated.maxOutputTokens !== undefined
            ? { maxOutputTokens: validated.maxOutputTokens }
            : {}),
          ...(validated.timeoutMs !== undefined ? { timeoutMs: validated.timeoutMs } : {}),
          ...(validated.jsonMode !== undefined ? { jsonMode: validated.jsonMode } : {}),
          ...(validated.headers !== undefined ? { headers: validated.headers } : {}),
          ...(abortSignal !== undefined ? { abortSignal } : {}),
        };
        return await this.mockResponder(normalizedRequest);
      }
    }
  }

  public async chatJson<T>(request: LlmJsonRequest<T>): Promise<LlmJsonResponse<T>> {
    const { schema, ...chatRequest } = request;
    const response = await this.chat(chatRequest);
    const parsed = parseJsonFromLlmText(response.content, schema);
    return {
      ...response,
      data: parsed.data,
      rawJson: parsed.rawJson,
    };
  }

  private resolveAuthKey(profile: ModelProfile, required: boolean): string | undefined {
    const resolved = resolveModelApiKey(profile, this.env);
    if (resolved.apiKey !== undefined && resolved.apiKey.length > 0) {
      return resolved.apiKey;
    }
    if (resolved.missingEnvVar !== undefined) {
      throw new LlmClientError(
        `Missing required API key environment variable "${resolved.missingEnvVar}" for model "${profile.model}"`,
        {
          code: 'MISSING_API_KEY',
          provider: profile.provider,
          retryable: false,
        },
      );
    }
    if (required) {
      throw new LlmClientError(
        `Provider "${profile.provider}" requires an API key for model "${profile.model}"`,
        {
          code: 'MISSING_API_KEY',
          provider: profile.provider,
          retryable: false,
        },
      );
    }
    return undefined;
  }

  private async postJson(params: {
    readonly url: string;
    readonly provider: ModelProvider;
    readonly headers: Record<string, string>;
    readonly body: Record<string, unknown>;
    readonly timeoutMs: number;
    readonly abortSignal?: AbortSignal;
  }): Promise<{ readonly parsedJson: unknown; readonly durationMs: number }> {
    const controller = new AbortController();
    let timedOut = false;
    let abortedExternally = false;

    const onExternalAbort = (): void => {
      abortedExternally = true;
      controller.abort(params.abortSignal?.reason);
    };

    if (params.abortSignal !== undefined) {
      if (params.abortSignal.aborted) {
        throw new LlmClientError('LLM request aborted before network dispatch', {
          code: 'ABORTED',
          provider: params.provider,
          retryable: false,
          cause: params.abortSignal.reason,
        });
      }
      params.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Request timed out after ${params.timeoutMs}ms`));
    }, params.timeoutMs);

    const startedAt = Date.now();
    try {
      const response = await this.fetchImpl(params.url, {
        method: 'POST',
        headers: params.headers,
        body: JSON.stringify(params.body),
        signal: controller.signal,
      });

      const rawText = await response.text();
      const durationMs = Math.max(0, Date.now() - startedAt);

      if (!response.ok) {
        const detail = extractProviderErrorMessage(rawText, response.status);
        throw new LlmClientError(
          `LLM ${params.provider} request failed with HTTP ${response.status}: ${detail}`,
          {
            code: 'HTTP_ERROR',
            provider: params.provider,
            statusCode: response.status,
            retryable: isRetryableHttpStatus(response.status),
            rawBody: truncateRawBody(rawText),
          },
        );
      }

      try {
        const parsedJson: unknown = JSON.parse(rawText);
        return { parsedJson, durationMs };
      } catch (error) {
        throw new LlmClientError(
          `LLM ${params.provider} returned non-JSON response body`,
          {
            code: 'INVALID_RESPONSE',
            provider: params.provider,
            statusCode: response.status,
            retryable: false,
            rawBody: truncateRawBody(rawText),
            cause: error,
          },
        );
      }
    } catch (error) {
      if (error instanceof LlmClientError) {
        throw error;
      }
      if (timedOut) {
        throw new LlmClientError(
          `LLM ${params.provider} request timed out after ${params.timeoutMs}ms`,
          {
            code: 'TIMEOUT',
            provider: params.provider,
            retryable: true,
            cause: error,
          },
        );
      }
      if (abortedExternally || params.abortSignal?.aborted === true) {
        throw new LlmClientError(`LLM ${params.provider} request was aborted`, {
          code: 'ABORTED',
          provider: params.provider,
          retryable: false,
          cause: error,
        });
      }
      throw new LlmClientError(
        `Network error calling ${params.provider} endpoint: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: 'NETWORK_ERROR',
          provider: params.provider,
          retryable: true,
          cause: error,
        },
      );
    } finally {
      clearTimeout(timeoutHandle);
      if (params.abortSignal !== undefined) {
        params.abortSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private async executeOpenAiCompatible(
    validated: z.infer<typeof LlmChatRequestParamsSchema>,
    abortSignal?: AbortSignal,
  ): Promise<LlmChatResponse> {
    const { profile } = validated;
    const apiKey = this.resolveAuthKey(profile, false);
    const url = resolveOpenAiChatCompletionsUrl(profile.baseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.defaultHeaders,
      ...(validated.headers ?? {}),
    };
    if (apiKey !== undefined) {
      headers['authorization'] = `Bearer ${apiKey}`;
    }

    const body = buildOpenAiPayload(profile, validated.messages, {
      ...(validated.tools !== undefined ? { tools: validated.tools } : {}),
      ...(validated.toolChoice !== undefined ? { toolChoice: validated.toolChoice } : {}),
      ...(validated.temperature !== undefined ? { temperature: validated.temperature } : {}),
      ...(validated.maxOutputTokens !== undefined
        ? { maxOutputTokens: validated.maxOutputTokens }
        : {}),
      ...(validated.jsonMode !== undefined ? { jsonMode: validated.jsonMode } : {}),
    });

    const { parsedJson, durationMs } = await this.postJson({
      url,
      provider: 'openai-compatible',
      headers,
      body,
      timeoutMs: validated.timeoutMs ?? profile.timeoutMs,
      ...(abortSignal !== undefined ? { abortSignal } : {}),
    });

    const parsedResponse = OpenAiChatCompletionResponseSchema.safeParse(parsedJson);
    if (!parsedResponse.success) {
      throw new LlmClientError(
        `Invalid OpenAI-compatible response payload: ${parsedResponse.error.issues[0]?.message ?? 'schema mismatch'}`,
        {
          code: 'INVALID_RESPONSE',
          provider: 'openai-compatible',
          retryable: false,
          cause: parsedResponse.error,
        },
      );
    }

    const data = parsedResponse.data;
    const primaryChoice = data.choices[0];
    if (primaryChoice === undefined) {
      throw new LlmClientError('OpenAI-compatible response contained zero choices', {
        code: 'INVALID_RESPONSE',
        provider: 'openai-compatible',
        retryable: false,
      });
    }

    const rawContent = primaryChoice.message.content;
    let content = '';
    if (typeof rawContent === 'string') {
      content = rawContent;
    } else if (Array.isArray(rawContent)) {
      content = rawContent
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text ?? '')
        .join('');
    }

    const toolCalls: LlmToolCall[] = [];
    for (const rawCall of primaryChoice.message.tool_calls ?? []) {
      const parsedArgs = parseOpenAiToolArguments(
        rawCall.function.arguments,
        rawCall.function.name,
      );
      toolCalls.push({
        id: rawCall.id,
        name: rawCall.function.name,
        arguments: parsedArgs.argumentsObj,
        rawArguments: parsedArgs.rawArguments,
      });
    }

    const reportedUsage = data.usage !== undefined;
    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    const totalTokens = data.usage?.total_tokens ?? inputTokens + outputTokens;
    const costUsd = calculateTokenCostUsd(
      inputTokens,
      outputTokens,
      profile.inputPricePer1MTokens,
      profile.outputPricePer1MTokens,
    );

    return {
      provider: 'openai-compatible',
      model: data.model ?? profile.model,
      content,
      toolCalls,
      stopReason: mapOpenAiStopReason(primaryChoice.finish_reason),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        costUsd,
        reported: reportedUsage,
      },
      durationMs,
      ...(data.id !== undefined ? { rawId: data.id } : {}),
    };
  }

  private async executeAnthropic(
    validated: z.infer<typeof LlmChatRequestParamsSchema>,
    abortSignal?: AbortSignal,
  ): Promise<LlmChatResponse> {
    const { profile } = validated;
    const apiKey = this.resolveAuthKey(profile, true);
    if (apiKey === undefined) {
      throw new LlmClientError(
        `Provider "anthropic" requires an API key for model "${profile.model}"`,
        {
          code: 'MISSING_API_KEY',
          provider: 'anthropic',
          retryable: false,
        },
      );
    }

    const url = resolveAnthropicMessagesUrl(profile.baseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': this.anthropicVersion,
      ...this.defaultHeaders,
      ...(validated.headers ?? {}),
    };

    const body = buildAnthropicPayload(profile, validated.messages, {
      ...(validated.tools !== undefined ? { tools: validated.tools } : {}),
      ...(validated.toolChoice !== undefined ? { toolChoice: validated.toolChoice } : {}),
      ...(validated.temperature !== undefined ? { temperature: validated.temperature } : {}),
      ...(validated.maxOutputTokens !== undefined
        ? { maxOutputTokens: validated.maxOutputTokens }
        : {}),
      ...(validated.promptCaching !== undefined ? { promptCaching: validated.promptCaching } : {}),
    });

    const { parsedJson, durationMs } = await this.postJson({
      url,
      provider: 'anthropic',
      headers,
      body,
      timeoutMs: validated.timeoutMs ?? profile.timeoutMs,
      ...(abortSignal !== undefined ? { abortSignal } : {}),
    });

    const parsedResponse = AnthropicMessageResponseSchema.safeParse(parsedJson);
    if (!parsedResponse.success) {
      throw new LlmClientError(
        `Invalid Anthropic response payload: ${parsedResponse.error.issues[0]?.message ?? 'schema mismatch'}`,
        {
          code: 'INVALID_RESPONSE',
          provider: 'anthropic',
          retryable: false,
          cause: parsedResponse.error,
        },
      );
    }

    const data = parsedResponse.data;
    const textParts: string[] = [];
    const toolCalls: LlmToolCall[] = [];

    for (const block of data.content) {
      if (block.type === 'text') {
        textParts.push(block.text);
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: block.input,
        });
      }
    }

    const baseInputTokens = data.usage.input_tokens;
    const cacheCreationTokens = data.usage.cache_creation_input_tokens ?? 0;
    const cacheReadTokens = data.usage.cache_read_input_tokens ?? 0;
    const inputTokens = baseInputTokens + cacheCreationTokens + cacheReadTokens;
    const outputTokens = data.usage.output_tokens;
    const totalTokens = inputTokens + outputTokens;

    let costUsd: number;
    if (cacheCreationTokens > 0 || cacheReadTokens > 0) {
      const baseCost = calculateTokenCostUsd(
        baseInputTokens,
        outputTokens,
        profile.inputPricePer1MTokens,
        profile.outputPricePer1MTokens,
      );
      const cacheCreateCost = calculateTokenCostUsd(
        cacheCreationTokens,
        0,
        profile.inputPricePer1MTokens * 1.25,
        0,
      );
      const cacheReadCost = calculateTokenCostUsd(
        cacheReadTokens,
        0,
        profile.inputPricePer1MTokens * 0.1,
        0,
      );
      costUsd = Math.round((baseCost + cacheCreateCost + cacheReadCost) * 1e9) / 1e9;
    } else {
      costUsd = calculateTokenCostUsd(
        inputTokens,
        outputTokens,
        profile.inputPricePer1MTokens,
        profile.outputPricePer1MTokens,
      );
    }

    return {
      provider: 'anthropic',
      model: data.model ?? profile.model,
      content: textParts.join('\n'),
      toolCalls,
      stopReason: mapAnthropicStopReason(data.stop_reason),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        costUsd,
        reported: true,
      },
      durationMs,
      ...(data.id !== undefined ? { rawId: data.id } : {}),
    };
  }
}
