import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isPathInWriteScope } from '../concurrency/write-scope-lock.js';
import {
  CliPresetSchema,
  type CliPreset,
  type CliPresetInput,
} from '../config/config.js';
import { usdToNanoUsd, type BudgetLedger } from '../ledger/budget-ledger.js';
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
  /\{\{(prompt|packetJson|taskId|runId|attempt|workingDir|projectRoot|skillPack)\}\}/gu;

export const BUILT_IN_CLI_PRESETS: Readonly<Record<'claude' | 'codex' | 'opencode', CliPreset>> =
  Object.freeze({
    claude: Object.freeze(
      CliPresetSchema.parse({
        command: 'claude',
        args: ['--print', '--output-format', 'text', '--permission-mode', 'bypassPermissions'],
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
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface CliCommandInvocation {
  readonly presetName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly prompt: string;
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
  return args.some((arg) => arg.includes('{{prompt}}') || arg.includes('{{packetJson}}'));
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

export function buildCliInvocation(options: BuildCliInvocationOptions): CliCommandInvocation {
  const preset = validatePresetDefinition(options.presetName, options.preset);
  const packet = TaskPacketSchema.parse(options.packet);
  const skillPack = SkillPackSpecSchema.parse(options.skillPack);
  const prompt = buildCliTaskPrompt(packet, skillPack);
  const packetJson = JSON.stringify(packet);
  const resolvedWorkingDir = path.resolve(options.workingDir);
  const resolvedProjectRoot = path.resolve(options.projectRoot);

  const tokenValues: Record<string, string> = {
    prompt,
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
      if (tokenName === 'prompt' || tokenName === 'packetJson') {
        promptEmbedded = true;
      }
      return tokenValues[tokenName] ?? '';
    }),
  );

  if (!promptEmbedded) {
    if (preset.promptArgMode === 'flag') {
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

export function isCommandAvailable(
  command: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return false;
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
    if (isExecutableFile(trimmed)) {
      return true;
    }
    if (isWin && path.extname(trimmed).length === 0) {
      for (const ext of winExtensions) {
        if (isExecutableFile(`${trimmed}${ext}`)) {
          return true;
        }
      }
    }
    return false;
  }

  const rawPath = env['PATH'] ?? env['Path'] ?? process.env['PATH'] ?? process.env['Path'] ?? '';
  const searchDirs = rawPath
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/u, '$1'))
    .filter((dir) => dir.length > 0);

  for (const dir of searchDirs) {
    const directCandidate = path.join(dir, trimmed);
    if (isExecutableFile(directCandidate)) {
      return true;
    }
    if (isWin && path.extname(trimmed).length === 0) {
      for (const ext of winExtensions) {
        if (isExecutableFile(path.join(dir, `${trimmed}${ext}`))) {
          return true;
        }
      }
    }
  }

  return false;
}

function snapshotInScopeFiles(
  workingDir: string,
  writeScope: readonly string[],
): Map<string, FileStatEntry> {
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
      if (!isPathInWriteScope(relPath, writeScope)) {
        continue;
      }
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

function diffInScopeModifiedFiles(
  before: ReadonlyMap<string, FileStatEntry>,
  after: ReadonlyMap<string, FileStatEntry>,
): string[] {
  const modified: string[] = [];
  for (const [relPath, afterStat] of after.entries()) {
    const beforeStat = before.get(relPath);
    if (
      beforeStat === undefined ||
      beforeStat.size !== afterStat.size ||
      beforeStat.mtimeMs !== afterStat.mtimeMs
    ) {
      modified.push(relPath);
    }
  }
  modified.sort();
  return modified;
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

    const invocation = buildCliInvocation({
      presetName,
      preset,
      packet,
      skillPack,
      workingDir: ctx.workingDir,
      projectRoot: ctx.projectRoot,
      ...(this.env !== undefined ? { env: this.env } : {}),
    });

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

    ctx.blackboard.ensureLayout();
    const logAbsolutePath = ctx.blackboard.getLogPath(packet.taskId, packet.attempt);
    const logRelativePath = ctx.blackboard.toRelativePath(logAbsolutePath);

    const header = [
      `[${new Date().toISOString()}] cli-worker start taskId=${packet.taskId} runId=${packet.runId} attempt=${packet.attempt} preset=${presetName} command=${invocation.command} argsCount=${invocation.args.length} timeoutMs=${timeoutMs} idleTimeoutMs=${idleTimeoutMs}`,
      '--- BEGIN CLI STREAM ---',
      '',
    ].join('\n');
    ctx.blackboard.writeLog(packet.taskId, packet.attempt, header);

    const activeLedger = ctx.ledger ?? this.ledger;
    const defaultModelUsed = `cli:${presetName}`.slice(0, 100);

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

    const preFiles = snapshotInScopeFiles(ctx.workingDir, packet.writeScope);

    const processResult = await runGuardedProcess({
      command: invocation.command,
      args: [...invocation.args],
      cwd: ctx.workingDir,
      env: invocation.env,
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

    const postFiles = snapshotInScopeFiles(ctx.workingDir, packet.writeScope);
    const modifiedFiles = diffInScopeModifiedFiles(preFiles, postFiles);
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
      summary = buildFailureSummaryFromWatchdog(
        presetName,
        invocation.command,
        processResult,
        timeoutMs,
        idleTimeoutMs,
      );
    } else {
      const structured = parseStructuredCliConclusion(processResult.stdout);
      if (structured !== undefined) {
        status = structured.status;
        blockReason = structured.blockReason;
        if (structured.modelUsed !== undefined) {
          modelUsed = structured.modelUsed.slice(0, 100);
        }
        inputTokens = structured.inputTokens;
        outputTokens = structured.outputTokens;
        costUsd = structured.costUsd;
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
        summary = truncateReceiptSummary(
          `CLI preset "${presetName}" exited cleanly (code 0, ${processResult.durationMs}ms); collected ${artifacts.length} artifact(s).`,
        );
      }
    }

    const footer = [
      '',
      '--- END CLI STREAM ---',
      `[${new Date().toISOString()}] cli-worker finish status=${status} terminationReason=${processResult.terminationReason} exitCode=${String(processResult.exitCode)} signal=${String(processResult.signal)} killed=${String(processResult.killed)} durationMs=${processResult.durationMs} stdoutBytes=${processResult.stdoutBytes} stderrBytes=${processResult.stderrBytes} artifacts=${artifacts.length}`,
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
