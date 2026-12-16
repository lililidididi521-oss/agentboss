import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  WriteScopeLockManager,
  WriteScopeSecurityError,
  assertPathWithinWriteScope,
  detectStaticScopeConflicts,
  findWriteScopeOverlaps,
  isPathInWriteScope,
  normalizeWriteScope,
  normalizeWriteScopePattern,
  patternsOverlap,
  writeScopesOverlap,
  type PathSecurityFs,
  type WriteScopeLockLease,
} from '../src/index.js';

function createTempWorkspace(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m6-${prefix}-`));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('Milestone 6: Static WriteScope glob/directory/file overlap detection', () => {
  it('normalizes relative POSIX/Windows patterns and rejects unsafe patterns', () => {
    assert.equal(normalizeWriteScopePattern('src\\a.ts'), 'src/a.ts');
    assert.equal(normalizeWriteScopePattern('./src/./utils/index.ts'), 'src/utils/index.ts');
    assert.equal(normalizeWriteScopePattern('src/utils/'), 'src/utils/**');
    assert.equal(normalizeWriteScopePattern('src/**/**/a.ts'), 'src/**/a.ts');
    assert.equal(normalizeWriteScopePattern('.'), '**');
    assert.equal(normalizeWriteScopePattern('./'), '**');

    assert.deepEqual(normalizeWriteScope(['src\\a.ts', './src/a.ts', 'src/b/']), [
      'src/a.ts',
      'src/b/**',
    ]);

    const unsafePatterns = [
      '',
      '   ',
      '../secrets.env',
      'src/../../etc/passwd',
      'src/a/..\\b.ts',
      '/etc/passwd',
      '\\Windows\\System32\\drivers',
      'C:\\Users\\admin\\file.ts',
      'C:relative.ts',
      'src/file\0.ts',
    ];

    for (const bad of unsafePatterns) {
      assert.throws(
        () => normalizeWriteScopePattern(bad),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          return true;
        },
        `Expected unsafe pattern "${bad}" to throw WriteScopeSecurityError`,
      );
    }

    assert.throws(() => normalizeWriteScope([]));
  });

  it('detects overlapping file, directory, and glob patterns conservatively', () => {
    const overlappingPairs: ReadonlyArray<[string, string]> = [
      ['src/a.ts', 'src/a.ts'],
      ['src/a.ts', 'src/**'],
      ['src/nested/deep/a.ts', 'src/**'],
      ['src/a.ts', 'src/*.ts'],
      ['src/a.ts', '**/*.ts'],
      ['src/nested/a.ts', 'src/**/*.ts'],
      ['src/utils/', 'src/utils/helper.ts'],
      ['src/utils', 'src/utils/helper.ts'],
      ['src/utils', 'src/utils/**'],
      ['src/utils', 'src/utils/*.ts'],
      ['src/a.ts', 'src/a.ts/child.ts'],
      ['**/*.ts', 'docs/**'],
      ['src/foo*.ts', 'src/*bar.ts'],
      ['src/item-?.json', 'src/item-1.json'],
      ['src/*/index.ts', 'src/auth/index.ts'],
      ['src\\a.ts', 'src/**'],
      ['.', 'docs/readme.md'],
      ['**', 'src/a.ts'],
      ['*', 'package.json'],
      ['src/[ab].ts', 'src/a.ts'],
    ];

    for (const [left, right] of overlappingPairs) {
      assert.equal(
        patternsOverlap(left, right),
        true,
        `Expected "${left}" and "${right}" to overlap`,
      );
      assert.equal(
        patternsOverlap(right, left),
        true,
        `Expected overlap symmetry for "${right}" and "${left}"`,
      );
    }
  });

  it('avoids false positives on clearly disjoint files, directories, extensions, and depths', () => {
    const disjointPairs: ReadonlyArray<[string, string]> = [
      ['src/a.ts', 'src/b.ts'],
      ['src/a.ts', 'src/*.md'],
      ['src/nested/a.ts', 'src/*.ts'],
      ['src/a/**', 'src/b/**'],
      ['src/a/', 'src/ab/'],
      ['src/utils', 'src/utils-extra/helper.ts'],
      ['**/*.ts', 'docs/**/*.md'],
      ['src/a.ts', '**/*.md'],
      ['src/foo*.ts', 'src/bar*.ts'],
      ['src/item-?.json', 'src/item-10.json'],
      ['src/*/index.ts', 'src/auth/other.ts'],
      ['src/*/a.ts', 'src/*/b.ts'],
      ['*.json', 'src/config.json'],
      ['src/[ab].ts', 'src/c.ts'],
    ];

    for (const [left, right] of disjointPairs) {
      assert.equal(
        patternsOverlap(left, right),
        false,
        `Expected "${left}" and "${right}" NOT to overlap`,
      );
      assert.equal(
        patternsOverlap(right, left),
        false,
        `Expected non-overlap symmetry for "${right}" and "${left}"`,
      );
    }
  });

  it('reports all overlapping pattern pairs across multi-pattern scopes and batches', () => {
    const overlaps = findWriteScopeOverlaps(
      ['src/a.ts', 'docs/guide.md'],
      ['src/**', 'tests/**'],
    );
    assert.deepEqual(overlaps, [
      {
        requestedPattern: 'src/a.ts',
        conflictingPattern: 'src/**',
      },
    ]);
    assert.equal(writeScopesOverlap(['src/a.ts'], ['src/**']), true);
    assert.equal(writeScopesOverlap(['src/a.ts'], ['src/b.ts']), false);

    const conflicts = detectStaticScopeConflicts([
      { taskId: 'task-a', writeScope: ['src/a.ts'] },
      { taskId: 'task-b', writeScope: ['src/b.ts'] },
      { taskId: 'task-all-src', writeScope: ['src/**'] },
      { taskId: 'task-docs', writeScope: ['docs/**'] },
    ]);

    assert.equal(conflicts.length, 2);
    assert.deepEqual(
      conflicts.map((item) => [item.taskIdA, item.taskIdB]),
      [
        ['task-a', 'task-all-src'],
        ['task-b', 'task-all-src'],
      ],
    );
  });
});

describe('Milestone 6: Runtime path security & writeScope enforcement', () => {
  it('matches relative paths accurately against exact, directory, and glob writeScopes', () => {
    assert.equal(isPathInWriteScope('src/a.ts', ['src/a.ts']), true);
    assert.equal(isPathInWriteScope('src\\a.ts', ['src/a.ts']), true);
    assert.equal(isPathInWriteScope('src/b.ts', ['src/a.ts']), false);
    assert.equal(isPathInWriteScope('src/a.ts/nested.ts', ['src/a.ts']), false);

    assert.equal(isPathInWriteScope('src/utils/a.ts', ['src/utils/']), true);
    assert.equal(isPathInWriteScope('src/utils/deep/a.ts', ['src/utils/']), true);
    assert.equal(isPathInWriteScope('src/utils-extra/a.ts', ['src/utils/']), false);
    assert.equal(isPathInWriteScope('src/utils', ['src/utils/**']), false);

    assert.equal(isPathInWriteScope('src/a.ts', ['src/*.ts']), true);
    assert.equal(isPathInWriteScope('src/nested/a.ts', ['src/*.ts']), false);
    assert.equal(isPathInWriteScope('src/nested/a.ts', ['src/**/*.ts']), true);
    assert.equal(isPathInWriteScope('src/a.ts', ['src/**/*.ts']), true);
    assert.equal(isPathInWriteScope('index.ts', ['**/*.ts']), true);
    assert.equal(isPathInWriteScope('src/a.ts', ['src/[ab].ts']), true);
    assert.equal(isPathInWriteScope('src/c.ts', ['src/[ab].ts']), false);
  });

  it('enforces workingDir containment, blocks traversal/absolute/out-of-scope writes, and prevents symlink escapes', () => {
    const workspace = createTempWorkspace('path-security');
    const outsideDir = createTempWorkspace('outside-secret');

    try {
      mkdirSync(path.join(workspace, 'src'), { recursive: true });
      writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

      // Valid in-scope write target
      const allowed = assertPathWithinWriteScope({
        workingDir: workspace,
        targetPath: 'src\\module\\feature.ts',
        writeScope: ['src/**'],
      });
      assert.equal(allowed.relativePath, 'src/module/feature.ts');
      assert.equal(allowed.absolutePath, path.resolve(workspace, 'src', 'module', 'feature.ts'));
      assert.equal(allowed.matchedPattern, 'src/**');

      // Directory traversal ("..") MUST be rejected even if it resolves back inside workspace
      const traversalCases = [
        '../outside.txt',
        'src/../../outside.txt',
        'src/sub/../a.ts',
        'src\\..\\a.ts',
      ];
      for (const badPath of traversalCases) {
        assert.throws(
          () =>
            assertPathWithinWriteScope({
              workingDir: workspace,
              targetPath: badPath,
              writeScope: ['**'],
            }),
          (error: unknown) => {
            assert.ok(error instanceof WriteScopeSecurityError);
            assert.equal(error.code, 'PATH_TRAVERSAL');
            return true;
          },
          `Expected traversal path "${badPath}" to be blocked`,
        );
      }

      // Absolute paths MUST be rejected by default
      const absTarget = path.join(workspace, 'src', 'a.ts');
      assert.throws(
        () =>
          assertPathWithinWriteScope({
            workingDir: workspace,
            targetPath: absTarget,
            writeScope: ['src/**'],
          }),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          assert.equal(error.code, 'ABSOLUTE_PATH');
          return true;
        },
      );

      // Absolute path explicitly opted-in works ONLY if inside workspace AND within writeScope
      const allowedAbs = assertPathWithinWriteScope({
        workingDir: workspace,
        targetPath: absTarget,
        writeScope: ['src/**'],
        allowAbsoluteWithinWorkspace: true,
      });
      assert.equal(allowedAbs.relativePath, 'src/a.ts');

      // Absolute path outside workspace MUST still be rejected even with allowAbsoluteWithinWorkspace
      assert.throws(
        () =>
          assertPathWithinWriteScope({
            workingDir: workspace,
            targetPath: path.join(outsideDir, 'secret.txt'),
            writeScope: ['**'],
            allowAbsoluteWithinWorkspace: true,
          }),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          assert.equal(error.code, 'OUTSIDE_WORKSPACE');
          return true;
        },
      );

      // Out-of-writeScope path MUST be rejected
      assert.throws(
        () =>
          assertPathWithinWriteScope({
            workingDir: workspace,
            targetPath: 'package.json',
            writeScope: ['src/**'],
          }),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          assert.equal(error.code, 'OUTSIDE_WRITE_SCOPE');
          return true;
        },
      );

      // Null byte injection MUST be rejected
      assert.throws(
        () =>
          assertPathWithinWriteScope({
            workingDir: workspace,
            targetPath: 'src/a.ts\0.txt',
            writeScope: ['src/**'],
          }),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          assert.equal(error.code, 'NULL_BYTE');
          return true;
        },
      );

      // Deterministic symlink escape check (resolved symlink pointing outside workspace)
      const escapedLinkPath = path.resolve(workspace, 'src', 'escape-link');
      const simulatedResolvedEscapeFs: PathSecurityFs = {
        existsSync: (candidate) =>
          candidate === path.resolve(workspace) || candidate === escapedLinkPath,
        lstatSync: (candidate) => {
          if (candidate === escapedLinkPath) {
            return { isSymbolicLink: () => true };
          }
          throw new Error(`ENOENT: ${candidate}`);
        },
        readlinkSync: () => outsideDir,
        realpathSync: (candidate) => {
          if (candidate === escapedLinkPath) {
            return path.resolve(outsideDir);
          }
          return path.resolve(workspace);
        },
      };

      assert.throws(
        () =>
          assertPathWithinWriteScope(
            {
              workingDir: workspace,
              targetPath: 'src/escape-link/pwned.txt',
              writeScope: ['src/**'],
            },
            simulatedResolvedEscapeFs,
          ),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          assert.equal(error.code, 'SYMLINK_ESCAPE');
          return true;
        },
      );

      // Deterministic dangling symlink escape check (symlink target does not exist yet)
      const danglingLinkPath = path.resolve(workspace, 'src', 'dangling-link');
      const simulatedDanglingEscapeFs: PathSecurityFs = {
        existsSync: (candidate) => candidate === path.resolve(workspace),
        lstatSync: (candidate) => {
          if (candidate === danglingLinkPath) {
            return { isSymbolicLink: () => true };
          }
          throw new Error(`ENOENT: ${candidate}`);
        },
        readlinkSync: () => path.join(outsideDir, 'future-secret'),
        realpathSync: () => path.resolve(workspace),
      };

      assert.throws(
        () =>
          assertPathWithinWriteScope(
            {
              workingDir: workspace,
              targetPath: 'src/dangling-link/pwned.txt',
              writeScope: ['src/**'],
            },
            simulatedDanglingEscapeFs,
          ),
        (error: unknown) => {
          assert.ok(error instanceof WriteScopeSecurityError);
          assert.equal(error.code, 'SYMLINK_ESCAPE');
          return true;
        },
      );

      // Real OS symlink / junction escape check when permitted by host environment
      const realLinkPath = path.join(workspace, 'src', 'real-escape-link');
      let realSymlinkCreated = false;
      try {
        symlinkSync(outsideDir, realLinkPath, process.platform === 'win32' ? 'junction' : 'dir');
        realSymlinkCreated = true;
      } catch (error) {
        const errCode =
          typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
        // Restricted Windows environments/sandboxes may disallow reparse point creation (EPERM/EACCES).
        if (errCode !== 'EPERM' && errCode !== 'EACCES') {
          throw error;
        }
      }

      if (realSymlinkCreated) {
        assert.throws(
          () =>
            assertPathWithinWriteScope({
              workingDir: workspace,
              targetPath: 'src/real-escape-link/pwned.txt',
              writeScope: ['src/**'],
            }),
          (error: unknown) => {
            assert.ok(error instanceof WriteScopeSecurityError);
            assert.equal(error.code, 'SYMLINK_ESCAPE');
            return true;
          },
        );
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 6: WriteScopeLockManager runtime locking & FIFO wait queue', () => {
  it('blocks overlapping scopes reporting holderTaskIds, allows disjoint parallel locks, and allows immediate re-acquisition after release', () => {
    const manager = new WriteScopeLockManager();

    // Task 1 acquires src/a.ts
    const acquire1 = manager.tryAcquire('task-1', ['src/a.ts']);
    assert.equal(acquire1.acquired, true);
    if (!acquire1.acquired) {
      return;
    }

    // Task 2 acquires disjoint src/b.ts in parallel
    const acquire2 = manager.tryAcquire('task-2', ['src/b.ts']);
    assert.equal(acquire2.acquired, true);
    if (!acquire2.acquired) {
      return;
    }

    // Task 3 requests src/** -> blocked by BOTH task-1 and task-2
    const blocked3 = manager.tryAcquire('task-3', ['src/**']);
    assert.equal(blocked3.acquired, false);
    if (!blocked3.acquired) {
      assert.deepEqual(blocked3.holderTaskIds, ['task-1', 'task-2']);
      assert.equal(blocked3.conflicts.length, 2);
      assert.equal(blocked3.conflicts[0]?.holderTaskId, 'task-1');
      assert.deepEqual(blocked3.conflicts[0]?.overlaps, [
        { requestedPattern: 'src/**', conflictingPattern: 'src/a.ts' },
      ]);
      assert.equal(blocked3.conflicts[1]?.holderTaskId, 'task-2');
      assert.deepEqual(blocked3.conflicts[1]?.overlaps, [
        { requestedPattern: 'src/**', conflictingPattern: 'src/b.ts' },
      ]);
    }

    // Same task cannot double-acquire overlapping lock while still holding it
    const duplicate = manager.tryAcquire('task-1', ['src/a.ts']);
    assert.equal(duplicate.acquired, false);
    if (!duplicate.acquired) {
      assert.deepEqual(duplicate.holderTaskIds, ['task-1']);
    }

    // Release task-1 -> task-3 still blocked by task-2 only
    assert.equal(acquire1.lease.release(), true);
    assert.equal(acquire1.lease.released, true);
    // Double release is idempotent
    assert.equal(acquire1.lease.release(), false);

    const stillBlocked3 = manager.tryAcquire('task-3', ['src/**']);
    assert.equal(stillBlocked3.acquired, false);
    if (!stillBlocked3.acquired) {
      assert.deepEqual(stillBlocked3.holderTaskIds, ['task-2']);
    }

    // Release task-2 -> task-3 immediately acquires src/**
    assert.equal(manager.release('task-2'), true);
    const acquire3 = manager.tryAcquire('task-3', ['src/**']);
    assert.equal(acquire3.acquired, true);
    if (acquire3.acquired) {
      assert.equal(manager.hasActiveLock('task-3'), true);
      acquire3.lease.release();
    }
    assert.equal(manager.getActiveLocks().length, 0);
  });

  it('serializes overlapping waiters in FIFO order without starving broad waiters while letting disjoint tasks proceed', async () => {
    const manager = new WriteScopeLockManager();
    const order: string[] = [];

    const leaseA = await manager.acquire('task-a', ['src/a.ts']);
    order.push('acquired:task-a');

    // task-broad wants src/** (waits for task-a)
    const broadPromise = manager.acquire('task-broad', ['src/**']).then((lease) => {
      order.push('acquired:task-broad');
      return lease;
    });

    // task-b wants src/b.ts -> disjoint from task-a, BUT overlaps earlier waiter task-broad (must NOT starve task-broad!)
    const bPromise = manager.acquire('task-b', ['src/b.ts']).then((lease) => {
      order.push('acquired:task-b');
      return lease;
    });

    // task-docs wants docs/readme.md -> disjoint from BOTH task-a and queued waiters -> acquires immediately!
    const docsLease = await manager.acquire('task-docs', ['docs/readme.md']);
    order.push('acquired:task-docs');

    const snapshotWhileWaiting = manager.getSnapshot();
    assert.deepEqual(
      snapshotWhileWaiting.activeLocks.map((lock) => lock.taskId),
      ['task-a', 'task-docs'],
    );
    assert.deepEqual(
      snapshotWhileWaiting.waitingQueue.map((item) => item.taskId),
      ['task-broad', 'task-b'],
    );

    // Releasing task-a promotes task-broad immediately
    leaseA.release();
    const broadLease = await broadPromise;
    assert.equal(manager.hasActiveLock('task-broad'), true);
    assert.equal(manager.hasActiveLock('task-b'), false);

    // Releasing task-broad promotes task-b
    broadLease.release();
    const bLease = await bPromise;
    assert.equal(manager.hasActiveLock('task-b'), true);

    bLease.release();
    docsLease.release();

    assert.deepEqual(order, [
      'acquired:task-a',
      'acquired:task-docs',
      'acquired:task-broad',
      'acquired:task-b',
    ]);
    assert.equal(manager.getActiveLocks().length, 0);
    assert.equal(manager.getWaitingQueue().length, 0);
  });

  it('handles AbortSignal, timeoutMs, and withLock exception cleanup with zero timer/queue leaks', async () => {
    const manager = new WriteScopeLockManager();
    const holder = await manager.acquire('holder', ['src/shared.ts']);

    // AbortSignal cancellation while waiting
    const controller = new AbortController();
    const abortedPromise = manager.acquire('aborted-waiter', ['src/**'], {
      signal: controller.signal,
    });
    assert.equal(manager.getWaitingQueue().length, 1);
    controller.abort(new Error('Cancelled by scheduler'));
    await assert.rejects(() => abortedPromise, /Cancelled by scheduler/i);
    assert.equal(manager.getWaitingQueue().length, 0);

    // Pre-aborted signal rejects immediately without enqueuing
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await assert.rejects(
      () => manager.acquire('pre-aborted', ['src/**'], { signal: alreadyAborted.signal }),
      /abort/i,
    );
    assert.equal(manager.getWaitingQueue().length, 0);

    // Timeout cancellation while waiting
    await assert.rejects(
      () => manager.acquire('timed-out-waiter', ['src/shared.ts'], { timeoutMs: 25 }),
      /timed out/i,
    );
    assert.equal(manager.getWaitingQueue().length, 0);

    holder.release();

    // withLock guarantees lock release even when worker throws
    await assert.rejects(
      () =>
        manager.withLock('failing-task', ['src/shared.ts'], async () => {
          assert.equal(manager.hasActiveLock('failing-task'), true);
          throw new Error('Worker crashed mid-edit');
        }),
      /Worker crashed mid-edit/,
    );
    assert.equal(manager.hasActiveLock('failing-task'), false);

    // Lock is immediately available again
    const recovered = manager.tryAcquire('recovery-task', ['src/shared.ts']);
    assert.equal(recovered.acquired, true);
    if (recovered.acquired) {
      recovered.lease.release();
    }
  });

  it('unblocks downstream waiters when an earlier blocking waiter aborts, and cleans up everything on clear()', async () => {
    const manager = new WriteScopeLockManager();
    const leaseA = await manager.acquire('task-a', ['src/a.ts']);

    // inspectConflicts reports conflicts without mutating lock state
    const inspected = manager.inspectConflicts(['src/**']);
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0]?.holderTaskId, 'task-a');
    assert.equal(manager.getActiveLocks().length, 1);

    // task-broad waits on src/** (blocked by task-a)
    const broadController = new AbortController();
    const broadPromise = manager.acquire('task-broad', ['src/**'], {
      signal: broadController.signal,
    });

    // task-b wants src/b.ts -> blocked only by earlier waiter task-broad
    const bPromise = manager.acquire('task-b', ['src/b.ts']);
    assert.equal(manager.getWaitingQueue().length, 2);

    // Aborting task-broad immediately promotes task-b in parallel with task-a!
    broadController.abort('skip broad');
    await assert.rejects(() => broadPromise, /skip broad/);

    const leaseB = await bPromise;
    assert.equal(manager.hasActiveLock('task-a'), true);
    assert.equal(manager.hasActiveLock('task-b'), true);
    assert.equal(manager.getWaitingQueue().length, 0);

    // clear() rejects pending waiters with timer cleanup and releases all active locks
    const pendingClear = manager.acquire('task-clear-waiter', ['src/**'], { timeoutMs: 30_000 });
    assert.equal(manager.getWaitingQueue().length, 1);
    manager.clear();
    await assert.rejects(() => pendingClear, /cleared/i);
    assert.equal(leaseA.released, true);
    assert.equal(leaseB.released, true);
    assert.equal(manager.getActiveLocks().length, 0);
    assert.equal(manager.getWaitingQueue().length, 0);
  });
});

describe('Milestone 6: Mock Worker concurrent isolation integration test', () => {
  interface MockWorkerTask {
    readonly taskId: string;
    readonly writeScope: readonly string[];
    readonly targetFile: string;
    readonly content: string;
    readonly workDurationMs: number;
  }

  interface MockWorkerRunLog {
    readonly taskId: string;
    readonly startedAt: number;
    readonly finishedAt: number;
    readonly status: 'SUBMITTED' | 'FAILED';
    readonly errorCode?: string;
  }

  async function runMockWorker(
    manager: WriteScopeLockManager,
    workingDir: string,
    task: MockWorkerTask,
    activeOverlapTracker: Set<string>,
    overlappingConcurrencyEvents: string[],
  ): Promise<MockWorkerRunLog> {
    let lease: WriteScopeLockLease | undefined;
    try {
      lease = await manager.acquire(task.taskId, task.writeScope);
      const startedAt = Date.now();

      // Verify zero overlapping active tasks while we hold the lock
      for (const otherTaskId of activeOverlapTracker) {
        overlappingConcurrencyEvents.push(`${task.taskId}<->${otherTaskId}`);
      }
      activeOverlapTracker.add(task.taskId);

      try {
        const resolved = assertPathWithinWriteScope({
          workingDir,
          targetPath: task.targetFile,
          writeScope: task.writeScope,
        });
        await delay(task.workDurationMs);
        mkdirSync(path.dirname(resolved.absolutePath), { recursive: true });
        writeFileSync(resolved.absolutePath, task.content, 'utf8');
        return {
          taskId: task.taskId,
          startedAt,
          finishedAt: Date.now(),
          status: 'SUBMITTED',
        };
      } finally {
        activeOverlapTracker.delete(task.taskId);
      }
    } catch (error) {
      const now = Date.now();
      const errorCode = error instanceof WriteScopeSecurityError ? error.code : 'UNKNOWN';
      return {
        taskId: task.taskId,
        startedAt: now,
        finishedAt: now,
        status: 'FAILED',
        errorCode,
      };
    } finally {
      lease?.release();
    }
  }

  it('runs disjoint Mock Workers concurrently, serializes overlapping Mock Workers, and blocks rogue out-of-scope writes', async () => {
    const workspace = createTempWorkspace('mock-workers');
    try {
      writeFileSync(path.join(workspace, 'package.json'), '{"name":"safe"}\n', 'utf8');

      const manager = new WriteScopeLockManager();
      const activeSet = new Set<string>();
      const concurrentPairs: string[] = [];

      const tasks: readonly MockWorkerTask[] = [
        {
          taskId: 'worker-src-a',
          writeScope: ['src/a.ts'],
          targetFile: 'src/a.ts',
          content: 'export const a = 1;\n',
          workDurationMs: 50,
        },
        {
          taskId: 'worker-src-b',
          writeScope: ['src/b.ts'],
          targetFile: 'src/b.ts',
          content: 'export const b = 2;\n',
          workDurationMs: 50,
        },
        {
          taskId: 'worker-src-refactor',
          writeScope: ['src/**'],
          targetFile: 'src/index.ts',
          content: "export * from './a.js';\nexport * from './b.js';\n",
          workDurationMs: 30,
        },
        {
          taskId: 'worker-docs',
          writeScope: ['docs/**'],
          targetFile: 'docs/overview.md',
          content: '# Overview\n',
          workDurationMs: 40,
        },
        {
          taskId: 'worker-rogue-escape',
          writeScope: ['artifacts/rogue/**'],
          targetFile: '../../outside-pwn.txt',
          content: 'evil',
          workDurationMs: 5,
        },
        {
          taskId: 'worker-rogue-scope',
          writeScope: ['artifacts/rogue2/**'],
          targetFile: 'package.json',
          content: '{"name":"hacked"}\n',
          workDurationMs: 5,
        },
      ];

      const results = await Promise.all(
        tasks.map((task) =>
          runMockWorker(manager, workspace, task, activeSet, concurrentPairs),
        ),
      );

      const byId = new Map(results.map((result) => [result.taskId, result]));
      const resA = byId.get('worker-src-a');
      const resB = byId.get('worker-src-b');
      const resRefactor = byId.get('worker-src-refactor');
      const resDocs = byId.get('worker-docs');
      const resRogueEscape = byId.get('worker-rogue-escape');
      const resRogueScope = byId.get('worker-rogue-scope');

      assert.ok(resA && resB && resRefactor && resDocs && resRogueEscape && resRogueScope);

      // Legitimate workers succeeded
      assert.equal(resA.status, 'SUBMITTED');
      assert.equal(resB.status, 'SUBMITTED');
      assert.equal(resRefactor.status, 'SUBMITTED');
      assert.equal(resDocs.status, 'SUBMITTED');

      // Disjoint workers (a, b, docs) actually ran concurrently
      assert.equal(
        concurrentPairs.some(
          (pair) => pair === 'worker-src-b<->worker-src-a' || pair === 'worker-src-a<->worker-src-b',
        ),
        true,
        `Expected disjoint workers a & b to run concurrently, got pairs: ${concurrentPairs.join(', ')}`,
      );
      assert.equal(
        concurrentPairs.some((pair) => pair.includes('worker-docs')),
        true,
        'Expected worker-docs to run concurrently with disjoint src workers',
      );

      // Overlapping worker-src-refactor MUST NOT have run concurrently with worker-src-a or worker-src-b
      for (const pair of concurrentPairs) {
        const illegalOverlap =
          (pair.includes('worker-src-refactor') && pair.includes('worker-src-a')) ||
          (pair.includes('worker-src-refactor') && pair.includes('worker-src-b'));
        assert.equal(illegalOverlap, false, `Detected illegal concurrent execution: ${pair}`);
      }
      assert.ok(
        resRefactor.startedAt >= resA.finishedAt - 1 &&
          resRefactor.startedAt >= resB.finishedAt - 1,
        'worker-src-refactor must wait until both worker-src-a and worker-src-b finish',
      );

      // Rogue workers were blocked and left protected files untouched
      assert.equal(resRogueEscape.status, 'FAILED');
      assert.equal(resRogueEscape.errorCode, 'PATH_TRAVERSAL');
      assert.equal(resRogueScope.status, 'FAILED');
      assert.equal(resRogueScope.errorCode, 'OUTSIDE_WRITE_SCOPE');
      assert.equal(readFileSync(path.join(workspace, 'package.json'), 'utf8'), '{"name":"safe"}\n');
      assert.equal(existsSync(path.join(workspace, 'src', 'index.ts')), true);

      // Zero locks or waiters leaked after all workers finish
      assert.equal(manager.getActiveLocks().length, 0);
      assert.equal(manager.getWaitingQueue().length, 0);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('Audit Hardening #3: Case-insensitive FS collision, brace expansion & anti-starvation tryAcquireFair', () => {
  it('detects case-insensitive path collisions (src/App.ts vs src/app.ts) and expands {a,b} braces', () => {
    assert.equal(patternsOverlap('src/App.ts', 'src/app.ts', { caseInsensitive: true }), true);
    assert.equal(patternsOverlap('src/App.ts', 'src/app.ts', { caseInsensitive: false }), false);
    assert.equal(isPathInWriteScope('src/app.ts', ['src/App.ts'], { caseInsensitive: true }), true);

    assert.equal(patternsOverlap('src/{a,b}.ts', 'src/a.ts'), true);
    assert.equal(patternsOverlap('src/{a,b}.ts', 'src/b.ts'), true);
    assert.equal(patternsOverlap('src/{a,b}.ts', 'src/c.ts'), false);
    assert.equal(isPathInWriteScope('src/b.ts', ['src/{a,b}.ts']), true);
  });

  it('prevents narrow-scope tasks from starving an earlier broad-scope waiter via tryAcquireFair', () => {
    const manager = new WriteScopeLockManager();
    const leaseA = manager.tryAcquireFair('task-a', ['src/a.ts']);
    assert.equal(leaseA.acquired, true);

    const broadAttempt = manager.tryAcquireFair('task-broad', ['src/**']);
    assert.equal(broadAttempt.acquired, false);

    // Narrow newcomer overlaps earlier waiter task-broad -> MUST NOT jump ahead!
    const narrowJump = manager.tryAcquireFair('task-b', ['src/b.ts']);
    assert.equal(narrowJump.acquired, false);
    assert.equal(narrowJump.holderTaskIds.includes('task-broad'), true);

    // Disjoint task proceeds immediately in parallel.
    const disjointAttempt = manager.tryAcquireFair('task-docs', ['docs/readme.md']);
    assert.equal(disjointAttempt.acquired, true);

    if (leaseA.acquired) {
      leaseA.lease.release();
    }
    const broadRetry = manager.tryAcquireFair('task-broad', ['src/**']);
    assert.equal(broadRetry.acquired, true);
    if (broadRetry.acquired) {
      broadRetry.lease.release();
    }
    if (disjointAttempt.acquired) {
      disjointAttempt.lease.release();
    }
  });
});
