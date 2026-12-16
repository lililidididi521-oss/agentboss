import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resolveEnvTemplate } from '../config/config.js';
import {
  JsonObjectSchema,
  LlmToolDefinitionSchema,
  type JsonObject,
  type LlmToolDefinition,
} from '../llm/client.js';
import { killProcessTree, NON_INTERACTIVE_ENV } from './watchdog.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_GRACEFUL_SHUTDOWN_MS = 300;
export const DEFAULT_MCP_MAX_READ_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CAPTURE_BYTES = 64 * 1024;
const MAX_TOOL_LIST_PAGES = 20;
const POST_KILL_CLOSE_TIMEOUT_MS = 500;
const SAFE_SERVER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

export const MCP_FRAMING_MODES = ['ndjson', 'content-length'] as const;
export const McpFramingModeSchema = z.enum(MCP_FRAMING_MODES);
export type McpFramingMode = z.infer<typeof McpFramingModeSchema>;

export const MCP_CLIENT_ERROR_CODES = [
  'NOT_CONNECTED',
  'ALREADY_CONNECTED',
  'CLOSED',
  'SPAWN_ERROR',
  'PROCESS_EXITED',
  'TIMEOUT',
  'ABORTED',
  'PROTOCOL_ERROR',
  'RPC_ERROR',
  'SCHEMA_VALIDATION_FAILED',
  'TOOL_NOT_FOUND',
] as const;

export const McpClientErrorCodeSchema = z.enum(MCP_CLIENT_ERROR_CODES);
export type McpClientErrorCode = z.infer<typeof McpClientErrorCodeSchema>;

export interface McpClientErrorOptions {
  readonly code: McpClientErrorCode;
  readonly serverName?: string;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  readonly stderrTail?: string;
  readonly cause?: unknown;
}

export class McpClientError extends Error {
  public readonly code: McpClientErrorCode;
  public readonly serverName?: string;
  public readonly rpcCode?: number;
  public readonly rpcData?: unknown;
  public readonly stderrTail?: string;

  public constructor(message: string, options: McpClientErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'McpClientError';
    this.code = options.code;
    if (options.serverName !== undefined) {
      this.serverName = options.serverName;
    }
    if (options.rpcCode !== undefined) {
      this.rpcCode = options.rpcCode;
    }
    if (options.rpcData !== undefined) {
      this.rpcData = options.rpcData;
    }
    if (options.stderrTail !== undefined && options.stderrTail.length > 0) {
      this.stderrTail = options.stderrTail;
    }
  }
}

export const McpServerConfigSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(SAFE_SERVER_NAME_REGEX, 'MCP server name must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/'),
  command: z.string().trim().min(1),
  args: z.array(z.string()).readonly().default([]),
  cwd: z.string().trim().min(1).optional(),
  env: z.record(z.string().min(1), z.string()).optional(),
  requestTimeoutMs: z
    .number()
    .int()
    .min(50)
    .max(300_000)
    .default(DEFAULT_MCP_REQUEST_TIMEOUT_MS),
  gracefulShutdownMs: z
    .number()
    .int()
    .min(10)
    .max(10_000)
    .default(DEFAULT_MCP_GRACEFUL_SHUTDOWN_MS),
  framing: McpFramingModeSchema.default('ndjson'),
  maxReadBufferBytes: z
    .number()
    .int()
    .min(1_024)
    .max(64 * 1024 * 1024)
    .default(DEFAULT_MCP_MAX_READ_BUFFER_BYTES),
  clientName: z.string().trim().min(1).max(64).default('agentboss'),
  clientVersion: z.string().trim().min(1).max(32).default('0.1.0'),
});

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

export const McpServerInfoSchema = z.object({
  name: z.string().min(1),
  version: z.string().optional(),
});
export type McpServerInfo = z.infer<typeof McpServerInfoSchema>;

export const McpInitializeResultSchema = z.object({
  protocolVersion: z.string().min(1),
  capabilities: JsonObjectSchema.default({}),
  serverInfo: McpServerInfoSchema.optional(),
  instructions: z.string().optional(),
});
export type McpInitializeResult = z.infer<typeof McpInitializeResultSchema>;

