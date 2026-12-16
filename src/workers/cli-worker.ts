import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { estimateTextTokens } from '../blackboard/slicer.js';
import { isPathInWriteScope } from '../concurrency/write-scope-lock.js';
import {
  CliPresetSchema,
  resolveEnvTemplate,
  type CliPreset,
  type CliPresetInput,
} from '../config/config.js';
import {
  calculateTokenCostUsd,
  usdToNanoUsd,
  type BudgetLedger,
} from '../ledger/budget-ledger.js';
import { extractJsonFromText } from '../llm/client.js';
import {
  ReceiptSchema,
  TaskPacketSchema,
  type Receipt,
  type ReceiptStatus,
  type TaskPacket,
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
  DEFAULT_MAX_CAPTURED_OUTPUT_BYTES,
  runGuardedProcess,
  type GuardedProcessResult,
} from './watchdog.js';

export const DEFAULT_CLI_WORKER_ID = 'cli-worker';
export const DEFAULT_CLI_PRESET_NAME = 'claude';

const MAX_WORKSPACE_SCAN_FILES = 2_000;
const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  '.agentboss',
  'node_modules',
  '.test-dist',
]);
const TEMPLATE_TOKEN_REGEX =
  /\{\{(prompt|promptFile|packetJson|taskId|runId|attempt|workingDir|projectRoot|skillPack)\}\}/gu;

export const BUILT_IN_CLI_PRESETS: Readonly<
  Record<'claude' | 'codex' | 'opencode' | 'agy', CliPreset>
> = Object.freeze({
  claude: Object.freeze(
    CliPresetSchema.parse({
      command: 'claude',
      args: ['--print', '--output-format', 'json', '--permission-mode', 'bypassPermissions'],
      promptArgMode: 'arg',
    }),
  ),
  codex: Object.freeze(
    CliPresetSchema.parse({
      command: 'codex',
      args: ['exec', '--full-auto'],
      promptArgMode: 'arg',
    }),
  ),
  opencode: Object.freeze(
    CliPresetSchema.parse({
      command: 'opencode',
      args: ['run'],
      promptArgMode: 'arg',
    }),
  ),
  agy: Object.freeze(
    CliPresetSchema.parse({
      command: 'agy',
      args: [
        '--output-format',
        'json',
        '--mode',
        'auto',
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
      ],
      promptArgMode: 'flag',
      promptFlag: '--print',
    }),
  ),
});

export const CLI_WORKER_ERROR_CODES = ['UNKNOWN_PRESET', 'INVALID_PRESET'] as const;
export const CliWorkerErrorCodeSchema = z.enum(CLI_WORKER_ERROR_CODES);
export type CliWorkerErrorCode = z.infer<typeof CliWorkerErrorCodeSchema>;

export class CliWorkerError extends Error {
  public readonly code: CliWorkerErrorCode;
  public readonly presetName?: string;

