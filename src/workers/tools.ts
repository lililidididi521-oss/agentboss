import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { z } from 'zod';
import { computeBufferSha256 } from '../blackboard/workspace.js';
import {
  assertPathWithinWriteScope,
  isPathInWriteScope,
  WriteScopeSecurityError,
} from '../concurrency/write-scope-lock.js';
import {
  JsonObjectSchema,
  LlmToolDefinitionSchema,
  type JsonObject,
  type LlmToolDefinition,
} from '../llm/client.js';
import {
  formatMcpToolCallResultText,
  McpClientError,
  type McpClientManager,
} from './mcp-client.js';
import { runGuardedProcess } from './watchdog.js';

export const BUILTIN_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'run_command',
  'web_search',
  'web_fetch',
] as const;

export const BuiltInToolNameSchema = z.enum(BUILTIN_TOOL_NAMES);
export type BuiltInToolName = z.infer<typeof BuiltInToolNameSchema>;

export const TOOL_ERROR_CODES = [
  'TOOL_NOT_ALLOWED',
  'INVALID_TOOL_ARGS',
  'WRITE_SCOPE_VIOLATION',
  'PATH_SECURITY_ERROR',
  'FILE_NOT_FOUND',
  'EDIT_TARGET_NOT_FOUND',
  'EDIT_TARGET_AMBIGUOUS',
  'COMMAND_FAILED',
  'WATCHDOG_TERMINATED',
  'NETWORK_ERROR',
  'URL_NOT_ALLOWED',
  'TIMEOUT',
  'ABORTED',
  'MCP_ERROR',
  'EXECUTION_ERROR',
] as const;

export const ToolErrorCodeSchema = z.enum(TOOL_ERROR_CODES);
export type ToolErrorCode = z.infer<typeof ToolErrorCodeSchema>;

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_COMMAND_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_COMMAND_MAX_OUTPUT_BYTES = 65_536;
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_WEB_FETCH_MAX_CHARS = 12_000;
export const DEFAULT_WEB_SEARCH_ENDPOINT = 'https://html.duckduckgo.com/html/';

const WINDOWS_DRIVE_PREFIX_REGEX = /^[A-Za-z]:/u;
const RECURSIVE_SKIP_DIRS = new Set(['.git', 'node_modules']);

export const ReadFileArgsSchema = z.strictObject({
  path: z.string().trim().min(1),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  maxChars: z.number().int().min(64).max(100_000).default(16_000),
});
export type ReadFileArgs = z.infer<typeof ReadFileArgsSchema>;

export const WriteFileArgsSchema = z.strictObject({
  path: z.string().trim().min(1),
  content: z.string(),
  createDirs: z.boolean().default(true),
});
export type WriteFileArgs = z.infer<typeof WriteFileArgsSchema>;

export const EditFileArgsSchema = z.strictObject({
  path: z.string().trim().min(1),
  target: z.string().min(1),
  replacement: z.string(),
  replaceAll: z.boolean().default(false),
});
export type EditFileArgs = z.infer<typeof EditFileArgsSchema>;

export const ListDirArgsSchema = z.strictObject({
  path: z.string().trim().default('.'),
  recursive: z.boolean().default(false),
  maxDepth: z.number().int().min(1).max(6).default(2),
  maxEntries: z.number().int().min(1).max(500).default(200),
});
export type ListDirArgs = z.infer<typeof ListDirArgsSchema>;

export const RunCommandArgsSchema = z.strictObject({
  command: z.string().trim().min(1),
  args: z.array(z.string()).max(64).optional(),
  cwd: z.string().trim().min(1).optional(),
  shell: z.boolean().optional(),
  timeoutMs: z.number().int().min(50).max(1_800_000).optional(),
  idleTimeoutMs: z.number().int().min(50).max(600_000).optional(),
});
export type RunCommandArgs = z.infer<typeof RunCommandArgsSchema>;

export const WebSearchArgsSchema = z.strictObject({
  query: z.string().trim().min(1).max(300),
  maxResults: z.number().int().min(1).max(10).default(5),
});
export type WebSearchArgs = z.infer<typeof WebSearchArgsSchema>;

export const WebFetchArgsSchema = z.strictObject({
  url: z.string().trim().min(1).max(2_048),
  maxChars: z.number().int().min(128).max(50_000).optional(),
  timeoutMs: z.number().int().min(50).max(60_000).optional(),
  headers: z.record(z.string().min(1), z.string()).optional(),
});
export type WebFetchArgs = z.infer<typeof WebFetchArgsSchema>;

export const WebSearchResultItemSchema = z.strictObject({
  title: z.string().trim().min(1).max(300),
  url: z.string().url(),
  snippet: z.string().max(1_000).default(''),
});
export type WebSearchResultItem = z.infer<typeof WebSearchResultItemSchema>;

const JsonSearchEndpointResponseSchema = z.object({
  results: z.array(
    z.object({
      title: z.string().min(1),
      url: z.string().url(),
      snippet: z.string().optional(),
      description: z.string().optional(),
    }),
  ),
});

export type WebSearchHandler = (request: {
  readonly query: string;
  readonly maxResults: number;
  readonly abortSignal?: AbortSignal;
}) => Promise<readonly WebSearchResultItem[]>;

export const WorkerToolboxConfigSchema = z.strictObject({
  workingDir: z.string().trim().min(1),
  allowedTools: z.array(BuiltInToolNameSchema).readonly(),
  writeScope: z.array(z.string()).readonly().optional(),
  allowAbsolutePaths: z.boolean().default(false),
  commandTimeoutMs: z.number().int().min(50).max(1_800_000).default(DEFAULT_COMMAND_TIMEOUT_MS),
  commandIdleTimeoutMs: z
    .number()
    .int()
    .min(50)
    .max(600_000)
    .default(DEFAULT_COMMAND_IDLE_TIMEOUT_MS),
  commandMaxOutputBytes: z
    .number()
    .int()
    .min(256)
    .max(2 * 1024 * 1024)
    .default(DEFAULT_COMMAND_MAX_OUTPUT_BYTES),
  webFetchTimeoutMs: z.number().int().min(50).max(60_000).default(DEFAULT_WEB_FETCH_TIMEOUT_MS),
  webFetchMaxChars: z.number().int().min(128).max(50_000).default(DEFAULT_WEB_FETCH_MAX_CHARS),
  allowPrivateNetworks: z.boolean().default(true),
  webSearchEndpoint: z.string().url().default(DEFAULT_WEB_SEARCH_ENDPOINT),
  closeMcpOnClose: z.boolean().default(true),
});