export const McpToolSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().optional(),
  inputSchema: JsonObjectSchema.default({ type: 'object', properties: {} }),
});
export type McpTool = z.infer<typeof McpToolSchema>;

export const McpToolListResultSchema = z.object({
  tools: z.array(McpToolSchema),
  nextCursor: z.string().min(1).optional(),
});
export type McpToolListResult = z.infer<typeof McpToolListResultSchema>;

export const McpContentBlockSchema = z
  .object({
    type: z.string().min(1),
    text: z.string().optional(),
    data: z.string().optional(),
    mimeType: z.string().optional(),
    uri: z.string().optional(),
  })
  .loose();
export type McpContentBlock = z.infer<typeof McpContentBlockSchema>;

export const McpToolCallResultSchema = z.object({
  content: z.array(McpContentBlockSchema).default([]),
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
});
export type McpToolCallResult = z.infer<typeof McpToolCallResultSchema>;

const JsonRpcErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

const JsonRpcIncomingMessageSchema = z
  .object({
    jsonrpc: z.literal('2.0').optional(),
    id: z.union([z.number(), z.string(), z.null()]).optional(),
    method: z.string().optional(),
    result: z.unknown().optional(),
    error: JsonRpcErrorObjectSchema.optional(),
  })
  .loose();

export interface McpRequestOptions {
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface McpToolBinding {
  readonly qualifiedName: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly tool: McpTool;
  readonly definition: LlmToolDefinition;
}

interface PendingRpcRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly abortSignal?: AbortSignal;
  readonly abortListener?: () => void;
}

