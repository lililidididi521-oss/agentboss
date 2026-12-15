import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { z } from 'zod';
import {
  MAX_TASK_PACKET_TOKENS,
  OutputFormatSchema,
  TaskBudgetSchema,
  TaskInputRefSchema,
  TaskPacketSchema,
  WorkerTierSchema,
  type DagTaskNode,
  type ExpectedOutput,
  type TaskBudget,
  type TaskInputRef,
  type TaskPacket,
  type WorkerTier,
} from '../types/protocol.js';
import {
  SafeRunIdSchema,
  SafeTaskIdSchema,
  normalizeRelativePosixPath,
  resolveSafeRelativePath,
} from './workspace.js';

export const DEFAULT_MAX_INPUT_SUMMARY_CHARS = 80;
export const DEFAULT_MAX_OUTPUT_DESCRIPTION_CHARS = 100;
export const DEFAULT_MAX_CRITERION_CHARS = 120;
export const DEFAULT_MAX_REJECTION_CHARS = 300;
const POINTER_HEAD_READ_BYTES = 512;

export const COMPRESSION_STAGES = [
  'lastRejection',
  'inputs.summary',
  'expectedOutputs.description',
  'acceptanceCriteria',
] as const;

export const CompressionStageSchema = z.enum(COMPRESSION_STAGES);
export type CompressionStage = z.infer<typeof CompressionStageSchema>;

const LAST_REJECTION_STEPS = [220, 150, 96, 56, 28, 0] as const;
const INPUT_SUMMARY_STEPS = [60, 40, 24, 12, 0] as const;
const OUTPUT_DESCRIPTION_STEPS = [64, 40, 20, 0] as const;
const ACCEPTANCE_CRITERION_STEPS = [80, 52, 32, 16] as const;

// Slicer-level input schemas allow oversized raw summaries / descriptions / rejections so
// the deterministic compressor can trim them cleanly to <= maxPacketTokens while still
// forbidding extra fields such as chatHistory or rawLogs via z.strictObject.
const SlicerInputRefSchema = z.strictObject({
  path: z.string().min(1),
  summary: z.string(),
  readOnly: z.literal(true).default(true),
});

const SlicerExpectedOutputSchema = z.strictObject({
  path: z.string().min(1),
  format: OutputFormatSchema,
  description: z.string().optional(),
});

export const SliceTaskPacketInputSchema = z.strictObject({
  taskId: SafeTaskIdSchema,
  runId: SafeRunIdSchema,
  attempt: z.number().int().min(1).max(10),
  skillPack: z.string().min(1).max(64),
  tier: WorkerTierSchema,
  goal: z.string().min(1).max(360),
  inputs: z.array(SlicerInputRefSchema).max(8).default([]),
  expectedOutputs: z.array(SlicerExpectedOutputSchema).min(1).max(8),
  writeScope: z.array(z.string().min(1)).min(1),
  acceptanceCriteria: z.array(z.string().min(1)).max(6).default([]),
  lastRejection: z.string().optional(),
  budget: TaskBudgetSchema,
  maxPacketTokens: z.number().int().min(100).max(MAX_TASK_PACKET_TOKENS).default(MAX_TASK_PACKET_TOKENS),
});

export type SliceTaskPacketInput = z.input<typeof SliceTaskPacketInputSchema>;
export type ValidatedSliceTaskPacketInput = z.infer<typeof SliceTaskPacketInputSchema>;

export interface SlicerCompressionReport {
  readonly initialTokens: number;
  readonly finalTokens: number;
  readonly maxPacketTokens: number;
  readonly compressed: boolean;
  readonly appliedStages: readonly CompressionStage[];
}

export interface SliceTaskPacketResult {
  readonly packet: TaskPacket;
  readonly report: SlicerCompressionReport;
}

export interface SummarizeFilePointerOptions {
  readonly rootDir: string;
  readonly filePath: string;
  readonly summary?: string;
  readonly maxSummaryChars?: number;
}