export type WorkerToolboxConfig = z.infer<typeof WorkerToolboxConfigSchema>;
export type WorkerToolboxConfigInput = z.input<typeof WorkerToolboxConfigSchema>;

export interface WorkerToolboxOptions extends WorkerToolboxConfigInput {
  readonly commandEnv?: Readonly<Record<string, string | undefined>>;
  readonly webSearchHandler?: WebSearchHandler;
  readonly fetchImpl?: typeof fetch;
  readonly mcpManager?: McpClientManager;
  readonly onFileModified?: (relativePath: string) => void;
}

export interface ToolExecutionOptions {
  readonly abortSignal?: AbortSignal;
}

export interface ToolExecutionResult {
  readonly ok: boolean;
  readonly toolName: string;
  readonly output: string;
  readonly data?: unknown;
  readonly isError: boolean;
  readonly errorCode?: ToolErrorCode;
  readonly errorMessage?: string;
  readonly durationMs: number;
  readonly modifiedFiles?: readonly string[];
}

const BUILTIN_TOOL_DEFINITIONS: Readonly<Record<BuiltInToolName, LlmToolDefinition>> =
  Object.freeze({
    read_file: LlmToolDefinitionSchema.parse({
      name: 'read_file',
      description: 'Read UTF-8 text content from a file inside the task workspace.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace' },
          startLine: { type: 'integer', minimum: 1 },
          endLine: { type: 'integer', minimum: 1 },
          maxChars: { type: 'integer', minimum: 64, maximum: 100000 },
        },
      },
    }),
    write_file: LlmToolDefinitionSchema.parse({
      name: 'write_file',
      description: 'Write UTF-8 text to a file strictly inside the task writeScope.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Relative target file path inside writeScope' },
          content: { type: 'string', description: 'Full file content to write' },
          createDirs: { type: 'boolean', default: true },
        },
      },
    }),
    edit_file: LlmToolDefinitionSchema.parse({
      name: 'edit_file',
      description: 'Replace exact target text in an existing file inside the task writeScope.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'target', 'replacement'],
        properties: {
          path: { type: 'string', description: 'Relative target file path inside writeScope' },
          target: { type: 'string', minLength: 1, description: 'Exact text to replace' },
          replacement: { type: 'string', description: 'Replacement text' },
          replaceAll: { type: 'boolean', default: false },
        },
      },
    }),
    list_dir: LlmToolDefinitionSchema.parse({
      name: 'list_dir',
      description: 'List files and subdirectories inside the task workspace.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', default: '.' },
          recursive: { type: 'boolean', default: false },
          maxDepth: { type: 'integer', minimum: 1, maximum: 6, default: 2 },
          maxEntries: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
        },
      },
    }),
    run_command: LlmToolDefinitionSchema.parse({
      name: 'run_command',
      description:
        'Run a non-interactive command inside the workspace protected by process-tree watchdog.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
          command: { type: 'string', description: 'Executable or shell command string' },
          args: { type: 'array', items: { type: 'string' } },
          cwd: { type: 'string', description: 'Optional relative subdirectory' },
          shell: { type: 'boolean' },
          timeoutMs: { type: 'integer', minimum: 50, maximum: 1800000 },
          idleTimeoutMs: { type: 'integer', minimum: 50, maximum: 600000 },
        },
      },
    }),
    web_search: LlmToolDefinitionSchema.parse({
      name: 'web_search',
      description: 'Search the web and return structured title, URL, and snippet results.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 300 },
          maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        },
      },
    }),
    web_fetch: LlmToolDefinitionSchema.parse({
      name: 'web_fetch',
      description: 'Fetch an HTTP/HTTPS URL and extract clean text content.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'HTTP or HTTPS URL to fetch' },
          maxChars: { type: 'integer', minimum: 128, maximum: 50000 },
          timeoutMs: { type: 'integer', minimum: 50, maximum: 60000 },
          headers: { type: 'object', additionalProperties: { type: 'string' } },
        },
      },
    }),
  });

export function getBuiltInToolDefinition(name: BuiltInToolName): LlmToolDefinition {
  return BUILTIN_TOOL_DEFINITIONS[name];
}

export function getBuiltInToolDefinitions(
  allowedTools: readonly BuiltInToolName[] = BUILTIN_TOOL_NAMES,
): LlmToolDefinition[] {
  const seen = new Set<BuiltInToolName>();
  const definitions: LlmToolDefinition[] = [];
  for (const name of allowedTools) {
    if (!seen.has(name)) {
      seen.add(name);
      definitions.push(BUILTIN_TOOL_DEFINITIONS[name]);
    }
  }
  return definitions;
}

class ReadPathSecurityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ReadPathSecurityError';
  }
}

function isAbsolutePathString(rawPath: string): boolean {
  return (
    path.isAbsolute(rawPath) ||
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_REGEX.test(rawPath)
  );
}