function encodeRpcPayload(payload: object, framing: McpFramingMode): string {
  const json = JSON.stringify(payload);
  if (framing === 'content-length') {
    const byteLength = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

export function buildMcpProcessEnv(
  customEnv: Readonly<Record<string, string>> | undefined,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...sourceEnv };
  if (customEnv !== undefined) {
    for (const [key, value] of Object.entries(customEnv)) {
      merged[key] = resolveEnvTemplate(value, sourceEnv).value;
    }
  }
  for (const [key, value] of Object.entries(NON_INTERACTIVE_ENV)) {
    merged[key] = value;
  }
  return merged;
}

export function formatMcpToolName(serverName: string, toolName: string): string {
  const safeServer = serverName.trim();
  const safeTool = toolName.trim();
  if (safeServer.length === 0 || safeTool.length === 0) {
    throw new McpClientError('MCP server name and tool name must be non-empty', {
      code: 'SCHEMA_VALIDATION_FAILED',
      serverName: safeServer || undefined,
    });
  }
  return `mcp__${safeServer}__${safeTool}`;
}

export function mcpToolToLlmDefinition(serverName: string, tool: McpTool): LlmToolDefinition {
  const qualifiedName = formatMcpToolName(serverName, tool.name);
  const rawDescription = tool.description?.trim();
  const description =
    rawDescription !== undefined && rawDescription.length > 0
      ? `[MCP:${serverName}] ${rawDescription}`.slice(0, 2_000)
      : `[MCP:${serverName}] Tool ${tool.name}`;

  const schemaObject: JsonObject =
    typeof tool.inputSchema['type'] === 'string'
      ? tool.inputSchema
      : { type: 'object', properties: {}, ...tool.inputSchema };

  return LlmToolDefinitionSchema.parse({
    name: qualifiedName.slice(0, 128),
    description,
    inputSchema: schemaObject,
  });
}

export function formatMcpToolCallResultText(result: McpToolCallResult): string {
  const parts: string[] = [];
  for (const block of result.content) {
    if (typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    } else if (typeof block.uri === 'string' && block.uri.length > 0) {
      parts.push(`[${block.type}] ${block.uri}`);
    } else if (typeof block.mimeType === 'string' && block.mimeType.length > 0) {
      parts.push(`[${block.type}:${block.mimeType}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }

  if (parts.length > 0) {
    return parts.join('\n');
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return '';
}

export class McpStdioClient {
  private readonly config: McpServerConfig;
  private child: ChildProcessWithoutNullStreams | undefined;
  private childClosed = true;
  private isConnected = false;
  private isClosed = false;
  private closePromise: Promise<void> | undefined;
  private nextRequestId = 1;
  private readBuffer: Buffer = Buffer.alloc(0);
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private cachedServerInfo: McpServerInfo | undefined;
  private cachedProtocolVersion: string | undefined;
  private readonly pending = new Map<number, PendingRpcRequest>();

  public constructor(config: McpServerConfigInput) {
    this.config = McpServerConfigSchema.parse(config);
  }

  public get serverName(): string {
    return this.config.name;
  }

  public get connected(): boolean {
    return this.isConnected && !this.isClosed && !this.childClosed;
  }

  public get closed(): boolean {
    return this.isClosed;
  }

  public get pid(): number | undefined {
    return this.child?.pid;
  }

  public get serverInfo(): McpServerInfo | undefined {
    return this.cachedServerInfo;
  }

  public get protocolVersion(): string | undefined {
    return this.cachedProtocolVersion;
  }

  public get stderrOutput(): string {
    if (this.stderrChunks.length === 0) {
      return '';
    }
    return Buffer.concat(this.stderrChunks).toString('utf8');
  }

  public async connect(options?: McpRequestOptions): Promise<McpInitializeResult> {
    if (this.isClosed) {
      throw new McpClientError(`MCP client "${this.config.name}" is already closed`, {
        code: 'CLOSED',
        serverName: this.config.name,
      });
    }
    if (this.child !== undefined) {
      throw new McpClientError(`MCP client "${this.config.name}" is already connected`, {
        code: 'ALREADY_CONNECTED',
        serverName: this.config.name,
      });
    }

    const spawned = spawn(this.config.command, [...this.config.args], {
      cwd: this.config.cwd,
      env: buildMcpProcessEnv(this.config.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    this.child = spawned;
    this.childClosed = false;

    spawned.stdin.on('error', () => {
      // Ignore EPIPE when the server closes stdin early; close/exit listeners reject pending calls.
    });

    spawned.stdout.on('data', (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    spawned.stderr.on('data', (chunk: Buffer) => {
      this.appendStderr(chunk);
    });

    spawned.once('error', (error: Error) => {
      this.childClosed = true;
      this.isConnected = false;
      this.rejectAllPending(
        new McpClientError(
          `Failed to spawn MCP server "${this.config.name}": ${error.message}`,
          {
            code: 'SPAWN_ERROR',
            serverName: this.config.name,
            stderrTail: this.getStderrTail(),
            cause: error,
          },
        ),
      );
    });

    spawned.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.childClosed = true;
      this.isConnected = false;
      const reason =
        signal !== null
          ? `signal ${signal}`
          : code !== null
            ? `exit code ${code}`
            : 'unknown exit';
      this.rejectAllPending(
        new McpClientError(
          `MCP server "${this.config.name}" exited unexpectedly (${reason})`,
          {
            code: 'PROCESS_EXITED',
            serverName: this.config.name,
            stderrTail: this.getStderrTail(),
          },
        ),
      );
    });

    try {
      const rawInit = await this.sendRequestInternal(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: this.config.clientName,
            version: this.config.clientVersion,
          },
        },
        options,
      );

      const parsedInit = McpInitializeResultSchema.safeParse(rawInit);
      if (!parsedInit.success) {
        throw new McpClientError(
          `Invalid MCP initialize response from "${this.config.name}": ${parsedInit.error.message}`,
          {
            code: 'SCHEMA_VALIDATION_FAILED',
            serverName: this.config.name,
            stderrTail: this.getStderrTail(),
          },
        );
      }

      this.cachedProtocolVersion = parsedInit.data.protocolVersion;
      this.cachedServerInfo = parsedInit.data.serverInfo;
      this.isConnected = true;

      this.notify('notifications/initialized');
      return parsedInit.data;
    } catch (error: unknown) {
      await this.close();
      throw error;
    }
  }

  public async listTools(options?: McpRequestOptions): Promise<readonly McpTool[]> {
    this.assertConnected();
    const collected: McpTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
      const params: JsonObject = cursor !== undefined ? { cursor } : {};
      const rawResult = await this.request('tools/list', params, options);
      const parsed = McpToolListResultSchema.safeParse(rawResult);
      if (!parsed.success) {
        throw new McpClientError(
          `Invalid MCP tools/list response from "${this.config.name}": ${parsed.error.message}`,
          {
            code: 'SCHEMA_VALIDATION_FAILED',
            serverName: this.config.name,
            stderrTail: this.getStderrTail(),
          },
        );
      }
      collected.push(...parsed.data.tools);
      if (parsed.data.nextCursor === undefined) {
        break;
      }
      cursor = parsed.data.nextCursor;
    }

    return collected;
  }

  public async callTool(
    toolName: string,
    args: JsonObject = {},
    options?: McpRequestOptions,
  ): Promise<McpToolCallResult> {
    this.assertConnected();
    const trimmedName = toolName.trim();
    if (trimmedName.length === 0) {
      throw new McpClientError('MCP tool name must not be empty', {
        code: 'SCHEMA_VALIDATION_FAILED',
        serverName: this.config.name,
      });
    }

    const rawResult = await this.request(
      'tools/call',
      {
        name: trimmedName,
        arguments: args,
      },
      options,
    );

    const parsed = McpToolCallResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new McpClientError(
        `Invalid MCP tools/call response for "${trimmedName}" on "${this.config.name}": ${parsed.error.message}`,
        {
          code: 'SCHEMA_VALIDATION_FAILED',
          serverName: this.config.name,
          stderrTail: this.getStderrTail(),
        },
      );
    }

    return parsed.data;
  }

  public async request(
    method: string,
    params?: JsonObject,
    options?: McpRequestOptions,
  ): Promise<unknown> {
    this.assertConnected();
    return this.sendRequestInternal(method, params, options);
  }

  public notify(method: string, params?: JsonObject): void {
    const child = this.child;
    if (child === undefined || this.isClosed || this.childClosed) {
      throw new McpClientError(`Cannot send notification; MCP server "${this.config.name}" is not running`, {
        code: this.isClosed ? 'CLOSED' : 'NOT_CONNECTED',
        serverName: this.config.name,
      });
    }
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
    };
    if (params !== undefined) {
      payload['params'] = params;
    }
    const encoded = encodeRpcPayload(payload, this.config.framing);
    child.stdin.write(encoded, 'utf8');
  }

  public async close(): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }

    this.isClosed = true;
    this.isConnected = false;

    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.rejectAllPending(
      new McpClientError(`MCP client "${this.config.name}" closed`, {
        code: 'CLOSED',
        serverName: this.config.name,
      }),
    );

    const child = this.child;
    if (child === undefined) {
      return;
    }

    if (!this.childClosed) {
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.end();
        }
      } catch {
        // Stdin may already be closed if server exited before close() was invoked.
      }

      const closedGracefully = await this.waitForChildClose(child, this.config.gracefulShutdownMs);
      if (!closedGracefully && !this.childClosed) {
        await killProcessTree(child.pid);
        if (!this.childClosed) {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          await this.waitForChildClose(child, POST_KILL_CLOSE_TIMEOUT_MS);
        }
      }
    }

    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.removeAllListeners();
    this.childClosed = true;
    this.readBuffer = Buffer.alloc(0);
  }

  private waitForChildClose(
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ): Promise<boolean> {
    if (this.childClosed || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onClose = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        child.off('close', onClose);
        resolve(false);
      }, timeoutMs);

      child.once('close', onClose);
    });
  }

  private assertConnected(): void {
    if (this.isClosed) {
      throw new McpClientError(`MCP client "${this.config.name}" is closed`, {
        code: 'CLOSED',
        serverName: this.config.name,
      });
    }
    if (!this.isConnected || this.child === undefined || this.childClosed) {
      throw new McpClientError(`MCP client "${this.config.name}" is not connected`, {
        code: 'NOT_CONNECTED',
        serverName: this.config.name,
      });
    }
  }

  private sendRequestInternal(
    method: string,
    params: JsonObject | undefined,
    options?: McpRequestOptions,
  ): Promise<unknown> {
    const child = this.child;
    if (child === undefined || this.isClosed || this.childClosed) {
      return Promise.reject(
        new McpClientError(`MCP server "${this.config.name}" is not running`, {
          code: this.isClosed ? 'CLOSED' : 'PROCESS_EXITED',
          serverName: this.config.name,
          stderrTail: this.getStderrTail(),
        }),
      );
    }

    if (options?.abortSignal?.aborted === true) {
      return Promise.reject(
        new McpClientError(`MCP request "${method}" aborted before dispatch`, {
          code: 'ABORTED',
          serverName: this.config.name,
        }),
      );
    }

    const requestId = this.nextRequestId;
    this.nextRequestId += 1;

    const timeoutMs = options?.timeoutMs ?? this.config.requestTimeoutMs;

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = (): PendingRpcRequest | undefined => {
        const entry = this.pending.get(requestId);
        if (entry === undefined) {
          return undefined;
        }
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        if (entry.abortSignal !== undefined && entry.abortListener !== undefined) {
          entry.abortSignal.removeEventListener('abort', entry.abortListener);
        }
        return entry;
      };

      const timer = setTimeout(() => {
        const entry = cleanup();
        if (entry !== undefined) {
          entry.reject(
            new McpClientError(
              `MCP request "${method}" on "${this.config.name}" timed out after ${timeoutMs}ms`,
              {
                code: 'TIMEOUT',
                serverName: this.config.name,
                stderrTail: this.getStderrTail(),
              },
            ),
          );
        }
      }, timeoutMs);

      let abortListener: (() => void) | undefined;
      if (options?.abortSignal !== undefined) {
        abortListener = (): void => {
          const entry = cleanup();
          if (entry !== undefined) {
            entry.reject(
              new McpClientError(`MCP request "${method}" on "${this.config.name}" was aborted`, {
                code: 'ABORTED',
                serverName: this.config.name,
              }),
            );
          }
        };
        options.abortSignal.addEventListener('abort', abortListener, { once: true });
      }

      this.pending.set(requestId, {
        method,
        resolve,
        reject,
        timer,
        abortSignal: options?.abortSignal,
        abortListener,
      });

      const payload: Record<string, unknown> = {
        jsonrpc: '2.0',
        id: requestId,
        method,
      };
      if (params !== undefined) {
        payload['params'] = params;
      }

      try {
        const encoded = encodeRpcPayload(payload, this.config.framing);
        child.stdin.write(encoded, 'utf8');
      } catch (error: unknown) {
        const entry = cleanup();
        if (entry !== undefined) {
          entry.reject(
            new McpClientError(
              `Failed to write MCP request "${method}" to "${this.config.name}": ${
                error instanceof Error ? error.message : String(error)
              }`,
              {
                code: 'PROTOCOL_ERROR',
                serverName: this.config.name,
                cause: error,
              },
            ),
          );
        }
      }
    });
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (chunk.byteLength === 0 || this.isClosed) {
      return;
    }
    if (this.readBuffer.byteLength + chunk.byteLength > this.config.maxReadBufferBytes) {
      const overflowBytes = this.readBuffer.byteLength + chunk.byteLength;
      this.readBuffer = Buffer.alloc(0);
      this.rejectAllPending(
        new McpClientError(
          `MCP server "${this.config.name}" stdout buffer exceeded ${this.config.maxReadBufferBytes} bytes (got ${overflowBytes} bytes without valid frame delimiter)`,
          {
            code: 'PROTOCOL_ERROR',
            serverName: this.config.name,
            stderrTail: this.getStderrTail(),
          },
        ),
      );
      void this.close();
      return;
    }
    this.readBuffer = Buffer.concat([this.readBuffer, chunk]);

    while (this.readBuffer.byteLength > 0) {
      // Strip leading CR/LF between messages.
      let leading = 0;
      while (
        leading < this.readBuffer.byteLength &&
        (this.readBuffer[leading] === 0x0d || this.readBuffer[leading] === 0x0a)
      ) {
        leading += 1;
      }
      if (leading > 0) {
        this.readBuffer = this.readBuffer.subarray(leading);
      }
      if (this.readBuffer.byteLength === 0) {
        break;
      }

      // Auto-detect Content-Length framing (LSP / legacy MCP stdio) vs NDJSON.
      const prefixPreview = this.readBuffer
        .subarray(0, Math.min(32, this.readBuffer.byteLength))
        .toString('ascii');
      if (/^content-length\s*:/iu.test(prefixPreview)) {
        const crlfSep = this.readBuffer.indexOf('\r\n\r\n');
        const lfSep = this.readBuffer.indexOf('\n\n');
        let sepIndex = -1;
        let sepLen = 0;
        if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
          sepIndex = crlfSep;
          sepLen = 4;
        } else if (lfSep !== -1) {
          sepIndex = lfSep;
          sepLen = 2;
        }
        if (sepIndex === -1) {
          return;
        }
        const headerBlock = this.readBuffer.subarray(0, sepIndex).toString('utf8');
        const match = /content-length\s*:\s*(\d+)/iu.exec(headerBlock);
        const contentLengthRaw = match?.[1];
        if (contentLengthRaw === undefined) {
          this.readBuffer = this.readBuffer.subarray(sepIndex + sepLen);
          continue;
        }
        const contentLength = Number.parseInt(contentLengthRaw, 10);
        const bodyStart = sepIndex + sepLen;
        if (this.readBuffer.byteLength < bodyStart + contentLength) {
          return;
        }
        const jsonBody = this.readBuffer
          .subarray(bodyStart, bodyStart + contentLength)
          .toString('utf8');
        this.readBuffer = this.readBuffer.subarray(bodyStart + contentLength);
        this.dispatchRawJsonMessage(jsonBody);
        continue;
      }

      // NDJSON framing: wait for newline delimiter.
      const newlineIndex = this.readBuffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        return;
      }
      const line = this.readBuffer.subarray(0, newlineIndex).toString('utf8').trim();
      this.readBuffer = this.readBuffer.subarray(newlineIndex + 1);
      if (line.length > 0) {
        this.dispatchRawJsonMessage(line);
      }
    }
  }

  private dispatchRawJsonMessage(rawJson: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson) as unknown;
    } catch {
      // Non-JSON chatter on stdout is ignored to keep protocol parser resilient.
      return;
    }

    const parsed = JsonRpcIncomingMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }

    const message = parsed.data;
    // Ignore server-initiated notifications (no numeric id matching a pending client request).
    if (typeof message.id !== 'number') {
      return;
    }

    const pendingEntry = this.pending.get(message.id);
    if (pendingEntry === undefined) {
      return;
    }

    this.pending.delete(message.id);
    clearTimeout(pendingEntry.timer);
    if (pendingEntry.abortSignal !== undefined && pendingEntry.abortListener !== undefined) {
      pendingEntry.abortSignal.removeEventListener('abort', pendingEntry.abortListener);
    }

    if (message.error !== undefined) {
      pendingEntry.reject(
        new McpClientError(
          `MCP RPC error (${message.error.code}) on "${this.config.name}" for "${pendingEntry.method}": ${message.error.message}`,
          {
            code: 'RPC_ERROR',
            serverName: this.config.name,
            rpcCode: message.error.code,
            rpcData: message.error.data,
            stderrTail: this.getStderrTail(),
          },
        ),
      );
      return;
    }

    pendingEntry.resolve(message.result);
  }

  private rejectAllPending(error: McpClientError): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      if (entry.abortSignal !== undefined && entry.abortListener !== undefined) {
        entry.abortSignal.removeEventListener('abort', entry.abortListener);
      }
      entry.reject(error);
    }
  }

  private appendStderr(chunk: Buffer): void {
    if (chunk.byteLength === 0) {
      return;
    }
    this.stderrChunks.push(chunk);
    this.stderrBytes += chunk.byteLength;
    while (this.stderrBytes > MAX_STDERR_CAPTURE_BYTES && this.stderrChunks.length > 1) {
      const removed = this.stderrChunks.shift();
      if (removed !== undefined) {
        this.stderrBytes -= removed.byteLength;
      }
    }
  }

  private getStderrTail(): string | undefined {
    const output = this.stderrOutput.trim();
    if (output.length === 0) {
      return undefined;
    }
    return output.slice(-500);
  }
}

export class McpClientManager {
  private readonly initialConfigs: readonly McpServerConfig[];
  private readonly clients = new Map<string, McpStdioClient>();
  private readonly bindings = new Map<string, McpToolBinding>();
  private readonly ownsClients: boolean;

  public constructor(
    configs: readonly McpServerConfigInput[] = [],
    options?: { readonly ownsClients?: boolean },
  ) {
    this.ownsClients = options?.ownsClients ?? true;
    const parsedConfigs: McpServerConfig[] = [];
    const seenNames = new Set<string>();
    for (const rawConfig of configs) {
      const parsed = McpServerConfigSchema.parse(rawConfig);
      if (seenNames.has(parsed.name)) {
        throw new McpClientError(`Duplicate MCP server name "${parsed.name}"`, {
          code: 'SCHEMA_VALIDATION_FAILED',
          serverName: parsed.name,
        });
      }
      seenNames.add(parsed.name);
      parsedConfigs.push(parsed);
    }
    this.initialConfigs = parsedConfigs;
  }

  /**
   * Attaches an externally managed (pooled) client and its pre-discovered tool bindings.
   */
  public attachPooledServer(
    serverName: string,
    client: McpStdioClient,
    bindings: readonly McpToolBinding[],
  ): void {
    this.clients.set(serverName, client);
    for (const binding of bindings) {
      this.bindings.set(binding.qualifiedName, binding);
    }
  }

  public async connectAll(options?: McpRequestOptions): Promise<readonly McpToolBinding[]> {
    const allBindings: McpToolBinding[] = [];
    try {
      for (const config of this.initialConfigs) {
        if (this.clients.has(config.name)) {
          continue;
        }
        const serverBindings = await this.connectServer(config, options);
        allBindings.push(...serverBindings);
      }
      return allBindings;
    } catch (error: unknown) {
      await this.closeAll();
      throw error;
    }
  }

  public async connectServer(
    rawConfig: McpServerConfigInput,
    options?: McpRequestOptions,
  ): Promise<readonly McpToolBinding[]> {
    const config = McpServerConfigSchema.parse(rawConfig);
    if (this.clients.has(config.name)) {
      throw new McpClientError(`MCP server "${config.name}" is already registered`, {
        code: 'ALREADY_CONNECTED',
        serverName: config.name,
      });
    }

    const client = new McpStdioClient(config);
    try {
      await client.connect(options);
      const tools = await client.listTools(options);
      const serverBindings: McpToolBinding[] = [];
      for (const tool of tools) {
        const definition = mcpToolToLlmDefinition(config.name, tool);
        const binding: McpToolBinding = {
          qualifiedName: definition.name,
          serverName: config.name,
          toolName: tool.name,
          tool,
          definition,
        };
        this.bindings.set(binding.qualifiedName, binding);
        serverBindings.push(binding);
      }
      this.clients.set(config.name, client);
      return serverBindings;
    } catch (error: unknown) {
      await client.close();
      throw error;
    }
  }

  public getClient(serverName: string): McpStdioClient | undefined {
    return this.clients.get(serverName);
  }

  public listConnectedServers(): readonly string[] {
    return Array.from(this.clients.keys());
  }

  public getToolDefinitions(): LlmToolDefinition[] {
    return Array.from(this.bindings.values()).map((binding) => binding.definition);
  }

  public hasTool(qualifiedName: string): boolean {
    return this.bindings.has(qualifiedName);
  }

  public getToolBinding(qualifiedName: string): McpToolBinding | undefined {
    return this.bindings.get(qualifiedName);
  }

  public async callTool(
    qualifiedName: string,
    args: JsonObject = {},
    options?: McpRequestOptions,
  ): Promise<McpToolCallResult> {
    const binding = this.bindings.get(qualifiedName);
    if (binding === undefined) {
      throw new McpClientError(`Unknown MCP tool "${qualifiedName}"`, {
        code: 'TOOL_NOT_FOUND',
      });
    }
    const client = this.clients.get(binding.serverName);
    if (client === undefined) {
      throw new McpClientError(`MCP server "${binding.serverName}" is not connected`, {
        code: 'NOT_CONNECTED',
        serverName: binding.serverName,
      });
    }
    return client.callTool(binding.toolName, args, options);
  }

  public async closeAll(): Promise<void> {
    const activeClients = Array.from(this.clients.values());
    this.clients.clear();
    this.bindings.clear();
    if (!this.ownsClients) {
      return;
    }
    await Promise.allSettled(activeClients.map((client) => client.close()));
  }
}

interface PooledMcpEntry {
  readonly key: string;
  readonly client: McpStdioClient;
  readonly bindings: readonly McpToolBinding[];
}

export interface McpConnectionPoolStats {
  readonly activeServers: number;
  readonly hits: number;
  readonly misses: number;
}

function computeMcpPoolKey(config: McpServerConfig): string {
  const resolvedEnvEntries =
    config.env !== undefined
      ? Object.entries(config.env)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, resolveEnvTemplate(v, process.env).value])
      : [];
  const canonical = JSON.stringify({
    name: config.name,
    command: config.command,
    args: config.args,
    cwd: config.cwd ?? '',
    framing: config.framing,
    env: resolvedEnvEntries,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Run-level MCP connection pool (Audit Hardening #5).
 * Reuses live connected MCP stdio servers across DAG tasks and retry attempts
 * keyed by (serverName + command + args + resolvedEnvHash + cwd), and tears down
 * all pooled subprocess trees cleanly in Run shutdown.
 */
export class McpConnectionPool {
  private readonly entries = new Map<string, PooledMcpEntry>();
  private readonly inFlight = new Map<string, Promise<PooledMcpEntry>>();
  private hitsCount = 0;
  private missesCount = 0;
  private closed = false;

  public getStats(): McpConnectionPoolStats {
    let activeServers = 0;
    for (const entry of this.entries.values()) {
      if (entry.client.connected && !entry.client.closed) {
        activeServers += 1;
      }
    }
    return {
      activeServers,
      hits: this.hitsCount,
      misses: this.missesCount,
    };
  }

  public async acquireManager(
    configs: readonly McpServerConfigInput[],
    options?: McpRequestOptions,
  ): Promise<McpClientManager> {
    if (this.closed) {
      throw new McpClientError('McpConnectionPool is already closed', {
        code: 'CLOSED',
      });
    }

    const parsedConfigs = configs.map((raw) => McpServerConfigSchema.parse(raw));
    const manager = new McpClientManager([], { ownsClients: false });

    for (const config of parsedConfigs) {
      const entry = await this.acquireServerEntry(config, options);
      manager.attachPooledServer(config.name, entry.client, entry.bindings);
    }
    return manager;
  }

  private async acquireServerEntry(
    config: McpServerConfig,
    options?: McpRequestOptions,
  ): Promise<PooledMcpEntry> {
    const key = computeMcpPoolKey(config);
    const existing = this.entries.get(key);
    if (existing !== undefined && existing.client.connected && !existing.client.closed) {
      this.hitsCount += 1;
      return existing;
    }
    if (existing !== undefined) {
      this.entries.delete(key);
    }

    const pending = this.inFlight.get(key);
    if (pending !== undefined) {
      this.hitsCount += 1;
      return pending;
    }

    this.missesCount += 1;
    const connectPromise = (async (): Promise<PooledMcpEntry> => {
      const client = new McpStdioClient(config);
      try {
        await client.connect(options);
        const tools = await client.listTools(options);
        const bindings: McpToolBinding[] = tools.map((tool) => {
          const definition = mcpToolToLlmDefinition(config.name, tool);
          return {
            qualifiedName: definition.name,
            serverName: config.name,
            toolName: tool.name,
            tool,
            definition,
          };
        });
        if (this.closed) {
          await client.close();
          throw new McpClientError('McpConnectionPool closed during server connect', {
            code: 'CLOSED',
            serverName: config.name,
          });
        }
        const entry: PooledMcpEntry = { key, client, bindings };
        this.entries.set(key, entry);
        return entry;
      } catch (error: unknown) {
        await client.close();
        throw error;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, connectPromise);
    return connectPromise;
  }

  public async closeAll(): Promise<void> {
    this.closed = true;
    const inflightValues = Array.from(this.inFlight.values());
    if (inflightValues.length > 0) {
      await Promise.allSettled(inflightValues);
    }
    const activeEntries = Array.from(this.entries.values());
    this.entries.clear();
    this.inFlight.clear();
    await Promise.allSettled(activeEntries.map((entry) => entry.client.close()));
  }
}
