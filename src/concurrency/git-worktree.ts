import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_STATE_DIR,
  SafeRunIdSchema,
  SafeTaskIdSchema,
} from '../blackboard/workspace.js';
import { runGuardedProcess } from '../workers/watchdog.js';
import { isPathInWriteScope } from './write-scope-lock.js';

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_DIFF_PATCH_CHARS = 5_000;
export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 8_192;
export const DEFAULT_GIT_AUTHOR_NAME = 'AgentBoss';
export const DEFAULT_GIT_AUTHOR_EMAIL = 'agentboss@local';

const BINARY_PROBE_BYTES = 8_192;
const WORKTREE_BRANCH_PREFIX = 'agentboss';

export const GIT_WORKTREE_ERROR_CODES = [
  'NOT_A_GIT_REPO',
  'NO_HEAD_COMMIT',
  'DIRTY_MAIN_REPO',
  'BASE_BRANCH_MISMATCH',
  'WORKTREE_ALREADY_EXISTS',
  'WORKTREE_NOT_FOUND',
  'WORKTREE_RELEASED',
  'VERIFICATION_REQUIRED',
  'WRITE_SCOPE_VIOLATION',
  'GIT_COMMAND_FAILED',
  'GIT_COMMAND_TIMEOUT',
  'INVALID_REF_NAME',
] as const;

export const GitWorktreeErrorCodeSchema = z.enum(GIT_WORKTREE_ERROR_CODES);
export type GitWorktreeErrorCode = z.infer<typeof GitWorktreeErrorCodeSchema>;

export const DIFF_FILE_STATUSES = ['A', 'M', 'D', 'R', 'C', 'T', 'U'] as const;
export const DiffFileStatusSchema = z.enum(DIFF_FILE_STATUSES);
export type DiffFileStatus = z.infer<typeof DiffFileStatusSchema>;

export const MERGE_OUTCOME_STATUSES = ['MERGED', 'CONFLICT', 'NO_CHANGES'] as const;
export const MergeOutcomeStatusSchema = z.enum(MERGE_OUTCOME_STATUSES);
export type MergeOutcomeStatus = z.infer<typeof MergeOutcomeStatusSchema>;

export const GitWorktreeManagerOptionsSchema = z.strictObject({
  projectRoot: z.string().trim().min(1),
  runId: SafeRunIdSchema,
  stateDir: z.string().trim().min(1).default(DEFAULT_STATE_DIR),
  worktreesDir: z.string().trim().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  gitBin: z.string().trim().min(1).default('git'),
  gitTimeoutMs: z.number().int().min(1_000).max(300_000).default(DEFAULT_GIT_TIMEOUT_MS),
  commitAuthorName: z.string().trim().min(1).max(120).default(DEFAULT_GIT_AUTHOR_NAME),
  commitAuthorEmail: z.string().trim().min(1).max(120).default(DEFAULT_GIT_AUTHOR_EMAIL),
});

export type GitWorktreeManagerOptions = z.infer<typeof GitWorktreeManagerOptionsSchema>;
export type GitWorktreeManagerOptionsInput = z.input<typeof GitWorktreeManagerOptionsSchema>;

export const CreateWorktreeInputSchema = z.strictObject({
  taskId: SafeTaskIdSchema,
  attempt: z.number().int().min(1),
  baseRef: z.string().trim().min(1).optional(),
});

export type CreateWorktreeInput = z.input<typeof CreateWorktreeInputSchema>;

export const DiffSummaryOptionsSchema = z.strictObject({
  maxPatchChars: z
    .number()
    .int()
    .min(100)
    .max(50_000)
    .default(DEFAULT_MAX_DIFF_PATCH_CHARS),
  includeUntracked: z.boolean().default(true),
  maxUntrackedFileBytes: z
    .number()
    .int()
    .min(256)
    .max(200_000)
    .default(DEFAULT_MAX_UNTRACKED_FILE_BYTES),
});

export type DiffSummaryOptions = z.input<typeof DiffSummaryOptionsSchema>;

export const MergeVerificationProofSchema = z.strictObject({
  gate1Passed: z.boolean(),
  blindQaPassed: z.boolean().optional(),
  blindQaDisabled: z.boolean().default(false),
});

export type MergeVerificationProof = z.input<typeof MergeVerificationProofSchema>;

export const MergeWorktreeOptionsSchema = z.strictObject({
  verification: MergeVerificationProofSchema,
  commitMessage: z.string().trim().min(1).max(240).optional(),
  mergeMessage: z.string().trim().min(1).max(240).optional(),
  writeScope: z.array(z.string().min(1)).min(1).readonly().optional(),
  cleanupOnFinish: z.boolean().default(true),
});

export interface WorktreeWriteScopeAuditResult {
  readonly ok: boolean;
  readonly inScopeFiles: readonly string[];
  readonly outOfScopeFiles: readonly string[];
}

export type MergeWorktreeOptions = z.input<typeof MergeWorktreeOptionsSchema>;

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly args: readonly string[];
}

export class GitWorktreeError extends Error {
  readonly code: GitWorktreeErrorCode;
  readonly command: string | undefined;
  readonly exitCode: number | undefined;
  readonly stdout: string | undefined;
  readonly stderr: string | undefined;

  constructor(
    code: GitWorktreeErrorCode,
    message: string,
    details?: {
      readonly command?: string;
      readonly exitCode?: number;
      readonly stdout?: string;
      readonly stderr?: string;
    },
  ) {
    super(message);
    this.name = 'GitWorktreeError';
    this.code = code;
    this.command = details?.command;
    this.exitCode = details?.exitCode;
    this.stdout = details?.stdout;
    this.stderr = details?.stderr;
  }
}

export interface GitRepositoryInfo {
  readonly repoRoot: string;
  readonly currentBranch: string;
  readonly headCommit: string;
  readonly isTrackedClean: boolean;
  readonly hasMergeHead: boolean;
}

export interface RegisteredWorktreeInfo {
  readonly path: string;
  readonly head: string | undefined;
  readonly branch: string | undefined;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly prunable: boolean;
}

export interface GitWorktreeHandle {
  readonly worktreeId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseRef: string;
  readonly baseCommit: string;
  readonly createdAt: string;
  readonly released: boolean;
}

export interface WorktreeChangedFile {
  readonly path: string;
  readonly status: DiffFileStatus;
  readonly insertions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly untracked: boolean;
  readonly previousPath?: string;
}