function isContainedPath(baseDir: string, candidatePath: string, allowEqual: boolean): boolean {
  const rel = path.relative(baseDir, candidatePath);
  if (rel.length === 0) {
    return allowEqual;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertReadPathNoSymlinkEscape(resolvedWorkingDir: string, absoluteTargetPath: string): void {
  if (!existsSync(resolvedWorkingDir)) {
    return;
  }
  const realWorkingDir = realpathSync(resolvedWorkingDir);
  let cursor = absoluteTargetPath;

  while (true) {
    let stats: ReturnType<typeof lstatSync> | undefined;
    try {
      stats = lstatSync(cursor);
    } catch {
      // Segment does not exist yet; continue inspecting parent segments.
      stats = undefined;
    }

    if (stats !== undefined) {
      if (stats.isSymbolicLink() && !existsSync(cursor)) {
        const rawTarget = readlinkSync(cursor);
        const resolvedTarget = path.resolve(path.dirname(cursor), rawTarget);
        if (!isContainedPath(realWorkingDir, resolvedTarget, true)) {
          throw new ReadPathSecurityError(
            `Dangling symlink escapes working directory: "${absoluteTargetPath}"`,
          );
        }
      } else {
        const realCursor = realpathSync(cursor);
        if (!isContainedPath(realWorkingDir, realCursor, true)) {
          throw new ReadPathSecurityError(
            `Path resolves outside working directory via symlink: "${absoluteTargetPath}"`,
          );
        }
        return;
      }
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return;
    }
    cursor = parent;
  }
}

function resolveContainedReadPath(
  workingDir: string,
  rawTargetPath: string,
  options: { readonly allowRoot: boolean; readonly allowAbsolutePaths: boolean },
): { readonly absolutePath: string; readonly relativePath: string } {
  const resolvedWorkingDir = path.resolve(workingDir);
  const trimmed = rawTargetPath.trim();
  if (trimmed.length === 0) {
    if (options.allowRoot) {
      return { absolutePath: resolvedWorkingDir, relativePath: '.' };
    }
    throw new ReadPathSecurityError('Path must not be empty');
  }
  if (trimmed.includes('\0')) {
    throw new ReadPathSecurityError(`Path contains forbidden null byte: "${rawTargetPath}"`);
  }
  const slashNormalized = trimmed.replaceAll('\\', '/');
  for (const segment of slashNormalized.split('/')) {
    if (segment === '..') {
      throw new ReadPathSecurityError(`Path traversal ("..") is forbidden: "${rawTargetPath}"`);
    }
  }

  let absolutePath: string;
  let relativePath: string;

  if (isAbsolutePathString(trimmed)) {
    if (!options.allowAbsolutePaths) {
      throw new ReadPathSecurityError(`Absolute path is forbidden: "${rawTargetPath}"`);
    }
    absolutePath = path.resolve(trimmed);
    if (!isContainedPath(resolvedWorkingDir, absolutePath, options.allowRoot)) {
      throw new ReadPathSecurityError(
        `Path escapes working directory: "${rawTargetPath}"`,
      );
    }
    const rel = path.relative(resolvedWorkingDir, absolutePath).replaceAll('\\', '/');
    relativePath = rel.length === 0 ? '.' : rel;
  } else {
    const segments = slashNormalized
      .split('/')
      .filter((segment) => segment.length > 0 && segment !== '.');
    if (segments.length === 0) {
      if (!options.allowRoot) {
        throw new ReadPathSecurityError(
          `Path must reference a file inside workspace: "${rawTargetPath}"`,
        );
      }
      absolutePath = resolvedWorkingDir;
      relativePath = '.';
    } else {
      relativePath = segments.join('/');
      absolutePath = path.resolve(resolvedWorkingDir, ...segments);
      if (!isContainedPath(resolvedWorkingDir, absolutePath, options.allowRoot)) {
        throw new ReadPathSecurityError(
          `Path escapes working directory: "${rawTargetPath}"`,
        );
      }
    }
  }

  assertReadPathNoSymlinkEscape(resolvedWorkingDir, absolutePath);
  return { absolutePath, relativePath };
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#(\d+);/gu, (_, code: string) => {
      const numeric = Number.parseInt(code, 10);
      return Number.isFinite(numeric) ? String.fromCodePoint(numeric) : '';
    })
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const numeric = Number.parseInt(hex, 16);
      return Number.isFinite(numeric) ? String.fromCodePoint(numeric) : '';
    });
}

export function stripHtmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/giu, ' ');

  const withBreaks = withoutScripts
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/tr)\b[^>]*>/giu, '\n')
    .replace(/<[^>]+>/gu, ' ');

  return decodeHtmlEntities(withBreaks)
    .replace(/[ \t\f\v]+/gu, ' ')
    .replace(/\n\s*\n+/gu, '\n')
    .replace(/^ +| +$/gmu, '')
    .trim();
}

export function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const normalized = rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === '0.0.0.0' ||
    normalized === '::1' ||
    normalized === '::'
  ) {
    return true;
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    const octets = normalized.split('.').map((part) => Number.parseInt(part, 10));
    const a = octets[0] ?? -1;
    const b = octets[1] ?? -1;
    if (a === 10 || a === 127 || a === 0) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return true;
    }
    return false;
  }

  if (ipVersion === 6) {
    if (
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:192.168.')
    ) {
      return true;
    }
  }

  return false;
}

function normalizeDuckDuckGoHref(rawHref: string): string | undefined {
  const decodedHref = decodeHtmlEntities(rawHref).trim();
  if (decodedHref.length === 0) {
    return undefined;
  }
  const candidate = decodedHref.startsWith('//') ? `https:${decodedHref}` : decodedHref;
  try {
    const parsed = new URL(candidate, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg !== null && uddg.length > 0) {
      const target = new URL(uddg);
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        return target.toString();
      }
      return undefined;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return undefined;
  } catch {
    // Malformed href in third-party HTML is skipped safely.
    return undefined;
  }
}

export function parseDuckDuckGoHtmlResults(
  html: string,
  maxResults: number,
): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const linkRegex = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/giu;
  const snippetRegex =
    /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/giu;

  const matches: Array<{
    readonly href: string;
    readonly title: string;
    readonly endIndex: number;
  }> = [];

  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkRegex.exec(html)) !== null) {
    const href = linkMatch[1];
    const rawTitle = linkMatch[2];
    if (href !== undefined && rawTitle !== undefined) {
      matches.push({
        href,
        title: stripHtmlToText(rawTitle),
        endIndex: linkRegex.lastIndex,
      });
    }
  }

  for (let i = 0; i < matches.length && results.length < maxResults; i += 1) {
    const current = matches[i];
    if (current === undefined) {
      continue;
    }
    const resolvedUrl = normalizeDuckDuckGoHref(current.href);
    if (resolvedUrl === undefined || current.title.length === 0) {
      continue;
    }
    const nextStart = matches[i + 1]?.endIndex ?? html.length;
    const windowHtml = html.slice(current.endIndex, nextStart);
    snippetRegex.lastIndex = 0;
    const snippetMatch = snippetRegex.exec(windowHtml);
    const snippet = snippetMatch?.[1] !== undefined ? stripHtmlToText(snippetMatch[1]) : '';

    const validated = WebSearchResultItemSchema.safeParse({
      title: current.title.slice(0, 300),
      url: resolvedUrl,
      snippet: snippet.slice(0, 1_000),
    });
    if (validated.success) {
      results.push(validated.data);
    }
  }

  return results;
}

function classifyWriteScopeError(error: WriteScopeSecurityError): ToolErrorCode {
  if (error.code === 'OUTSIDE_WRITE_SCOPE' || error.code === 'INVALID_SCOPE') {
    return 'WRITE_SCOPE_VIOLATION';
  }
  return 'PATH_SECURITY_ERROR';
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) {
      return count;
    }
    count += 1;
    offset = idx + needle.length;
  }
}