export interface SliceTaskPacketFromNodeOptions {
  readonly node: DagTaskNode;
  readonly runId: string;
  readonly attempt: number;
  readonly tier: WorkerTier;
  readonly defaultBudget: TaskBudget;
  readonly lastRejection?: string;
  readonly maxPacketTokens?: number;
  readonly extraInputs?: readonly TaskInputRef[];
}

export class TaskPacketBudgetExceededError extends Error {
  readonly estimatedTokens: number;
  readonly maxPacketTokens: number;
  readonly appliedStages: readonly CompressionStage[];

  constructor(
    estimatedTokens: number,
    maxPacketTokens: number,
    appliedStages: readonly CompressionStage[],
  ) {
    super(
      `TaskPacket cannot converge within maxPacketTokens (${estimatedTokens} > ${maxPacketTokens}) after compression stages [${appliedStages.join(' -> ')}]`,
    );
    this.name = 'TaskPacketBudgetExceededError';
    this.estimatedTokens = estimatedTokens;
    this.maxPacketTokens = maxPacketTokens;
    this.appliedStages = [...appliedStages];
  }
}

function isCjkIdeographOrSyllable(codePoint: number): boolean {
  return (
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0x3040 && codePoint <= 0x30ff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0x20000 && codePoint <= 0x2ffff)
  );
}

function isCjkPunctuationOrFullwidth(codePoint: number): boolean {
  return (
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef)
  );
}

function isAsciiAlphaNumeric(codePoint: number): boolean {
  return (
    (codePoint >= 0x30 && codePoint <= 0x39) ||
    (codePoint >= 0x41 && codePoint <= 0x5a) ||
    (codePoint >= 0x61 && codePoint <= 0x7a)
  );
}

function isAsciiWhitespace(codePoint: number): boolean {
  return codePoint === 0x20 || codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d;
}

/**
 * Conservative deterministic token estimator supporting English, CJK (Chinese/Japanese/Korean),
 * mixed code/JSON text, and Unicode symbols without requiring external tokenizer downloads.
 */
export function estimateTextTokens(text: string): number {
  if (text.trim().length === 0) {
    return 0;
  }

  let score = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) {
      continue;
    }

    if (isCjkIdeographOrSyllable(codePoint)) {
      score += 1.5;
    } else if (isCjkPunctuationOrFullwidth(codePoint)) {
      score += 1.0;
    } else if (codePoint > 0x7f) {
      score += 1.2;
    } else if (isAsciiWhitespace(codePoint)) {
      score += 0.15;
    } else if (isAsciiAlphaNumeric(codePoint)) {
      score += 0.28;
    } else {
      score += 0.5;
    }
  }

  return Math.max(1, Math.ceil(score));
}