export interface WorktreeDiffSummary {
  readonly worktreeId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly branchName: string;
  readonly baseCommit: string;
  readonly files: readonly WorktreeChangedFile[];
  readonly totalFilesChanged: number;
  readonly totalInsertions: number;
  readonly totalDeletions: number;
  readonly statSummary: string;
  readonly patch: string;
  readonly totalPatchChars: number;
  readonly truncated: boolean;
  readonly hasChanges: boolean;
}

export interface MergeWorktreeResult {
  readonly merged: boolean;
  readonly status: MergeOutcomeStatus;
  readonly worktreeId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly branchName: string;
  readonly targetBranch: string;
  readonly baseHeadBefore: string;
  readonly baseHeadAfter: string;
  readonly worktreeCommit: string | undefined;
  readonly mergeCommit: string | undefined;
  readonly filesChanged: readonly string[];
  readonly conflictedFiles: readonly string[];
  readonly reason: string | undefined;
}

interface InternalWorktreeRecord {
  readonly worktreeId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseRef: string;
  readonly baseCommit: string;
  readonly createdAt: string;
  released: boolean;
  readonly handle: GitWorktreeHandle;
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  get depth(): number {
    return this.pendingCount;
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.pendingCount += 1;
    let releaseCurrent: (() => void) | undefined;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const previousTail = this.tail;
    this.tail = currentGate;

    await previousTail;
    try {
      return await fn();
    } finally {
      this.pendingCount -= 1;
      releaseCurrent?.();
    }
  }
}

interface SharedRepoLocks {
  readonly repoMutex: AsyncMutex;
  readonly mergeMutex: AsyncMutex;
}

const SHARED_REPO_LOCKS = new Map<string, SharedRepoLocks>();

function getRepoLockKey(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  try {
    return realpathSync(resolved);
  } catch {
    // Directory may not exist yet or realpath may fail; fall back to normalized path.
    return resolved;
  }
}

function acquireSharedRepoLocks(key: string): SharedRepoLocks {
  let entry = SHARED_REPO_LOCKS.get(key);
  if (entry === undefined) {
    entry = {
      repoMutex: new AsyncMutex(),
      mergeMutex: new AsyncMutex(),
    };
    SHARED_REPO_LOCKS.set(key, entry);
  }
  return entry;
}

function maybePruneSharedRepoLocks(key: string, locks: SharedRepoLocks): void {
  if (locks.repoMutex.depth === 0 && locks.mergeMutex.depth === 0) {
    if (SHARED_REPO_LOCKS.get(key) === locks) {
      SHARED_REPO_LOCKS.delete(key);
    }
  }
}

function buildGitEnv(): Readonly<Record<string, string | undefined>> {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    LC_ALL: 'C',
    LANG: 'C',
  };
}

function formatGitCommand(gitBin: string, args: readonly string[]): string {
  return `${gitBin} ${args.join(' ')}`;
}

async function execGit(
  cwd: string,
  args: readonly string[],
  options: {
    readonly gitBin: string;
    readonly timeoutMs: number;
  },
): Promise<GitCommandResult> {
  const result = await runGuardedProcess({
    command: options.gitBin,
    args: [...args],
    cwd,
    env: buildGitEnv(),
    timeoutMs: options.timeoutMs,
    idleTimeoutMs: options.timeoutMs,
    detectInteractivePrompts: false,
  });

  if (result.terminationReason === 'SPAWN_ERROR') {
    throw new GitWorktreeError(
      'GIT_COMMAND_FAILED',
      `Failed to execute git command (${formatGitCommand(options.gitBin, args)}): ${result.spawnError ?? 'spawn error'}`,
      {
        command: formatGitCommand(options.gitBin, args),
      },
    );
  }

  if (result.timedOut || result.idleTimedOut) {
    throw new GitWorktreeError(
      'GIT_COMMAND_TIMEOUT',
      `Git command timed out after ${options.timeoutMs}ms: ${formatGitCommand(options.gitBin, args)}`,
      {
        command: formatGitCommand(options.gitBin, args),
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }

  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
    args,
  };
}

function assertGitRefSegmentSafe(segment: string, label: string): void {
  if (
    segment.startsWith('.') ||
    segment.endsWith('.') ||
    segment.endsWith('.lock') ||
    segment.includes('..') ||
    segment.includes('@{')
  ) {
    throw new GitWorktreeError(
      'INVALID_REF_NAME',
      `Invalid Git ref segment for ${label}: "${segment}"`,
    );
  }
}

function normalizeDiffStatus(rawStatus: string): DiffFileStatus {
  const first = rawStatus.charAt(0).toUpperCase();
  if (
    first === 'A' ||
    first === 'M' ||
    first === 'D' ||
    first === 'R' ||
    first === 'C' ||
    first === 'T' ||
    first === 'U'
  ) {
    return first;
  }
  return 'M';
}

function parseNulTerminatedNameStatus(raw: string): Map<string, { status: DiffFileStatus; previousPath?: string }> {
  const tokens = raw.split('\0');
  const results = new Map<string, { status: DiffFileStatus; previousPath?: string }>();

  for (let i = 0; i < tokens.length; ) {
    const rawStatus = tokens[i];
    if (rawStatus === undefined || rawStatus.length === 0) {
      i += 1;
      continue;
    }
    const status = normalizeDiffStatus(rawStatus);
    if (status === 'R' || status === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined && newPath.length > 0) {
        results.set(newPath, { status, previousPath: oldPath });
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined && filePath.length > 0) {
        results.set(filePath, { status });
      }
      i += 2;
    }
  }

  return results;
}

interface ParsedNumstatEntry {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

function parseNulTerminatedNumstat(raw: string): Map<string, ParsedNumstatEntry> {
  const tokens = raw.split('\0');
  const results = new Map<string, ParsedNumstatEntry>();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) {
      continue;
    }
    const tab1 = token.indexOf('\t');
    if (tab1 === -1) {
      continue;
    }
    const tab2 = token.indexOf('\t', tab1 + 1);
    if (tab2 === -1) {
      continue;
    }
    const addedRaw = token.slice(0, tab1);
    const deletedRaw = token.slice(tab1 + 1, tab2);
    let filePath = token.slice(tab2 + 1);

    // For rename/copy entries under `-z`, path is empty and followed by two NUL-separated paths.
    if (filePath.length === 0) {
      const newPath = tokens[i + 2];
      if (newPath !== undefined && newPath.length > 0) {
        filePath = newPath;
      }
      i += 2;
    }

    if (filePath.length === 0) {
      continue;
    }

    const binary = addedRaw === '-' || deletedRaw === '-';
    const insertions = binary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(deletedRaw, 10) || 0;

