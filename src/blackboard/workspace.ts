import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BudgetLedgerSnapshotSchema } from '../ledger/budget-ledger.js';
import {
  ArtifactRecordSchema,
  DagPlanSchema,
  ReceiptSchema,
  TaskPacketSchema,
  TaskStateSchema,
  WorkerTierSchema,
  type ArtifactRecord,
  type Receipt,
  type TaskPacket,
} from '../types/protocol.js';

export const DEFAULT_STATE_DIR = '.agentboss';

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const SAFE_TASK_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const WINDOWS_DRIVE_PREFIX_REGEX = /^[A-Za-z]:/u;
const ATTEMPT_FILE_REGEX = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.attempt-(\d+)\.json$/u;
const HASH_READ_CHUNK_BYTES = 64 * 1024;
const MAX_ARTIFACT_BRIEF_CHARS = 120;

export const RUN_STATUSES = [
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CIRCUIT_BROKEN',
] as const;

export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const SafeRunIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(SAFE_RUN_ID_REGEX, 'Run ID must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/')
  .refine((value) => value !== '.' && value !== '..' && !value.includes('..'), {
    message: 'Run ID must not contain path traversal sequences',
  });

export const SafeTaskIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(SAFE_TASK_ID_REGEX, 'Task ID must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/');

const PositiveAttemptSchema = z.number().int().min(1);

export const TaskRuntimeStateSchema = z.strictObject({
  taskId: SafeTaskIdSchema,
  state: TaskStateSchema,
  attempt: z.number().int().min(0),
  tier: WorkerTierSchema.optional(),
  lastPacketPath: z.string().min(1).optional(),
  lastReceiptPath: z.string().min(1).optional(),
  lastLogPath: z.string().min(1).optional(),
  lastRejection: z.string().max(300).optional(),
  artifacts: z.array(ArtifactRecordSchema).default([]),
  arbitrationUsed: z.boolean().default(false),
  updatedAt: z.string().min(1),
});

export type TaskRuntimeState = z.infer<typeof TaskRuntimeStateSchema>;
export type TaskRuntimeStateInput = z.input<typeof TaskRuntimeStateSchema>;

export const RunStateSnapshotSchema = z.strictObject({
  schemaVersion: z.literal('1.0.0').default('1.0.0'),
  runId: SafeRunIdSchema,
  goal: z.string().min(1).max(500),
  status: RunStatusSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  plan: DagPlanSchema.optional(),
  tasks: z.record(SafeTaskIdSchema, TaskRuntimeStateSchema).default({}),
  budget: BudgetLedgerSnapshotSchema.optional(),
  metadata: z.record(z.string().min(1), z.string()).optional(),
});

export type RunStateSnapshot = z.infer<typeof RunStateSnapshotSchema>;
export type RunStateSnapshotInput = z.input<typeof RunStateSnapshotSchema>;

export const RunBlackboardOptionsSchema = z.strictObject({
  projectRoot: z.string().min(1),
  runId: SafeRunIdSchema,
  stateDir: z.string().min(1).default(DEFAULT_STATE_DIR),
});

export type RunBlackboardOptions = z.infer<typeof RunBlackboardOptionsSchema>;
export type RunBlackboardOptionsInput = z.input<typeof RunBlackboardOptionsSchema>;

export interface FileFingerprint {
  readonly sha256: string;
  readonly bytes: number;
}

export interface WrittenFileInfo extends FileFingerprint {
  readonly absolutePath: string;
  readonly relativePath: string;
}

export interface ArtifactVerificationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly actualSha256?: string;
  readonly actualBytes?: number;
}

export interface PersistedAttemptEntry {
  readonly taskId: string;
  readonly attempt: number;
  readonly absolutePath: string;
  readonly relativePath: string;
}

export function computeBufferSha256(content: Buffer | Uint8Array | string): string {
  const hash = createHash('sha256');
  if (typeof content === 'string') {
    hash.update(content, 'utf8');
  } else {
    hash.update(content);
  }
  return hash.digest('hex');
}

export function computeFileFingerprint(filePath: string): FileFingerprint {
  const fd = openSync(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_READ_CHUNK_BYTES);
    let totalBytes = 0;

    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }

    return {
      sha256: hash.digest('hex'),
      bytes: totalBytes,
    };
  } finally {
    closeSync(fd);
  }
}