const STREAMING_EXACT_LINE_COUNT_MAX_BYTES = 512 * 1024;
const WORKSPACE_AUDIT_IGNORED_DIRS = new Set(['.git', '.agentboss', 'node_modules']);

function snapshotWorkspaceForCommandAudit(workingDir: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  const walk = (currentAbs: string, relPrefix: string): void => {
    let entries;
    try {
      entries = readdirSync(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && WORKSPACE_AUDIT_IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const nextRel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      const nextAbs = path.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        try {
          const st = statSync(nextAbs);
          snapshot.set(nextRel, `${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // File vanished between readdir and stat; skip transient entry.
        }
      }
    }
  };
  walk(workingDir, '');
  return snapshot;
}

function diffWorkspaceForCommandAudit(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  writeScope: readonly string[],
): {
  readonly inScopeModified: string[];
  readonly outOfScopeModified: string[];
  readonly outOfScopeCreated: string[];
} {
  const inScopeModified: string[] = [];
  const outOfScopeModified: string[] = [];
  const outOfScopeCreated: string[] = [];

  for (const [relPath, stamp] of after.entries()) {
    const prevStamp = before.get(relPath);
    if (prevStamp === stamp) {
      continue;
    }
    if (writeScope.length > 0 && isPathInWriteScope(relPath, writeScope)) {
      inScopeModified.push(relPath);
    } else {
      outOfScopeModified.push(relPath);
      if (prevStamp === undefined) {
        outOfScopeCreated.push(relPath);
      }
    }
  }

  for (const relPath of before.keys()) {
    if (!after.has(relPath)) {
      if (writeScope.length > 0 && isPathInWriteScope(relPath, writeScope)) {
        inScopeModified.push(relPath);
      } else {
        outOfScopeModified.push(relPath);
      }
    }
  }

  return {
    inScopeModified: inScopeModified.sort(),
    outOfScopeModified: outOfScopeModified.sort(),
    outOfScopeCreated: outOfScopeCreated.sort(),
  };
}

function shouldAuditCommandWriteScope(writeScope: readonly string[] | undefined): boolean {
  if (writeScope === undefined) {
    return false;
  }
  return !writeScope.some((pattern) => {
    const trimmed = pattern.trim();
    return trimmed === '**' || trimmed === '**/*' || trimmed === '.' || trimmed === './';
  });
}

async function readFileRangeStreaming(
  absolutePath: string,
  totalBytes: number,
  options: {
    readonly startLine: number;
    readonly endLine?: number;
    readonly maxChars: number;
  },
): Promise<{
  readonly content: string;
  readonly actualEndLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly partialScan: boolean;
}> {
  if (totalBytes === 0) {
    return {
      content: '',
      actualEndLine: options.startLine,
      totalLines: 1,
      truncated: false,
      partialScan: false,
    };
  }

  const stopEarlyAllowed = totalBytes > STREAMING_EXACT_LINE_COUNT_MAX_BYTES;
  const collected: string[] = [];
  let collectedChars = 0;
  let lineNumber = 0;
  let lastCollectedLine = options.startLine;
  let truncated = false;
  let stoppedEarly = false;

  const stream = createReadStream(absolutePath, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024,
  });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      lineNumber += 1;
      if (lineNumber < options.startLine) {
        continue;
      }
      if (options.endLine !== undefined && lineNumber > options.endLine) {
        if (stopEarlyAllowed) {
          stoppedEarly = true;
          break;
        }
        continue;
      }

      if (!truncated) {
        const separatorLen = collected.length > 0 ? 1 : 0;
        const remaining = options.maxChars - collectedChars - separatorLen;
        if (remaining <= 0) {
          truncated = true;
          if (stopEarlyAllowed) {
            stoppedEarly = true;
            break;
          }
          continue;
        }
        if (line.length > remaining) {
          collected.push(line.slice(0, remaining));
          collectedChars = options.maxChars;
          lastCollectedLine = lineNumber;
          truncated = true;
          if (stopEarlyAllowed) {
            stoppedEarly = true;
            break;
          }
        } else {
          collected.push(line);
          collectedChars += separatorLen + line.length;
          lastCollectedLine = lineNumber;
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const totalLines = Math.max(1, lineNumber);
  const actualEndLine =
    options.endLine !== undefined
      ? Math.max(options.startLine, Math.min(options.endLine, totalLines))
      : Math.max(options.startLine, lastCollectedLine);

  return {
    content: collected.join('\n'),
    actualEndLine,
    totalLines,
    truncated,
    partialScan: stoppedEarly,
  };
}

export class WorkerToolbox {
  private readonly config: WorkerToolboxConfig;
  private readonly allowedSet: ReadonlySet<BuiltInToolName>;
  private readonly commandEnv: Readonly<Record<string, string | undefined>> | undefined;
  private readonly webSearchHandler: WebSearchHandler | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly mcpManager: McpClientManager | undefined;
  private readonly onFileModified: ((relativePath: string) => void) | undefined;
  private readonly modifiedFileSet = new Set<string>();

  public constructor(options: WorkerToolboxOptions) {
    this.config = WorkerToolboxConfigSchema.parse({
      workingDir: options.workingDir,
      allowedTools: options.allowedTools,
      writeScope: options.writeScope,
      allowAbsolutePaths: options.allowAbsolutePaths,
      commandTimeoutMs: options.commandTimeoutMs,
      commandIdleTimeoutMs: options.commandIdleTimeoutMs,
      commandMaxOutputBytes: options.commandMaxOutputBytes,
      webFetchTimeoutMs: options.webFetchTimeoutMs,
      webFetchMaxChars: options.webFetchMaxChars,
      allowPrivateNetworks: options.allowPrivateNetworks,
      webSearchEndpoint: options.webSearchEndpoint,
      closeMcpOnClose: options.closeMcpOnClose,
    });
    this.allowedSet = new Set(this.config.allowedTools);
    this.commandEnv = options.commandEnv;
    this.webSearchHandler = options.webSearchHandler;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.mcpManager = options.mcpManager;
    this.onFileModified = options.onFileModified;
  }

  public get workingDir(): string {
    return path.resolve(this.config.workingDir);
  }

  public get allowedTools(): readonly BuiltInToolName[] {
    return Array.from(this.allowedSet);
  }

  public get modifiedFiles(): readonly string[] {
    return Array.from(this.modifiedFileSet);
  }

  public getToolDefinitions(): LlmToolDefinition[] {
    const builtIn = getBuiltInToolDefinitions(this.allowedTools);
    const mcpTools = this.mcpManager?.getToolDefinitions() ?? [];
    return [...builtIn, ...mcpTools];
  }

  public isToolAllowed(toolName: string): boolean {
    const parsedBuiltIn = BuiltInToolNameSchema.safeParse(toolName);
    if (parsedBuiltIn.success) {
      return this.allowedSet.has(parsedBuiltIn.data);
    }
    return this.mcpManager?.hasTool(toolName) === true;
  }

  public async execute(
    toolName: string,
    rawArgs: unknown,
    callOptions?: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const startedAt = Date.now();

    const parsedBuiltIn = BuiltInToolNameSchema.safeParse(toolName);
    if (parsedBuiltIn.success) {
      if (!this.allowedSet.has(parsedBuiltIn.data)) {
        return this.fail(
          toolName,
          startedAt,
          'TOOL_NOT_ALLOWED',
          `Tool "${toolName}" is not permitted by this task's allowedTools whitelist`,
        );
      }

      switch (parsedBuiltIn.data) {
        case 'read_file':
          return this.executeReadFile(rawArgs, startedAt);
        case 'write_file':
          return this.executeWriteFile(rawArgs, startedAt);
        case 'edit_file':
          return this.executeEditFile(rawArgs, startedAt);
        case 'list_dir':
          return this.executeListDir(rawArgs, startedAt);
        case 'run_command':
          return this.executeRunCommand(rawArgs, startedAt, callOptions);
        case 'web_search':
          return this.executeWebSearch(rawArgs, startedAt, callOptions);
        case 'web_fetch':
          return this.executeWebFetch(rawArgs, startedAt, callOptions);
      }
    }

    if (this.mcpManager?.hasTool(toolName) === true) {
      return this.executeMcpTool(toolName, rawArgs, startedAt, callOptions);
    }

    return this.fail(
      toolName,
      startedAt,
      'TOOL_NOT_ALLOWED',
      `Tool "${toolName}" is unknown or not permitted`,
    );
  }

  public async close(): Promise<void> {
    if (this.mcpManager !== undefined && this.config.closeMcpOnClose) {
      await this.mcpManager.closeAll();
    }
  }

  private async executeReadFile(rawArgs: unknown, startedAt: number): Promise<ToolExecutionResult> {
    const parsed = ReadFileArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return this.fail('read_file', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;
    if (args.startLine !== undefined && args.endLine !== undefined && args.endLine < args.startLine) {
      return this.fail(
        'read_file',
        startedAt,
        'INVALID_TOOL_ARGS',
        'endLine must be greater than or equal to startLine',
      );
    }

    let resolved: { readonly absolutePath: string; readonly relativePath: string };
    try {
      resolved = resolveContainedReadPath(this.workingDir, args.path, {
        allowRoot: false,
        allowAbsolutePaths: this.config.allowAbsolutePaths,
      });
    } catch (error: unknown) {
      return this.fail(
        'read_file',
        startedAt,
        'PATH_SECURITY_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }

    if (!existsSync(resolved.absolutePath)) {
      return this.fail(
        'read_file',
        startedAt,
        'FILE_NOT_FOUND',
        `File does not exist: "${resolved.relativePath}"`,
      );
    }

    try {
      const stats = statSync(resolved.absolutePath);
      if (!stats.isFile()) {
        return this.fail(
          'read_file',
          startedAt,
          'EXECUTION_ERROR',
          `Path is not a regular file: "${resolved.relativePath}"`,
        );
      }

      const startLine = args.startLine ?? 1;
      const streamed = await readFileRangeStreaming(resolved.absolutePath, stats.size, {
        startLine,
        ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
        maxChars: args.maxChars,
      });

      const data = {
        path: resolved.relativePath,
        content: streamed.content,
        startLine,
        endLine: streamed.actualEndLine,
        totalLines: streamed.totalLines,
        totalBytes: stats.size,
        truncated: streamed.truncated,
        ...(streamed.partialScan ? { partialScan: true } : {}),
      };
      return this.succeed('read_file', startedAt, data);
    } catch (error: unknown) {
      return this.fail(
        'read_file',
        startedAt,
        'EXECUTION_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private assertWriteTargetAllowed(
    toolName: 'write_file' | 'edit_file',
    targetPath: string,
    startedAt: number,
  ):
    | { readonly ok: true; readonly absolutePath: string; readonly relativePath: string }
    | { readonly ok: false; readonly result: ToolExecutionResult } {
    const scope = this.config.writeScope;
    if (scope === undefined || scope.length === 0) {
      return {
        ok: false,
        result: this.fail(
          toolName,
          startedAt,
          'WRITE_SCOPE_VIOLATION',
          'Task is running in read-only mode (empty writeScope); file writes are forbidden',
        ),
      };
    }

    try {
      const resolved = assertPathWithinWriteScope({
        workingDir: this.workingDir,
        targetPath,
        writeScope: scope,
        allowAbsoluteWithinWorkspace: this.config.allowAbsolutePaths,
        checkSymlinks: true,
      });
      return {
        ok: true,
        absolutePath: resolved.absolutePath,
        relativePath: resolved.relativePath,
      };
    } catch (error: unknown) {
      if (error instanceof WriteScopeSecurityError) {
        return {
          ok: false,
          result: this.fail(toolName, startedAt, classifyWriteScopeError(error), error.message),
        };
      }
      return {
        ok: false,
        result: this.fail(
          toolName,
          startedAt,
          'PATH_SECURITY_ERROR',
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  }

  private recordModifiedFile(relativePath: string): void {
    this.modifiedFileSet.add(relativePath);
    if (this.onFileModified !== undefined) {
      this.onFileModified(relativePath);
    }
  }

  private executeWriteFile(rawArgs: unknown, startedAt: number): ToolExecutionResult {
    const parsed = WriteFileArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return this.fail('write_file', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;
    const guard = this.assertWriteTargetAllowed('write_file', args.path, startedAt);
    if (!guard.ok) {
      return guard.result;
    }

    try {
      if (args.createDirs) {
        mkdirSync(path.dirname(guard.absolutePath), { recursive: true });
      }
      const buffer = Buffer.from(args.content, 'utf8');
      writeFileSync(guard.absolutePath, buffer);
      const sha256 = computeBufferSha256(buffer);
      this.recordModifiedFile(guard.relativePath);

      const data = {
        path: guard.relativePath,
        bytes: buffer.byteLength,
        sha256,
      };
      return this.succeed('write_file', startedAt, data, [guard.relativePath]);
    } catch (error: unknown) {
      return this.fail(
        'write_file',
        startedAt,
        'EXECUTION_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private executeEditFile(rawArgs: unknown, startedAt: number): ToolExecutionResult {
    const parsed = EditFileArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return this.fail('edit_file', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;
    const guard = this.assertWriteTargetAllowed('edit_file', args.path, startedAt);
    if (!guard.ok) {
      return guard.result;
    }

    if (!existsSync(guard.absolutePath)) {
      return this.fail(
        'edit_file',
        startedAt,
        'FILE_NOT_FOUND',
        `Cannot edit missing file: "${guard.relativePath}"`,
      );
    }

    try {
      const original = readFileSync(guard.absolutePath, 'utf8');
      const occurrences = countOccurrences(original, args.target);
      if (occurrences === 0) {
        return this.fail(
          'edit_file',
          startedAt,
          'EDIT_TARGET_NOT_FOUND',
          `Target text was not found in "${guard.relativePath}"`,
        );
      }
      if (occurrences > 1 && !args.replaceAll) {
        return this.fail(
          'edit_file',
          startedAt,
          'EDIT_TARGET_AMBIGUOUS',
          `Target text appeared ${occurrences} times in "${guard.relativePath}"; provide more surrounding context or set replaceAll=true`,
        );
      }

      const updated = args.replaceAll
        ? original.split(args.target).join(args.replacement)
        : original.replace(args.target, () => args.replacement);

      const buffer = Buffer.from(updated, 'utf8');
      writeFileSync(guard.absolutePath, buffer);
      const sha256 = computeBufferSha256(buffer);
      this.recordModifiedFile(guard.relativePath);

      const data = {
        path: guard.relativePath,
        replacements: args.replaceAll ? occurrences : 1,
        bytes: buffer.byteLength,
        sha256,
      };
      return this.succeed('edit_file', startedAt, data, [guard.relativePath]);
    } catch (error: unknown) {
      return this.fail(
        'edit_file',
        startedAt,
        'EXECUTION_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private executeListDir(rawArgs: unknown, startedAt: number): ToolExecutionResult {
    const parsed = ListDirArgsSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return this.fail('list_dir', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;

    let resolved: { readonly absolutePath: string; readonly relativePath: string };
    try {
      resolved = resolveContainedReadPath(this.workingDir, args.path, {
        allowRoot: true,
        allowAbsolutePaths: this.config.allowAbsolutePaths,
      });
    } catch (error: unknown) {
      return this.fail(
        'list_dir',
        startedAt,
        'PATH_SECURITY_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }

    if (!existsSync(resolved.absolutePath)) {
      return this.fail(
        'list_dir',
        startedAt,
        'FILE_NOT_FOUND',
        `Directory does not exist: "${resolved.relativePath}"`,
      );
    }

    try {
      const rootStats = statSync(resolved.absolutePath);
      if (!rootStats.isDirectory()) {
        return this.fail(
          'list_dir',
          startedAt,
          'EXECUTION_ERROR',
          `Path is not a directory: "${resolved.relativePath}"`,
        );
      }

      interface ListedEntry {
        readonly name: string;
        readonly path: string;
        readonly kind: 'file' | 'dir' | 'symlink';
        readonly bytes?: number;
      }

      const entries: ListedEntry[] = [];
      let truncated = false;

      const walk = (dirAbs: string, dirRel: string, depth: number): void => {
        if (truncated) {
          return;
        }
        const dirents = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const dirent of dirents) {
          if (entries.length >= args.maxEntries) {
            truncated = true;
            return;
          }
          const childRel = dirRel === '.' ? dirent.name : `${dirRel}/${dirent.name}`;
          const childAbs = path.join(dirAbs, dirent.name);
          const kind: 'file' | 'dir' | 'symlink' = dirent.isSymbolicLink()
            ? 'symlink'
            : dirent.isDirectory()
              ? 'dir'
              : 'file';

          if (kind === 'file') {
            let bytes: number | undefined;
            try {
              bytes = statSync(childAbs).size;
            } catch {
              // File may have been removed concurrently; omit size.
            }
            entries.push(
              bytes !== undefined
                ? { name: dirent.name, path: childRel, kind, bytes }
                : { name: dirent.name, path: childRel, kind },
            );
          } else {
            entries.push({ name: dirent.name, path: childRel, kind });
          }

          if (
            args.recursive &&
            kind === 'dir' &&
            depth < args.maxDepth &&
            !RECURSIVE_SKIP_DIRS.has(dirent.name)
          ) {
            walk(childAbs, childRel, depth + 1);
          }
        }
      };

      walk(resolved.absolutePath, resolved.relativePath, 1);

      return this.succeed('list_dir', startedAt, {
        path: resolved.relativePath,
        entries,
        truncated,
      });
    } catch (error: unknown) {
      return this.fail(
        'list_dir',
        startedAt,
        'EXECUTION_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async executeRunCommand(
    rawArgs: unknown,
    startedAt: number,
    callOptions?: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const parsed = RunCommandArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return this.fail('run_command', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;

    let cwdAbs = this.workingDir;
    if (args.cwd !== undefined) {
      try {
        const resolvedCwd = resolveContainedReadPath(this.workingDir, args.cwd, {
          allowRoot: true,
          allowAbsolutePaths: this.config.allowAbsolutePaths,
        });
        cwdAbs = resolvedCwd.absolutePath;
      } catch (error: unknown) {
        return this.fail(
          'run_command',
          startedAt,
          'PATH_SECURITY_ERROR',
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!existsSync(cwdAbs) || !statSync(cwdAbs).isDirectory()) {
        return this.fail(
          'run_command',
          startedAt,
          'FILE_NOT_FOUND',
          `Command cwd directory does not exist: "${args.cwd}"`,
        );
      }
    }

    const effectiveTimeoutMs = Math.min(
      args.timeoutMs ?? this.config.commandTimeoutMs,
      this.config.commandTimeoutMs,
    );
    const effectiveIdleTimeoutMs = Math.min(
      args.idleTimeoutMs ?? this.config.commandIdleTimeoutMs,
      this.config.commandIdleTimeoutMs,
    );
    const hasExplicitArgs = args.args !== undefined && args.args.length > 0;
    const useShell = args.shell ?? !hasExplicitArgs;

    const auditWriteScope = shouldAuditCommandWriteScope(this.config.writeScope);
    const preSnapshot = auditWriteScope
      ? snapshotWorkspaceForCommandAudit(this.workingDir)
      : undefined;

    const guarded = await runGuardedProcess({
      command: args.command,
      args: args.args ?? [],
      cwd: cwdAbs,
      env: this.commandEnv,
      shell: useShell,
      timeoutMs: effectiveTimeoutMs,
      idleTimeoutMs: effectiveIdleTimeoutMs,
      maxOutputBytes: this.config.commandMaxOutputBytes,
      detectInteractivePrompts: true,
      abortSignal: callOptions?.abortSignal,
    });

    let commandModifiedInScope: string[] = [];
    let outOfScopeViolations: string[] = [];
    if (auditWriteScope && preSnapshot !== undefined && this.config.writeScope !== undefined) {
      const postSnapshot = snapshotWorkspaceForCommandAudit(this.workingDir);
      const diff = diffWorkspaceForCommandAudit(preSnapshot, postSnapshot, this.config.writeScope);
      commandModifiedInScope = diff.inScopeModified;
      outOfScopeViolations = diff.outOfScopeModified;

      for (const relPath of diff.inScopeModified) {
        this.modifiedFileSet.add(relPath);
        this.onFileModified?.(relPath);
      }
      for (const rogueFile of diff.outOfScopeCreated) {
        try {
          rmSync(path.resolve(this.workingDir, rogueFile), { force: true });
        } catch {
          // Best-effort cleanup of rogue out-of-scope file created by run_command.
        }
      }
    }

    const data = {
      ok: guarded.ok && outOfScopeViolations.length === 0,
      exitCode: guarded.exitCode,
      signal: guarded.signal,
      terminationReason: guarded.terminationReason,
      killed: guarded.killed,
      timedOut: guarded.timedOut,
      idleTimedOut: guarded.idleTimedOut,
      interactivePromptDetected: guarded.interactivePromptDetected,
      matchedPromptText: guarded.matchedPromptText,
      aborted: guarded.aborted,
      stdout: guarded.stdout,
      stderr: guarded.stderr,
      stdoutTruncated: guarded.stdoutTruncated,
      stderrTruncated: guarded.stderrTruncated,
      durationMs: guarded.durationMs,
      ...(outOfScopeViolations.length > 0 ? { outOfScopeViolations } : {}),
    };

    if (outOfScopeViolations.length > 0 && !guarded.killed && !guarded.aborted) {
      return {
        ok: false,
        toolName: 'run_command',
        output: JSON.stringify(data),
        data,
        isError: true,
        errorCode: 'WRITE_SCOPE_VIOLATION',
        errorMessage: `run_command modified file(s) outside declared writeScope: ${outOfScopeViolations.slice(0, 5).join(', ')}`,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    if (guarded.ok) {
      // Compact LLM-facing output (omits 10+ redundant false watchdog status booleans),
      // while preserving full structured `data` for programmatic callers.
      const compactSuccess: Record<string, unknown> = {
        exitCode: guarded.exitCode ?? 0,
        durationMs: guarded.durationMs,
        ...(guarded.stdout.length > 0 ? { stdout: guarded.stdout } : {}),
        ...(guarded.stderr.length > 0 ? { stderr: guarded.stderr } : {}),
        ...(guarded.stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(guarded.stderrTruncated ? { stderrTruncated: true } : {}),
      };
      return {
        ok: true,
        toolName: 'run_command',
        output: JSON.stringify(compactSuccess),
        data,
        isError: false,
        ...(commandModifiedInScope.length > 0 ? { modifiedFiles: commandModifiedInScope } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    const errorCode: ToolErrorCode = guarded.killed
      ? 'WATCHDOG_TERMINATED'
      : guarded.aborted
        ? 'ABORTED'
        : 'COMMAND_FAILED';

    const reasonParts: string[] = [`termination=${guarded.terminationReason}`];
    if (guarded.exitCode !== null) {
      reasonParts.push(`exitCode=${guarded.exitCode}`);
    }
    if (guarded.matchedPromptText !== undefined) {
      reasonParts.push(`prompt="${guarded.matchedPromptText}"`);
    }
    if (guarded.spawnError !== undefined) {
      reasonParts.push(`spawnError="${guarded.spawnError}"`);
    }

    return {
      ok: false,
      toolName: 'run_command',
      output: JSON.stringify(data),
      data,
      isError: true,
      errorCode,
      errorMessage: `Command failed (${reasonParts.join(', ')})`,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  private validateHttpUrl(rawUrl: string): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly message: string } {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, message: `Invalid URL: "${rawUrl}"` };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        message: `Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed`,
      };
    }
    if (!this.config.allowPrivateNetworks && isPrivateOrLoopbackHost(parsed.hostname)) {
      return {
        ok: false,
        message: `Access to private or loopback host "${parsed.hostname}" is forbidden`,
      };
    }
    return { ok: true, url: parsed };
  }

  private async fetchWithTimeout(
    url: URL,
    options: {
      readonly timeoutMs: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly abortSignal?: AbortSignal;
    },
  ): Promise<Response> {
    if (options.abortSignal?.aborted === true) {
      throw new DOMException('Request aborted', 'AbortError');
    }

    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);

    const onParentAbort = (): void => {
      controller.abort();
    };
    if (options.abortSignal !== undefined) {
      options.abortSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      return await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          'user-agent': 'agentboss/0.1.0',
          ...options.headers,
        },
        signal: controller.signal,
      });
    } catch (error: unknown) {
      if (timedOut) {
        const timeoutErr = new Error(`HTTP request timed out after ${options.timeoutMs}ms`);
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (options.abortSignal !== undefined) {
        options.abortSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  private async executeWebFetch(
    rawArgs: unknown,
    startedAt: number,
    callOptions?: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const parsed = WebFetchArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return this.fail('web_fetch', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;
    const urlCheck = this.validateHttpUrl(args.url);
    if (!urlCheck.ok) {
      return this.fail('web_fetch', startedAt, 'URL_NOT_ALLOWED', urlCheck.message);
    }

    const timeoutMs = Math.min(
      args.timeoutMs ?? this.config.webFetchTimeoutMs,
      this.config.webFetchTimeoutMs,
    );
    const maxChars = Math.min(
      args.maxChars ?? this.config.webFetchMaxChars,
      this.config.webFetchMaxChars,
    );

    try {
      const response = await this.fetchWithTimeout(urlCheck.url, {
        timeoutMs,
        headers: args.headers,
        abortSignal: callOptions?.abortSignal,
      });
      const contentType = response.headers.get('content-type') ?? '';
      const rawBody = await response.text();
      const extracted = contentType.toLowerCase().includes('text/html')
        ? stripHtmlToText(rawBody)
        : rawBody;

      const truncated = extracted.length > maxChars;
      const content = truncated ? extracted.slice(0, maxChars) : extracted;
      const data = {
        url: response.url || urlCheck.url.toString(),
        status: response.status,
        ok: response.ok,
        contentType,
        content,
        truncated,
      };

      if (!response.ok) {
        return {
          ok: false,
          toolName: 'web_fetch',
          output: JSON.stringify(data),
          data,
          isError: true,
          errorCode: 'NETWORK_ERROR',
          errorMessage: `HTTP ${response.status} fetching ${urlCheck.url.toString()}`,
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }

      return this.succeed('web_fetch', startedAt, data);
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        return this.fail('web_fetch', startedAt, 'TIMEOUT', error.message);
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return this.fail('web_fetch', startedAt, 'ABORTED', 'web_fetch aborted');
      }
      return this.fail(
        'web_fetch',
        startedAt,
        'NETWORK_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async executeWebSearch(
    rawArgs: unknown,
    startedAt: number,
    callOptions?: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const parsed = WebSearchArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return this.fail('web_search', startedAt, 'INVALID_TOOL_ARGS', parsed.error.message);
    }
    const args = parsed.data;

    try {
      if (this.webSearchHandler !== undefined) {
        const rawItems = await this.webSearchHandler({
          query: args.query,
          maxResults: args.maxResults,
          abortSignal: callOptions?.abortSignal,
        });
        const validated = z
          .array(WebSearchResultItemSchema)
          .parse(rawItems)
          .slice(0, args.maxResults);
        return this.succeed('web_search', startedAt, {
          query: args.query,
          results: validated,
          source: 'custom-handler',
        });
      }

      const searchUrl = new URL(this.config.webSearchEndpoint);
      searchUrl.searchParams.set('q', args.query);

      const urlCheck = this.validateHttpUrl(searchUrl.toString());
      if (!urlCheck.ok) {
        return this.fail('web_search', startedAt, 'URL_NOT_ALLOWED', urlCheck.message);
      }

      const response = await this.fetchWithTimeout(urlCheck.url, {
        timeoutMs: this.config.webFetchTimeoutMs,
        abortSignal: callOptions?.abortSignal,
      });

      if (!response.ok) {
        return this.fail(
          'web_search',
          startedAt,
          'NETWORK_ERROR',
          `Search endpoint returned HTTP ${response.status}`,
        );
      }

      const contentType = response.headers.get('content-type') ?? '';
      const rawBody = await response.text();
      let items: WebSearchResultItem[];

      if (contentType.toLowerCase().includes('application/json')) {
        const parsedJson = JsonSearchEndpointResponseSchema.parse(JSON.parse(rawBody) as unknown);
        items = parsedJson.results.slice(0, args.maxResults).map((entry) =>
          WebSearchResultItemSchema.parse({
            title: entry.title,
            url: entry.url,
            snippet: entry.snippet ?? entry.description ?? '',
          }),
        );
      } else {
        items = parseDuckDuckGoHtmlResults(rawBody, args.maxResults);
      }

      return this.succeed('web_search', startedAt, {
        query: args.query,
        results: items,
        source: searchUrl.origin,
      });
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        return this.fail('web_search', startedAt, 'TIMEOUT', error.message);
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return this.fail('web_search', startedAt, 'ABORTED', 'web_search aborted');
      }
      return this.fail(
        'web_search',
        startedAt,
        'NETWORK_ERROR',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async executeMcpTool(
    qualifiedName: string,
    rawArgs: unknown,
    startedAt: number,
    callOptions?: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    if (this.mcpManager === undefined) {
      return this.fail(
        qualifiedName,
        startedAt,
        'TOOL_NOT_ALLOWED',
        `MCP manager is not attached for tool "${qualifiedName}"`,
      );
    }

    const parsedArgs = JsonObjectSchema.safeParse(rawArgs ?? {});
    if (!parsedArgs.success) {
      return this.fail(
        qualifiedName,
        startedAt,
        'INVALID_TOOL_ARGS',
        `MCP tool arguments must be a JSON object: ${parsedArgs.error.message}`,
      );
    }

    try {
      const mcpResult = await this.mcpManager.callTool(
        qualifiedName,
        parsedArgs.data as JsonObject,
        { abortSignal: callOptions?.abortSignal },
      );
      const textOutput = formatMcpToolCallResultText(mcpResult);
      if (mcpResult.isError === true) {
        return {
          ok: false,
          toolName: qualifiedName,
          output: textOutput || JSON.stringify(mcpResult),
          data: mcpResult,
          isError: true,
          errorCode: 'MCP_ERROR',
          errorMessage: textOutput || `MCP tool "${qualifiedName}" reported an error`,
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }
      return {
        ok: true,
        toolName: qualifiedName,
        output: textOutput,
        data: mcpResult,
        isError: false,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (error: unknown) {
      const code: ToolErrorCode =
        error instanceof McpClientError && error.code === 'TIMEOUT'
          ? 'TIMEOUT'
          : error instanceof McpClientError && error.code === 'ABORTED'
            ? 'ABORTED'
            : 'MCP_ERROR';
      return this.fail(
        qualifiedName,
        startedAt,
        code,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private succeed(
    toolName: string,
    startedAt: number,
    data: unknown,
    modifiedFiles?: readonly string[],
  ): ToolExecutionResult {
    return {
      ok: true,
      toolName,
      output: JSON.stringify(data),
      data,
      isError: false,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(modifiedFiles !== undefined ? { modifiedFiles } : {}),
    };
  }

  private fail(
    toolName: string,
    startedAt: number,
    errorCode: ToolErrorCode,
    errorMessage: string,
  ): ToolExecutionResult {
    return {
      ok: false,
      toolName,
      output: JSON.stringify({ errorCode, errorMessage }),
      isError: true,
      errorCode,
      errorMessage,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}
