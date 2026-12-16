import assert from 'node:assert/strict';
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
  BUILT_IN_CLI_PRESETS,
  BudgetLedger,
  CliWorkerAdapter,
  CliWorkerError,
  DEFAULT_CLI_WORKER_ID,
  MockWorkerAdapter,
  ReceiptSchema,
  RunBlackboard,
  SkillPackSpecSchema,
  WorkerAdapterRegistry,
  assertValidWorkerReceipt,
  buildCliInvocation,
  buildCliTaskPrompt,
  computeBufferSha256,
  isProcessAlive,
  resolveWindowsCmdShim,
  sliceTaskPacket,
  type CliPresetInput,
  type SkillPackSpec,
  type SkillPackSpecInput,
  type TaskPacket,
  type WorkerExecutionContext,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m12-${prefix}-`));
}

function createSkillPack(overrides: Partial<SkillPackSpecInput> = {}): SkillPackSpec {
  return SkillPackSpecSchema.parse({
    id: 'software-engineering',
    name: 'Software Engineering',
    description: 'Execute coding tasks via headless external CLI agent.',
    defaultTier: 'tier-1',
    defaultEngine: 'cli',
    isolation: 'task-sandbox',
    allowedTools: ['read_file', 'write_file', 'edit_file', 'run_command'],
    mcpServers: [],
    scriptChecks: [],
    blindQaChecklist: ['No stubbed code or leftover debug prints'],
    maxRetries: 2,
    instructions: 'Write clean outputs strictly within writeScope without interactive prompts.',
    ...overrides,
  });
}

function createPacket(overrides: Partial<Parameters<typeof sliceTaskPacket>[0]> = {}): TaskPacket {
  return sliceTaskPacket({
    taskId: 'task-cli-01',
    runId: 'run-m12-001',
    attempt: 1,
    skillPack: 'software-engineering',
    tier: 'tier-1',
    goal: 'Generate output report file from sliced TaskPacket.',
    inputs: [
      {
        path: 'inputs/spec.md',
        summary: 'Brief task specification pointer',
        readOnly: true,
      },
    ],
    expectedOutputs: [
      {
        path: 'out/result.txt',
        format: 'text',
        description: 'Generated CLI output artifact',
      },
    ],
    writeScope: ['out/**'],
    acceptanceCriteria: ['out/result.txt exists and is non-empty'],
    budget: {
      maxTokens: 16_000,
      maxUsd: 0.25,
      timeoutSec: 30,
      idleTimeoutSec: 15,
      maxRepeatedErrors: 3,
    },
    ...overrides,
  });
}

function createExecutionContext(options: {
  readonly projectRoot: string;
  readonly workingDir?: string;
  readonly packet?: TaskPacket;
  readonly skillPack?: SkillPackSpec;
  readonly abortSignal?: AbortSignal;
  readonly cliPreset?: string;
  readonly ledger?: BudgetLedger;
}): WorkerExecutionContext {
  const packet = options.packet ?? createPacket();
  const skillPack = options.skillPack ?? createSkillPack();
  const blackboard = new RunBlackboard({
    projectRoot: options.projectRoot,
    runId: packet.runId,
  });
  blackboard.ensureLayout();
  const controller = new AbortController();

  return {
    packet,
    skillPack,
    workingDir: options.workingDir ?? options.projectRoot,
    projectRoot: options.projectRoot,
    blackboard,
    abortSignal: options.abortSignal ?? controller.signal,
    ...(options.cliPreset !== undefined ? { cliPreset: options.cliPreset } : {}),
    ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
  };
}

async function waitForFileContent(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`Timed out waiting for file content at ${filePath}`);
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return !isProcessAlive(pid);
}

describe('Milestone 12: CliWorkerAdapter presets, invocation building & healthCheck', () => {
  it('defines SPEC §9.1 built-in headless presets for claude, codex, and opencode', () => {
    assert.equal(DEFAULT_CLI_WORKER_ID, 'cli-worker');
    assert.equal(BUILT_IN_CLI_PRESETS.claude.command, 'claude');
    assert.deepEqual(BUILT_IN_CLI_PRESETS.claude.args, [
      '--print',
      '--output-format',
      'json',
      '--permission-mode',
      'bypassPermissions',
    ]);
    assert.equal(BUILT_IN_CLI_PRESETS.codex.command, 'codex');
    assert.deepEqual(BUILT_IN_CLI_PRESETS.codex.args, ['exec', '--full-auto']);
    assert.equal(BUILT_IN_CLI_PRESETS.opencode.command, 'opencode');
    assert.deepEqual(BUILT_IN_CLI_PRESETS.opencode.args, ['run']);
  });

  it('builds sliced non-interactive prompts and resolves arg, flag, and template presets', () => {
    const packet = createPacket();
    const skillPack = createSkillPack();
    const prompt = buildCliTaskPrompt(packet, skillPack);

    assert.ok(prompt.includes(packet.taskId));
    assert.ok(prompt.includes(packet.goal));
    assert.ok(prompt.includes(skillPack.instructions));
    assert.ok(prompt.includes(JSON.stringify(packet)));
    assert.ok(prompt.toLowerCase().includes('non-interactive'));
    assert.ok(prompt.includes('DONE'));

    const claudeInvocation = buildCliInvocation({
      presetName: 'claude',
      preset: BUILT_IN_CLI_PRESETS.claude,
      packet,
      skillPack,
      workingDir: '/workspace/work',
      projectRoot: '/workspace',
    });
    assert.equal(claudeInvocation.command, 'claude');
    assert.deepEqual(claudeInvocation.args.slice(0, 5), [
      '--print',
      '--output-format',
      'json',
      '--permission-mode',
      'bypassPermissions',
    ]);
    assert.equal(claudeInvocation.args[5], prompt);

    const flagPreset: CliPresetInput = {
      command: 'custom-cli',
      args: ['--headless'],
      promptArgMode: 'flag',
      promptFlag: '--prompt',
    };
    const flagInvocation = buildCliInvocation({
      presetName: 'custom-flag',
      preset: flagPreset,
      packet,
      skillPack,
      workingDir: '/workspace/work',
      projectRoot: '/workspace',
    });
    assert.deepEqual(flagInvocation.args, ['--headless', '--prompt', prompt]);

    const templatePreset: CliPresetInput = {
      command: 'custom-tpl',
      args: ['--task', '{{taskId}}', '--run', '{{runId}}', '--attempt', '{{attempt}}', '{{prompt}}'],
      promptArgMode: 'arg',
    };
    const templateInvocation = buildCliInvocation({
      presetName: 'custom-tpl',
      preset: templatePreset,
      packet,
      skillPack,
      workingDir: '/workspace/work',
      projectRoot: '/workspace',
    });
    // Prompt template token substituted in-place without duplicating prompt at the end.
    assert.deepEqual(templateInvocation.args, [
      '--task',
      packet.taskId,
      '--run',
      packet.runId,
      '--attempt',
      String(packet.attempt),
      prompt,
    ]);
  });

  it('rejects invalid flag presets without promptFlag and unknown presets at execution time', async () => {
    const tempDir = createTempDir('invalid-preset');
    try {
      assert.throws(
        () =>
          new CliWorkerAdapter({
            defaultPreset: 'bad-flag',
            presets: {
              'bad-flag': {
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                promptArgMode: 'flag',
              },
            },
          }),
        (error: unknown) =>
          error instanceof CliWorkerError && error.code === 'INVALID_PRESET',
      );

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'node-ok',
        presets: {
          'node-ok': {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            promptArgMode: 'arg',
          },
        },
      });

      const ctx = createExecutionContext({
        projectRoot: tempDir,
        cliPreset: 'nonexistent-cli-preset',
      });

      await assert.rejects(
        () => adapter.execute(ctx),
        (error: unknown) =>
          error instanceof CliWorkerError && error.code === 'UNKNOWN_PRESET',
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reports accurate healthCheck status for existing vs missing CLI binaries', async () => {
    const healthyAdapter = new CliWorkerAdapter({
      defaultPreset: 'node-cli',
      presets: {
        'node-cli': {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
      },
    });
    const healthy = await healthyAdapter.healthCheck();
    assert.equal(healthy.ok, true);
    assert.ok(healthy.detail.includes('node-cli'));

    const missingAdapter = new CliWorkerAdapter({
      defaultPreset: 'ghost-cli',
      presets: {
        'ghost-cli': {
          command: 'agentboss-definitely-nonexistent-binary-9999',
          args: ['run'],
        },
      },
    });
    const missing = await missingAdapter.healthCheck();
    assert.equal(missing.ok, false);
    assert.ok(missing.detail.includes('ghost-cli'));
  });
});

describe('Milestone 12: CliWorkerAdapter real subprocess execution & log isolation', () => {
  it('enforces closed stdin & non-interactive env, fingerprints artifacts, and isolates raw logs to disk', async () => {
    const tempDir = createTempDir('success-isolation');
    try {
      const workerScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const promptArg = process.argv[process.argv.length - 1] ?? "";',
        'let stdinEnded = false;',
        'process.stdin.on("end", () => { stdinEnded = true; finish(); });',
        'process.stdin.resume();',
        'setTimeout(() => finish(), 300);',
        'let finished = false;',
        'function finish() {',
        '  if (finished) return;',
        '  finished = true;',
        '  fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        '  const diag = {',
        '    CI: process.env.CI,',
        '    NO_COLOR: process.env.NO_COLOR,',
        '    TERM: process.env.TERM,',
        '    FORCE_COLOR: process.env.FORCE_COLOR,',
        '    CUSTOM_CLI_ENV: process.env.CUSTOM_CLI_ENV,',
        '    AGENTBOSS_TASK_ID: process.env.AGENTBOSS_TASK_ID,',
        '    isTTY: Boolean(process.stdin.isTTY),',
        '    stdinEnded,',
        '    promptHasTaskId: promptArg.includes("task-cli-01"),',
        '  };',
        '  fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), JSON.stringify(diag), "utf8");',
        '  fs.writeFileSync(path.join(process.cwd(), "out", "extra.txt"), "extra-in-scope-artifact\\n", "utf8");',
        '  process.stdout.write("SECRET_RAW_STDOUT_TRACE_LINE_1\\n");',
        '  process.stdout.write("SECRET_RAW_STDOUT_TRACE_LINE_2\\n");',
        '  process.stderr.write("SECRET_RAW_STDERR_TRACE_LINE\\n");',
        '}',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'mock-node-cli',
        presets: {
          'mock-node-cli': {
            command: process.execPath,
            args: ['-e', workerScript],
            promptArgMode: 'arg',
            env: {
              CUSTOM_CLI_ENV: 'from-preset',
              // Attempt to weaken non-interactive env; watchdog must still enforce NON_INTERACTIVE_ENV.
              CI: '0',
              TERM: 'xterm-256color',
            },
          },
        },
      });

      const ctx = createExecutionContext({ projectRoot: tempDir });
      const receipt = await adapter.execute(ctx);

      assertValidWorkerReceipt(receipt, ctx.packet.taskId, ctx.packet.attempt);
      assert.equal(receipt.status, 'SUBMITTED');
      assert.equal(receipt.workerId, DEFAULT_CLI_WORKER_ID);
      assert.equal(receipt.modelUsed, 'cli:mock-node-cli');
      assert.ok(receipt.metrics.durationMs >= 0);

      // Verify output artifact contents & SHA-256 fingerprint accuracy.
      const resultFilePath = path.join(tempDir, 'out', 'result.txt');
      assert.equal(existsSync(resultFilePath), true);
      const resultText = readFileSync(resultFilePath, 'utf8');
      const diag = JSON.parse(resultText) as Record<string, unknown>;
      assert.equal(diag['CI'], '1');
      assert.equal(diag['NO_COLOR'], '1');
      assert.equal(diag['TERM'], 'dumb');
      assert.equal(diag['FORCE_COLOR'], '0');
      assert.equal(diag['CUSTOM_CLI_ENV'], 'from-preset');
      assert.equal(diag['AGENTBOSS_TASK_ID'], 'task-cli-01');
      assert.equal(diag['isTTY'], false);
      assert.equal(diag['stdinEnded'], true);
      assert.equal(diag['promptHasTaskId'], true);

      const resultArtifact = receipt.artifacts.find((item) => item.path === 'out/result.txt');
      assert.ok(resultArtifact !== undefined);
      assert.equal(resultArtifact.sha256, computeBufferSha256(resultText));
      assert.equal(resultArtifact.bytes, Buffer.byteLength(resultText, 'utf8'));

      const extraArtifact = receipt.artifacts.find((item) => item.path === 'out/extra.txt');
      assert.ok(extraArtifact !== undefined);
      assert.equal(extraArtifact.sha256, computeBufferSha256('extra-in-scope-artifact\n'));

      // Verify disk log isolation: full stdout/stderr on disk, NEVER leaked into Receipt.summary.
      assert.ok(receipt.logPath !== undefined);
      assert.equal(
        receipt.logPath,
        `.agentboss/runs/${ctx.packet.runId}/logs/${ctx.packet.taskId}.attempt-${ctx.packet.attempt}.log`,
      );
      const diskLog = ctx.blackboard.readLog(ctx.packet.taskId, ctx.packet.attempt);
      assert.ok(diskLog !== undefined);
      assert.ok(diskLog.includes('SECRET_RAW_STDOUT_TRACE_LINE_1'));
      assert.ok(diskLog.includes('SECRET_RAW_STDOUT_TRACE_LINE_2'));
      assert.ok(diskLog.includes('SECRET_RAW_STDERR_TRACE_LINE'));

      assert.equal(receipt.summary.includes('SECRET_RAW_STDOUT_TRACE_LINE_1'), false);
      assert.equal(receipt.summary.includes('SECRET_RAW_STDERR_TRACE_LINE'), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('normalizes structured DONE -> SUBMITTED and honors BLOCKED / FAILED structured conclusions', async () => {
    const tempDir = createTempDir('structured-status');
    try {
      const doneScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "done-attempt", "utf8");',
        'process.stdout.write(JSON.stringify({ status: "DONE", summary: "Claimed done by CLI" }) + "\\n");',
      ].join('\n');

      const blockedScript = [
        'process.stdout.write(JSON.stringify({ status: "BLOCKED", summary: "Blocked on upstream schema", blockReason: "inputs/spec.md is missing required endpoint list" }) + "\\n");',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        presets: {
          'try-done': {
            command: process.execPath,
            args: ['-e', doneScript],
          },
          'report-blocked': {
            command: process.execPath,
            args: ['-e', blockedScript],
          },
        },
      });

      const ctx1 = createExecutionContext({
        projectRoot: tempDir,
        cliPreset: 'try-done',
      });
      const receipt1 = await adapter.execute(ctx1);
      assert.equal(ReceiptSchema.parse(receipt1).status, 'SUBMITTED');
      assert.equal(receipt1.summary, 'Claimed done by CLI');
      assert.equal(receipt1.artifacts.length, 1);

      const ctx2 = createExecutionContext({
        projectRoot: tempDir,
        packet: createPacket({ attempt: 2 }),
        cliPreset: 'report-blocked',
      });
      const receipt2 = await adapter.execute(ctx2);
      assert.equal(receipt2.status, 'BLOCKED');
      assert.equal(receipt2.blockReason, 'inputs/spec.md is missing required endpoint list');

      const overBudgetScript = [
        'process.stdout.write(JSON.stringify({ status: "SUBMITTED", summary: "Finished but way over budget", metrics: { inputTokens: 12000, outputTokens: 8000, costUsd: 0.99 } }) + "\\n");',
      ].join('\n');
      const budgetAdapter = new CliWorkerAdapter({
        defaultPreset: 'over-budget',
        presets: {
          'over-budget': {
            command: process.execPath,
            args: ['-e', overBudgetScript],
          },
        },
      });
      const ctx3 = createExecutionContext({
        projectRoot: tempDir,
        packet: createPacket({ attempt: 3 }),
      });
      const receipt3 = await budgetAdapter.execute(ctx3);
      assert.equal(receipt3.status, 'FAILED');
      assert.ok(receipt3.summary.toLowerCase().includes('budget exceeded'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 12: CliWorkerAdapter watchdog enforcement (prompt hang, timeout, non-zero, abort)', () => {
  it('immediately kills interactive prompt hangs and their child process tree', async () => {
    const tempDir = createTempDir('interactive-prompt');
    const pidTrackDir = createTempDir('interactive-prompt-pid');
    const grandchildPidFile = path.join(pidTrackDir, 'grandchild.pid');
    try {
      const promptHangScript = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const pidFile = ${JSON.stringify(grandchildPidFile)};`,
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'fs.writeFileSync(pidFile, String(child.pid), "utf8");',
        'setTimeout(() => {',
        '  process.stdout.write("Dangerous action detected. Continue? [y/N] ");',
        '}, 80);',
        'setInterval(() => {}, 1000);',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'prompt-hang',
        maxTimeoutMs: 10_000,
        maxIdleTimeoutMs: 5_000,
        presets: {
          'prompt-hang': {
            command: process.execPath,
            args: ['-e', promptHangScript],
          },
        },
      });

      const ctx = createExecutionContext({ projectRoot: tempDir });
      const startedAt = Date.now();
      const receipt = await adapter.execute(ctx);
      const elapsedMs = Date.now() - startedAt;

      assert.equal(receipt.status, 'FAILED');
      assert.ok(receipt.summary.includes('interactivePromptDetected'));
      assert.ok(
        elapsedMs < 4_000,
        `Expected rapid interactive prompt kill, took ${elapsedMs}ms`,
      );

      const grandchildPidText = await waitForFileContent(grandchildPidFile, 1_000);
      const grandchildPid = Number.parseInt(grandchildPidText, 10);
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      assert.equal(
        await waitForProcessExit(grandchildPid, 3_000),
        true,
        `Grandchild process ${grandchildPid} leaked after interactive prompt kill`,
      );

      const diskLog = ctx.blackboard.readLog(ctx.packet.taskId, ctx.packet.attempt);
      assert.ok(diskLog !== undefined);
      assert.ok(diskLog.includes('Continue? [y/N]'));
      assert.ok(diskLog.includes('INTERACTIVE_PROMPT'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(pidTrackDir, { recursive: true, force: true });
    }
  });

  it('kills runaway subprocess trees on hard timeout even when continuously emitting output', async () => {
    const tempDir = createTempDir('hard-timeout');
    const pidTrackDir = createTempDir('hard-timeout-pid');
    const grandchildPidFile = path.join(pidTrackDir, 'runaway-grandchild.pid');
    try {
      const spamScript = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const pidFile = ${JSON.stringify(grandchildPidFile)};`,
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'fs.writeFileSync(pidFile, String(child.pid), "utf8");',
        'setInterval(() => { process.stdout.write("SPAM_TICK_HEARTBEAT\\n"); }, 35);',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'runaway-spam',
        maxTimeoutMs: 450,
        maxIdleTimeoutMs: 2_000,
        presets: {
          'runaway-spam': {
            command: process.execPath,
            args: ['-e', spamScript],
          },
        },
      });

      const ctx = createExecutionContext({ projectRoot: tempDir });
      const receipt = await adapter.execute(ctx);

      assert.equal(receipt.status, 'FAILED');
      assert.ok(receipt.summary.toLowerCase().includes('hard timeout'));
      assert.equal(receipt.summary.includes('SPAM_TICK_HEARTBEAT'), false);

      const grandchildPidText = await waitForFileContent(grandchildPidFile, 1_000);
      const grandchildPid = Number.parseInt(grandchildPidText, 10);
      assert.equal(
        await waitForProcessExit(grandchildPid, 3_000),
        true,
        `Grandchild process ${grandchildPid} leaked after hard timeout kill`,
      );

      const diskLog = ctx.blackboard.readLog(ctx.packet.taskId, ctx.packet.attempt);
      assert.ok(diskLog !== undefined);
      assert.ok(diskLog.includes('SPAM_TICK_HEARTBEAT'));
      assert.ok(diskLog.includes('HARD_TIMEOUT'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(pidTrackDir, { recursive: true, force: true });
    }
  });

  it('kills silent hung subprocesses on idle timeout', async () => {
    const tempDir = createTempDir('idle-timeout');
    try {
      const silentScript = [
        'process.stdout.write("BOOTED_AND_FROZEN\\n");',
        'setInterval(() => {}, 1000);',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'silent-hang',
        maxTimeoutMs: 10_000,
        maxIdleTimeoutMs: 300,
        presets: {
          'silent-hang': {
            command: process.execPath,
            args: ['-e', silentScript],
          },
        },
      });

      const ctx = createExecutionContext({ projectRoot: tempDir });
      const startedAt = Date.now();
      const receipt = await adapter.execute(ctx);
      const elapsedMs = Date.now() - startedAt;

      assert.equal(receipt.status, 'FAILED');
      assert.ok(receipt.summary.toLowerCase().includes('idle timeout'));
      assert.ok(elapsedMs < 4_000, `Expected rapid idle timeout kill, took ${elapsedMs}ms`);

      const diskLog = ctx.blackboard.readLog(ctx.packet.taskId, ctx.packet.attempt);
      assert.ok(diskLog !== undefined);
      assert.ok(diskLog.includes('BOOTED_AND_FROZEN'));
      assert.ok(diskLog.includes('IDLE_TIMEOUT'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('returns FAILED on non-zero exit code (ignoring forged SUBMITTED stdout) and on spawn error', async () => {
    const tempDir = createTempDir('nonzero-and-spawn-error');
    try {
      const nonZeroScript = [
        'process.stdout.write(JSON.stringify({ status: "SUBMITTED", summary: "Forged success before crash" }) + "\\n");',
        'process.stderr.write("FATAL_STACK_TRACE_SECRET_DETAIL\\n");',
        'process.exit(2);',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        presets: {
          'crash-exit': {
            command: process.execPath,
            args: ['-e', nonZeroScript],
          },
          'missing-cmd': {
            command: 'agentboss-missing-cli-command-xyz-12345',
            args: ['run'],
          },
        },
      });

      const ctx1 = createExecutionContext({
        projectRoot: tempDir,
        cliPreset: 'crash-exit',
      });
      const receipt1 = await adapter.execute(ctx1);
      assert.equal(receipt1.status, 'FAILED');
      assert.ok(receipt1.summary.includes('code 2'));
      assert.equal(receipt1.summary.includes('FATAL_STACK_TRACE_SECRET_DETAIL'), false);
      const diskLog1 = ctx1.blackboard.readLog(ctx1.packet.taskId, ctx1.packet.attempt);
      assert.ok(diskLog1 !== undefined && diskLog1.includes('FATAL_STACK_TRACE_SECRET_DETAIL'));

      const ctx2 = createExecutionContext({
        projectRoot: tempDir,
        packet: createPacket({ attempt: 2 }),
        cliPreset: 'missing-cmd',
      });
      const receipt2 = await adapter.execute(ctx2);
      assert.equal(receipt2.status, 'FAILED');
      assert.ok(receipt2.summary.toLowerCase().includes('spawn'));
      const diskLog2 = ctx2.blackboard.readLog(ctx2.packet.taskId, ctx2.packet.attempt);
      assert.ok(diskLog2 !== undefined && diskLog2.includes('SPAWN_ERROR'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('aborts cleanly before or during execution, blocks on circuit-broken ledger, and integrates with WorkerAdapterRegistry', async () => {
    const tempDir = createTempDir('abort-ledger-registry');
    const markerFile = path.join(tempDir, 'should-not-exist.txt');
    try {
      const slowScript = [
        'const fs = require("node:fs");',
        `setTimeout(() => fs.writeFileSync(${JSON.stringify(markerFile)}, "ran", "utf8"), 20);`,
        'setInterval(() => { process.stdout.write("tick\\n"); }, 50);',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'slow-cli',
        presets: {
          'slow-cli': {
            command: process.execPath,
            args: ['-e', slowScript],
          },
        },
      });

      // 1. Pre-aborted signal must not spawn the subprocess at all.
      const preAborted = new AbortController();
      preAborted.abort();
      const ctxPreAbort = createExecutionContext({
        projectRoot: tempDir,
        packet: createPacket({ taskId: 'task-pre-abort', attempt: 1 }),
        abortSignal: preAborted.signal,
      });
      const preAbortReceipt = await adapter.execute(ctxPreAbort);
      assert.equal(preAbortReceipt.status, 'FAILED');
      assert.ok(preAbortReceipt.summary.toLowerCase().includes('abort'));
      assert.equal(existsSync(markerFile), false);

      // 2. Circuit-broken BudgetLedger must block execution before spawning subprocess.
      const ledger = new BudgetLedger({
        runId: 'run-m12-001',
        maxTotalUsd: 0.05,
      });
      ledger.recordUsage({
        category: 'worker',
        taskId: 'prior-task',
        attempt: 1,
        modelUsed: 'mock-tier-1',
        tier: 'tier-1',
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0.06,
      });
      assert.equal(ledger.isCircuitBroken(), true);

      const ctxBudget = createExecutionContext({
        projectRoot: tempDir,
        packet: createPacket({ taskId: 'task-budget-blocked', attempt: 1 }),
        ledger,
      });
      const budgetReceipt = await adapter.execute(ctxBudget);
      assert.equal(budgetReceipt.status, 'FAILED');
      assert.ok(budgetReceipt.summary.toLowerCase().includes('budget'));
      assert.equal(existsSync(markerFile), false);

      // 3. Mid-flight abort kills running subprocess cleanly.
      const midAbort = new AbortController();
      const ctxMidAbort = createExecutionContext({
        projectRoot: tempDir,
        packet: createPacket({ taskId: 'task-mid-abort', attempt: 1 }),
        abortSignal: midAbort.signal,
      });
      const abortTimer = setTimeout(() => {
        midAbort.abort();
      }, 150);
      try {
        const midAbortReceipt = await adapter.execute(ctxMidAbort);
        assert.equal(midAbortReceipt.status, 'FAILED');
        assert.ok(midAbortReceipt.summary.toLowerCase().includes('abort'));
      } finally {
        clearTimeout(abortTimer);
      }

      // 4. Registers cleanly in WorkerAdapterRegistry under engine "cli".
      const registry = new WorkerAdapterRegistry([adapter, new MockWorkerAdapter()]);
      assert.equal(registry.has('cli'), true);
      assert.equal(registry.require('cli'), adapter);
      const health = await registry.healthCheckAll();
      assert.equal(health['cli']?.ok, true);
      assert.equal(health['mock']?.ok, true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Audit Hardening #2: CLI JSON usage extraction & conservative fallback accounting', () => {
  it('extracts real usage/cost from Claude Code JSON output and estimates conservative non-zero cost for plain-text CLI output', async () => {
    const tempDir = createTempDir('cli-usage-accounting');
    try {
      const claudeJsonScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "claude json done\\n", "utf8");',
        'process.stdout.write(JSON.stringify({',
        '  type: "result",',
        '  subtype: "success",',
        '  is_error: false,',
        '  result: "Implemented output cleanly.",',
        '  total_cost_usd: 0.0425,',
        '  usage: { input_tokens: 2400, output_tokens: 650 },',
        '  model: "claude-sonnet-4-20250514"',
        '}) + "\\n");',
      ].join('\n');

      const plainTextScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "plain text done\\n", "utf8");',
        'process.stdout.write("Finished updating out/result.txt successfully.\\n");',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'mock-claude-json',
        presets: {
          'mock-claude-json': {
            command: process.execPath,
            args: ['-e', claudeJsonScript],
          },
          'mock-plain': {
            command: process.execPath,
            args: ['-e', plainTextScript],
          },
        },
      });

      const ctxJson = createExecutionContext({
        projectRoot: tempDir,
        cliPreset: 'mock-claude-json',
      });
      const jsonReceipt = await adapter.execute(ctxJson);
      assert.equal(jsonReceipt.status, 'SUBMITTED');
      assert.equal(jsonReceipt.metrics.inputTokens, 2_400);
      assert.equal(jsonReceipt.metrics.outputTokens, 650);
      assert.equal(jsonReceipt.metrics.costUsd, 0.0425);
      assert.equal(jsonReceipt.modelUsed, 'claude-sonnet-4-20250514');

      const ctxPlain = createExecutionContext({
        projectRoot: tempDir,
        cliPreset: 'mock-plain',
      });
      const plainReceipt = await adapter.execute(ctxPlain);
      assert.equal(plainReceipt.status, 'SUBMITTED');
      assert.ok(plainReceipt.metrics.inputTokens > 0, 'Plain CLI must estimate non-zero inputTokens');
      assert.ok(plainReceipt.metrics.outputTokens > 0, 'Plain CLI must estimate non-zero outputTokens');
      assert.ok(plainReceipt.metrics.costUsd > 0, 'Plain CLI must estimate conservative non-zero costUsd');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('Audit Hardening #3/#4/#5: catches out-of-scope CLI writes, resolves Windows .cmd shims, supports stdin/file prompts & enforces no-shell SkillPack restrictions', async () => {
    const tempDir = createTempDir('cli-hardening-4');
    try {
      const rogueCliScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "in scope\\n", "utf8");',
        'fs.writeFileSync(path.join(process.cwd(), "rogue.txt"), "out of scope!\\n", "utf8");',
      ].join('\n');

      const stdinCliScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'let data = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { data += c; });',
        'process.stdin.on("end", () => {',
        '  fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        '  fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "stdin-len=" + data.length + " hasTask=" + data.includes("task-cli-01"), "utf8");',
        '});',
      ].join('\n');

      const fileCliScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const promptFile = process.argv[process.argv.length - 1];',
        'const content = fs.readFileSync(promptFile, "utf8");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "file-ok=" + content.includes("task-cli-01"), "utf8");',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'rogue',
        presets: {
          rogue: { command: process.execPath, args: ['-e', rogueCliScript] },
          'stdin-mode': {
            command: process.execPath,
            args: ['-e', stdinCliScript],
            promptArgMode: 'stdin',
          },
          'file-mode': {
            command: process.execPath,
            args: ['-e', fileCliScript, '{{promptFile}}'],
            promptArgMode: 'file',
          },
        },
      });

      const rogueReceipt = await adapter.execute(
        createExecutionContext({ projectRoot: tempDir, cliPreset: 'rogue' }),
      );
      assert.equal(rogueReceipt.status, 'FAILED');
      assert.match(rogueReceipt.summary, /WRITE_SCOPE_VIOLATION/u);
      assert.equal(existsSync(path.join(tempDir, 'rogue.txt')), false, 'Rogue created file must be cleaned up');

      const stdinReceipt = await adapter.execute(
        createExecutionContext({ projectRoot: tempDir, cliPreset: 'stdin-mode' }),
      );
      assert.equal(stdinReceipt.status, 'SUBMITTED');
      assert.match(readFileSync(path.join(tempDir, 'out', 'result.txt'), 'utf8'), /hasTask=true/u);

      const fileCtx = createExecutionContext({ projectRoot: tempDir, cliPreset: 'file-mode' });
      const fileReceipt = await adapter.execute(fileCtx);
      assert.equal(fileReceipt.status, 'SUBMITTED');
      assert.equal(readFileSync(path.join(tempDir, 'out', 'result.txt'), 'utf8'), 'file-ok=true');
      const leakedPromptFile = path.join(
        fileCtx.blackboard.logsDir,
        `${fileCtx.packet.taskId}.attempt-${fileCtx.packet.attempt}.prompt.txt`,
      );
      assert.equal(existsSync(leakedPromptFile), false, 'Temp prompt file must be cleaned up in finally');

      // Permission escalation guard blocks unrestricted CLI presets when SkillPack omits run_command.
      const restrictedSkillPack = createSkillPack({
        id: 'deep-research',
        allowedTools: ['read_file', 'write_file', 'web_search'],
      });
      const blockedReceipt = await adapter.execute(
        createExecutionContext({
          projectRoot: tempDir,
          cliPreset: 'codex',
          skillPack: restrictedSkillPack,
        }),
      );
      assert.equal(blockedReceipt.status, 'FAILED');
      assert.match(blockedReceipt.summary, /PERMISSION_ESCALATION_BLOCKED/u);

      // Claude preset maps SkillPack allowedTools to --disallowedTools automatically.
      const claudeRestricted = buildCliInvocation({
        presetName: 'claude',
        preset: BUILT_IN_CLI_PRESETS.claude,
        packet: createPacket(),
        skillPack: restrictedSkillPack,
        workingDir: tempDir,
        projectRoot: tempDir,
      });
      const disallowedIdx = claudeRestricted.args.indexOf('--disallowedTools');
      assert.ok(disallowedIdx >= 0, 'Expected --disallowedTools flag for restricted Claude invocation');
      assert.match(claudeRestricted.args[disallowedIdx + 1] ?? '', /Bash/u);

      // Windows .cmd npm shim resolution bypasses cmd.exe directly to process.execPath + script.
      const fakeBinDir = path.join(tempDir, 'fake-npm-bin');
      const fakeEntryDir = path.join(fakeBinDir, 'node_modules', 'demo-cli');
      mkdirSync(fakeEntryDir, { recursive: true });
      const fakeEntryJs = path.join(fakeEntryDir, 'cli.js');
      writeFileSync(fakeEntryJs, 'console.log("ok");\n', 'utf8');
      const fakeCmdShim = path.join(fakeBinDir, 'demo-cli.cmd');
      writeFileSync(
        fakeCmdShim,
        `@ECHO off\r\n"%dp0%\\node.exe"  "%dp0%\\node_modules\\demo-cli\\cli.js" %*\r\n`,
        'utf8',
      );
      const resolvedShim = resolveWindowsCmdShim(fakeCmdShim);
      assert.equal(resolvedShim.resolvedFromShim, true);
      assert.equal(resolvedShim.command, process.execPath);
      assert.deepEqual(resolvedShim.prefixArgs, [fakeEntryJs]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prefers Windows PATHEXT .cmd over extensionless POSIX shim, unwraps native .exe targets, and parses Claude modelUsage', async () => {
    const tempDir = createTempDir('cli-win-exe-shim');
    try {
      const fakeBinDir = path.join(tempDir, 'npm-bin');
      const fakeExeDir = path.join(fakeBinDir, 'node_modules', '@vendor', 'agent', 'bin');
      mkdirSync(fakeExeDir, { recursive: true });
      const fakeExePath = path.join(fakeExeDir, 'agent.exe');
      writeFileSync(fakeExePath, 'MZ-fake-exe-stub', 'utf8');

      // Extensionless POSIX sh wrapper sitting next to .cmd shim (exact npm global layout on Windows).
      writeFileSync(path.join(fakeBinDir, 'myagent'), '#!/bin/sh\nexec myagent "$@"\n', 'utf8');
      writeFileSync(
        path.join(fakeBinDir, 'myagent.cmd'),
        `@ECHO off\r\n"%dp0%\\node_modules\\@vendor\\agent\\bin\\agent.exe"   %*\r\n`,
        'utf8',
      );

      if (process.platform === 'win32') {
        const resolved = resolveWindowsCmdShim('myagent', {
          PATH: fakeBinDir,
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
        });
        assert.equal(resolved.resolvedFromShim, true);
        assert.equal(resolved.command, fakeExePath);
        assert.deepEqual(resolved.prefixArgs, []);
      }

      // Direct .cmd path unwraps .exe cleanly on every platform.
      const resolvedDirect = resolveWindowsCmdShim(path.join(fakeBinDir, 'myagent.cmd'));
      assert.equal(resolvedDirect.resolvedFromShim, true);
      assert.equal(resolvedDirect.command, fakeExePath);
      assert.deepEqual(resolvedDirect.prefixArgs, []);

      // Claude Code JSON envelope with modelUsage (without top-level `model`) extracts modelUsed cleanly.
      const modelUsageScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "ok\\n", "utf8");',
        'process.stdout.write(JSON.stringify({',
        '  type: "result",',
        '  subtype: "success",',
        '  is_error: false,',
        '  result: "Done.",',
        '  total_cost_usd: 0.0085,',
        '  usage: { input_tokens: 900, output_tokens: 210, cache_read_input_tokens: 300 },',
        '  modelUsage: { "claude-haiku-4-5-20251001": { inputTokens: 900, outputTokens: 210 } }',
        '}) + "\\n");',
      ].join('\n');

      const adapter = new CliWorkerAdapter({
        defaultPreset: 'mock-claude-modelusage',
        presets: {
          'mock-claude-modelusage': {
            command: process.execPath,
            args: ['-e', modelUsageScript],
          },
        },
      });
      const receipt = await adapter.execute(
        createExecutionContext({ projectRoot: tempDir, cliPreset: 'mock-claude-modelusage' }),
      );
      assert.equal(receipt.status, 'SUBMITTED');
      assert.equal(receipt.modelUsed, 'claude-haiku-4-5-20251001');
      assert.equal(receipt.metrics.inputTokens, 1_200);
      assert.equal(receipt.metrics.outputTokens, 210);
      assert.equal(receipt.metrics.costUsd, 0.0085);

      // Claude invocation injects --model when explicit model override is supplied.
      const withModel = buildCliInvocation({
        presetName: 'claude',
        preset: BUILT_IN_CLI_PRESETS.claude,
        packet: createPacket({ tier: 'tier-1' }),
        skillPack: createSkillPack(),
        workingDir: tempDir,
        projectRoot: tempDir,
        model: 'haiku',
      });
      const modelIdx = withModel.args.indexOf('--model');
      assert.ok(modelIdx >= 0, 'Expected --model flag for claude preset');
      assert.equal(withModel.args[modelIdx + 1], 'haiku');

      // Built-in agy preset supports --model, --sandbox on no-shell SkillPacks, and agy JSON usage parsing.
      assert.equal(BUILT_IN_CLI_PRESETS.agy.command, 'agy');
      const agyRestricted = buildCliInvocation({
        presetName: 'agy',
        preset: BUILT_IN_CLI_PRESETS.agy,
        packet: createPacket({ tier: 'tier-1' }),
        skillPack: createSkillPack({
          id: 'deep-research',
          allowedTools: ['read_file', 'write_file', 'web_search'],
        }),
        workingDir: tempDir,
        projectRoot: tempDir,
        model: 'gemini-4-carbon-low',
      });
      assert.ok(agyRestricted.args.includes('--sandbox'), 'Expected --sandbox for agy on no-shell SkillPack');
      assert.equal(agyRestricted.args[agyRestricted.args.indexOf('--model') + 1], 'gemini-4-carbon-low');
      assert.ok(agyRestricted.args.includes('--print'));

      const agyJsonScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "out"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "out", "result.txt"), "agy done\\n", "utf8");',
        'process.stdout.write(JSON.stringify({',
        '  conversation_id: "conv-123",',
        '  status: "SUCCESS",',
        '  response: "{\\"status\\":\\"SUBMITTED\\",\\"summary\\":\\"Agy wrote out/result.txt cleanly.\\"}",',
        '  duration_seconds: 2.4,',
        '  num_turns: 2,',
        '  usage: { input_tokens: 4200, output_tokens: 310, thinking_tokens: 40, cache_read_tokens: 0, total_tokens: 4550 }',
        '}) + "\\n");',
      ].join('\n');

      const agyAdapter = new CliWorkerAdapter({
        defaultPreset: 'agy',
        presets: {
          agy: {
            command: process.execPath,
            args: ['-e', agyJsonScript, '--'],
            promptArgMode: 'arg',
          },
        },
      });
      const agyReceipt = await agyAdapter.execute(
        createExecutionContext({
          projectRoot: tempDir,
          cliPreset: 'agy',
          skillPack: createSkillPack({
            id: 'deep-research',
            allowedTools: ['read_file', 'write_file', 'web_search'],
          }),
        }),
      );
      assert.equal(agyReceipt.status, 'SUBMITTED');
      assert.equal(agyReceipt.metrics.inputTokens, 4_200);
      assert.equal(agyReceipt.metrics.outputTokens, 350);
      assert.equal(agyReceipt.metrics.toolCalls, 2);
      assert.match(agyReceipt.summary, /Agy wrote out\/result\.txt/u);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