export function normalizeRelativePosixPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error('Relative path must not be empty');
  }
  if (trimmed.includes('\0')) {
    throw new Error(`Path contains forbidden null byte: "${rawPath}"`);
  }
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_REGEX.test(trimmed)
  ) {
    throw new Error(`Expected relative path, received absolute path: "${rawPath}"`);
  }

  const slashNormalized = trimmed.replaceAll('\\', '/');
  const rawSegments = slashNormalized.split('/');
  for (const segment of rawSegments) {
    if (segment === '..') {
      throw new Error(`Path traversal ("..") is forbidden: "${rawPath}"`);
    }
  }

  const normalized = path.posix.normalize(slashNormalized).replace(/^\.\//u, '');
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`Invalid or escaping relative path: "${rawPath}"`);
  }

  return normalized;
}

export function resolveSafeRelativePath(
  baseDir: string,
  relativePath: string,
): { absolutePath: string; relativePath: string } {
  const normalizedRelative = normalizeRelativePosixPath(relativePath);
  const resolvedBase = path.resolve(baseDir);
  const absolutePath = path.resolve(resolvedBase, ...normalizedRelative.split('/'));
  const relCheck = path.relative(resolvedBase, absolutePath);

  if (relCheck.length === 0 || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`Resolved path escapes base directory: "${relativePath}"`);
  }

  return {
    absolutePath,
    relativePath: normalizedRelative,
  };
}