  public constructor(
    message: string,
    options: {
      readonly code: CliWorkerErrorCode;
      readonly presetName?: string;
      readonly cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CliWorkerError';
    this.code = options.code;
    if (options.presetName !== undefined) {
      this.presetName = options.presetName;
    }
  }
}

const CliWorkerConfigSchema = z.strictObject({
  workerId: z.string().trim().min(1).max(64).default(DEFAULT_CLI_WORKER_ID),
  defaultPreset: z.string().trim().min(1).max(64).default(DEFAULT_CLI_PRESET_NAME),
  maxTimeoutMs: z.number().int().min(50).max(1_800_000).optional(),
  maxIdleTimeoutMs: z.number().int().min(50).max(600_000).optional(),
  maxOutputBytes: z
    .number()
    .int()
    .min(256)
    .max(50 * 1024 * 1024)
    .default(DEFAULT_MAX_CAPTURED_OUTPUT_BYTES),
  shell: z.boolean().default(false),
});

type CliWorkerConfig = z.infer<typeof CliWorkerConfigSchema>;

const CliStructuredMetricsSchema = z.object({
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  costUsd: z.number().finite().min(0).optional(),
  toolCalls: z.number().int().min(0).optional(),
});

const CliStructuredConclusionSchema = z.object({
  status: z.string().trim().min(1),
  summary: z.string().optional(),
  blockReason: z.string().optional(),
  modelUsed: z.string().trim().min(1).max(100).optional(),
  metrics: CliStructuredMetricsSchema.optional(),
});

const ClaudeCodeJsonOutputSchema = z.object({
  type: z.literal('result'),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  total_cost_usd: z.number().finite().min(0).optional(),
  cost_usd: z.number().finite().min(0).optional(),
  num_turns: z.number().int().min(0).optional(),
  model: z.string().trim().min(1).max(100).optional(),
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

const AgyJsonOutputSchema = z.object({
  conversation_id: z.string().optional(),
  status: z.string().trim().min(1),
  response: z.string().optional(),
  duration_seconds: z.number().finite().min(0).optional(),
  num_turns: z.number().int().min(0).optional(),
  model: z.string().trim().min(1).max(100).optional(),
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

// Conservative fallback pricing ($/1M tokens) used only when an external CLI reports zero usage/cost.
const CONSERVATIVE_CLI_INPUT_PRICE_PER_1M = 3.0;
const CONSERVATIVE_CLI_OUTPUT_PRICE_PER_1M = 15.0;

export interface CliWorkerAdapterOptions {
  readonly workerId?: string;
  readonly defaultPreset?: string;
  readonly presets?: Readonly<Record<string, CliPresetInput>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ledger?: BudgetLedger;
  readonly maxTimeoutMs?: number;
  readonly maxIdleTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly shell?: boolean;
  readonly extraInteractivePromptPatterns?: readonly RegExp[];
}

export interface BuildCliInvocationOptions {
  readonly presetName: string;
  readonly preset: CliPresetInput;
  readonly packet: TaskPacket;
  readonly skillPack: SkillPackSpec;
  readonly workingDir: string;
  readonly projectRoot: string;
  readonly promptFilePath?: string;
  readonly mcpConfigFilePath?: string;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface CliCommandInvocation {
  readonly presetName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly prompt: string;
  readonly initialStdin?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface ParsedCliConclusion {
  readonly status: ReceiptStatus;
  readonly summary?: string;
  readonly blockReason?: string;
  readonly modelUsed?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly toolCalls?: number;
}

interface FileStatEntry {
  readonly size: number;
  readonly mtimeMs: number;
}

function hasPromptTemplateToken(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg.includes('{{prompt}}') ||
      arg.includes('{{promptFile}}') ||
      arg.includes('{{packetJson}}'),
  );
}

function validatePresetDefinition(presetName: string, rawPreset: CliPresetInput): CliPreset {
  let preset: CliPreset;
  try {
    preset = CliPresetSchema.parse(rawPreset);
  } catch (error: unknown) {
    throw new CliWorkerError(`Invalid CLI preset "${presetName}": ${error instanceof Error ? error.message : String(error)}`, {
      code: 'INVALID_PRESET',
      presetName,
      cause: error,
    });
  }

  if (
    preset.promptArgMode === 'flag' &&
    !hasPromptTemplateToken(preset.args) &&
    (preset.promptFlag === undefined || preset.promptFlag.trim().length === 0)
  ) {
    throw new CliWorkerError(
      `CLI preset "${presetName}" uses promptArgMode "flag" without a valid promptFlag`,
      {
        code: 'INVALID_PRESET',
        presetName,
      },
    );
  }

  return preset;
}

export function buildCliTaskPrompt(packet: TaskPacket, skillPack: SkillPackSpec): string {
  const validPacket = TaskPacketSchema.parse(packet);
  const validSkillPack = SkillPackSpecSchema.parse(skillPack);

  const lines: string[] = [
    `AgentBoss headless non-interactive task for Skill Pack "${validSkillPack.name}" (${validSkillPack.id}).`,
    `Description: ${validSkillPack.description}`,
  ];

  if (validSkillPack.instructions.trim().length > 0) {
    lines.push(`Skill instructions:\n${validSkillPack.instructions.trim()}`);
  }

  lines.push(
    'Execution rules:',
    '- Run strictly non-interactive: never ask for confirmation or read from stdin.',
    `- Write or modify files strictly inside writeScope: ${validPacket.writeScope.join(', ')}.`,
    '- Do not declare the task DONE; downstream Gate 1 and Gate 2 verify all outputs.',
    '- Optional final line JSON: {"status":"SUBMITTED"|"BLOCKED"|"FAILED","summary":"concise summary","blockReason":"optional when BLOCKED"}.',
    `TaskPacket:\n${JSON.stringify(validPacket)}`,
  );

  return lines.join('\n');
}

function computeClaudeDisallowedTools(skillPack: SkillPackSpec): string[] {
  if (skillPack.allowedTools.length === 0) {
    return [];
  }
  const allowed = new Set(skillPack.allowedTools);
  const disallowed: string[] = [];
  if (!allowed.has('run_command')) {
    disallowed.push('Bash');
  }
  if (!allowed.has('write_file')) {
    disallowed.push('Write');
  }
  if (!allowed.has('edit_file')) {
    disallowed.push('Edit', 'MultiEdit');
  }
  return disallowed;
}

export function buildCliInvocation(options: BuildCliInvocationOptions): CliCommandInvocation {
  const preset = validatePresetDefinition(options.presetName, options.preset);
  const packet = TaskPacketSchema.parse(options.packet);
  const skillPack = SkillPackSpecSchema.parse(options.skillPack);
  const prompt = buildCliTaskPrompt(packet, skillPack);
  const packetJson = JSON.stringify(packet);
  const resolvedWorkingDir = path.resolve(options.workingDir);
  const resolvedProjectRoot = path.resolve(options.projectRoot);
  const promptFileValue = options.promptFilePath ?? '';

  const tokenValues: Record<string, string> = {
    prompt,
    promptFile: promptFileValue,
    packetJson,
    taskId: packet.taskId,
    runId: packet.runId,
    attempt: String(packet.attempt),
    workingDir: resolvedWorkingDir,
    projectRoot: resolvedProjectRoot,
    skillPack: skillPack.id,
  };

  let promptEmbedded = false;
  const resolvedArgs = preset.args.map((arg) =>
    arg.replace(TEMPLATE_TOKEN_REGEX, (_match, tokenName: string) => {
      if (tokenName === 'prompt' || tokenName === 'promptFile' || tokenName === 'packetJson') {
        promptEmbedded = true;
      }
      return tokenValues[tokenName] ?? '';
    }),
  );

  // Align Claude & Agy CLI tool permissions, model tier & MCP servers with SkillPack security boundaries.
  if (options.presetName === 'claude') {
    const trimmedModel = options.model?.trim();
    if (trimmedModel !== undefined && trimmedModel.length > 0 && !resolvedArgs.includes('--model')) {
      resolvedArgs.push('--model', trimmedModel);
    }
    const disallowedTools = computeClaudeDisallowedTools(skillPack);
    if (disallowedTools.length > 0 && !resolvedArgs.includes('--disallowedTools')) {
      resolvedArgs.push('--disallowedTools', disallowedTools.join(','));
    }
    if (options.mcpConfigFilePath !== undefined && !resolvedArgs.includes('--mcp-config')) {
      resolvedArgs.push('--mcp-config', options.mcpConfigFilePath);
    }
  } else if (options.presetName === 'agy') {
    const trimmedModel = options.model?.trim();
    if (trimmedModel !== undefined && trimmedModel.length > 0 && !resolvedArgs.includes('--model')) {
      resolvedArgs.push('--model', trimmedModel);
    }
    const restrictsShell =
      skillPack.allowedTools.length > 0 && !skillPack.allowedTools.includes('run_command');
    if (restrictsShell && !resolvedArgs.includes('--sandbox')) {
      resolvedArgs.push('--sandbox');
    }
  }

  let initialStdin: string | undefined;
  if (!promptEmbedded) {
    if (preset.promptArgMode === 'stdin') {
      initialStdin = prompt;
    } else if (preset.promptArgMode === 'file') {
      const targetFile = options.promptFilePath;
      if (targetFile === undefined || targetFile.trim().length === 0) {
        throw new CliWorkerError(
          `CLI preset "${options.presetName}" uses promptArgMode "file" without promptFilePath`,
          { code: 'INVALID_PRESET', presetName: options.presetName },
        );
      }
      if (preset.promptFlag !== undefined && preset.promptFlag.trim().length > 0) {
        resolvedArgs.push(preset.promptFlag, targetFile);
      } else {
        resolvedArgs.push(`@${targetFile}`);
      }
    } else if (preset.promptArgMode === 'flag') {
      const promptFlag = preset.promptFlag;
      if (promptFlag === undefined || promptFlag.trim().length === 0) {
        throw new CliWorkerError(
          `CLI preset "${options.presetName}" uses promptArgMode "flag" without promptFlag`,
          {
            code: 'INVALID_PRESET',
            presetName: options.presetName,
          },
        );
      }
      resolvedArgs.push(promptFlag, prompt);
    } else {
      resolvedArgs.push(prompt);
    }
  }

  const mergedEnv: Record<string, string | undefined> = {
    AGENTBOSS_TASK_ID: packet.taskId,
    AGENTBOSS_RUN_ID: packet.runId,
    AGENTBOSS_ATTEMPT: String(packet.attempt),
    AGENTBOSS_SKILL_PACK: skillPack.id,
    AGENTBOSS_WORKING_DIR: resolvedWorkingDir,
    ...(options.env ?? {}),
    ...(preset.env ?? {}),
  };

  return {
    presetName: options.presetName,
    command: preset.command,
    args: resolvedArgs,
    prompt,
    ...(initialStdin !== undefined ? { initialStdin } : {}),
    env: mergedEnv,
  };
}

function isExecutableFile(candidatePath: string): boolean {
  if (!existsSync(candidatePath)) {
    return false;
  }
  try {
    const stats = statSync(candidatePath);
    if (!stats.isFile()) {
      return false;
    }
    if (process.platform !== 'win32') {
      accessSync(candidatePath, constants.X_OK);
    }
    return true;
  } catch {
    // Missing execute permission or race with concurrent deletion means command is unavailable.
    return false;
  }
}

function locateCommandPath(
  command: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const isWin = process.platform === 'win32';
  const pathExtRaw = isWin
    ? (env['PATHEXT'] ?? process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
    : '';
  const winExtensions = isWin
    ? pathExtRaw
        .split(';')
        .map((ext) => ext.trim())
        .filter((ext) => ext.length > 0)
    : [''];

  const hasExplicitSeparator =
    path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\');

  if (hasExplicitSeparator) {
    if (isWin && path.extname(trimmed).length === 0) {
      for (const ext of winExtensions) {
        const candidate = `${trimmed}${ext}`;
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
    if (isExecutableFile(trimmed)) {
      return trimmed;
    }
    return undefined;
  }

  const rawPath = env['PATH'] ?? env['Path'] ?? process.env['PATH'] ?? process.env['Path'] ?? '';
  const searchDirs = rawPath
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/u, '$1'))
    .filter((dir) => dir.length > 0);

  for (const dir of searchDirs) {
    // On Windows, PATHEXT executables (.COM/.EXE/.BAT/.CMD) MUST be checked before extensionless
    // POSIX npm `#!/bin/sh` wrapper files, otherwise `spawn(..., { shell: false })` fails with ENOEXEC.
    if (isWin && path.extname(trimmed).length === 0) {
      for (const ext of winExtensions) {
        const candidate = path.join(dir, `${trimmed}${ext}`);
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
    const directCandidate = path.join(dir, trimmed);
    if (isExecutableFile(directCandidate)) {
      return directCandidate;
    }
  }

  return undefined;
}

/**
 * Resolves Windows npm/pnpm `.cmd`/`.bat` shims directly to either the underlying native `.exe`
 * or `[process.execPath, entryScript]` so external CLIs spawn cleanly with `shell: false`
 * (bypassing cmd.exe CVE-2024-27980 EINVAL and multiline prompt truncation).
 */
export function resolveWindowsCmdShim(
  command: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly command: string; readonly prefixArgs: readonly string[]; readonly resolvedFromShim: boolean } {
  const located = locateCommandPath(command, env);
  if (located === undefined) {
    return { command, prefixArgs: [], resolvedFromShim: false };
  }

  const ext = path.extname(located).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') {
    return { command: located, prefixArgs: [], resolvedFromShim: false };
  }

  try {
    const content = readFileSync(located, 'utf8');
    const shimDir = path.dirname(located);

    // 1. Match native binary shim patterns (e.g. `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe" %*`).
    const exeMatch = /"(?:%dp0%|%~dp0)([^"\r\n]+\.exe)"/iu.exec(content);
    const relExe = exeMatch?.[1];
    if (relExe !== undefined) {
      const normalizedRel = relExe.replace(/^[\\/]+/u, '').replaceAll('\\', path.sep);
      const exeAbs = path.resolve(shimDir, normalizedRel);
      if (existsSync(exeAbs) && statSync(exeAbs).isFile()) {
        return {
          command: exeAbs,
          prefixArgs: [],
          resolvedFromShim: true,
        };
      }
    }

    // 2. Match standard npm/pnpm Node.js shim patterns: `"%dp0%\node_modules\...\cli.js"`.
    const match = /"(?:%dp0%|%~dp0)([^"\r\n]+\.(?:js|mjs|cjs))"/iu.exec(content);
    const relScript = match?.[1];
    if (relScript !== undefined) {
      const normalizedRel = relScript.replace(/^[\\/]+/u, '').replaceAll('\\', path.sep);
      const scriptAbs = path.resolve(shimDir, normalizedRel);
      if (existsSync(scriptAbs) && statSync(scriptAbs).isFile()) {
        return {
          command: process.execPath,
          prefixArgs: [scriptAbs],
          resolvedFromShim: true,
        };
      }
    }
  } catch {
    // Fall back to original command if shim cannot be parsed.
  }

  return { command: located, prefixArgs: [], resolvedFromShim: false };
}

export function isCommandAvailable(
  command: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return locateCommandPath(command, env) !== undefined;
}

function snapshotWorkspaceFiles(workingDir: string): Map<string, FileStatEntry> {
  const resolvedRoot = path.resolve(workingDir);
  const snapshot = new Map<string, FileStatEntry>();
  if (!existsSync(resolvedRoot)) {
    return snapshot;
  }

  let scannedFiles = 0;

  const walk = (currentDir: string, relPrefix: string): void => {
    if (scannedFiles >= MAX_WORKSPACE_SCAN_FILES) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      // Directory may be unreadable or removed concurrently during scan.
      return;
    }

    for (const entry of entries) {
      if (scannedFiles >= MAX_WORKSPACE_SCAN_FILES) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_SCAN_DIRS.has(entry.name)) {
          continue;
        }
        const nextRel = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
        walk(path.join(currentDir, entry.name), nextRel);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      scannedFiles += 1;
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      try {
        const stats = statSync(path.join(currentDir, entry.name));
        snapshot.set(relPath, {
          size: stats.size,
          mtimeMs: stats.mtimeMs,
        });
      } catch {
        // File may have been transiently removed while taking snapshot.
      }
    }
  };

  walk(resolvedRoot, '');
  return snapshot;
}

function diffWorkspaceModifiedFiles(
  before: ReadonlyMap<string, FileStatEntry>,
  after: ReadonlyMap<string, FileStatEntry>,
  writeScope: readonly string[],
): {
  readonly inScopeModified: string[];
  readonly outOfScopeModified: string[];
  readonly outOfScopeCreated: string[];
} {
  const inScopeModified: string[] = [];
  const outOfScopeModified: string[] = [];
  const outOfScopeCreated: string[] = [];

  for (const [relPath, afterStat] of after.entries()) {
    const beforeStat = before.get(relPath);
    const changed =
      beforeStat === undefined ||
      beforeStat.size !== afterStat.size ||
      beforeStat.mtimeMs !== afterStat.mtimeMs;
    if (!changed) {
      continue;
    }
    if (isPathInWriteScope(relPath, writeScope)) {
      inScopeModified.push(relPath);
    } else {
      outOfScopeModified.push(relPath);
      if (beforeStat === undefined) {
        outOfScopeCreated.push(relPath);
      }
    }
  }

  for (const relPath of before.keys()) {
    if (!after.has(relPath) && !isPathInWriteScope(relPath, writeScope)) {
      outOfScopeModified.push(relPath);
    }
  }

  inScopeModified.sort();
  outOfScopeModified.sort();
  outOfScopeCreated.sort();
  return { inScopeModified, outOfScopeModified, outOfScopeCreated };
}

function estimateFallbackCliUsage(
  prompt: string,
  stdout: string,
  stderr: string,
): { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd: number } {
  const inputTokens = Math.max(1, estimateTextTokens(prompt));
  const outputSample = `${stdout}\n${stderr}`.trim();
  const outputTokens = Math.max(1, estimateTextTokens(outputSample));
  const costUsd = calculateTokenCostUsd(
    inputTokens,
    outputTokens,
    CONSERVATIVE_CLI_INPUT_PRICE_PER_1M,
    CONSERVATIVE_CLI_OUTPUT_PRICE_PER_1M,
  );
  return { inputTokens, outputTokens, costUsd };
}

function parseStructuredCliConclusion(stdout: string): ParsedCliConclusion | undefined {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  let extractedValue: unknown;
  try {
    extractedValue = extractJsonFromText(trimmed).value;
  } catch {
    // Plain-text CLI stdout without embedded JSON is expected; fall back to objective summary.
    return undefined;
  }

  // 1. Check native Claude Code `--output-format json` result envelope.
  const claudeParsed = ClaudeCodeJsonOutputSchema.safeParse(extractedValue);
  if (claudeParsed.success) {
    const data = claudeParsed.data;
    const rawIn =
      (data.usage?.input_tokens ?? data.usage?.prompt_tokens ?? 0) +
      (data.usage?.cache_creation_input_tokens ?? 0) +
      (data.usage?.cache_read_input_tokens ?? 0);
    const rawOut = data.usage?.output_tokens ?? data.usage?.completion_tokens ?? 0;
    const reportedCost = data.total_cost_usd ?? data.cost_usd ?? 0;

    // Also inspect if data.result itself contains a structured AgentBoss status JSON.
    let innerStatus: ReceiptStatus = data.is_error === true ? 'FAILED' : 'SUBMITTED';
    let innerSummary =
      data.result !== undefined && data.result.trim().length > 0
        ? truncateReceiptSummary(data.result)
        : undefined;
    let innerBlockReason: string | undefined;

    if (data.result !== undefined && data.result.trim().length > 0) {
      const nested = parseAgentBossConclusionObject(data.result);
      if (nested !== undefined) {
        innerStatus = nested.status;
        innerSummary = nested.summary ?? innerSummary;
        innerBlockReason = nested.blockReason;
      }
    }

    const detectedModel =
      data.model ??
      (data.modelUsage !== undefined ? Object.keys(data.modelUsage)[0]?.trim() : undefined);

    return {
      status: innerStatus,
      ...(innerSummary !== undefined ? { summary: innerSummary } : {}),
      ...(innerBlockReason !== undefined ? { blockReason: innerBlockReason } : {}),
      ...(detectedModel !== undefined && detectedModel.length > 0
        ? { modelUsed: detectedModel.slice(0, 100) }
        : {}),
      inputTokens: rawIn,
      outputTokens: rawOut,
      costUsd: reportedCost,
      ...(data.num_turns !== undefined ? { toolCalls: Math.max(1, data.num_turns) } : {}),
    };
  }

  // 2. Check native Agy CLI `--output-format json` result envelope.
  const agyParsed = AgyJsonOutputSchema.safeParse(extractedValue);
  if (
    agyParsed.success &&
    (agyParsed.data.conversation_id !== undefined ||
      agyParsed.data.response !== undefined ||
      agyParsed.data.usage !== undefined)
  ) {
    const data = agyParsed.data;
    const rawIn = data.usage?.input_tokens ?? 0;
    const rawOut = (data.usage?.output_tokens ?? 0) + (data.usage?.thinking_tokens ?? 0);
    const normalizedAgyStatus = data.status.trim().toUpperCase();
    let innerStatus: ReceiptStatus =
      normalizedAgyStatus === 'SUCCESS' || normalizedAgyStatus === 'OK' ? 'SUBMITTED' : 'FAILED';
    let innerSummary =
      data.response !== undefined && data.response.trim().length > 0
        ? truncateReceiptSummary(data.response)
        : undefined;
    let innerBlockReason: string | undefined;

    if (data.response !== undefined && data.response.trim().length > 0) {
      const nested = parseAgentBossConclusionObject(data.response);
      if (nested !== undefined) {
        innerStatus = nested.status;
        innerSummary = nested.summary ?? innerSummary;
        innerBlockReason = nested.blockReason;
      }
    }

    return {
      status: innerStatus,
      ...(innerSummary !== undefined ? { summary: innerSummary } : {}),
      ...(innerBlockReason !== undefined ? { blockReason: innerBlockReason } : {}),
      ...(data.model !== undefined ? { modelUsed: data.model.slice(0, 100) } : {}),
      inputTokens: rawIn,
      outputTokens: rawOut,
      costUsd: 0,
      ...(data.num_turns !== undefined ? { toolCalls: Math.max(1, data.num_turns) } : {}),
    };
  }

  // 3. Check AgentBoss structured conclusion JSON.
  return parseAgentBossConclusionValue(extractedValue);
}

function parseAgentBossConclusionObject(text: string): ParsedCliConclusion | undefined {
  try {
    return parseAgentBossConclusionValue(extractJsonFromText(text).value);
  } catch {
    return undefined;
  }
}

function parseAgentBossConclusionValue(extractedValue: unknown): ParsedCliConclusion | undefined {
  const parsed = CliStructuredConclusionSchema.safeParse(extractedValue);
  if (!parsed.success) {
    return undefined;
  }

  const normalizedStatus = parsed.data.status.trim().toUpperCase();
  let status: ReceiptStatus;
  if (normalizedStatus === 'SUBMITTED' || normalizedStatus === 'DONE') {
    // Security invariant (SPEC §4.2): External CLI worker can NEVER declare DONE.
    status = 'SUBMITTED';
  } else if (normalizedStatus === 'BLOCKED') {
    status = 'BLOCKED';
  } else if (normalizedStatus === 'FAILED') {
    status = 'FAILED';
  } else {
    return undefined;
  }

  const summary =
    parsed.data.summary !== undefined && parsed.data.summary.trim().length > 0
      ? truncateReceiptSummary(parsed.data.summary)
      : undefined;
  const blockReason =
    status === 'BLOCKED'
      ? truncateReceiptBlockReason(parsed.data.blockReason ?? parsed.data.summary)
      : undefined;

  return {
    status,
    ...(summary !== undefined ? { summary } : {}),
    ...(blockReason !== undefined ? { blockReason } : {}),
    ...(parsed.data.modelUsed !== undefined ? { modelUsed: parsed.data.modelUsed } : {}),
    inputTokens: parsed.data.metrics?.inputTokens ?? 0,
    outputTokens: parsed.data.metrics?.outputTokens ?? 0,
    costUsd: parsed.data.metrics?.costUsd ?? 0,
    ...(parsed.data.metrics?.toolCalls !== undefined
      ? { toolCalls: parsed.data.metrics.toolCalls }
      : {}),
  };
}

function buildFailureSummaryFromWatchdog(
  presetName: string,
  command: string,
  result: GuardedProcessResult,
  timeoutMs: number,
  idleTimeoutMs: number,
): string {
  switch (result.terminationReason) {
    case 'INTERACTIVE_PROMPT': {
      const detail = result.matchedPromptText ?? result.matchedPromptPattern ?? 'prompt';
      return truncateReceiptSummary(
        `CLI preset "${presetName}" killed by watchdog: interactivePromptDetected (${detail}).`,
      );
    }
    case 'HARD_TIMEOUT':
      return truncateReceiptSummary(
        `CLI preset "${presetName}" killed by watchdog: hard timeout exceeded (${timeoutMs}ms).`,
      );
    case 'IDLE_TIMEOUT':
      return truncateReceiptSummary(
        `CLI preset "${presetName}" killed by watchdog: idle timeout exceeded (${idleTimeoutMs}ms with no output).`,
      );
    case 'ABORTED':
      return truncateReceiptSummary(
        `CLI preset "${presetName}" terminated: execution aborted.`,
      );
    case 'SPAWN_ERROR':
      return truncateReceiptSummary(
        `CLI preset "${presetName}" failed to spawn "${command}": ${result.spawnError ?? 'unknown spawn error'}.`,
      );
    case 'EXITED': {
      const exitDetail =
        result.exitCode !== null
          ? `code ${result.exitCode}`
          : `signal ${result.signal ?? 'unknown'}`;
      return truncateReceiptSummary(
        `CLI preset "${presetName}" exited with ${exitDetail} (${result.durationMs}ms); inspect logPath for details.`,
      );
    }
  }
}

export class CliWorkerAdapter implements WorkerAdapter {
  public readonly engine = 'cli' as const;

  private readonly config: CliWorkerConfig;
  private readonly presets: Map<string, CliPreset>;
  private readonly env: Readonly<Record<string, string | undefined>> | undefined;
  private readonly ledger: BudgetLedger | undefined;
  private readonly extraInteractivePromptPatterns: readonly RegExp[] | undefined;

  public constructor(options: CliWorkerAdapterOptions = {}) {
    this.config = CliWorkerConfigSchema.parse({
      workerId: options.workerId,
      defaultPreset: options.defaultPreset,
      maxTimeoutMs: options.maxTimeoutMs,
      maxIdleTimeoutMs: options.maxIdleTimeoutMs,
      maxOutputBytes: options.maxOutputBytes,
      shell: options.shell,
    });

    this.presets = new Map<string, CliPreset>();
    for (const [name, preset] of Object.entries(BUILT_IN_CLI_PRESETS)) {
      this.presets.set(name, preset);
    }
    if (options.presets !== undefined) {
      for (const [name, rawPreset] of Object.entries(options.presets)) {
        const trimmedName = name.trim();
        if (trimmedName.length === 0) {
          throw new CliWorkerError('CLI preset name must not be empty', {
            code: 'INVALID_PRESET',
          });
        }
        this.presets.set(trimmedName, validatePresetDefinition(trimmedName, rawPreset));
      }
    }

    this.env = options.env;
    this.ledger = options.ledger;
    this.extraInteractivePromptPatterns = options.extraInteractivePromptPatterns;
  }

  public getPreset(name: string): CliPreset | undefined {
    return this.presets.get(name);
  }

  public listPresets(): string[] {
    return Array.from(this.presets.keys()).sort();
  }

  public async healthCheck(): Promise<WorkerAdapterHealth> {
    const presetName = this.config.defaultPreset;
    const preset = this.presets.get(presetName);
    if (preset === undefined) {
      return {
        ok: false,
        detail: `CliWorkerAdapter (${this.config.workerId}) default preset "${presetName}" is not configured`,
      };
    }

    const available = isCommandAvailable(preset.command, {
      ...process.env,
      ...(this.env ?? {}),
      ...(preset.env ?? {}),
    });

    if (!available) {
      return {
        ok: false,
        detail: `CliWorkerAdapter (${this.config.workerId}) preset "${presetName}" command "${preset.command}" not found`,
      };
    }

    return {
      ok: true,
      detail: `CliWorkerAdapter (${this.config.workerId}) ready with preset "${presetName}" (${preset.command})`,
    };
  }

  public async execute(ctx: WorkerExecutionContext): Promise<Receipt> {
    const startedAt = Date.now();
    const packet = TaskPacketSchema.parse(ctx.packet);
    const skillPack = SkillPackSpecSchema.parse(ctx.skillPack);
    const presetName = (ctx.cliPreset ?? this.config.defaultPreset).trim();
    const preset = this.presets.get(presetName);

    if (preset === undefined) {
      throw new CliWorkerError(
        `Unknown CLI preset "${presetName}". Available presets: ${this.listPresets().join(', ')}`,
        {
          code: 'UNKNOWN_PRESET',
          presetName,
        },
      );
    }

    ctx.blackboard.ensureLayout();
    const logAbsolutePath = ctx.blackboard.getLogPath(packet.taskId, packet.attempt);
    const logRelativePath = ctx.blackboard.toRelativePath(logAbsolutePath);
    const defaultModelUsed = `cli:${presetName}`.slice(0, 100);

    // Pre-flight guard 0 (Audit Hardening #5): Block CLI presets that cannot enforce SkillPack no-shell constraints.
    const restrictsShell =
      skillPack.allowedTools.length > 0 && !skillPack.allowedTools.includes('run_command');
    const supportsToolRestriction = presetName === 'claude' || presetName === 'agy';
    if (restrictsShell && !supportsToolRestriction) {
      const summary = truncateReceiptSummary(
        `PERMISSION_ESCALATION_BLOCKED: CLI preset "${presetName}" cannot enforce Skill Pack "${skillPack.id}" tool restriction (run_command is forbidden); use engine="api" or preset="claude".`,
      );
      ctx.blackboard.writeLog(
        packet.taskId,
        packet.attempt,
        `[${new Date().toISOString()}] preflight_permission_blocked reason=${summary}\n`,
      );
      return this.buildValidatedReceipt({
        packet,
        modelUsed: defaultModelUsed,
        status: 'FAILED',
        artifacts: [],
        summary,
        logPath: logRelativePath,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCalls: 0,
      });
    }

    const tempFilesToClean: string[] = [];
    let promptFilePath: string | undefined;
    let mcpConfigFilePath: string | undefined;

    if (
      preset.promptArgMode === 'file' ||
      preset.args.some((arg) => arg.includes('{{promptFile}}'))
    ) {
      promptFilePath = path.join(
        ctx.blackboard.logsDir,
        `${packet.taskId}.attempt-${packet.attempt}.prompt.txt`,
      );
      writeFileSync(promptFilePath, buildCliTaskPrompt(packet, skillPack), 'utf8');
      tempFilesToClean.push(promptFilePath);
    }

    if (presetName === 'claude' && skillPack.mcpServers.length > 0) {
      const mcpServersMap: Record<string, Record<string, unknown>> = {};
      for (const server of skillPack.mcpServers) {
        const resolvedServerEnv: Record<string, string> = {};
        if (server.env !== undefined) {
          for (const [k, v] of Object.entries(server.env)) {
            resolvedServerEnv[k] = resolveEnvTemplate(v, {
              ...process.env,
              ...(this.env ?? {}),
            }).value;
          }
        }
        mcpServersMap[server.name] = {
          command: server.command,
          args: [...server.args],
          ...(Object.keys(resolvedServerEnv).length > 0 ? { env: resolvedServerEnv } : {}),
        };
      }
      mcpConfigFilePath = path.join(
        ctx.blackboard.logsDir,
        `${packet.taskId}.attempt-${packet.attempt}.mcp-config.json`,
      );
      writeFileSync(mcpConfigFilePath, JSON.stringify({ mcpServers: mcpServersMap }, null, 2), 'utf8');
      tempFilesToClean.push(mcpConfigFilePath);
    }

    try {
      const cliModelOverride =
        presetName === 'claude' &&
        ctx.modelProfile !== undefined &&
        /^(?:claude-|haiku$|sonnet$|opus$)/iu.test(ctx.modelProfile.model.trim())
          ? ctx.modelProfile.model.trim()
          : presetName === 'agy' &&
              ctx.modelProfile !== undefined &&
              ctx.modelProfile.model.trim().length > 0 &&
              !ctx.modelProfile.model.trim().toLowerCase().startsWith('mock')
            ? ctx.modelProfile.model.trim()
            : undefined;
      const invocation = buildCliInvocation({
        presetName,
        preset,
        packet,
        skillPack,
        workingDir: ctx.workingDir,
        projectRoot: ctx.projectRoot,
        ...(promptFilePath !== undefined ? { promptFilePath } : {}),
        ...(mcpConfigFilePath !== undefined ? { mcpConfigFilePath } : {}),
        ...(cliModelOverride !== undefined ? { model: cliModelOverride } : {}),
        ...(this.env !== undefined ? { env: this.env } : {}),
      });

      const resolvedShim =
        process.platform === 'win32'
          ? resolveWindowsCmdShim(invocation.command, {
              ...process.env,
              ...invocation.env,
            })
          : { command: invocation.command, prefixArgs: [], resolvedFromShim: false };
      const spawnCommand = resolvedShim.command;
      const spawnArgs = [...resolvedShim.prefixArgs, ...invocation.args];

      const timeoutMs = Math.max(
        50,
        Math.min(packet.budget.timeoutSec * 1_000, this.config.maxTimeoutMs ?? Number.POSITIVE_INFINITY),
      );
      const idleTimeoutMs = Math.max(
        50,
        Math.min(
          packet.budget.idleTimeoutSec * 1_000,
          this.config.maxIdleTimeoutMs ?? Number.POSITIVE_INFINITY,
        ),
      );

      const header = [
        `[${new Date().toISOString()}] cli-worker start taskId=${packet.taskId} runId=${packet.runId} attempt=${packet.attempt} preset=${presetName} command=${spawnCommand} argsCount=${spawnArgs.length} shimResolved=${String(resolvedShim.resolvedFromShim)} timeoutMs=${timeoutMs} idleTimeoutMs=${idleTimeoutMs}`,
        '--- BEGIN CLI STREAM ---',
        '',
      ].join('\n');
      ctx.blackboard.writeLog(packet.taskId, packet.attempt, header);

      const activeLedger = ctx.ledger ?? this.ledger;

      // Pre-flight guard 1: already aborted before process launch.
      if (ctx.abortSignal.aborted) {
        const summary = `CLI preset "${presetName}" aborted before launch.`;
        ctx.blackboard.appendLog(
          packet.taskId,
          packet.attempt,
          `--- END CLI STREAM ---\n[${new Date().toISOString()}] preflight_aborted reason=${summary}\n`,
        );
        return this.buildValidatedReceipt({
          packet,
          modelUsed: defaultModelUsed,
          status: 'FAILED',
          artifacts: [],
          summary,
          logPath: logRelativePath,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: Math.max(0, Date.now() - startedAt),
          toolCalls: 0,
        });
      }

      // Pre-flight guard 2: run/task budget circuit breaker check before spawning external CLI.
      if (activeLedger !== undefined) {
        const budgetFailureReason = this.checkPreFlightBudget(activeLedger, packet);
        if (budgetFailureReason !== undefined) {
          const summary = truncateReceiptSummary(budgetFailureReason);
          ctx.blackboard.appendLog(
            packet.taskId,
            packet.attempt,
            `--- END CLI STREAM ---\n[${new Date().toISOString()}] preflight_budget_blocked reason=${summary}\n`,
          );
          return this.buildValidatedReceipt({
            packet,
            modelUsed: defaultModelUsed,
            status: 'FAILED',
            artifacts: [],
            summary,
            logPath: logRelativePath,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: Math.max(0, Date.now() - startedAt),
            toolCalls: 0,
          });
        }
      }

      const preFiles = snapshotWorkspaceFiles(ctx.workingDir);

      const processResult = await runGuardedProcess({
        command: spawnCommand,
        args: spawnArgs,
        cwd: ctx.workingDir,
        env: invocation.env,
        ...(invocation.initialStdin !== undefined ? { initialStdin: invocation.initialStdin } : {}),
        timeoutMs,
        idleTimeoutMs,
        shell: this.config.shell,
        detectInteractivePrompts: true,
        maxOutputBytes: this.config.maxOutputBytes,
        logFilePath: logAbsolutePath,
        appendLog: true,
        abortSignal: ctx.abortSignal,
        ...(this.extraInteractivePromptPatterns !== undefined
          ? { extraInteractivePromptPatterns: this.extraInteractivePromptPatterns }
          : {}),
      });

      const postFiles = snapshotWorkspaceFiles(ctx.workingDir);
      const workspaceDiff = diffWorkspaceModifiedFiles(preFiles, postFiles, packet.writeScope);
      const modifiedFiles = workspaceDiff.inScopeModified;

      // Remove any newly created out-of-scope rogue files immediately so they cannot pollute the workspace.
      for (const rogueFile of workspaceDiff.outOfScopeCreated) {
        try {
          rmSync(path.resolve(ctx.workingDir, rogueFile), { force: true });
        } catch {
          // Best-effort cleanup of rogue out-of-scope file.
        }
      }

      const artifacts = collectReceiptArtifacts({
        workingDir: ctx.workingDir,
        expectedOutputs: packet.expectedOutputs,
        modifiedFiles,
      });

      let status: ReceiptStatus;
      let summary: string;
      let blockReason: string | undefined;
      let modelUsed = defaultModelUsed;
      let inputTokens = 0;
      let outputTokens = 0;
      let costUsd = 0;
      let toolCalls = 1;

      if (!processResult.ok) {
        status = 'FAILED';
        const baseWatchdogSummary = buildFailureSummaryFromWatchdog(
          presetName,
          invocation.command,
          processResult,
          timeoutMs,
          idleTimeoutMs,
        );
        summary =
          workspaceDiff.outOfScopeModified.length > 0
            ? truncateReceiptSummary(
                `${baseWatchdogSummary} Also detected out-of-scope modification(s): ${workspaceDiff.outOfScopeModified.slice(0, 3).join(', ')}`,
              )
            : baseWatchdogSummary;
      } else if (workspaceDiff.outOfScopeModified.length > 0) {
        status = 'FAILED';
        summary = truncateReceiptSummary(
          `WRITE_SCOPE_VIOLATION: CLI preset "${presetName}" modified file(s) outside declared writeScope: ${workspaceDiff.outOfScopeModified.slice(0, 5).join(', ')}`,
        );
      } else {
        const structured = parseStructuredCliConclusion(processResult.stdout);
        if (structured !== undefined) {
          status = structured.status;
          blockReason = structured.blockReason;
          if (structured.modelUsed !== undefined) {
            modelUsed = structured.modelUsed.slice(0, 100);
          } else if (cliModelOverride !== undefined) {
            modelUsed = cliModelOverride.slice(0, 100);
          }
          inputTokens = structured.inputTokens;
          outputTokens = structured.outputTokens;
          costUsd =
            structured.costUsd > 0
              ? structured.costUsd
              : inputTokens > 0 || outputTokens > 0
                ? calculateTokenCostUsd(
                    inputTokens,
                    outputTokens,
                    ctx.modelProfile?.inputPricePer1MTokens ?? CONSERVATIVE_CLI_INPUT_PRICE_PER_1M,
                    ctx.modelProfile?.outputPricePer1MTokens ?? CONSERVATIVE_CLI_OUTPUT_PRICE_PER_1M,
                  )
                : 0;
          if (structured.toolCalls !== undefined) {
            toolCalls = structured.toolCalls;
          }
          summary =
            structured.summary ??
            (status === 'BLOCKED'
              ? `CLI preset "${presetName}" reported task blocked.`
              : status === 'FAILED'
                ? `CLI preset "${presetName}" reported task failed.`
                : `CLI preset "${presetName}" exited cleanly (code 0, ${processResult.durationMs}ms); collected ${artifacts.length} artifact(s).`);

          // Enforce single-task token/USD budget ceilings if the CLI reported explicit usage metrics.
          const reportedTotalTokens = inputTokens + outputTokens;
          if (reportedTotalTokens > packet.budget.maxTokens) {
            status = 'FAILED';
            blockReason = undefined;
            summary = truncateReceiptSummary(
              `Single-task token budget exceeded by CLI preset "${presetName}" (${reportedTotalTokens} / ${packet.budget.maxTokens}).`,
            );
          } else if (usdToNanoUsd(costUsd) > usdToNanoUsd(packet.budget.maxUsd)) {
            status = 'FAILED';
            blockReason = undefined;
            summary = truncateReceiptSummary(
              `Single-task USD budget exceeded by CLI preset "${presetName}" ($${costUsd} / $${packet.budget.maxUsd}).`,
            );
          }
        } else {
          status = 'SUBMITTED';
          const estimated = estimateFallbackCliUsage(
            invocation.prompt,
            processResult.stdout,
            processResult.stderr,
          );
          inputTokens = estimated.inputTokens;
          outputTokens = estimated.outputTokens;
          costUsd = estimated.costUsd;
          summary = truncateReceiptSummary(
            `CLI preset "${presetName}" exited cleanly (code 0, ${processResult.durationMs}ms); collected ${artifacts.length} artifact(s).`,
          );
        }
      }

      const footer = [
        '',
        '--- END CLI STREAM ---',
        `[${new Date().toISOString()}] cli-worker finish status=${status} terminationReason=${processResult.terminationReason} exitCode=${String(processResult.exitCode)} signal=${String(processResult.signal)} killed=${String(processResult.killed)} durationMs=${processResult.durationMs} stdoutBytes=${processResult.stdoutBytes} stderrBytes=${processResult.stderrBytes} artifacts=${artifacts.length} outOfScope=${workspaceDiff.outOfScopeModified.length}`,
        '',
      ].join('\n');
      ctx.blackboard.appendLog(packet.taskId, packet.attempt, footer);

      return this.buildValidatedReceipt({
        packet,
        modelUsed,
        status,
        artifacts,
        summary,
        ...(blockReason !== undefined ? { blockReason } : {}),
        logPath: logRelativePath,
        inputTokens,
        outputTokens,
        costUsd,
        durationMs: Math.max(processResult.durationMs, Date.now() - startedAt),
        toolCalls,
      });
    } finally {
      for (const tempFile of tempFilesToClean) {
        try {
          rmSync(tempFile, { force: true });
        } catch {
          // Best-effort cleanup of temporary prompt/mcp-config files.
        }
      }
    }
  }

  private checkPreFlightBudget(ledger: BudgetLedger, packet: TaskPacket): string | undefined {
    if (ledger.isCircuitBroken()) {
      return `Run budget circuit breaker already tripped ($${ledger.getSpentUsd()} / $${ledger.getMaxTotalUsd()}).`;
    }
    const check = ledger.checkTaskAttemptBudget({
      taskId: packet.taskId,
      attempt: packet.attempt,
      taskBudget: packet.budget,
      projectedTokens: 0,
      projectedUsd: 0,
      estimatedMinReserveUsd: 0,
    });
    return check.allowed ? undefined : check.reason;
  }

  private buildValidatedReceipt(input: {
    readonly packet: TaskPacket;
    readonly modelUsed: string;
    readonly status: ReceiptStatus;
    readonly artifacts: Receipt['artifacts'];
    readonly summary: string;
    readonly blockReason?: string;
    readonly logPath: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
    readonly durationMs: number;
    readonly toolCalls: number;
  }): Receipt {
    const receipt = ReceiptSchema.parse({
      taskId: input.packet.taskId,
      attempt: input.packet.attempt,
      workerId: this.config.workerId,
      modelUsed: input.modelUsed.slice(0, 100),
      status: input.status,
      artifacts: input.artifacts,
      summary: truncateReceiptSummary(input.summary),
      ...(input.blockReason !== undefined ? { blockReason: input.blockReason } : {}),
      logPath: input.logPath,
      metrics: {
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        costUsd: input.costUsd,
        durationMs: Math.max(0, input.durationMs),
        toolCalls: input.toolCalls,
      },
    });
    return assertValidWorkerReceipt(receipt, input.packet.taskId, input.packet.attempt);
  }
}
