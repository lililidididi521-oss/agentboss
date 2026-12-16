import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_HARD_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_INTERACTIVE_PROMPT_PATTERNS,
  DEFAULT_MAX_REPEATED_ERRORS,
  LoopBreaker,
  LoopBreakerTrippedError,
  NON_INTERACTIVE_ENV,
  computeErrorFingerprint,
  isProcessAlive,
  normalizeErrorMessage,
  parseReceipt,
  runGuardedProcess,
  stripAnsiCodes,
  type GuardedProcessResult,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m8-${prefix}-`));
}

async function waitForFileContent(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, 'utf8').trim();
      if (text.length > 0) {
        return text;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`Timed out waiting for file content at ${filePath}`);
}

describe('Milestone 8: runGuardedProcess baseline behavior & non-interactive hardening', () => {
  it('exposes SPEC §7 and §9.1 defaults and injects non-interactive env while closing stdin', async () => {
    assert.equal(DEFAULT_HARD_TIMEOUT_MS, 180_000);
    assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 45_000);
    assert.equal(DEFAULT_MAX_REPEATED_ERRORS, 3);
    assert.deepEqual(NON_INTERACTIVE_ENV, {
      CI: '1',
      NO_COLOR: '1',
      TERM: 'dumb',
      FORCE_COLOR: '0',
    });
    assert.ok(DEFAULT_INTERACTIVE_PROMPT_PATTERNS.length >= 4);

    const script = [
      'let stdinEnded = false;',
      'let stdinBytes = 0;',
      'process.stdin.on("data", (chunk) => { stdinBytes += chunk.length; });',
      'process.stdin.on("end", () => { stdinEnded = true; finish(); });',
      'process.stdin.resume();',
      'setTimeout(() => finish(), 400);',
      'let done = false;',
      'function finish() {',
      '  if (done) return;',
      '  done = true;',
      '  const payload = {',
      '    CI: process.env.CI,',
      '    NO_COLOR: process.env.NO_COLOR,',
      '    TERM: process.env.TERM,',
      '    FORCE_COLOR: process.env.FORCE_COLOR,',
      '    CUSTOM_FLAG: process.env.CUSTOM_FLAG,',
      '    isTTY: Boolean(process.stdin.isTTY),',
      '    stdinEnded,',
      '    stdinBytes,',
      '  };',
      '  process.stdout.write(JSON.stringify(payload));',
      '  process.stderr.write("stderr-diagnostic\\n");',
      '}',
    ].join('\n');

    const result = await runGuardedProcess({
      command: process.execPath,
      args: ['-e', script],
      env: {
        CUSTOM_FLAG: 'enabled',
        // Attempt to override forced non-interactive env; watchdog must still enforce NON_INTERACTIVE_ENV.
        CI: '0',
        TERM: 'xterm-256color',
      },
      timeoutMs: 5_000,
      idleTimeoutMs: 2_000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.terminationReason, 'EXITED');
    assert.equal(result.killed, false);
    assert.equal(result.timedOut, false);
    assert.equal(result.idleTimedOut, false);
    assert.equal(result.interactivePromptDetected, false);
    assert.equal(result.aborted, false);
    assert.match(result.stderr, /stderr-diagnostic/u);

    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(parsed['CI'], '1');
    assert.equal(parsed['NO_COLOR'], '1');
    assert.equal(parsed['TERM'], 'dumb');
    assert.equal(parsed['FORCE_COLOR'], '0');
    assert.equal(parsed['CUSTOM_FLAG'], 'enabled');
    assert.equal(parsed['isTTY'], false);
    assert.equal(parsed['stdinEnded'], true);
    assert.equal(parsed['stdinBytes'], 0);
  });

  it('reports non-zero exit codes cleanly and handles spawn errors without crashing', async () => {
    const failed = await runGuardedProcess({
      command: process.execPath,
      args: ['-e', 'process.stderr.write("boom"); process.exit(42);'],
      timeoutMs: 5_000,
      idleTimeoutMs: 2_000,
    });

    assert.equal(failed.ok, false);
    assert.equal(failed.exitCode, 42);
    assert.equal(failed.terminationReason, 'EXITED');
    assert.equal(failed.killed, false);
    assert.equal(failed.stderr, 'boom');

    const missing = await runGuardedProcess({
      command: 'agentboss-definitely-nonexistent-binary-xyz-99999',
      args: ['--version'],
      timeoutMs: 3_000,
      idleTimeoutMs: 1_500,
    });

    assert.equal(missing.ok, false);
    assert.equal(missing.terminationReason, 'SPAWN_ERROR');
    assert.ok(missing.spawnError !== undefined && missing.spawnError.length > 0);
  });

  it('streams stdout and stderr to an optional disk log file and closes handles cleanly', async () => {
    const tempDir = createTempDir('log-file');
    const logFilePath = path.join(tempDir, 'nested', 'attempt-1.log');
    const streamedStdout: string[] = [];
    const streamedStderr: string[] = [];

    try {
      const result = await runGuardedProcess({
        command: process.execPath,
        args: [
          '-e',
          'process.stdout.write("hello-out\\n"); process.stderr.write("hello-err\\n");',
        ],
        timeoutMs: 5_000,
        idleTimeoutMs: 2_000,
        logFilePath,
        onStdout: (chunk) => streamedStdout.push(chunk),
        onStderr: (chunk) => streamedStderr.push(chunk),
      });

      assert.equal(result.ok, true);
      assert.equal(result.logFilePath, logFilePath);
      assert.equal(streamedStdout.join(''), 'hello-out\n');
      assert.equal(streamedStderr.join(''), 'hello-err\n');
      assert.equal(existsSync(logFilePath), true);

      const diskLog = readFileSync(logFilePath, 'utf8');
      assert.match(diskLog, /hello-out/u);
      assert.match(diskLog, /hello-err/u);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('Milestone 8: Interactive prompt hunter, idle heartbeat, hard timeout & process tree kill', () => {
  it('kills processes immediately when interactive confirmation prompts appear ([y/N], [Y/n], Press any key, Allow ... command?)', async () => {
    const scenarios = [
      {
        label: '[y/N] prompt on stdout',
        script: 'process.stdout.write("Delete all files? [y/N] "); setInterval(() => {}, 1000);',
      },
      {
        label: 'ANSI-colored [Y/n] split across two chunks',
        script:
          'process.stdout.write("Continue \\u001b[33m[Y/"); setTimeout(() => process.stdout.write("n]\\u001b[0m "), 30); setInterval(() => {}, 1000);',
      },
      {
        label: 'Press any key on stderr',
        script: 'process.stderr.write("Press any key to continue..."); setInterval(() => {}, 1000);',
      },
      {
        label: 'Allow command prompt',
        script:
          'process.stdout.write("Allow shell command? rm -rf build"); setInterval(() => {}, 1000);',
      },
    ];

    for (const scenario of scenarios) {
      const started = Date.now();
      const result = await runGuardedProcess({
        command: process.execPath,
        args: ['-e', scenario.script],
        timeoutMs: 10_000,
        idleTimeoutMs: 10_000,
      });
      const elapsed = Date.now() - started;

      assert.equal(result.ok, false, `Expected failure for ${scenario.label}`);
      assert.equal(
        result.terminationReason,
        'INTERACTIVE_PROMPT',
        `Expected INTERACTIVE_PROMPT for ${scenario.label}, got ${result.terminationReason}`,
      );
      assert.equal(result.interactivePromptDetected, true);
      assert.equal(result.killed, true);
      assert.ok(result.matchedPromptPattern !== undefined);
      assert.ok(result.matchedPromptText !== undefined);
      assert.ok(
        elapsed < 5_000,
        `Expected rapid kill for ${scenario.label}, took ${elapsed}ms`,
      );
    }

    assert.equal(stripAnsiCodes('\u001b[31mERROR\u001b[0m [y/N]'), 'ERROR [y/N]');
  });

  it('kills silent hung processes on idleTimeoutMs while letting active heartbeats complete', async () => {
    const hungStarted = Date.now();
    const hung = await runGuardedProcess({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("booting...\\n"); setInterval(() => {}, 1000);',
      ],
      timeoutMs: 10_000,
      idleTimeoutMs: 250,
    });
    const hungElapsed = Date.now() - hungStarted;

    assert.equal(hung.ok, false);
    assert.equal(hung.terminationReason, 'IDLE_TIMEOUT');
    assert.equal(hung.idleTimedOut, true);
    assert.equal(hung.timedOut, false);
    assert.equal(hung.killed, true);
    assert.ok(hungElapsed >= 200 && hungElapsed < 5_000, `Unexpected idle kill time: ${hungElapsed}ms`);

    // Active process that emits heartbeats every 80ms across 400ms must succeed despite idleTimeoutMs=250ms.
    const healthy = await runGuardedProcess({
      command: process.execPath,
      args: [
        '-e',
        'let n = 0; const t = setInterval(() => { n += 1; process.stdout.write("tick-" + n + "\\n"); if (n >= 5) { clearInterval(t); } }, 70);',
      ],
      timeoutMs: 5_000,
      idleTimeoutMs: 250,
    });

    assert.equal(healthy.ok, true);
    assert.equal(healthy.terminationReason, 'EXITED');
    assert.match(healthy.stdout, /tick-5/u);
  });

  it('kills endlessly spamming processes on hard timeoutMs and caps in-memory output bytes', async () => {
    const started = Date.now();
    const result = await runGuardedProcess({
      command: process.execPath,
      args: [
        '-e',
        'const line = "SPAM-LINE-0123456789\\n".repeat(20); setInterval(() => { process.stdout.write(line); }, 15);',
      ],
      timeoutMs: 400,
      idleTimeoutMs: 2_000,
      maxOutputBytes: 1_024,
    });
    const elapsed = Date.now() - started;

    assert.equal(result.ok, false);
    assert.equal(result.terminationReason, 'HARD_TIMEOUT');
    assert.equal(result.timedOut, true);
    assert.equal(result.idleTimedOut, false);
    assert.equal(result.killed, true);
    assert.equal(result.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 1_024);
    assert.ok(result.stdoutBytes > 1_024);
    assert.ok(elapsed >= 350 && elapsed < 5_000, `Unexpected hard timeout elapsed: ${elapsed}ms`);
  });

  it('terminates the entire process tree including spawned grandchild processes with zero zombie residue', async () => {
    const tempDir = createTempDir('grandchild-kill');
    const grandchildPidFile = path.join(tempDir, 'grandchild.pid');

    try {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const pidFile = process.argv[1];',
        'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        'fs.writeFileSync(pidFile, String(grand.pid), "utf8");',
        'process.stdout.write("spawned-grandchild=" + grand.pid + "\\n");',
        'setInterval(() => {}, 1000);',
      ].join('\n');

      const promise = runGuardedProcess({
        command: process.execPath,
        args: ['-e', parentScript, grandchildPidFile],
        timeoutMs: 10_000,
        idleTimeoutMs: 600,
      });

      const pidText = await waitForFileContent(grandchildPidFile, 4_000);
      const grandchildPid = Number.parseInt(pidText, 10);
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      assert.equal(isProcessAlive(grandchildPid), true);

      const result = await promise;
      assert.equal(result.ok, false);
      assert.equal(result.terminationReason, 'IDLE_TIMEOUT');
      assert.equal(result.killed, true);

      // Give OS kernel a brief settle window if needed, then verify both child and grandchild are dead.
      const settleDeadline = Date.now() + 1_500;
      while (
        Date.now() < settleDeadline &&
        (isProcessAlive(grandchildPid) || (result.pid !== undefined && isProcessAlive(result.pid)))
      ) {
        await new Promise((resolve) => {
          setTimeout(resolve, 30);
        });
      }

      if (result.pid !== undefined) {
        assert.equal(isProcessAlive(result.pid), false, `Child PID ${result.pid} still alive`);
      }
      assert.equal(
        isProcessAlive(grandchildPid),
        false,
        `Grandchild PID ${grandchildPid} leaked as zombie`,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('supports pre-aborted and in-flight AbortSignal cancellation cleanly', async () => {
    const preAborted = new AbortController();
    preAborted.abort();

    const preResult = await runGuardedProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("should-not-run");'],
      abortSignal: preAborted.signal,
    });
    assert.equal(preResult.ok, false);
    assert.equal(preResult.terminationReason, 'ABORTED');
    assert.equal(preResult.aborted, true);
    assert.equal(preResult.stdout, '');

    const liveController = new AbortController();
    const timer = setTimeout(() => {
      liveController.abort();
    }, 150);

    try {
      const abortedResult = await runGuardedProcess({
        command: process.execPath,
        args: ['-e', 'setInterval(() => { process.stdout.write("."); }, 50);'],
        timeoutMs: 10_000,
        idleTimeoutMs: 10_000,
        abortSignal: liveController.signal,
      });

      assert.equal(abortedResult.ok, false);
      assert.equal(abortedResult.terminationReason, 'ABORTED');
      assert.equal(abortedResult.aborted, true);
      assert.equal(abortedResult.killed, true);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('Milestone 8: LoopBreaker error fingerprinting and circuit breaking', () => {
  it('trips on 3 consecutive identical errors with normalized volatile fields and key-order-independent args', () => {
    const breaker = new LoopBreaker({ maxRepeatedErrors: 3 });

    const first = breaker.recordError({
      op: 'run_command',
      args: { cmd: 'pnpm test', retries: 1 },
      error:
        '\u001b[31m2026-12-15T11:40:01.123Z\u001b[0m pid=10421 req=550e8400-e29b-41d4-a716-446655440000 Failed at 0x7ff01234abcd in 125ms: ENOENT missing file.ts',
    });
    assert.equal(first.tripped, false);
    assert.equal(first.consecutiveCount, 1);
    assert.match(first.fingerprint, /^[a-f0-9]{64}$/u);

    const second = breaker.recordError({
      op: 'run_command',
      args: { retries: 1, cmd: 'pnpm test' },
      error:
        '2026-12-15T11:40:09.999Z pid=29884 req=123e4567-e89b-12d3-a456-426614174000 Failed at 0x7ff09999eeee in 980ms: ENOENT missing file.ts',
    });
    assert.equal(second.tripped, false);
    assert.equal(second.consecutiveCount, 2);
    assert.equal(second.fingerprint, first.fingerprint);

    const third = breaker.recordError({
      op: 'run_command',
      args: { cmd: 'pnpm test', retries: 1 },
      error:
        '2026-12-15T11:40:15.500Z pid=55112 req=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee Failed at 0x0000deadbeef in 4.2s: ENOENT missing file.ts',
    });
    assert.equal(third.tripped, true);
    assert.equal(third.consecutiveCount, 3);
    assert.equal(third.fingerprint, first.fingerprint);
    assert.ok(third.reason !== undefined && third.reason.includes('LoopBreaker tripped'));
    assert.equal(breaker.isTripped(), true);

    const snapshot = breaker.getSnapshot();
    assert.equal(snapshot.tripped, true);
    assert.equal(snapshot.consecutiveCount, 3);
    assert.equal(snapshot.totalErrors, 3);
    assert.equal(snapshot.lastFingerprint, first.fingerprint);
  });

  it('resets consecutive streak on distinct errors, distinct args, or intervening success', () => {
    const breaker = new LoopBreaker({ maxRepeatedErrors: 3 });

    const e1 = breaker.recordError({
      op: 'edit_file',
      args: { path: 'src/a.ts' },
      error: 'Target not found',
    });
    const e2 = breaker.recordError({
      op: 'edit_file',
      args: { path: 'src/a.ts' },
      error: 'Target not found',
    });
    assert.equal(e1.consecutiveCount, 1);
    assert.equal(e2.consecutiveCount, 2);

    // Distinct file argument resets consecutive counter.
    const eDifferentArg = breaker.recordError({
      op: 'edit_file',
      args: { path: 'src/b.ts' },
      error: 'Target not found',
    });
    assert.equal(eDifferentArg.tripped, false);
    assert.equal(eDifferentArg.consecutiveCount, 1);
    assert.notEqual(eDifferentArg.fingerprint, e1.fingerprint);

    // Second error on src/b.ts, then a success resets the streak.
    breaker.recordError({
      op: 'edit_file',
      args: { path: 'src/b.ts' },
      error: 'Target not found',
    });
    breaker.recordSuccess();

    const afterSuccess = breaker.recordError({
      op: 'edit_file',
      args: { path: 'src/b.ts' },
      error: 'Target not found',
    });
    assert.equal(afterSuccess.tripped, false);
    assert.equal(afterSuccess.consecutiveCount, 1);
    assert.equal(breaker.isTripped(), false);

    // Distinct exit codes must remain distinguishable after normalization.
    const fpExit1 = computeErrorFingerprint({
      op: 'run_command',
      args: 'npm test',
      error: 'Command failed with exit code 1',
    });
    const fpExit2 = computeErrorFingerprint({
      op: 'run_command',
      args: 'npm test',
      error: 'Command failed with exit code 2',
    });
    assert.notEqual(fpExit1.hash, fpExit2.hash);
    assert.match(normalizeErrorMessage('2026-01-01T00:00:00Z failed in 120ms'), /<TIMESTAMP>/u);
  });

  it('supports recordErrorOrThrow and full reset()', () => {
    const breaker = new LoopBreaker({ maxRepeatedErrors: 2 });

    breaker.recordErrorOrThrow({
      op: 'web_fetch',
      args: { url: 'https://example.invalid' },
      error: new Error('ECONNREFUSED'),
    });

    assert.throws(
      () =>
        breaker.recordErrorOrThrow({
          op: 'web_fetch',
          args: { url: 'https://example.invalid' },
          error: new Error('ECONNREFUSED'),
        }),
      (error: unknown) => {
        assert.ok(error instanceof LoopBreakerTrippedError);
        assert.equal(error.consecutiveCount, 2);
        assert.equal(error.maxRepeatedErrors, 2);
        assert.equal(error.op, 'web_fetch');
        assert.match(error.message, /LoopBreaker tripped/u);
        return true;
      },
    );

    assert.equal(breaker.isTripped(), true);
    breaker.reset();
    assert.equal(breaker.isTripped(), false);
    assert.equal(breaker.getSnapshot().totalErrors, 0);
  });
});

describe('Milestone 8: Mock Worker integration with Watchdog + LoopBreaker', () => {
  it('stops a looping Mock Worker on 3rd interactive-prompt kill and emits a valid FAILED Receipt with disk log', async () => {
    const tempDir = createTempDir('mock-worker-loop');
    const logPath = path.join(tempDir, 'task-cli.attempt-1.log');

    try {
      const breaker = new LoopBreaker({ maxRepeatedErrors: 3 });
      let invocations = 0;
      let lastWatchdogResult: GuardedProcessResult | undefined;
      let blockReason: string | undefined;

      // Simulate a Mock Worker loop that stubbornly retries the same prompting CLI command.
      for (let step = 1; step <= 6; step += 1) {
        invocations += 1;
        const result = await runGuardedProcess({
          command: process.execPath,
          args: [
            '-e',
            'process.stdout.write("Apply destructive migration? [y/N] "); setInterval(() => {}, 1000);',
          ],
          timeoutMs: 5_000,
          idleTimeoutMs: 5_000,
          logFilePath: logPath,
        });
        lastWatchdogResult = result;

        assert.equal(result.terminationReason, 'INTERACTIVE_PROMPT');
        assert.equal(result.interactivePromptDetected, true);

        const check = breaker.recordError({
          op: 'cli_exec',
          args: { preset: 'mock-cli', stepAction: 'migrate' },
          error: `${result.terminationReason}: ${result.matchedPromptText ?? 'unknown'}`,
        });
        if (check.tripped) {
          blockReason = check.reason;
          break;
        }
      }

      // Must stop immediately at attempt 3 rather than burning steps 4..6.
      assert.equal(invocations, 3);
      assert.equal(breaker.isTripped(), true);
      assert.ok(blockReason !== undefined && blockReason.includes('LoopBreaker tripped'));
      assert.ok(lastWatchdogResult !== undefined);
      assert.equal(existsSync(logPath), true);

      const receipt = parseReceipt({
        taskId: 'task-migrate',
        attempt: 1,
        workerId: 'mock-cli-worker',
        modelUsed: 'mock-tier-1',
        status: 'FAILED',
        artifacts: [],
        summary: 'Aborted after repeated interactive prompts killed by watchdog.',
        blockReason: blockReason.slice(0, 240),
        logPath,
        metrics: {
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: lastWatchdogResult.durationMs,
          toolCalls: invocations,
        },
      });

      assert.equal(receipt.status, 'FAILED');
      assert.equal(receipt.metrics.toolCalls, 3);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('Audit Hardening #4: Debounced prompt detection, extended TUI prompts & anti-spinner idle guard', () => {
  it('does NOT falsely kill healthy test or diff output mentioning [y/N] or Press any key mid-output', async () => {
    const healthyOutputScript = [
      'process.stdout.write("✔ kills processes when [y/N] or Press any key appears\\n");',
      'setTimeout(() => {',
      '  process.stdout.write("diff --git a/src/watchdog.ts b/src/watchdog.ts\\n+  /[y/N]/,\\n");',
      '  process.stdout.write("All 18 tests passed.\\n");',
      '}, 40);',
    ].join('\n');

    const result = await runGuardedProcess({
      command: process.execPath,
      args: ['-e', healthyOutputScript],
      timeoutMs: 5_000,
      idleTimeoutMs: 2_000,
      detectInteractivePrompts: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.terminationReason, 'EXITED');
    assert.equal(result.interactivePromptDetected, false);
    assert.match(result.stdout, /All 18 tests passed\./u);
  });

  it('catches modern CLI/TUI prompts (npx (y), ssh fingerprint, Inquirer ❯ 1. Yes, Do you want to proceed?) after debounce silence', async () => {
    const scenarios = [
      {
        label: 'npx Ok to proceed? (y)',
        script: 'process.stdout.write("Need to install the following packages:\\nOk to proceed? (y) "); setInterval(() => {}, 1000);',
      },
      {
        label: 'ssh fingerprint prompt',
        script: 'process.stderr.write("Are you sure you want to continue connecting (yes/no/[fingerprint])? "); setInterval(() => {}, 1000);',
      },
      {
        label: 'TUI selector ❯ 1. Yes',
        script: 'process.stdout.write("Do you want to proceed?\\n❯ 1. Yes\\n  2. No\\n"); setInterval(() => {}, 1000);',
      },
    ];

    for (const scenario of scenarios) {
      const result = await runGuardedProcess({
        command: process.execPath,
        args: ['-e', scenario.script],
        timeoutMs: 8_000,
        idleTimeoutMs: 8_000,
        promptDebounceMs: 250,
      });

      assert.equal(result.ok, false, `Expected failure for ${scenario.label}`);
      assert.equal(
        result.terminationReason,
        'INTERACTIVE_PROMPT',
        `Expected INTERACTIVE_PROMPT for ${scenario.label}, got ${result.terminationReason}`,
      );
      assert.equal(result.interactivePromptDetected, true);
      assert.equal(result.killed, true);
    }
  });

  it('does NOT reset idle timeout on Braille spinners, dot ticks, or identical repeated Retrying lines', async () => {
    const spinnerResult = await runGuardedProcess({
      command: process.execPath,
      args: [
        '-e',
        'const frames = ["⠋", "⠙", "⠹", "⠸"]; let i = 0; setInterval(() => { process.stdout.write("\\r" + frames[i++ % frames.length] + " Waiting for server..."); }, 60);',
      ],
      timeoutMs: 6_000,
      idleTimeoutMs: 350,
    });

    assert.equal(spinnerResult.ok, false);
    assert.equal(spinnerResult.terminationReason, 'IDLE_TIMEOUT');
    assert.equal(spinnerResult.idleTimedOut, true);

    const retryLoopResult = await runGuardedProcess({
      command: process.execPath,
      args: [
        '-e',
        'setInterval(() => { process.stdout.write("Retrying...\\n"); }, 60);',
      ],
      timeoutMs: 6_000,
      idleTimeoutMs: 350,
    });

    assert.equal(retryLoopResult.ok, false);
    assert.equal(retryLoopResult.terminationReason, 'IDLE_TIMEOUT');
    assert.equal(retryLoopResult.idleTimedOut, true);
  });
});
