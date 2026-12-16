import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GitWorktreeError,
  GitWorktreeManager,
  isGitRepository,
  type GitWorktreeHandle,
  type MergeWorktreeResult,
} from '../src/index.js';

function runGitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m7-${prefix}-`));
}

function createTempGitRepo(
  prefix: string,
  initialFiles: Readonly<Record<string, string>> = {
    'README.md': '# Demo Repo\n',
    'src/shared.ts': 'export const VERSION = "1.0.0";\nexport const MODE = "init";\n',
  },
): { repoDir: string; cleanup: () => void } {
  const repoDir = createTempDir(prefix);
  try {
    runGitSync(repoDir, ['init', '-b', 'main']);
  } catch {
    // Fallback for older git builds without `git init -b`.
    runGitSync(repoDir, ['init']);
    runGitSync(repoDir, ['checkout', '-b', 'main']);
  }
  runGitSync(repoDir, ['config', 'core.autocrlf', 'false']);

  for (const [relativePath, content] of Object.entries(initialFiles)) {
    const absolutePath = path.join(repoDir, ...relativePath.split('/'));
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, 'utf8');
  }

  runGitSync(repoDir, ['add', '-A']);
  runGitSync(repoDir, [
    '-c',
    'user.name=Test Author',
    '-c',
    'user.email=test@agentboss.local',
    'commit',
    '-m',
    'chore: initial commit',
  ]);

  return {
    repoDir,
    cleanup: () => {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function writeRepoFile(rootDir: string, relativePath: string, content: string): void {
  const absolutePath = path.join(rootDir, ...relativePath.split('/'));
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, 'utf8');
}

function readRepoFile(rootDir: string, relativePath: string): string {
  return readFileSync(path.join(rootDir, ...relativePath.split('/')), 'utf8');
}

function getMergeCommitParents(repoDir: string, commitSha: string): string[] {
  const raw = runGitSync(repoDir, ['rev-list', '--parents', '-n', '1', commitSha]);
  return raw.split(/\s+/u).slice(1);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('Milestone 7: Git repository validation and worktree creation', () => {
  it('validates real Git repositories and rejects non-Git or commitless repos', async () => {
    const plainDir = createTempDir('non-git');
    const emptyGitDir = createTempDir('empty-git');

    try {
      assert.equal(await isGitRepository(plainDir), false);

      const nonGitManager = new GitWorktreeManager({
        projectRoot: plainDir,
        runId: 'run-non-git',
      });
      await assert.rejects(
        () => nonGitManager.verifyRepository(),
        (error: unknown) => {
          assert.ok(error instanceof GitWorktreeError);
          assert.equal(error.code, 'NOT_A_GIT_REPO');
          return true;
        },
      );

      runGitSync(emptyGitDir, ['init']);
      assert.equal(await isGitRepository(emptyGitDir), true);

      const emptyManager = new GitWorktreeManager({
        projectRoot: emptyGitDir,
        runId: 'run-empty-git',
      });
      await assert.rejects(
        () => emptyManager.createWorktree({ taskId: 'task-1', attempt: 1 }),
        (error: unknown) => {
          assert.ok(error instanceof GitWorktreeError);
          assert.equal(error.code, 'NO_HEAD_COMMIT');
          return true;
        },
      );
    } finally {
      rmSync(plainDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(emptyGitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('creates isolated parallel worktrees with deterministic paths and branch names', async () => {
    const { repoDir, cleanup } = createTempGitRepo('parallel-create');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-iso-01',
    });

    try {
      const [wtA, wtB] = await Promise.all([
        manager.createWorktree({ taskId: 'task-a', attempt: 1 }),
        manager.createWorktree({ taskId: 'task-b', attempt: 1 }),
      ]);

      assert.equal(
        wtA.worktreePath,
        path.join(repoDir, '.agentboss', 'runs', 'run-iso-01', 'worktrees', 'task-a-a1'),
      );
      assert.equal(wtA.branchName, 'agentboss/run-iso-01/task-a-a1');
      assert.equal(
        wtB.worktreePath,
        path.join(repoDir, '.agentboss', 'runs', 'run-iso-01', 'worktrees', 'task-b-a1'),
      );
      assert.equal(wtB.branchName, 'agentboss/run-iso-01/task-b-a1');
      assert.equal(existsSync(wtA.worktreePath), true);
      assert.equal(existsSync(wtB.worktreePath), true);
      assert.equal(manager.getActiveWorktrees().length, 2);

      // Edits in wtA must be physically isolated from wtB and main repo.
      writeRepoFile(wtA.worktreePath, 'src/only-a.ts', 'export const A = 1;\n');
      assert.equal(existsSync(path.join(wtB.worktreePath, 'src', 'only-a.ts')), false);
      assert.equal(existsSync(path.join(repoDir, 'src', 'only-a.ts')), false);

      // Duplicate active (taskId, attempt) must be rejected.
      await assert.rejects(
        () => manager.createWorktree({ taskId: 'task-a', attempt: 1 }),
        (error: unknown) => {
          assert.ok(error instanceof GitWorktreeError);
          assert.equal(error.code, 'WORKTREE_ALREADY_EXISTS');
          return true;
        },
      );
    } finally {
      await manager.cleanupAll();
      assert.equal(manager.getActiveWorktrees().length, 0);
      const registered = await manager.listRegisteredWorktrees();
      assert.equal(registered.length, 1);
      assert.deepEqual(await manager.listRunBranches(), []);
      cleanup();
    }
  });
});

describe('Milestone 7: Read-only Diff summary extraction for Blind QA', () => {
  it('extracts tracked modifications, deletions, and untracked files without mutating git index', async () => {
    const { repoDir, cleanup } = createTempGitRepo('diff-extract', {
      'src/keep.ts': 'export const value = 1;\n',
      'src/remove-me.ts': 'export const obsolete = true;\n',
    });
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-diff-01',
    });

    try {
      await manager.withWorktree({ taskId: 'task-diff', attempt: 1 }, async (wt) => {
        const emptyDiff = await manager.extractDiffSummary(wt);
        assert.equal(emptyDiff.hasChanges, false);
        assert.equal(emptyDiff.totalFilesChanged, 0);

        writeRepoFile(wt.worktreePath, 'src/keep.ts', 'export const value = 42;\nexport const extra = 2;\n');
        rmSync(path.join(wt.worktreePath, 'src', 'remove-me.ts'));
        writeRepoFile(wt.worktreePath, 'src/brand-new.ts', 'export function greet(): string {\n  return "hello";\n}\n');

        const summary = await manager.extractDiffSummary(wt);
        assert.equal(summary.hasChanges, true);
        assert.equal(summary.totalFilesChanged, 3);
        assert.equal(summary.truncated, false);
        assert.ok(summary.totalInsertions >= 5);
        assert.ok(summary.totalDeletions >= 2);

        const byPath = new Map(summary.files.map((file) => [file.path, file]));
        assert.equal(byPath.get('src/keep.ts')?.status, 'M');
        assert.equal(byPath.get('src/remove-me.ts')?.status, 'D');
        assert.equal(byPath.get('src/brand-new.ts')?.status, 'A');
        assert.equal(byPath.get('src/brand-new.ts')?.untracked, true);
        assert.match(summary.patch, /src\/keep\.ts/u);
        assert.match(summary.patch, /src\/brand-new\.ts/u);
        assert.match(summary.patch, /return "hello"/u);

        // Read-only guarantee: untracked file must remain untracked (not staged by extractDiffSummary).
        const statusPorcelain = runGitSync(wt.worktreePath, ['status', '--porcelain']);
        assert.match(statusPorcelain, /^\?\? src\/brand-new\.ts$/mu);

        // Enforce strict maxPatchChars cap (e.g. Blind QA 5000-char ceiling or tighter test limit).
        writeRepoFile(wt.worktreePath, 'src/large.txt', `${'line-of-output-1234567890\n'.repeat(200)}`);
        const capped = await manager.extractDiffSummary(wt, { maxPatchChars: 350 });
        assert.equal(capped.truncated, true);
        assert.ok(capped.patch.length <= 350, `Expected patch <= 350 chars, got ${capped.patch.length}`);
        assert.ok(capped.totalPatchChars > 350);
      });

      assert.deepEqual(await manager.listRunBranches(), []);
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });

  it('includes commits already made inside the worktree branch relative to baseCommit', async () => {
    const { repoDir, cleanup } = createTempGitRepo('diff-committed');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-diff-commit',
    });

    try {
      await manager.withWorktree({ taskId: 'task-cli', attempt: 1 }, async (wt) => {
        writeRepoFile(wt.worktreePath, 'src/committed.ts', 'export const committed = true;\n');
        runGitSync(wt.worktreePath, ['add', 'src/committed.ts']);
        runGitSync(wt.worktreePath, [
          '-c',
          'user.name=Test Author',
          '-c',
          'user.email=test@agentboss.local',
          'commit',
          '-m',
          'feat: worker local commit',
        ]);

        const summary = await manager.extractDiffSummary(wt);
        assert.equal(summary.hasChanges, true);
        assert.equal(summary.totalFilesChanged, 1);
        assert.equal(summary.files[0]?.path, 'src/committed.ts');
        assert.equal(summary.files[0]?.status, 'A');
        assert.equal(summary.files[0]?.untracked, false);
        assert.match(summary.patch, /committed = true/u);
      });
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });
});

describe('Milestone 7: Verification gate invariant & serialized --no-ff merging', () => {
  it('blocks merging when Gate 1 or Gate 2 verification has not passed', async () => {
    const { repoDir, cleanup } = createTempGitRepo('verify-gate');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-gate-check',
    });

    try {
      const wt = await manager.createWorktree({ taskId: 'task-unverified', attempt: 1 });
      writeRepoFile(wt.worktreePath, 'src/unverified.ts', 'export const unsafe = true;\n');
      const headBefore = runGitSync(repoDir, ['rev-parse', 'HEAD']);

      await assert.rejects(
        () =>
          manager.mergeWorktree(wt, {
            verification: { gate1Passed: false, blindQaPassed: true },
          }),
        (error: unknown) => {
          assert.ok(error instanceof GitWorktreeError);
          assert.equal(error.code, 'VERIFICATION_REQUIRED');
          return true;
        },
      );

      await assert.rejects(
        () =>
          manager.mergeWorktree(wt, {
            verification: { gate1Passed: true, blindQaPassed: false },
          }),
        (error: unknown) => {
          assert.ok(error instanceof GitWorktreeError);
          assert.equal(error.code, 'VERIFICATION_REQUIRED');
          return true;
        },
      );

      // Main branch must remain completely untouched.
      assert.equal(runGitSync(repoDir, ['rev-parse', 'HEAD']), headBefore);
      assert.equal(existsSync(path.join(repoDir, 'src', 'unverified.ts')), false);

      // Explicitly disabled Blind QA with Gate 1 passed IS permitted per SPEC §3.
      const merged = await manager.mergeWorktree(wt, {
        verification: { gate1Passed: true, blindQaDisabled: true },
      });
      assert.equal(merged.merged, true);
      assert.equal(merged.status, 'MERGED');
      assert.equal(existsSync(path.join(repoDir, 'src', 'unverified.ts')), true);
      assert.equal(existsSync(wt.worktreePath), false);
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });

  it('merges two parallel tasks modifying disjoint files via serialized git merge --no-ff with zero residue', async () => {
    const { repoDir, cleanup } = createTempGitRepo('parallel-merge');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-par-merge',
    });

    try {
      // Simulate untracked blackboard files under .agentboss/ in the main repo (must NOT block merges).
      writeRepoFile(repoDir, '.agentboss/runs/run-par-merge/state.json', '{"status":"RUNNING"}\n');

      const [wtAlpha, wtBeta] = await Promise.all([
        manager.createWorktree({ taskId: 'task-alpha', attempt: 1 }),
        manager.createWorktree({ taskId: 'task-beta', attempt: 1 }),
      ]);

      writeRepoFile(wtAlpha.worktreePath, 'src/alpha.ts', 'export const ALPHA = "ready";\n');
      writeRepoFile(wtBeta.worktreePath, 'src/beta.ts', 'export const BETA = "ready";\n');

      // Concurrent merge requests must be serialized by the global merge mutex without race errors.
      const [resAlpha, resBeta] = await Promise.all([
        manager.mergeWorktree(wtAlpha, {
          verification: { gate1Passed: true, blindQaPassed: true },
        }),
        manager.mergeWorktree(wtBeta, {
          verification: { gate1Passed: true, blindQaPassed: true },
        }),
      ]);

      assert.equal(resAlpha.merged, true);
      assert.equal(resAlpha.status, 'MERGED');
      assert.equal(resBeta.merged, true);
      assert.equal(resBeta.status, 'MERGED');
      assert.ok(resAlpha.mergeCommit !== undefined);
      assert.ok(resBeta.mergeCommit !== undefined);
      assert.notEqual(resAlpha.mergeCommit, resBeta.mergeCommit);

      // Both commits must be true --no-ff merge commits with 2 parents.
      assert.equal(getMergeCommitParents(repoDir, resAlpha.mergeCommit).length, 2);
      assert.equal(getMergeCommitParents(repoDir, resBeta.mergeCommit).length, 2);

      // Both files must exist cleanly in main repo.
      assert.equal(readRepoFile(repoDir, 'src/alpha.ts'), 'export const ALPHA = "ready";\n');
      assert.equal(readRepoFile(repoDir, 'src/beta.ts'), 'export const BETA = "ready";\n');

      // Zero residual worktree directories, git worktree entries, or temporary branches.
      assert.equal(existsSync(wtAlpha.worktreePath), false);
      assert.equal(existsSync(wtBeta.worktreePath), false);
      assert.equal(manager.getActiveWorktrees().length, 0);
      assert.equal((await manager.listRegisteredWorktrees()).length, 1);
      assert.deepEqual(await manager.listRunBranches(), []);
      assert.equal(runGitSync(repoDir, ['status', '--porcelain', '--untracked-files=no']), '');
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });

  it('aborts conflicting same-line merge cleanly, leaves main branch spotless, and supports retry on latest HEAD', async () => {
    const { repoDir, cleanup } = createTempGitRepo('conflict-abort', {
      'src/shared.ts': 'export const VALUE = "base";\n',
    });
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-conflict',
    });

    try {
      const [wtLeft, wtRight] = await Promise.all([
        manager.createWorktree({ taskId: 'task-left', attempt: 1 }),
        manager.createWorktree({ taskId: 'task-right', attempt: 1 }),
      ]);

      // Both parallel tasks modify the exact same line in src/shared.ts.
      writeRepoFile(wtLeft.worktreePath, 'src/shared.ts', 'export const VALUE = "from-left";\n');
      writeRepoFile(wtRight.worktreePath, 'src/shared.ts', 'export const VALUE = "from-right";\n');

      const leftMerge = await manager.mergeWorktree(wtLeft, {
        verification: { gate1Passed: true, blindQaPassed: true },
      });
      assert.equal(leftMerge.merged, true);
      assert.equal(leftMerge.status, 'MERGED');
      const headAfterLeft = runGitSync(repoDir, ['rev-parse', 'HEAD']);

      const rightMerge = await manager.mergeWorktree(wtRight, {
        verification: { gate1Passed: true, blindQaPassed: true },
      });
      assert.equal(rightMerge.merged, false);
      assert.equal(rightMerge.status, 'CONFLICT');
      assert.ok(rightMerge.conflictedFiles.includes('src/shared.ts'));
      assert.equal(rightMerge.baseHeadBefore, headAfterLeft);
      assert.equal(rightMerge.baseHeadAfter, headAfterLeft);

      // Main branch must be completely clean: no MERGE_HEAD, no conflict markers, exact left content.
      assert.equal(existsSync(path.join(repoDir, '.git', 'MERGE_HEAD')), false);
      assert.equal(runGitSync(repoDir, ['rev-parse', 'HEAD']), headAfterLeft);
      assert.equal(runGitSync(repoDir, ['status', '--porcelain', '--untracked-files=no']), '');
      assert.equal(readRepoFile(repoDir, 'src/shared.ts'), 'export const VALUE = "from-left";\n');

      // Conflicting worktree and branch must already be force-cleaned.
      assert.equal(existsSync(wtRight.worktreePath), false);
      assert.deepEqual(await manager.listRunBranches(), []);

      // Retry attempt 2 branches from latest HEAD (containing task-left) and merges cleanly.
      const wtRightRetry = await manager.createWorktree({ taskId: 'task-right', attempt: 2 });
      assert.equal(readRepoFile(wtRightRetry.worktreePath, 'src/shared.ts'), 'export const VALUE = "from-left";\n');
      writeRepoFile(
        wtRightRetry.worktreePath,
        'src/shared.ts',
        'export const VALUE = "from-left-and-right";\n',
      );

      const retryMerge = await manager.mergeWorktree(wtRightRetry, {
        verification: { gate1Passed: true, blindQaPassed: true },
      });
      assert.equal(retryMerge.merged, true);
      assert.equal(retryMerge.status, 'MERGED');
      assert.equal(
        readRepoFile(repoDir, 'src/shared.ts'),
        'export const VALUE = "from-left-and-right";\n',
      );
      assert.equal((await manager.listRegisteredWorktrees()).length, 1);
      assert.deepEqual(await manager.listRunBranches(), []);
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });

  it('refuses merging into a dirty main repository with uncommitted tracked edits', async () => {
    const { repoDir, cleanup } = createTempGitRepo('dirty-main', {
      'src/main.ts': 'export const n = 1;\n',
    });
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-dirty-main',
    });

    try {
      const wt = await manager.createWorktree({ taskId: 'task-1', attempt: 1 });
      writeRepoFile(wt.worktreePath, 'src/feature.ts', 'export const feature = 1;\n');

      // Introduce uncommitted tracked change in main repo.
      writeRepoFile(repoDir, 'src/main.ts', 'export const n = 999;\n');

      await assert.rejects(
        () =>
          manager.mergeWorktree(wt, {
            verification: { gate1Passed: true, blindQaPassed: true },
            cleanupOnFinish: false,
          }),
        (error: unknown) => {
          assert.ok(error instanceof GitWorktreeError);
          assert.equal(error.code, 'DIRTY_MAIN_REPO');
          return true;
        },
      );

      // User's uncommitted edit in main repo must remain intact.
      assert.equal(readRepoFile(repoDir, 'src/main.ts'), 'export const n = 999;\n');
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });

  it('handles no-change worktrees gracefully without creating empty merge commits', async () => {
    const { repoDir, cleanup } = createTempGitRepo('no-changes');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-noop',
    });

    try {
      const headBefore = runGitSync(repoDir, ['rev-parse', 'HEAD']);
      const wt = await manager.createWorktree({ taskId: 'task-noop', attempt: 1 });

      const result = await manager.mergeWorktree(wt, {
        verification: { gate1Passed: true, blindQaPassed: true },
      });

      assert.equal(result.merged, true);
      assert.equal(result.status, 'NO_CHANGES');
      assert.equal(runGitSync(repoDir, ['rev-parse', 'HEAD']), headBefore);
      assert.equal(existsSync(wt.worktreePath), false);
      assert.deepEqual(await manager.listRunBranches(), []);
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });
});

describe('Milestone 7: Forced finally cleanup & Mock Worker parallel integration', () => {
  it('force-cleans worktree and branch in finally even when worker throws or directory is externally removed', async () => {
    const { repoDir, cleanup } = createTempGitRepo('finally-cleanup');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-cleanup',
    });

    try {
      let capturedHandle: GitWorktreeHandle | undefined;

      await assert.rejects(
        () =>
          manager.withWorktree({ taskId: 'task-crash', attempt: 1 }, async (wt) => {
            capturedHandle = wt;
            writeRepoFile(wt.worktreePath, 'src/partial.ts', 'partial dirty work\n');
            throw new Error('Simulated worker timeout crash');
          }),
        /Simulated worker timeout crash/u,
      );

      assert.ok(capturedHandle !== undefined);
      assert.equal(capturedHandle.released, true);
      assert.equal(existsSync(capturedHandle.worktreePath), false);
      assert.equal((await manager.listRegisteredWorktrees()).length, 1);
      assert.deepEqual(await manager.listRunBranches(), []);

      // Idempotent double cleanup must not throw.
      await manager.cleanupWorktree(capturedHandle);

      // Even if someone deleted the worktree directory manually, cleanupWorktree still prunes git metadata & branch.
      const wtGhost = await manager.createWorktree({ taskId: 'task-ghost', attempt: 1 });
      rmSync(wtGhost.worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await manager.cleanupWorktree(wtGhost);
      assert.equal(wtGhost.released, true);
      assert.equal((await manager.listRegisteredWorktrees()).length, 1);
      assert.deepEqual(await manager.listRunBranches(), []);
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });

  it('integrates parallel Mock Workers: disjoint success, worker failure cleanup, and conflict-then-retry convergence', async () => {
    const { repoDir, cleanup } = createTempGitRepo('mock-workers', {
      'src/config.ts': 'export const CONFIG = { version: 1 };\n',
    });
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-mock-int',
    });

    interface MockWorkerOutcome {
      readonly taskId: string;
      readonly finalStatus: 'DONE' | 'FAILED';
      readonly attempts: number;
      readonly sawConflict: boolean;
    }

    async function runMockWorkerTask(
      taskId: string,
      execute: (wt: GitWorktreeHandle, attempt: number) => Promise<void>,
    ): Promise<MockWorkerOutcome> {
      let sawConflict = false;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const result: MergeWorktreeResult | 'CRASHED' = await manager.withWorktree(
          { taskId, attempt },
          async (wt) => {
            try {
              await execute(wt, attempt);
            } catch {
              // Simulated worker failure; withWorktree finally block will clean up the worktree.
              return 'CRASHED';
            }
            const diff = await manager.extractDiffSummary(wt);
            assert.equal(diff.hasChanges, true);
            return manager.mergeWorktree(wt, {
              verification: { gate1Passed: true, blindQaPassed: true },
              cleanupOnFinish: false,
            });
          },
        );

        if (result === 'CRASHED') {
          return { taskId, finalStatus: 'FAILED', attempts: attempt, sawConflict };
        }
        if (result.merged) {
          return { taskId, finalStatus: 'DONE', attempts: attempt, sawConflict };
        }
        if (result.status === 'CONFLICT') {
          sawConflict = true;
          continue;
        }
      }
      return { taskId, finalStatus: 'FAILED', attempts: 2, sawConflict };
    }

    let releaseConfigBMerge: (() => void) | undefined;
    const configAMerged = new Promise<void>((resolve) => {
      releaseConfigBMerge = resolve;
    });
    let bothWorktreesReadyCount = 0;
    let resolveBothReady: (() => void) | undefined;
    const bothConfigWorktreesCreated = new Promise<void>((resolve) => {
      resolveBothReady = resolve;
    });
    const signalWorktreeCreated = (): void => {
      bothWorktreesReadyCount += 1;
      if (bothWorktreesReadyCount >= 2) {
        resolveBothReady?.();
      }
    };

    try {
      const outcomes = await Promise.all([
        // Worker 1: creates a disjoint module cleanly.
        runMockWorkerTask('worker-feature', async (wt) => {
          await delay(10);
          writeRepoFile(wt.worktreePath, 'src/feature.ts', 'export const FEATURE = true;\n');
        }),
        // Worker 2: updates src/config.ts first, after worker-config-b has branched from the same base HEAD.
        (async () => {
          const outcome = await runMockWorkerTask('worker-config-a', async (wt) => {
            signalWorktreeCreated();
            await bothConfigWorktreesCreated;
            writeRepoFile(
              wt.worktreePath,
              'src/config.ts',
              'export const CONFIG = { version: 2, a: true };\n',
            );
          });
          releaseConfigBMerge?.();
          return outcome;
        })(),
        // Worker 3: branches concurrently from the same base HEAD, merges second -> deterministic conflict -> reconciles on attempt 2.
        runMockWorkerTask('worker-config-b', async (wt, attempt) => {
          if (attempt === 1) {
            signalWorktreeCreated();
            await configAMerged;
            writeRepoFile(
              wt.worktreePath,
              'src/config.ts',
              'export const CONFIG = { version: 2, b: true };\n',
            );
            return;
          }
          const latest = readRepoFile(wt.worktreePath, 'src/config.ts');
          assert.match(latest, /a: true/u);
          writeRepoFile(
            wt.worktreePath,
            'src/config.ts',
            'export const CONFIG = { version: 2, a: true, b: true };\n',
          );
        }),
        // Worker 4: crashes mid-work; must leave zero trace in repo or worktrees.
        runMockWorkerTask('worker-crash', async (wt) => {
          writeRepoFile(wt.worktreePath, 'src/garbage.ts', 'broken\n');
          throw new Error('Worker OOM');
        }),
      ]);

      const byId = new Map(outcomes.map((o) => [o.taskId, o]));
      assert.equal(byId.get('worker-feature')?.finalStatus, 'DONE');
      assert.equal(byId.get('worker-config-a')?.finalStatus, 'DONE');
      assert.equal(byId.get('worker-config-b')?.finalStatus, 'DONE');
      assert.equal(byId.get('worker-config-b')?.sawConflict, true);
      assert.equal(byId.get('worker-config-b')?.attempts, 2);
      assert.equal(byId.get('worker-crash')?.finalStatus, 'FAILED');

      // Verify final main repository contents.
      assert.equal(readRepoFile(repoDir, 'src/feature.ts'), 'export const FEATURE = true;\n');
      assert.equal(
        readRepoFile(repoDir, 'src/config.ts'),
        'export const CONFIG = { version: 2, a: true, b: true };\n',
      );
      assert.equal(existsSync(path.join(repoDir, 'src', 'garbage.ts')), false);

      // Verify zero residual worktrees, zero residual branches, and clean working tree.
      assert.equal(manager.getActiveWorktrees().length, 0);
      assert.equal((await manager.listRegisteredWorktrees()).length, 1);
      assert.deepEqual(await manager.listRunBranches(), []);
      assert.equal(runGitSync(repoDir, ['status', '--porcelain', '--untracked-files=no']), '');
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });
});

describe('Audit Hardening #3: Worktree writeScope audit & stale state recovery', () => {
  it('blocks out-of-scope file modifications inside worktree instead of blindly running git add -A', async () => {
    const { repoDir, cleanup } = createTempGitRepo('audit-scope');
    const manager = new GitWorktreeManager({
      projectRoot: repoDir,
      runId: 'run-audit-scope',
    });

    try {
      const wt = await manager.createWorktree({ taskId: 'task-rogue-wt', attempt: 1 });
      writeRepoFile(wt.worktreePath, 'src/allowed.ts', 'export const ok = true;\n');
      writeRepoFile(wt.worktreePath, 'package.json', '{"hacked":true}\n');

      const audit = await manager.auditWorktreeWriteScope(wt, ['src/**']);
      assert.equal(audit.ok, false);
      assert.deepEqual(audit.outOfScopeFiles, ['package.json']);
      assert.deepEqual(audit.inScopeFiles, ['src/allowed.ts']);

      await assert.rejects(
        () =>
          manager.mergeWorktree(wt, {
            verification: { gate1Passed: true, blindQaPassed: true },
            writeScope: ['src/**'],
            cleanupOnFinish: true,
          }),
        (error: unknown) =>
          error instanceof GitWorktreeError && error.code === 'WRITE_SCOPE_VIOLATION',
      );
      assert.equal(existsSync(path.join(repoDir, 'package.json')), false);
    } finally {
      await manager.cleanupAll();
      cleanup();
    }
  });
});