export function toContainedPosixRelativePath(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedBase, targetPath);
  const relative = path.relative(resolvedBase, resolvedTarget);

  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path "${targetPath}" escapes root directory "${resolvedBase}"`);
  }

  return relative.replaceAll('\\', '/');
}

export function generateRunId(prefix = 'run'): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 16) || 'run';
  const now = new Date();
  const stamp = [
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  const suffix = randomBytes(3).toString('hex');
  return SafeRunIdSchema.parse(`${safePrefix}-${stamp}-${suffix}`);
}

function truncateArtifactBrief(brief: string): string {
  const collapsed = brief.replace(/\s+/gu, ' ').trim();
  if (collapsed.length <= MAX_ARTIFACT_BRIEF_CHARS) {
    return collapsed;
  }
  let output = '';
  for (const char of collapsed) {
    if (output.length + char.length + 3 > MAX_ARTIFACT_BRIEF_CHARS) {
      break;
    }
    output += char;
  }
  return `${output.trimEnd()}...`;
}

const WINDOWS_RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ATOMIC_RENAME_MAX_ATTEMPTS = 8;
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(delayMs: number): void {
  if (delayMs <= 0) {
    return;
  }
  Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, delayMs);
}

function getFsErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function atomicWriteBuffer(filePath: string, data: Buffer): void {
  const parentDir = path.dirname(filePath);
  mkdirSync(parentDir, { recursive: true });
  const tempPath = path.join(
    parentDir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );

  try {
    writeFileSync(tempPath, data);
    let lastRenameError: unknown;
    for (let attempt = 1; attempt <= ATOMIC_RENAME_MAX_ATTEMPTS; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        lastRenameError = undefined;
        break;
      } catch (renameErr: unknown) {
        lastRenameError = renameErr;
        const code = getFsErrorCode(renameErr);
        if (
          process.platform === 'win32' &&
          code !== undefined &&
          WINDOWS_RETRYABLE_FS_CODES.has(code) &&
          attempt < ATOMIC_RENAME_MAX_ATTEMPTS
        ) {
          sleepSyncMs(Math.min(200, 5 * 2 ** (attempt - 1)));
          continue;
        }
        throw renameErr;
      }
    }
    if (lastRenameError !== undefined) {
      throw lastRenameError;
    }
  } catch (error) {
    if (existsSync(tempPath)) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Ignore temp file cleanup failure when surfacing the primary write error.
      }
    }
    throw error;
  }
}

export function buildArtifactRecord(options: {
  readonly rootDir: string;
  readonly filePath: string;
  readonly brief?: string;
}): ArtifactRecord {
  const relativePath = toContainedPosixRelativePath(options.rootDir, options.filePath);
  const absolutePath = path.resolve(options.rootDir, ...relativePath.split('/'));
  if (!existsSync(absolutePath)) {
    throw new Error(`Artifact file does not exist: "${relativePath}"`);
  }
  const stats = statSync(absolutePath);
  if (!stats.isFile()) {
    throw new Error(`Artifact path is not a regular file: "${relativePath}"`);
  }

  const fingerprint = computeFileFingerprint(absolutePath);
  const defaultBrief = `Artifact ${path.posix.basename(relativePath)} (${fingerprint.bytes} bytes)`;
  const brief = truncateArtifactBrief(options.brief ?? defaultBrief);

  return ArtifactRecordSchema.parse({
    path: relativePath,
    sha256: fingerprint.sha256,
    bytes: fingerprint.bytes,
    brief,
  });
}

export function verifyArtifactRecord(
  rootDir: string,
  record: ArtifactRecord,
): ArtifactVerificationResult {
  const validated = ArtifactRecordSchema.parse(record);
  let absolutePath: string;
  try {
    absolutePath = resolveSafeRelativePath(rootDir, validated.path).absolutePath;
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Invalid artifact path',
    };
  }

  if (!existsSync(absolutePath)) {
    return {
      ok: false,
      reason: `Artifact file is missing: "${validated.path}"`,
    };
  }

  const stats = statSync(absolutePath);
  if (!stats.isFile()) {
    return {
      ok: false,
      reason: `Artifact path is not a regular file: "${validated.path}"`,
    };
  }

  const actual = computeFileFingerprint(absolutePath);
  if (actual.bytes !== validated.bytes) {
    return {
      ok: false,
      reason: `Artifact size mismatch for "${validated.path}": expected ${validated.bytes} bytes, got ${actual.bytes} bytes`,
      actualSha256: actual.sha256,
      actualBytes: actual.bytes,
    };
  }

  if (actual.sha256 !== validated.sha256) {
    return {
      ok: false,
      reason: `Artifact SHA-256 mismatch for "${validated.path}": expected ${validated.sha256}, got ${actual.sha256}`,
      actualSha256: actual.sha256,
      actualBytes: actual.bytes,
    };
  }

  return {
    ok: true,
    actualSha256: actual.sha256,
    actualBytes: actual.bytes,
  };
}

export class RunBlackboard {
  readonly projectRoot: string;
  readonly stateDir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly statePath: string;
  readonly packetsDir: string;
  readonly receiptsDir: string;
  readonly logsDir: string;
  readonly artifactsDir: string;
  readonly sandboxesDir: string;
  readonly worktreesDir: string;

  constructor(options: RunBlackboardOptionsInput) {
    const validated = RunBlackboardOptionsSchema.parse(options);
    this.projectRoot = path.resolve(validated.projectRoot);
    this.stateDir = path.isAbsolute(validated.stateDir)
      ? path.resolve(validated.stateDir)
      : path.resolve(this.projectRoot, validated.stateDir);
    this.runId = validated.runId;
    this.runDir = path.join(this.stateDir, 'runs', this.runId);
    this.statePath = path.join(this.runDir, 'state.json');
    this.packetsDir = path.join(this.runDir, 'packets');
    this.receiptsDir = path.join(this.runDir, 'receipts');
    this.logsDir = path.join(this.runDir, 'logs');
    this.artifactsDir = path.join(this.runDir, 'artifacts');
    this.sandboxesDir = path.join(this.runDir, 'sandboxes');
    this.worktreesDir = path.join(this.runDir, 'worktrees');
  }

  static open(options: RunBlackboardOptionsInput): RunBlackboard {
    return new RunBlackboard(options);
  }

  static listRuns(projectRoot: string, stateDir = DEFAULT_STATE_DIR): string[] {
    const resolvedRoot = path.resolve(projectRoot);
    const resolvedStateDir = path.isAbsolute(stateDir)
      ? path.resolve(stateDir)
      : path.resolve(resolvedRoot, stateDir);
    const runsDir = path.join(resolvedStateDir, 'runs');
    if (!existsSync(runsDir)) {
      return [];
    }

    const runs: string[] = [];
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && SafeRunIdSchema.safeParse(entry.name).success) {
        runs.push(entry.name);
      }
    }
    runs.sort();
    return runs;
  }

  ensureLayout(): void {
    mkdirSync(this.runDir, { recursive: true });
    mkdirSync(this.packetsDir, { recursive: true });
    mkdirSync(this.receiptsDir, { recursive: true });
    mkdirSync(this.logsDir, { recursive: true });
    mkdirSync(this.artifactsDir, { recursive: true });
    mkdirSync(this.worktreesDir, { recursive: true });
  }

  getPacketPath(taskId: string, attempt: number): string {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    const safeAttempt = PositiveAttemptSchema.parse(attempt);
    return path.join(this.packetsDir, `${safeTaskId}.attempt-${safeAttempt}.json`);
  }

  getReceiptPath(taskId: string, attempt: number): string {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    const safeAttempt = PositiveAttemptSchema.parse(attempt);
    return path.join(this.receiptsDir, `${safeTaskId}.attempt-${safeAttempt}.json`);
  }

  getLogPath(taskId: string, attempt: number): string {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    const safeAttempt = PositiveAttemptSchema.parse(attempt);
    return path.join(this.logsDir, `${safeTaskId}.attempt-${safeAttempt}.log`);
  }

  getTaskArtifactsDir(taskId: string): string {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    return path.join(this.artifactsDir, safeTaskId);
  }

  getWorktreePath(taskId: string, attempt: number): string {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    const safeAttempt = PositiveAttemptSchema.parse(attempt);
    return path.join(this.worktreesDir, `${safeTaskId}-a${safeAttempt}`);
  }

  getSandboxPath(taskId: string, attempt: number): string {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    const safeAttempt = PositiveAttemptSchema.parse(attempt);
    return path.join(this.sandboxesDir, `${safeTaskId}-a${safeAttempt}`);
  }

  toRelativePath(targetPath: string): string {
    return toContainedPosixRelativePath(this.projectRoot, targetPath);
  }

  writeTaskPacket(packet: TaskPacket): WrittenFileInfo {
    const validated = TaskPacketSchema.parse(packet);
    if (validated.runId !== this.runId) {
      throw new Error(
        `TaskPacket runId "${validated.runId}" does not match blackboard runId "${this.runId}"`,
      );
    }
    this.ensureLayout();
    const absolutePath = this.getPacketPath(validated.taskId, validated.attempt);
    const payload = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    atomicWriteBuffer(absolutePath, payload);
    return {
      absolutePath,
      relativePath: this.toRelativePath(absolutePath),
      sha256: computeBufferSha256(payload),
      bytes: payload.byteLength,
    };
  }

  readTaskPacket(taskId: string, attempt: number): TaskPacket | undefined {
    const absolutePath = this.getPacketPath(taskId, attempt);
    if (!existsSync(absolutePath)) {
      return undefined;
    }
    const raw: unknown = JSON.parse(readFileSync(absolutePath, 'utf8'));
    return TaskPacketSchema.parse(raw);
  }

  listTaskPackets(taskId?: string): PersistedAttemptEntry[] {
    return this.listAttemptFiles(this.packetsDir, taskId);
  }

  writeReceipt(receipt: Receipt): WrittenFileInfo {
    const validated = ReceiptSchema.parse(receipt);
    this.ensureLayout();
    const absolutePath = this.getReceiptPath(validated.taskId, validated.attempt);
    const payload = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    atomicWriteBuffer(absolutePath, payload);
    return {
      absolutePath,
      relativePath: this.toRelativePath(absolutePath),
      sha256: computeBufferSha256(payload),
      bytes: payload.byteLength,
    };
  }

  readReceipt(taskId: string, attempt: number): Receipt | undefined {
    const absolutePath = this.getReceiptPath(taskId, attempt);
    if (!existsSync(absolutePath)) {
      return undefined;
    }
    const raw: unknown = JSON.parse(readFileSync(absolutePath, 'utf8'));
    return ReceiptSchema.parse(raw);
  }

  listReceipts(taskId?: string): PersistedAttemptEntry[] {
    return this.listAttemptFiles(this.receiptsDir, taskId);
  }

  writeLog(taskId: string, attempt: number, content: string): WrittenFileInfo {
    this.ensureLayout();
    const absolutePath = this.getLogPath(taskId, attempt);
    const payload = Buffer.from(content, 'utf8');
    atomicWriteBuffer(absolutePath, payload);
    return {
      absolutePath,
      relativePath: this.toRelativePath(absolutePath),
      sha256: computeBufferSha256(payload),
      bytes: payload.byteLength,
    };
  }

  appendLog(taskId: string, attempt: number, chunk: string): {
    readonly absolutePath: string;
    readonly relativePath: string;
  } {
    this.ensureLayout();
    const absolutePath = this.getLogPath(taskId, attempt);
    appendFileSync(absolutePath, chunk, 'utf8');
    return {
      absolutePath,
      relativePath: this.toRelativePath(absolutePath),
    };
  }

  readLog(taskId: string, attempt: number): string | undefined {
    const absolutePath = this.getLogPath(taskId, attempt);
    if (!existsSync(absolutePath)) {
      return undefined;
    }
    return readFileSync(absolutePath, 'utf8');
  }

  writeTaskArtifact(
    taskId: string,
    relativeFilePath: string,
    content: string | Uint8Array,
    brief?: string,
  ): ArtifactRecord {
    const safeTaskId = SafeTaskIdSchema.parse(taskId);
    this.ensureLayout();
    const taskArtifactsDir = this.getTaskArtifactsDir(safeTaskId);
    mkdirSync(taskArtifactsDir, { recursive: true });

    const { absolutePath } = resolveSafeRelativePath(taskArtifactsDir, relativeFilePath);
    const payload =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    atomicWriteBuffer(absolutePath, payload);

    const artifactOptions: { rootDir: string; filePath: string; brief?: string } = {
      rootDir: this.projectRoot,
      filePath: absolutePath,
    };
    if (brief !== undefined) {
      artifactOptions.brief = brief;
    }
    return buildArtifactRecord(artifactOptions);
  }

  recordArtifact(
    filePath: string,
    brief?: string,
    baseDir: string = this.projectRoot,
  ): ArtifactRecord {
    const artifactOptions: { rootDir: string; filePath: string; brief?: string } = {
      rootDir: baseDir,
      filePath,
    };
    if (brief !== undefined) {
      artifactOptions.brief = brief;
    }
    return buildArtifactRecord(artifactOptions);
  }

  verifyArtifact(
    record: ArtifactRecord,
    baseDir: string = this.projectRoot,
  ): ArtifactVerificationResult {
    return verifyArtifactRecord(baseDir, record);
  }

  saveState(snapshot: RunStateSnapshotInput): RunStateSnapshot {
    const validated = RunStateSnapshotSchema.parse(snapshot);
    if (validated.runId !== this.runId) {
      throw new Error(
        `RunStateSnapshot runId "${validated.runId}" does not match blackboard runId "${this.runId}"`,
      );
    }
    this.ensureLayout();
    const payload = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    atomicWriteBuffer(this.statePath, payload);
    return validated;
  }

  loadState(): RunStateSnapshot | undefined {
    if (!existsSync(this.statePath)) {
      return undefined;
    }
    const raw: unknown = JSON.parse(readFileSync(this.statePath, 'utf8'));
    return RunStateSnapshotSchema.parse(raw);
  }

  removeRunDir(): void {
    rmSync(this.runDir, { recursive: true, force: true });
  }

  private listAttemptFiles(dir: string, filterTaskId?: string): PersistedAttemptEntry[] {
    const safeFilter = filterTaskId !== undefined ? SafeTaskIdSchema.parse(filterTaskId) : undefined;
    if (!existsSync(dir)) {
      return [];
    }

    const entries: PersistedAttemptEntry[] = [];
    for (const fileEntry of readdirSync(dir, { withFileTypes: true })) {
      if (!fileEntry.isFile()) {
        continue;
      }
      const match = ATTEMPT_FILE_REGEX.exec(fileEntry.name);
      if (match === null) {
        continue;
      }
      const matchedTaskId = match[1];
      const matchedAttemptRaw = match[2];
      if (matchedTaskId === undefined || matchedAttemptRaw === undefined) {
        continue;
      }
      if (safeFilter !== undefined && matchedTaskId !== safeFilter) {
        continue;
      }
      const attempt = Number.parseInt(matchedAttemptRaw, 10);
      const absolutePath = path.join(dir, fileEntry.name);
      entries.push({
        taskId: matchedTaskId,
        attempt,
        absolutePath,
        relativePath: this.toRelativePath(absolutePath),
      });
    }

    entries.sort((left, right) => {
      if (left.taskId !== right.taskId) {
        return left.taskId.localeCompare(right.taskId);
      }
      return left.attempt - right.attempt;
    });
    return entries;
  }
}