function normalizeInlineText(text: string): string {
  // Replace control chars and collapse whitespace into single spaces to keep packets compact.
  return text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * Truncates text strictly within `maxChars` UTF-16 code units without ever splitting a
 * Unicode surrogate pair (emoji or astral CJK characters).
 */
export function truncateTextSafely(text: string, maxChars: number): string {
  const normalized = normalizeInlineText(text);
  if (maxChars <= 0 || normalized.length === 0) {
    return '';
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }

  const ellipsis = maxChars >= 4 ? '...' : '';
  const targetLength = maxChars - ellipsis.length;
  let result = '';

  for (const char of normalized) {
    if (result.length + char.length > targetLength) {
      break;
    }
    result += char;
  }

  return `${result.trimEnd()}${ellipsis}`;
}

export function formatRejectionSummary(
  defects: readonly string[],
  header = 'Rejected',
  maxChars: number = DEFAULT_MAX_REJECTION_CHARS,
): string {
  const cleanedDefects = defects
    .map((item) => normalizeInlineText(item))
    .filter((item) => item.length > 0);
  const cleanedHeader = normalizeInlineText(header);

  const combined =
    cleanedDefects.length === 0
      ? cleanedHeader || 'Rejected'
      : cleanedHeader.length > 0
        ? `${cleanedHeader}: ${cleanedDefects.join('; ')}`
        : cleanedDefects.join('; ');

  return truncateTextSafely(combined, Math.min(maxChars, DEFAULT_MAX_REJECTION_CHARS));
}

type PacketDraft = Omit<TaskPacket, 'estimatedTokens'>;

export function estimateTaskPacketTokens(
  packet: PacketDraft & { readonly estimatedTokens?: number },
): number {
  // Canonicalize `estimatedTokens` to a fixed 3-digit reference value (`500`) so estimation is
  // strictly monotonic and identical before and after writing the final `estimatedTokens` value.
  const canonicalPayload = {
    taskId: packet.taskId,
    runId: packet.runId,
    attempt: packet.attempt,
    skillPack: packet.skillPack,
    tier: packet.tier,
    goal: packet.goal,
    inputs: packet.inputs,
    expectedOutputs: packet.expectedOutputs,
    writeScope: packet.writeScope,
    acceptanceCriteria: packet.acceptanceCriteria,
    ...(packet.lastRejection !== undefined ? { lastRejection: packet.lastRejection } : {}),
    budget: packet.budget,
    estimatedTokens: MAX_TASK_PACKET_TOKENS,
  };

  return estimateTextTokens(JSON.stringify(canonicalPayload));
}

function normalizeExpectedOutput(raw: {
  readonly path: string;
  readonly format: ExpectedOutput['format'];
  readonly description?: string | undefined;
}): ExpectedOutput {
  const normalizedPath = normalizeRelativePosixPath(raw.path);
  const output: ExpectedOutput = {
    path: normalizedPath,
    format: raw.format,
  };
  if (raw.description !== undefined) {
    const trimmed = truncateTextSafely(raw.description, DEFAULT_MAX_OUTPUT_DESCRIPTION_CHARS);
    if (trimmed.length > 0) {
      output.description = trimmed;
    }
  }
  return output;
}

function buildInitialDraft(input: ValidatedSliceTaskPacketInput): PacketDraft {
  const goal = normalizeInlineText(input.goal);
  if (goal.length === 0 || goal.length > 360) {
    throw new Error('Normalized TaskPacket goal must be between 1 and 360 characters');
  }

  const inputs: TaskInputRef[] = input.inputs.map((ref) => ({
    path: normalizeRelativePosixPath(ref.path),
    summary: truncateTextSafely(ref.summary, DEFAULT_MAX_INPUT_SUMMARY_CHARS),
    readOnly: true,
  }));

  const expectedOutputs: ExpectedOutput[] = input.expectedOutputs.map((out) =>
    normalizeExpectedOutput(out),
  );

  const writeScope = input.writeScope.map((scope) => normalizeRelativePosixPath(scope));

  const acceptanceCriteria = input.acceptanceCriteria
    .map((criterion) => truncateTextSafely(criterion, DEFAULT_MAX_CRITERION_CHARS))
    .filter((criterion) => criterion.length > 0);

  const draft: PacketDraft = {
    taskId: input.taskId,
    runId: input.runId,
    attempt: input.attempt,
    skillPack: input.skillPack,
    tier: input.tier,
    goal,
    inputs,
    expectedOutputs,
    writeScope,
    acceptanceCriteria,
    budget: input.budget,
  };

  if (input.lastRejection !== undefined) {
    const normalizedRejection = truncateTextSafely(
      input.lastRejection,
      DEFAULT_MAX_REJECTION_CHARS,
    );
    if (normalizedRejection.length > 0) {
      draft.lastRejection = normalizedRejection;
    }
  }

  return draft;
}

function compressLastRejection(
  draft: PacketDraft,
  maxPacketTokens: number,
  appliedStages: CompressionStage[],
): number {
  let tokens = estimateTaskPacketTokens(draft);
  if (tokens <= maxPacketTokens || draft.lastRejection === undefined) {
    return tokens;
  }

  let modified = false;
  for (const limit of LAST_REJECTION_STEPS) {
    if (tokens <= maxPacketTokens) {
      break;
    }
    if (limit === 0) {
      if (draft.lastRejection !== undefined) {
        delete draft.lastRejection;
        modified = true;
      }
    } else if (draft.lastRejection !== undefined && draft.lastRejection.length > limit) {
      const shortened = truncateTextSafely(draft.lastRejection, limit);
      if (shortened !== draft.lastRejection) {
        draft.lastRejection = shortened;
        modified = true;
      }
    }
    tokens = estimateTaskPacketTokens(draft);
  }

  if (modified) {
    appliedStages.push('lastRejection');
  }
  return tokens;
}

function compressInputSummaries(
  draft: PacketDraft,
  maxPacketTokens: number,
  appliedStages: CompressionStage[],
): number {
  let tokens = estimateTaskPacketTokens(draft);
  if (tokens <= maxPacketTokens || draft.inputs.length === 0) {
    return tokens;
  }

  let modified = false;
  for (const limit of INPUT_SUMMARY_STEPS) {
    if (tokens <= maxPacketTokens) {
      break;
    }
    for (const ref of draft.inputs) {
      if (ref.summary.length > limit) {
        const shortened = limit === 0 ? '' : truncateTextSafely(ref.summary, limit);
        if (shortened !== ref.summary) {
          ref.summary = shortened;
          modified = true;
        }
      }
    }
    tokens = estimateTaskPacketTokens(draft);
  }

  if (modified) {
    appliedStages.push('inputs.summary');
  }
  return tokens;
}

function compressOutputDescriptions(
  draft: PacketDraft,
  maxPacketTokens: number,
  appliedStages: CompressionStage[],
): number {
  let tokens = estimateTaskPacketTokens(draft);
  if (tokens <= maxPacketTokens) {
    return tokens;
  }

  let modified = false;
  for (const limit of OUTPUT_DESCRIPTION_STEPS) {
    if (tokens <= maxPacketTokens) {
      break;
    }
    for (const out of draft.expectedOutputs) {
      if (out.description === undefined) {
        continue;
      }
      if (limit === 0) {
        delete out.description;
        modified = true;
      } else if (out.description.length > limit) {
        const shortened = truncateTextSafely(out.description, limit);
        if (shortened !== out.description) {
          out.description = shortened;
          modified = true;
        }
      }
    }
    tokens = estimateTaskPacketTokens(draft);
  }

  if (modified) {
    appliedStages.push('expectedOutputs.description');
  }
  return tokens;
}

function compressAcceptanceCriteria(
  draft: PacketDraft,
  maxPacketTokens: number,
  appliedStages: CompressionStage[],
): number {
  let tokens = estimateTaskPacketTokens(draft);
  if (tokens <= maxPacketTokens || draft.acceptanceCriteria.length === 0) {
    return tokens;
  }

  let modified = false;

  // First shorten individual criteria while preserving all items where possible.
  for (const limit of ACCEPTANCE_CRITERION_STEPS) {
    if (tokens <= maxPacketTokens) {
      break;
    }
    for (let index = 0; index < draft.acceptanceCriteria.length; index += 1) {
      const current = draft.acceptanceCriteria[index];
      if (current !== undefined && current.length > limit) {
        const shortened = truncateTextSafely(current, limit);
        if (shortened.length > 0 && shortened !== current) {
          draft.acceptanceCriteria[index] = shortened;
          modified = true;
        }
      }
    }
    tokens = estimateTaskPacketTokens(draft);
  }

  // If still above budget, drop trailing criteria one by one.
  while (tokens > maxPacketTokens && draft.acceptanceCriteria.length > 0) {
    draft.acceptanceCriteria.pop();
    modified = true;
    tokens = estimateTaskPacketTokens(draft);
  }

  if (modified) {
    appliedStages.push('acceptanceCriteria');
  }
  return tokens;
}

export function sliceTaskPacketWithReport(input: SliceTaskPacketInput): SliceTaskPacketResult {
  const validated = SliceTaskPacketInputSchema.parse(input);
  const maxPacketTokens = validated.maxPacketTokens;
  const draft = buildInitialDraft(validated);
  const initialTokens = estimateTaskPacketTokens(draft);
  const appliedStages: CompressionStage[] = [];

  let currentTokens = initialTokens;
  if (currentTokens > maxPacketTokens) {
    // SPEC §4.1 strict progressive compression order:
    // lastRejection -> inputs.summary -> expectedOutputs.description -> acceptanceCriteria
    currentTokens = compressLastRejection(draft, maxPacketTokens, appliedStages);
    currentTokens = compressInputSummaries(draft, maxPacketTokens, appliedStages);
    currentTokens = compressOutputDescriptions(draft, maxPacketTokens, appliedStages);
    currentTokens = compressAcceptanceCriteria(draft, maxPacketTokens, appliedStages);
  }

  if (currentTokens > maxPacketTokens) {
    throw new TaskPacketBudgetExceededError(currentTokens, maxPacketTokens, appliedStages);
  }

  const packet = TaskPacketSchema.parse({
    ...draft,
    estimatedTokens: currentTokens,
  });

  return {
    packet,
    report: {
      initialTokens,
      finalTokens: currentTokens,
      maxPacketTokens,
      compressed: appliedStages.length > 0,
      appliedStages,
    },
  };
}

export function sliceTaskPacket(input: SliceTaskPacketInput): TaskPacket {
  return sliceTaskPacketWithReport(input).packet;
}

export function sliceTaskPacketFromNode(options: SliceTaskPacketFromNodeOptions): TaskPacket {
  const mergedBudget: TaskBudget = TaskBudgetSchema.parse({
    ...options.defaultBudget,
    ...(options.node.budget ?? {}),
  });

  const combinedInputs = [...options.node.inputs, ...(options.extraInputs ?? [])];
  const sliceInput: SliceTaskPacketInput = {
    taskId: options.node.id,
    runId: options.runId,
    attempt: options.attempt,
    skillPack: options.node.skillPack,
    tier: options.tier,
    goal: options.node.goal,
    inputs: combinedInputs,
    expectedOutputs: options.node.expectedOutputs,
    writeScope: options.node.writeScope,
    acceptanceCriteria: options.node.acceptanceCriteria,
    budget: mergedBudget,
  };

  if (options.lastRejection !== undefined) {
    sliceInput.lastRejection = options.lastRejection;
  }
  if (options.maxPacketTokens !== undefined) {
    sliceInput.maxPacketTokens = options.maxPacketTokens;
  }

  return sliceTaskPacket(sliceInput);
}

/**
 * Builds a strictly read-only TaskInputRef pointer from a local workspace file.
 * Reads at most 512 bytes from the file head to derive a compact <= 80-character summary,
 * ensuring large files or raw logs are never inlined into a TaskPacket.
 */
export function summarizeFilePointer(options: SummarizeFilePointerOptions): TaskInputRef {
  const maxSummaryChars = Math.min(
    options.maxSummaryChars ?? DEFAULT_MAX_INPUT_SUMMARY_CHARS,
    DEFAULT_MAX_INPUT_SUMMARY_CHARS,
  );
  const { absolutePath, relativePath } = resolveSafeRelativePath(
    options.rootDir,
    options.filePath,
  );

  if (options.summary !== undefined) {
    return TaskInputRefSchema.parse({
      path: relativePath,
      summary: truncateTextSafely(options.summary, maxSummaryChars),
      readOnly: true,
    });
  }

  if (!existsSync(absolutePath)) {
    throw new Error(`Input file does not exist: "${relativePath}"`);
  }
  const stats = statSync(absolutePath);
  if (!stats.isFile()) {
    throw new Error(`Input path is not a regular file: "${relativePath}"`);
  }

  const fd = openSync(absolutePath, 'r');
  let headText = '';
  try {
    const buffer = Buffer.allocUnsafe(Math.min(POINTER_HEAD_READ_BYTES, Math.max(1, stats.size)));
    const bytesRead = stats.size > 0 ? readSync(fd, buffer, 0, buffer.length, 0) : 0;
    headText = buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }

  const firstNonEmptyLine =
    headText
      .split(/\r?\n/u)
      .map((line) => normalizeInlineText(line))
      .find((line) => line.length > 0) ?? `Empty file (${stats.size} bytes)`;

  return TaskInputRefSchema.parse({
    path: relativePath,
    summary: truncateTextSafely(firstNonEmptyLine, maxSummaryChars),
    readOnly: true,
  });
}