    results.set(filePath, {
      path: filePath,
      insertions,
      deletions,
      binary,
    });
  }

  return results;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const probeLength = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLength; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function buildUntrackedFileDiff(
  worktreePath: string,
  relativePath: string,
  maxBytes: number,
): { readonly file: WorktreeChangedFile; readonly patchChunk: string } {
  const absolutePath = path.resolve(worktreePath, ...relativePath.split('/'));
  let rawBuffer: Buffer;
  let totalBytes = 0;

  try {
    const stats = statSync(absolutePath);
    if (!stats.isFile()) {
      return {
        file: {
          path: relativePath,
          status: 'A',
          insertions: 0,
          deletions: 0,
          binary: false,
          untracked: true,
        },
        patchChunk: '',
      };
    }
    totalBytes = stats.size;
    rawBuffer = readFileSync(absolutePath);
  } catch {
    // Untracked file may have been removed between listing and reading.
    return {
      file: {
        path: relativePath,
        status: 'A',
        insertions: 0,
        deletions: 0,
        binary: false,
        untracked: true,
      },
      patchChunk: '',
    };
  }

  if (isBinaryBuffer(rawBuffer)) {
    return {
      file: {
        path: relativePath,
        status: 'A',
        insertions: 0,
        deletions: 0,
        binary: true,
        untracked: true,
      },
      patchChunk: [
        `diff --git a/${relativePath} b/${relativePath}`,
        'new file mode 100644',
        `Binary files /dev/null and b/${relativePath} differ (${totalBytes} bytes)`,
        '',
      ].join('\n'),
    };
  }

  const fullText = rawBuffer.toString('utf8');
  const fullLines = fullText.length === 0 ? [] : fullText.replace(/\r\n/gu, '\n').split('\n');
  if (fullLines.length > 0 && fullLines[fullLines.length - 1] === '') {
    fullLines.pop();
  }

  const slicedBuffer = rawBuffer.byteLength > maxBytes ? rawBuffer.subarray(0, maxBytes) : rawBuffer;
  const previewText = slicedBuffer.toString('utf8');
  const previewLines =
    previewText.length === 0 ? [] : previewText.replace(/\r\n/gu, '\n').split('\n');
  if (previewLines.length > 0 && previewLines[previewLines.length - 1] === '') {
    previewLines.pop();
  }

  const bodyLines = previewLines.map((line) => `+${line}`);
  if (rawBuffer.byteLength > maxBytes) {
    bodyLines.push(`+... [file preview truncated: ${rawBuffer.byteLength} bytes total]`);
  }

  const patchChunk = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`,
    `@@ -0,0 +1,${fullLines.length} @@`,
    ...bodyLines,
    '',
  ].join('\n');

  return {
    file: {
      path: relativePath,
      status: 'A',
      insertions: fullLines.length,
      deletions: 0,
      binary: false,
      untracked: true,
    },
    patchChunk,
  };
}

function truncatePatchByCodePoints(
  fullPatch: string,
  maxChars: number,
): { readonly patch: string; readonly truncated: boolean } {
  if (fullPatch.length <= maxChars) {
    return { patch: fullPatch, truncated: false };
  }

  const footer = `\n... [diff truncated: ${fullPatch.length} chars > ${maxChars} limit]`;
  const budget = Math.max(0, maxChars - footer.length);

  let prefix = '';
  for (const ch of fullPatch) {
    if (prefix.length + ch.length > budget) {
      break;
    }
    prefix += ch;
  }

  const combined = budget > 0 ? `${prefix}${footer}` : fullPatch.slice(0, maxChars);
  return {
    patch: combined.length <= maxChars ? combined : combined.slice(0, maxChars),
    truncated: true,
  };
}

function parseWorktreeListPorcelain(stdout: string): RegisteredWorktreeInfo[] {
  const entries: RegisteredWorktreeInfo[] = [];
  const blocks = stdout
    .replace(/\r\n/gu, '\n')
    .trim()
    .split(/\n{2,}/u)
    .filter((block) => block.trim().length > 0);

  for (const block of blocks) {
    let wtPath: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;
    let detached = false;
    let bare = false;
    let prunable = false;

    for (const rawLine of block.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('worktree ')) {
        wtPath = path.resolve(line.slice('worktree '.length).trim());
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'bare') {
        bare = true;
      } else if (line.startsWith('prunable')) {
        prunable = true;
      }
    }

    if (wtPath !== undefined) {
      entries.push({
        path: wtPath,
        head,
        branch,
        detached,
        bare,
        prunable,
      });
    }
  }

  return entries;
}

function extractConflictPathsFromOutput(output: string): string[] {
  const found = new Set<string>();
  const regex = /CONFLICT \([^)]+\): Merge conflict in (.+)$/gmu;
  let match: RegExpExecArray | null = regex.exec(output);
  while (match !== null) {
    const filePath = match[1]?.trim();
    if (filePath !== undefined && filePath.length > 0) {
      found.add(filePath);
    }
    match = regex.exec(output);
  }
  return Array.from(found);
}

export async function isGitRepository(
  dir: string,
  gitBin = 'git',
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): Promise<boolean> {
  const resolvedDir = path.resolve(dir);
  if (!existsSync(resolvedDir)) {
    return false;
  }
  try {
    const result = await execGit(resolvedDir, ['rev-parse', '--is-inside-work-tree'], {
      gitBin,
      timeoutMs,
    });
    return result.exitCode === 0 && result.stdout.trim() === 'true';
  } catch {
    // Non-git directory or unavailable git executable evaluates to false.
    return false;
  }
}

export class GitWorktreeManager {
  readonly projectRoot: string;
  readonly runId: string;
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly baseBranch: string | undefined;
  readonly gitBin: string;
  readonly gitTimeoutMs: number;
  readonly commitAuthorName: string;
  readonly commitAuthorEmail: string;

  private readonly activeWorktrees = new Map<string, InternalWorktreeRecord>();

  constructor(options: GitWorktreeManagerOptionsInput) {
    const validated = GitWorktreeManagerOptionsSchema.parse(options);
    assertGitRefSegmentSafe(validated.runId, 'runId');

    this.projectRoot = path.resolve(validated.projectRoot);
    this.runId = validated.runId;
    this.stateDir = path.isAbsolute(validated.stateDir)
      ? path.resolve(validated.stateDir)
      : path.resolve(this.projectRoot, validated.stateDir);
    this.worktreesDir =
      validated.worktreesDir !== undefined
        ? path.isAbsolute(validated.worktreesDir)
          ? path.resolve(validated.worktreesDir)
          : path.resolve(this.projectRoot, validated.worktreesDir)
        : path.join(this.stateDir, 'runs', this.runId, 'worktrees');
    this.baseBranch = validated.baseBranch;
    this.gitBin = validated.gitBin;
    this.gitTimeoutMs = validated.gitTimeoutMs;
    this.commitAuthorName = validated.commitAuthorName;
    this.commitAuthorEmail = validated.commitAuthorEmail;
  }

  static isGitRepository(dir: string, gitBin = 'git'): Promise<boolean> {
    return isGitRepository(dir, gitBin);
  }

  getWorktreeId(taskId: string, attempt: number): string {
    const validated = CreateWorktreeInputSchema.parse({ taskId, attempt });
    return `${validated.taskId}-a${validated.attempt}`;
  }

  getWorktreePath(taskId: string, attempt: number): string {
    return path.join(this.worktreesDir, this.getWorktreeId(taskId, attempt));
  }

  getBranchName(taskId: string, attempt: number): string {
    const worktreeId = this.getWorktreeId(taskId, attempt);
    assertGitRefSegmentSafe(worktreeId, 'worktreeId');
    return `${WORKTREE_BRANCH_PREFIX}/${this.runId}/${worktreeId}`;
  }

  getActiveWorktrees(): GitWorktreeHandle[] {
    return Array.from(this.activeWorktrees.values()).map((record) => record.handle);
  }

  getMergeQueueDepth(): number {
    const key = getRepoLockKey(this.projectRoot);
    return SHARED_REPO_LOCKS.get(key)?.mergeMutex.depth ?? 0;
  }

  async verifyRepository(): Promise<GitRepositoryInfo> {
    if (!existsSync(this.projectRoot)) {
      throw new GitWorktreeError(
        'NOT_A_GIT_REPO',
        `Project root does not exist: "${this.projectRoot}"`,
      );
    }

    const [revParseRes, statusRes] = await Promise.all([
      this.git(this.projectRoot, [
        'rev-parse',
        '--is-inside-work-tree',
        '--show-toplevel',
        '--git-dir',
      ]),
      this.git(this.projectRoot, [
        '-c',
        'core.quotepath=false',
        'status',
        '--porcelain=v2',
        '--branch',
        '--untracked-files=no',
      ]),
    ]);

    const revLines = revParseRes.stdout
      .replace(/\r\n/gu, '\n')
      .trim()
      .split('\n')
      .map((line) => line.trim());

    if (revParseRes.exitCode !== 0 || revLines[0] !== 'true' || !revLines[1] || !revLines[2]) {
      throw new GitWorktreeError(
        'NOT_A_GIT_REPO',
        `Directory is not inside a Git working tree: "${this.projectRoot}"`,
        {
          command: formatGitCommand(this.gitBin, revParseRes.args),
          exitCode: revParseRes.exitCode,
          stdout: revParseRes.stdout,
          stderr: revParseRes.stderr,
        },
      );
    }

    if (statusRes.exitCode !== 0) {
      throw new GitWorktreeError(
        'GIT_COMMAND_FAILED',
        `Failed to inspect Git repository status: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
        {
          command: formatGitCommand(this.gitBin, statusRes.args),
          exitCode: statusRes.exitCode,
          stdout: statusRes.stdout,
          stderr: statusRes.stderr,
        },
      );
    }

    const repoRoot = path.resolve(revLines[1]);
    const gitDir = path.isAbsolute(revLines[2])
      ? path.resolve(revLines[2])
      : path.resolve(this.projectRoot, revLines[2]);

    let headCommit = '';
    let currentBranch = 'HEAD';
    let isTrackedClean = true;

    for (const rawLine of statusRes.stdout.replace(/\r\n/gu, '\n').split('\n')) {
      if (rawLine.length === 0) {
        continue;
      }
      if (rawLine.startsWith('# branch.oid ')) {
        headCommit = rawLine.slice('# branch.oid '.length).trim();
      } else if (rawLine.startsWith('# branch.head ')) {
        const parsedBranch = rawLine.slice('# branch.head '.length).trim();
        currentBranch = parsedBranch === '(detached)' ? 'HEAD' : parsedBranch;
      } else if (!rawLine.startsWith('#')) {
        isTrackedClean = false;
      }
    }

    if (headCommit.length === 0 || headCommit === '(initial)') {
      throw new GitWorktreeError(
        'NO_HEAD_COMMIT',
        `Git repository at "${this.projectRoot}" has no HEAD commit yet; create an initial commit before using worktrees`,
        {
          command: formatGitCommand(this.gitBin, statusRes.args),
          exitCode: statusRes.exitCode,
          stdout: statusRes.stdout,
          stderr: statusRes.stderr,
        },
      );
    }

    const hasMergeHead = existsSync(path.join(gitDir, 'MERGE_HEAD'));

    return {
      repoRoot,
      currentBranch,
      headCommit,
      isTrackedClean,
      hasMergeHead,
    };
  }

  async listRegisteredWorktrees(): Promise<RegisteredWorktreeInfo[]> {
    const result = await this.gitOrThrow(this.projectRoot, ['worktree', 'list', '--porcelain']);
    return parseWorktreeListPorcelain(result.stdout);
  }

  async listRunBranches(): Promise<string[]> {
    const prefix = `${WORKTREE_BRANCH_PREFIX}/${this.runId}/`;
    const result = await this.gitOrThrow(this.projectRoot, [
      'for-each-ref',
      '--format=%(refname:short)',
      `refs/heads/${prefix}`,
    ]);
    return result.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .sort();
  }

  async createWorktree(input: CreateWorktreeInput): Promise<GitWorktreeHandle> {
    const validated = CreateWorktreeInputSchema.parse(input);
    const worktreeId = `${validated.taskId}-a${validated.attempt}`;
    assertGitRefSegmentSafe(worktreeId, 'worktreeId');

    const worktreePath = path.join(this.worktreesDir, worktreeId);
    const branchName = `${WORKTREE_BRANCH_PREFIX}/${this.runId}/${worktreeId}`;

    return this.withRepoMutex(async () => {
      if (this.activeWorktrees.has(worktreeId)) {
        throw new GitWorktreeError(
          'WORKTREE_ALREADY_EXISTS',
          `Active worktree "${worktreeId}" already exists for run "${this.runId}"`,
        );
      }

      const repoInfo = await this.verifyRepository();
      const baseRef = validated.baseRef ?? this.baseBranch ?? repoInfo.currentBranch;
      let baseCommit: string;
      if (baseRef === repoInfo.currentBranch || baseRef === 'HEAD' || baseRef === repoInfo.headCommit) {
        baseCommit = repoInfo.headCommit;
      } else {
        const resolvedBase = await this.git(this.projectRoot, [
          'rev-parse',
          '--verify',
          `${baseRef}^{commit}`,
        ]);
        if (resolvedBase.exitCode !== 0) {
          throw new GitWorktreeError(
            'GIT_COMMAND_FAILED',
            `Failed to resolve base ref "${baseRef}" to a valid commit`,
            {
              command: formatGitCommand(this.gitBin, resolvedBase.args),
              exitCode: resolvedBase.exitCode,
              stdout: resolvedBase.stdout,
              stderr: resolvedBase.stderr,
            },
          );
        }
        baseCommit = resolvedBase.stdout.trim();
      }

      if (existsSync(worktreePath)) {
        throw new GitWorktreeError(
          'WORKTREE_ALREADY_EXISTS',
          `Worktree directory already exists on disk: "${worktreePath}"`,
        );
      }

      mkdirSync(this.worktreesDir, { recursive: true });

      const addResult = await this.git(this.projectRoot, [
        'worktree',
        'add',
        '-b',
        branchName,
        worktreePath,
        baseCommit,
      ]);
      if (addResult.exitCode !== 0) {
        const combinedErr = `${addResult.stderr}\n${addResult.stdout}`;
        if (/branch named .+ already exists/iu.test(combinedErr)) {
          throw new GitWorktreeError(
            'WORKTREE_ALREADY_EXISTS',
            `Worktree branch already exists: "${branchName}"`,
            {
              command: formatGitCommand(this.gitBin, addResult.args),
              exitCode: addResult.exitCode,
              stdout: addResult.stdout,
              stderr: addResult.stderr,
            },
          );
        }
        // Best-effort cleanup if git worktree add failed partway through.
        await this.forceRemoveWorktreeArtifacts(worktreePath, branchName);
        throw new GitWorktreeError(
          'GIT_COMMAND_FAILED',
          `Failed to create worktree "${worktreeId}" at "${worktreePath}": ${addResult.stderr.trim() || addResult.stdout.trim()}`,
          {
            command: formatGitCommand(this.gitBin, addResult.args),
            exitCode: addResult.exitCode,
            stdout: addResult.stdout,
            stderr: addResult.stderr,
          },
        );
      }

      const createdAt = new Date().toISOString();
      const record: InternalWorktreeRecord = {
        worktreeId,
        runId: this.runId,
        taskId: validated.taskId,
        attempt: validated.attempt,
        worktreePath,
        branchName,
        baseRef,
        baseCommit,
        createdAt,
        released: false,
        handle: {
          worktreeId,
          runId: this.runId,
          taskId: validated.taskId,
          attempt: validated.attempt,
          worktreePath,
          branchName,
          baseRef,
          baseCommit,
          createdAt,
          get released(): boolean {
            return record.released;
          },
        },
      };

      this.activeWorktrees.set(worktreeId, record);
      return record.handle;
    });
  }

  async withWorktree<T>(
    input: CreateWorktreeInput,
    runner: (handle: GitWorktreeHandle) => Promise<T>,
  ): Promise<T> {
    const handle = await this.createWorktree(input);
    try {
      return await runner(handle);
    } finally {
      await this.cleanupWorktree(handle);
    }
  }

  async extractDiffSummary(
    handleOrId: GitWorktreeHandle | string,
    options?: DiffSummaryOptions,
  ): Promise<WorktreeDiffSummary> {
    const record = this.requireActiveRecord(handleOrId);
    const validatedOptions = DiffSummaryOptionsSchema.parse(options ?? {});

    const [nameStatusRes, numstatRes, trackedPatchRes, untrackedRes] = await Promise.all([
      this.gitOrThrow(record.worktreePath, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-status',
        '-z',
        '--no-renames',
        record.baseCommit,
      ]),
      this.gitOrThrow(record.worktreePath, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--numstat',
        '-z',
        '--no-renames',
        record.baseCommit,
      ]),
      this.gitOrThrow(record.worktreePath, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-color',
        '--no-renames',
        record.baseCommit,
      ]),
      validatedOptions.includeUntracked
        ? this.gitOrThrow(record.worktreePath, [
            '-c',
            'core.quotepath=false',
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
          ])
        : Promise.resolve<GitCommandResult>({
            exitCode: 0,
            stdout: '',
            stderr: '',
            args: [],
          }),
    ]);

    const statusMap = parseNulTerminatedNameStatus(nameStatusRes.stdout);
    const numstatMap = parseNulTerminatedNumstat(numstatRes.stdout);

    const files: WorktreeChangedFile[] = [];
    const seenPaths = new Set<string>();

    for (const [filePath, info] of statusMap.entries()) {
      seenPaths.add(filePath);
      const stats = numstatMap.get(filePath);
      const entry: WorktreeChangedFile =
        info.previousPath !== undefined
          ? {
              path: filePath,
              status: info.status,
              insertions: stats?.insertions ?? 0,
              deletions: stats?.deletions ?? 0,
              binary: stats?.binary ?? false,
              untracked: false,
              previousPath: info.previousPath,
            }
          : {
              path: filePath,
              status: info.status,
              insertions: stats?.insertions ?? 0,
              deletions: stats?.deletions ?? 0,
              binary: stats?.binary ?? false,
              untracked: false,
            };
      files.push(entry);
    }

    const patchSections: string[] = [];
    if (trackedPatchRes.stdout.length > 0) {
      patchSections.push(trackedPatchRes.stdout.trimEnd());
    }

    if (validatedOptions.includeUntracked && untrackedRes.stdout.length > 0) {
      const untrackedPaths = untrackedRes.stdout
        .split('\0')
        .filter((entry) => entry.length > 0)
        .sort();

      for (const relPath of untrackedPaths) {
        if (seenPaths.has(relPath)) {
          continue;
        }
        seenPaths.add(relPath);
        const built = buildUntrackedFileDiff(
          record.worktreePath,
          relPath,
          validatedOptions.maxUntrackedFileBytes,
        );
        files.push(built.file);
        if (built.patchChunk.length > 0) {
          patchSections.push(built.patchChunk.trimEnd());
        }
      }
    }

    files.sort((left, right) => left.path.localeCompare(right.path));

    let totalInsertions = 0;
    let totalDeletions = 0;
    for (const file of files) {
      totalInsertions += file.insertions;
      totalDeletions += file.deletions;
    }

    const fullPatch = patchSections.join('\n\n');
    const { patch, truncated } = truncatePatchByCodePoints(
      fullPatch,
      validatedOptions.maxPatchChars,
    );

    const fileListPreview = files
      .slice(0, 12)
      .map((file) => `${file.status} ${file.path}`)
      .join(', ');
    const overflowSuffix = files.length > 12 ? ` (+${files.length - 12} more)` : '';
    const statSummary =
      files.length === 0
        ? 'No changes'
        : `${files.length} file(s) changed (+${totalInsertions} / -${totalDeletions}): ${fileListPreview}${overflowSuffix}`;

    return {
      worktreeId: record.worktreeId,
      taskId: record.taskId,
      attempt: record.attempt,
      branchName: record.branchName,
      baseCommit: record.baseCommit,
      files,
      totalFilesChanged: files.length,
      totalInsertions,
      totalDeletions,
      statSummary,
      patch,
      totalPatchChars: fullPatch.length,
      truncated,
      hasChanges: files.length > 0,
    };
  }

  async mergeWorktree(
    handleOrId: GitWorktreeHandle | string,
    options: MergeWorktreeOptions,
  ): Promise<MergeWorktreeResult> {
    const validated = MergeWorktreeOptionsSchema.parse(options);
    const { gate1Passed, blindQaPassed, blindQaDisabled } = validated.verification;
    if (!gate1Passed || (!blindQaDisabled && blindQaPassed !== true)) {
      throw new GitWorktreeError(
        'VERIFICATION_REQUIRED',
        'Cannot merge worktree before Gate 1 and Gate 2 (Blind QA) verification pass (or Blind QA is explicitly disabled)',
      );
    }

    const record = this.requireActiveRecord(handleOrId);

    try {
      return await this.withMergeMutex(async () => {
        const worktreeCommit = await this.commitWorktreeChangesIfNeeded(
          record,
          validated.commitMessage ?? `agentboss(${record.taskId}): attempt ${record.attempt}`,
          validated.writeScope,
        );

        return this.withRepoMutex(async () => {
          const repoInfo = await this.verifyRepository();
          if (repoInfo.hasMergeHead) {
            throw new GitWorktreeError(
              'DIRTY_MAIN_REPO',
              'Main repository already has an unfinished merge (MERGE_HEAD exists)',
            );
          }
          if (!repoInfo.isTrackedClean) {
            throw new GitWorktreeError(
              'DIRTY_MAIN_REPO',
              'Main repository has uncommitted tracked modifications; refusing to merge worktree',
            );
          }
          if (this.baseBranch !== undefined && repoInfo.currentBranch !== this.baseBranch) {
            throw new GitWorktreeError(
              'BASE_BRANCH_MISMATCH',
              `Expected main repository on branch "${this.baseBranch}", but found "${repoInfo.currentBranch}"`,
            );
          }

          const baseHeadBefore = repoInfo.headCommit;
          const targetBranch = repoInfo.currentBranch;

          // If the worktree HEAD is identical to its baseCommit, no changes were produced.
          if (worktreeCommit === record.baseCommit) {
            return {
              merged: true,
              status: 'NO_CHANGES',
              worktreeId: record.worktreeId,
              taskId: record.taskId,
              attempt: record.attempt,
              branchName: record.branchName,
              targetBranch,
              baseHeadBefore,
              baseHeadAfter: baseHeadBefore,
              worktreeCommit,
              mergeCommit: undefined,
              filesChanged: [],
              conflictedFiles: [],
              reason: 'Worktree produced no file changes relative to base commit',
            };
          }

          const mergeMessage =
            validated.mergeMessage ??
            `merge(agentboss): ${record.taskId} attempt ${record.attempt} (${record.branchName})`;

          const mergeRes = await this.git(this.projectRoot, [
            '-c',
            `user.name=${this.commitAuthorName}`,
            '-c',
            `user.email=${this.commitAuthorEmail}`,
            '-c',
            'core.quotepath=false',
            'merge',
            '--no-ff',
            '--no-edit',
            '-m',
            mergeMessage,
            record.branchName,
          ]);

          if (mergeRes.exitCode === 0) {
            const mergeCommitRes = await this.gitOrThrow(this.projectRoot, ['rev-parse', 'HEAD']);
            const mergeCommit = mergeCommitRes.stdout.trim();
            const changedRes = await this.gitOrThrow(this.projectRoot, [
              '-c',
              'core.quotepath=false',
              'diff',
              '--name-only',
              baseHeadBefore,
              mergeCommit,
            ]);
            const filesChanged = changedRes.stdout
              .split(/\r?\n/u)
              .map((line) => line.trim())
              .filter((line) => line.length > 0)
              .sort();

            return {
              merged: true,
              status: 'MERGED',
              worktreeId: record.worktreeId,
              taskId: record.taskId,
              attempt: record.attempt,
              branchName: record.branchName,
              targetBranch,
              baseHeadBefore,
              baseHeadAfter: mergeCommit,
              worktreeCommit,
              mergeCommit,
              filesChanged,
              conflictedFiles: [],
              reason: undefined,
            };
          }

          // Inspect conflict state before rolling back.
          const unmergedRes = await this.git(this.projectRoot, [
            '-c',
            'core.quotepath=false',
            'diff',
            '--name-only',
            '--diff-filter=U',
          ]);
          const mergeHeadCheck = await this.git(this.projectRoot, [
            'rev-parse',
            '-q',
            '--verify',
            'MERGE_HEAD',
          ]);
          const combinedOutput = `${mergeRes.stdout}\n${mergeRes.stderr}`;
          const unmergedFiles = unmergedRes.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          const conflictSet = new Set<string>([
            ...unmergedFiles,
            ...extractConflictPathsFromOutput(combinedOutput),
          ]);
          const isConflict =
            mergeHeadCheck.exitCode === 0 ||
            conflictSet.size > 0 ||
            /CONFLICT|Automatic merge failed/u.test(combinedOutput);

          await this.abortFailedMerge();

          const headAfterRes = await this.gitOrThrow(this.projectRoot, ['rev-parse', 'HEAD']);
          const baseHeadAfter = headAfterRes.stdout.trim();

          if (isConflict) {
            const conflictedFiles = Array.from(conflictSet).sort();
            return {
              merged: false,
              status: 'CONFLICT',
              worktreeId: record.worktreeId,
              taskId: record.taskId,
              attempt: record.attempt,
              branchName: record.branchName,
              targetBranch,
              baseHeadBefore,
              baseHeadAfter,
              worktreeCommit,
              mergeCommit: undefined,
              filesChanged: [],
              conflictedFiles,
              reason:
                conflictedFiles.length > 0
                  ? `Merge conflict in ${conflictedFiles.join(', ')}; main branch rolled back cleanly`
                  : `Merge conflict detected (${mergeRes.stderr.trim() || mergeRes.stdout.trim()}); main branch rolled back cleanly`,
            };
          }

          const isUntrackedOverwrite = /would be overwritten by merge/iu.test(combinedOutput);
          if (isUntrackedOverwrite) {
            throw new GitWorktreeError(
              'DIRTY_MAIN_REPO',
              `Main repository contains untracked files that would be overwritten by merge: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
              {
                command: formatGitCommand(this.gitBin, mergeRes.args),
                exitCode: mergeRes.exitCode,
                stdout: mergeRes.stdout,
                stderr: mergeRes.stderr,
              },
            );
          }

          throw new GitWorktreeError(
            'GIT_COMMAND_FAILED',
            `git merge --no-ff failed unexpectedly: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
            {
              command: formatGitCommand(this.gitBin, mergeRes.args),
              exitCode: mergeRes.exitCode,
              stdout: mergeRes.stdout,
              stderr: mergeRes.stderr,
            },
          );
        });
      });
    } finally {
      if (validated.cleanupOnFinish) {
        await this.cleanupWorktree(record.handle);
      }
    }
  }

  async cleanupWorktree(handleOrId: GitWorktreeHandle | string): Promise<void> {
    const worktreeId = typeof handleOrId === 'string' ? handleOrId : handleOrId.worktreeId;
    const record = this.activeWorktrees.get(worktreeId);

    const worktreePath =
      record?.worktreePath ??
      (typeof handleOrId === 'string'
        ? path.join(this.worktreesDir, worktreeId)
        : handleOrId.worktreePath);
    const branchName =
      record?.branchName ??
      (typeof handleOrId === 'string'
        ? `${WORKTREE_BRANCH_PREFIX}/${this.runId}/${worktreeId}`
        : handleOrId.branchName);

    await this.withRepoMutex(async () => {
      try {
        await this.forceRemoveWorktreeArtifacts(worktreePath, branchName);
      } finally {
        if (record !== undefined) {
          record.released = true;
          this.activeWorktrees.delete(worktreeId);
        }
      }
    });
  }

  async cleanupAll(): Promise<void> {
    const records = Array.from(this.activeWorktrees.values());
    const errors: unknown[] = [];

    for (const record of records) {
      try {
        await this.cleanupWorktree(record.handle);
      } catch (error) {
        errors.push(error);
      }
    }

    // Also prune any stale worktree metadata or orphaned run branches in the repository.
    if (await isGitRepository(this.projectRoot, this.gitBin, this.gitTimeoutMs)) {
      await this.withRepoMutex(async () => {
        await this.git(this.projectRoot, ['worktree', 'prune']);
        const runBranches = await this.listRunBranches();
        for (const branch of runBranches) {
          await this.git(this.projectRoot, ['branch', '-D', branch]);
        }
      });
    }

    if (errors.length > 0) {
      const firstError = errors[0];
      throw firstError instanceof Error
        ? firstError
        : new Error(`Failed to clean up ${errors.length} worktree(s)`);
    }
  }

  private requireActiveRecord(handleOrId: GitWorktreeHandle | string): InternalWorktreeRecord {
    const worktreeId = typeof handleOrId === 'string' ? handleOrId : handleOrId.worktreeId;
    if (typeof handleOrId !== 'string' && handleOrId.released) {
      throw new GitWorktreeError(
        'WORKTREE_RELEASED',
        `Worktree "${worktreeId}" has already been cleaned up and released`,
      );
    }
    const record = this.activeWorktrees.get(worktreeId);
    if (record === undefined) {
      throw new GitWorktreeError(
        'WORKTREE_NOT_FOUND',
        `Active worktree "${worktreeId}" was not found in run "${this.runId}"`,
      );
    }
    if (record.released) {
      throw new GitWorktreeError(
        'WORKTREE_RELEASED',
        `Worktree "${worktreeId}" has already been cleaned up and released`,
      );
    }
    return record;
  }

  /**
   * Audits ALL created, modified, deleted, or committed paths inside the worktree
   * against the task's declared writeScope (catches out-of-scope edits from run_command / external CLIs).
   */
  async auditWorktreeWriteScope(
    handleOrId: GitWorktreeHandle | string,
    writeScope: readonly string[],
  ): Promise<WorktreeWriteScopeAuditResult> {
    const record = this.requireActiveRecord(handleOrId);
    const changedPaths = await this.collectAllWorktreeChangedPaths(record);
    const inScopeFiles: string[] = [];
    const outOfScopeFiles: string[] = [];

    for (const relPath of changedPaths) {
      if (isPathInWriteScope(relPath, writeScope)) {
        inScopeFiles.push(relPath);
      } else {
        outOfScopeFiles.push(relPath);
      }
    }

    inScopeFiles.sort();
    outOfScopeFiles.sort();
    return {
      ok: outOfScopeFiles.length === 0,
      inScopeFiles,
      outOfScopeFiles,
    };
  }

  /**
   * Cleans up stale MERGE_HEAD, orphaned worktree directories, and leftover run branches
   * before resuming a crashed run (Audit Hardening #4).
   */
  async recoverStaleRunState(): Promise<void> {
    if (!(await isGitRepository(this.projectRoot, this.gitBin, this.gitTimeoutMs))) {
      return;
    }
    await this.withRepoMutex(async () => {
      await this.abortFailedMerge();
      await this.git(this.projectRoot, ['worktree', 'prune']);
      const runBranches = await this.listRunBranches();
      for (const branch of runBranches) {
        await this.git(this.projectRoot, ['branch', '-D', branch]);
      }
      if (existsSync(this.worktreesDir)) {
        rmSync(this.worktreesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  }

  private async collectAllWorktreeChangedPaths(record: InternalWorktreeRecord): Promise<string[]> {
    const pathSet = new Set<string>();

    const statusRes = await this.gitOrThrow(record.worktreePath, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain',
      '-uall',
    ]);
    for (const rawLine of statusRes.stdout.split(/\r?\n/u)) {
      if (rawLine.length < 4) {
        continue;
      }
      const pathPart = rawLine.slice(3).trim();
      const arrowIdx = pathPart.indexOf(' -> ');
      const cleaned = (arrowIdx >= 0 ? pathPart.slice(arrowIdx + 4) : pathPart)
        .replace(/^"(.*)"$/u, '$1')
        .replaceAll('\\', '/');
      if (cleaned.length > 0) {
        pathSet.add(cleaned);
      }
    }

    const headRes = await this.gitOrThrow(record.worktreePath, ['rev-parse', 'HEAD']);
    const currentHead = headRes.stdout.trim();
    if (currentHead !== record.baseCommit) {
      const committedRes = await this.gitOrThrow(record.worktreePath, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-only',
        record.baseCommit,
        currentHead,
      ]);
      for (const line of committedRes.stdout.split(/\r?\n/u)) {
        const cleaned = line.trim().replaceAll('\\', '/');
        if (cleaned.length > 0) {
          pathSet.add(cleaned);
        }
      }
    }

    return Array.from(pathSet).sort();
  }

  private async commitWorktreeChangesIfNeeded(
    record: InternalWorktreeRecord,
    commitMessage: string,
    allowedWriteScope?: readonly string[],
  ): Promise<string> {
    const statusRes = await this.gitOrThrow(record.worktreePath, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain',
      '-uall',
    ]);

    if (allowedWriteScope !== undefined && allowedWriteScope.length > 0) {
      const audit = await this.auditWorktreeWriteScope(record.handle, allowedWriteScope);
      if (!audit.ok) {
        throw new GitWorktreeError(
          'WRITE_SCOPE_VIOLATION',
          `Worktree "${record.worktreeId}" modified file(s) outside declared writeScope: ${audit.outOfScopeFiles.slice(0, 5).join(', ')}`,
        );
      }
    }

    if (statusRes.stdout.trim().length > 0) {
      if (allowedWriteScope !== undefined && allowedWriteScope.length > 0) {
        const unstagedPaths: string[] = [];
        for (const rawLine of statusRes.stdout.split(/\r?\n/u)) {
          if (rawLine.length < 4) {
            continue;
          }
          const pathPart = rawLine.slice(3).trim();
          const arrowIdx = pathPart.indexOf(' -> ');
          const cleaned = (arrowIdx >= 0 ? pathPart.slice(arrowIdx + 4) : pathPart)
            .replace(/^"(.*)"$/u, '$1')
            .replaceAll('\\', '/');
          if (cleaned.length > 0) {
            unstagedPaths.push(cleaned);
          }
        }
        if (unstagedPaths.length > 0) {
          await this.gitOrThrow(record.worktreePath, ['add', '--', ...unstagedPaths]);
        }
      } else {
        await this.gitOrThrow(record.worktreePath, ['add', '-A']);
      }
      const commitRes = await this.git(record.worktreePath, [
        '-c',
        `user.name=${this.commitAuthorName}`,
        '-c',
        `user.email=${this.commitAuthorEmail}`,
        'commit',
        '-m',
        commitMessage,
      ]);
      const combined = `${commitRes.stdout}\n${commitRes.stderr}`;
      if (commitRes.exitCode !== 0 && !/nothing to commit/iu.test(combined)) {
        throw new GitWorktreeError(
          'GIT_COMMAND_FAILED',
          `Failed to commit worktree changes: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
          {
            command: formatGitCommand(this.gitBin, commitRes.args),
            exitCode: commitRes.exitCode,
            stdout: commitRes.stdout,
            stderr: commitRes.stderr,
          },
        );
      }
    }

    const headRes = await this.gitOrThrow(record.worktreePath, ['rev-parse', 'HEAD']);
    return headRes.stdout.trim();
  }

  private async abortFailedMerge(): Promise<void> {
    const mergeHeadCheck = await this.git(this.projectRoot, [
      'rev-parse',
      '-q',
      '--verify',
      'MERGE_HEAD',
    ]);
    if (mergeHeadCheck.exitCode === 0) {
      const abortRes = await this.git(this.projectRoot, ['merge', '--abort']);
      if (abortRes.exitCode !== 0) {
        await this.git(this.projectRoot, ['reset', '--merge']);
      }
    } else {
      const trackedStatus = await this.git(this.projectRoot, [
        'status',
        '--porcelain',
        '--untracked-files=no',
      ]);
      if (trackedStatus.exitCode === 0 && trackedStatus.stdout.trim().length > 0) {
        await this.git(this.projectRoot, ['reset', '--merge']);
      }
    }
  }

  private async forceRemoveWorktreeArtifacts(
    worktreePath: string,
    branchName: string,
  ): Promise<void> {
    const repoExists = existsSync(this.projectRoot);
    let removedCleanly = false;
    if (repoExists && existsSync(worktreePath)) {
      const removeRes = await this.git(this.projectRoot, [
        'worktree',
        'remove',
        '--force',
        worktreePath,
      ]);
      removedCleanly = removeRes.exitCode === 0;
    }

    // Guarantee directory removal even if git worktree remove failed (e.g., partial create or Windows lock retry).
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    if (repoExists) {
      if (!removedCleanly) {
        await this.git(this.projectRoot, ['worktree', 'prune']);
      }
      await this.git(this.projectRoot, ['branch', '-D', branchName]);
    }
  }

  private async withRepoMutex<T>(fn: () => Promise<T>): Promise<T> {
    const key = getRepoLockKey(this.projectRoot);
    const locks = acquireSharedRepoLocks(key);
    try {
      return await locks.repoMutex.runExclusive(fn);
    } finally {
      maybePruneSharedRepoLocks(key, locks);
    }
  }

  private async withMergeMutex<T>(fn: () => Promise<T>): Promise<T> {
    const key = getRepoLockKey(this.projectRoot);
    const locks = acquireSharedRepoLocks(key);
    try {
      return await locks.mergeMutex.runExclusive(fn);
    } finally {
      maybePruneSharedRepoLocks(key, locks);
    }
  }

  private git(cwd: string, args: readonly string[]): Promise<GitCommandResult> {
    return execGit(cwd, args, {
      gitBin: this.gitBin,
      timeoutMs: this.gitTimeoutMs,
    });
  }

  private async gitOrThrow(cwd: string, args: readonly string[]): Promise<GitCommandResult> {
    const result = await this.git(cwd, args);
    if (result.exitCode !== 0) {
      throw new GitWorktreeError(
        'GIT_COMMAND_FAILED',
        `Git command failed (${formatGitCommand(this.gitBin, args)}): ${result.stderr.trim() || result.stdout.trim()}`,
        {
          command: formatGitCommand(this.gitBin, args),
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        },
      );
    }
    return result;
  }
}
