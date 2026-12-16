import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const DEFAULT_HARD_TIMEOUT_MS = 180_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
export const DEFAULT_MAX_REPEATED_ERRORS = 3;
export const DEFAULT_MAX_CAPTURED_OUTPUT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_PROMPT_SCAN_WINDOW_CHARS = 1_024;
export const DEFAULT_PROMPT_DEBOUNCE_MS = 800;

const KILL_TREE_COMMAND_TIMEOUT_MS = 5_000;
const POST_KILL_CLOSE_FALLBACK_MS = 500;
const MAX_RECENT_PROGRESS_FRAMES = 4;

export const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = Object.freeze({
  CI: '1',
  NO_COLOR: '1',
  TERM: 'dumb',
  FORCE_COLOR: '0',
});

export const DEFAULT_INTERACTIVE_PROMPT_PATTERNS: readonly RegExp[] = Object.freeze([
  /\[(?:y\/n|Y\/n|y\/N|yes\/no)\]\s*[:?]?\s*$/u,
  /\((?:y|n|y\/n|y\/N|Y\/n|yes\/no|yes\/no\/\[fingerprint\])\)\s*[:?]?\s*$/iu,
  /press any key(?:\s+to\s+continue)?\.{0,3}\s*$/iu,
  /allow\b[^\r\n]*command\?(?:[^\r\n]{0,80})?\s*$/iu,
  /(?:^|\n)\s*(?:continue|proceed|overwrite|confirm|do you want to (?:proceed|continue))\s*\?\s*(?:\[[ynYN/]+\]|\([ynYN/]+\))?\s*$/iu,
  /(?:^|\n)\s*(?:enter\s+)?(?:password|passphrase)\s*:\s*$/iu,
  /(?:^|\n)\s*[❯›>]\s*(?:1\.\s*)?(?:yes|allow|approve|proceed|confirm)\b[^\n]*(?:\n\s*(?:\d+\.\s*)?(?:no|deny|cancel|abort|always)[^\n]*)*\s*$/iu,
]);

export const WATCHDOG_TERMINATION_REASONS = [
  'EXITED',
  'HARD_TIMEOUT',
  'IDLE_TIMEOUT',
  'INTERACTIVE_PROMPT',
  'ABORTED',
  'SPAWN_ERROR',
] as const;

export const WatchdogTerminationReasonSchema = z.enum(WATCHDOG_TERMINATION_REASONS);
export type WatchdogTerminationReason = z.infer<typeof WatchdogTerminationReasonSchema>;

export const GuardedProcessConfigSchema = z.strictObject({
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().trim().min(1).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(50)
    .max(1_800_000)
    .default(DEFAULT_HARD_TIMEOUT_MS),
  idleTimeoutMs: z
    .number()
    .int()
    .min(50)
    .max(600_000)
    .default(DEFAULT_IDLE_TIMEOUT_MS),
  shell: z.boolean().default(false),
  detectInteractivePrompts: z.boolean().default(true),
  maxOutputBytes: z
    .number()
    .int()
    .min(256)
    .max(50 * 1024 * 1024)
    .default(DEFAULT_MAX_CAPTURED_OUTPUT_BYTES),
  promptScanWindowChars: z
    .number()
    .int()
    .min(64)
    .max(16_384)
    .default(DEFAULT_PROMPT_SCAN_WINDOW_CHARS),
  promptDebounceMs: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(DEFAULT_PROMPT_DEBOUNCE_MS),
  logFilePath: z.string().trim().min(1).optional(),
  appendLog: z.boolean().default(false),
});

export type GuardedProcessConfig = z.infer<typeof GuardedProcessConfigSchema>;
export type GuardedProcessConfigInput = z.input<typeof GuardedProcessConfigSchema>;

export interface GuardedProcessOptions extends GuardedProcessConfigInput {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly initialStdin?: string;
  readonly interactivePromptPatterns?: readonly RegExp[];
  readonly extraInteractivePromptPatterns?: readonly RegExp[];
  readonly abortSignal?: AbortSignal;
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
}

export interface GuardedProcessResult {
  readonly ok: boolean;
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly terminationReason: WatchdogTerminationReason;
  readonly killed: boolean;
  readonly timedOut: boolean;
  readonly idleTimedOut: boolean;
  readonly interactivePromptDetected: boolean;
  readonly matchedPromptPattern: string | undefined;
  readonly matchedPromptText: string | undefined;
  readonly aborted: boolean;
  readonly spawnError: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly durationMs: number;
  readonly logFilePath: string | undefined;
}

export const LoopBreakerOptionsSchema = z.strictObject({
  maxRepeatedErrors: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(DEFAULT_MAX_REPEATED_ERRORS),
});

export type LoopBreakerOptions = z.infer<typeof LoopBreakerOptionsSchema>;
export type LoopBreakerOptionsInput = z.input<typeof LoopBreakerOptionsSchema>;

export interface LoopBreakerErrorInput {
  readonly op: string;
  readonly args?: unknown;
  readonly error: string | Error;
}

export interface ErrorFingerprint {
  readonly hash: string;
  readonly op: string;
  readonly serializedArgs: string;
  readonly normalizedError: string;
}

export interface LoopBreakerCheckResult {
  readonly tripped: boolean;
  readonly fingerprint: string;
  readonly consecutiveCount: number;
  readonly maxRepeatedErrors: number;
  readonly normalizedError: string;
  readonly reason: string | undefined;
}

export interface LoopBreakerSnapshot {
  readonly tripped: boolean;
  readonly maxRepeatedErrors: number;
  readonly consecutiveCount: number;
  readonly totalErrors: number;
  readonly lastFingerprint: string | undefined;
  readonly trippedReason: string | undefined;
}

export class LoopBreakerTrippedError extends Error {
  readonly fingerprint: string;
  readonly consecutiveCount: number;
  readonly maxRepeatedErrors: number;
  readonly op: string;
  readonly normalizedError: string;

  constructor(details: {
    readonly message: string;
    readonly fingerprint: string;
    readonly consecutiveCount: number;
    readonly maxRepeatedErrors: number;
    readonly op: string;
    readonly normalizedError: string;
  }) {
    super(details.message);
    this.name = 'LoopBreakerTrippedError';
    this.fingerprint = details.fingerprint;
    this.consecutiveCount = details.consecutiveCount;
    this.maxRepeatedErrors = details.maxRepeatedErrors;
    this.op = details.op;
    this.normalizedError = details.normalizedError;
  }
}

const ANSI_CSI_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const ANSI_OSC_REGEX = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const ISO_TIMESTAMP_REGEX =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu;
const CLOCK_TIME_REGEX = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/gu;
const UUID_REGEX =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const HEX_POINTER_REGEX = /\b0x[0-9a-f]{6,}\b/giu;
const PID_TOKEN_REGEX = /\bpid\s*[:= ]\s*\d+\b/giu;
const DURATION_TOKEN_REGEX = /\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|s)\b/giu;

export function stripAnsiCodes(text: string): string {
  return text.replace(ANSI_OSC_REGEX, '').replace(ANSI_CSI_REGEX, '');
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return getErrnoCode(error) === 'EPERM';
  }
}

export function killProcessTreeSync(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: KILL_TREE_COMMAND_TIMEOUT_MS,
    });
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process may have exited between taskkill and fallback kill.
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Process group may have already exited or process is not a group leader; try direct PID next.
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process may have already terminated before direct SIGKILL was delivered.
  }
}

export function listWindowsDescendantPidsSync(rootPid: number): number[] {
  if (process.platform !== 'win32' || !Number.isInteger(rootPid) || rootPid <= 0) {
    return [];
  }
  const psScript = [
    '$map = @{};',
    'Get-CimInstance Win32_Process | ForEach-Object {',
    '  $ppid = [int]$_.ParentProcessId;',
    '  if (-not $map.ContainsKey($ppid)) { $map[$ppid] = @() }',
    '  $map[$ppid] += [int]$_.ProcessId;',
    '};',
    `$queue = New-Object System.Collections.Queue; $queue.Enqueue(${rootPid});`,
    '$out = @();',
    'while ($queue.Count -gt 0) {',
    '  $cur = $queue.Dequeue();',
    '  if ($map.ContainsKey($cur)) {',
    '    foreach ($c in $map[$cur]) { $out += $c; $queue.Enqueue($c); }',
    '  }',
    '};',
    '$out -join ","',
  ].join(' ');

  try {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2_500,
      },
    );
    if (res.status !== 0 || typeof res.stdout !== 'string') {
      return [];
    }
    return res.stdout
      .trim()
      .split(',')
      .map((part) => Number.parseInt(part.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== rootPid);
  } catch {
    // Best-effort Windows descendant scan; fall back to direct taskkill if unavailable.
    return [];
  }
}

export async function killProcessTree(
  pid: number | undefined,
  options?: { readonly timeoutMs?: number; readonly extraPids?: readonly number[] },
): Promise<void> {
  const targets = new Set<number>();
  if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
    targets.add(pid);
  }
  if (options?.extraPids !== undefined) {
    for (const extra of options.extraPids) {
      if (Number.isInteger(extra) && extra > 0) {
        targets.add(extra);
      }
    }
  }
  if (targets.size === 0) {
    return;
  }

  if (process.platform !== 'win32') {
    for (const targetPid of targets) {
      killProcessTreeSync(targetPid);
    }
    return;
  }

  const commandTimeoutMs = options?.timeoutMs ?? KILL_TREE_COMMAND_TIMEOUT_MS;

  await Promise.all(
    Array.from(targets).map(async (targetPid) => {
      await new Promise<void>((resolve) => {
        let settled = false;
        const killer = spawn('taskkill', ['/PID', String(targetPid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });

        const timer = setTimeout(() => {
          try {
            killer.kill('SIGKILL');
          } catch {
            // taskkill process may have already exited before timeout cleanup.
          }
          finish();
        }, commandTimeoutMs);

        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };

        killer.once('error', () => {
          finish();
        });
        killer.once('close', () => {
          finish();
        });
      });

      if (isProcessAlive(targetPid)) {
        try {
          process.kill(targetPid, 'SIGKILL');
        } catch {
          // Process may have exited right as fallback SIGKILL was issued.
        }
      }
    }),
  );
}

interface BoundedStreamCollector {
  readonly chunks: Buffer[];
  capturedBytes: number;
  totalBytes: number;
  truncated: boolean;
}

function createBoundedStreamCollector(): BoundedStreamCollector {
  return {
    chunks: [],
    capturedBytes: 0,
    totalBytes: 0,
    truncated: false,
  };
}

function appendToBoundedCollector(
  collector: BoundedStreamCollector,
  chunk: Buffer,
  maxBytes: number,
): void {
  collector.totalBytes += chunk.byteLength;
  if (collector.capturedBytes >= maxBytes) {
    collector.truncated = true;
    return;
  }
  const remaining = maxBytes - collector.capturedBytes;
  if (chunk.byteLength <= remaining) {
    collector.chunks.push(chunk);
    collector.capturedBytes += chunk.byteLength;
    return;
  }
  collector.chunks.push(chunk.subarray(0, remaining));
  collector.capturedBytes += remaining;
  collector.truncated = true;
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.byteLength === 0) {
    return buf;
  }
  // Inspect up to the last 4 bytes to drop a cut multi-byte UTF-8 sequence cleanly.
  let idx = buf.byteLength - 1;
  let continuationBytes = 0;
  while (idx >= 0 && continuationBytes < 3) {
    const byte = buf[idx];
    if (byte === undefined) {
      break;
    }
    if ((byte & 0xc0) === 0x80) {
      continuationBytes += 1;
      idx -= 1;
      continue;
    }
    let expectedTotalBytes = 1;
    if ((byte & 0xe0) === 0xc0) {
      expectedTotalBytes = 2;
    } else if ((byte & 0xf0) === 0xe0) {
      expectedTotalBytes = 3;
    } else if ((byte & 0xf8) === 0xf0) {
      expectedTotalBytes = 4;
    }
    const actualBytes = continuationBytes + 1;
    if (actualBytes < expectedTotalBytes) {
      return buf.subarray(0, idx);
    }
    return buf;
  }
  return buf;
}

function finalizeBoundedCollector(collector: BoundedStreamCollector): string {
  if (collector.chunks.length === 0) {
    return '';
  }
  const combined = Buffer.concat(collector.chunks);
  const safeBuffer = collector.truncated ? trimIncompleteTrailingUtf8(combined) : combined;
  return safeBuffer.toString('utf8');
}

function normalizePromptCandidateTail(rawTail: string): string {
  const normalizedNewlines = rawTail.replace(/\r\n/gu, '\n');
  const lines = normalizedNewlines.split('\n').map((line) => {
    const lastCr = line.lastIndexOf('\r');
    return lastCr >= 0 ? line.slice(lastCr + 1) : line;
  });

  // Drop trailing blank lines so multi-line TUI menus ending in \n match cleanly at $.
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim().length === 0) {
    lines.pop();
  }
  if (lines.length === 0) {
    return '';
  }
  return lines.slice(-4).join('\n').trimEnd();
}

function matchInteractivePrompt(
  rawTail: string,
  patterns: readonly RegExp[],
): { readonly pattern: string; readonly matchedText: string } | undefined {
  const candidate = normalizePromptCandidateTail(rawTail);
  if (candidate.length === 0) {
    return undefined;
  }
  for (const pattern of patterns) {
    if (pattern.global || pattern.sticky) {
      pattern.lastIndex = 0;
    }
    const match = pattern.exec(candidate);
    if (match !== null) {
      return {
        pattern: pattern.source,
        matchedText: match[0].trim(),
      };
    }
  }
  return undefined;
}

function extractEffectiveProgressSignature(decoded: string): string | undefined {
  const withoutAnsi = stripAnsiCodes(decoded);
  const cleaned = withoutAnsi
    .replace(/[\u2800-\u28ff◐◓◑◒◴◵◶◷]/gu, '')
    .replace(/\r/gu, '\n')
    .replace(/\s+/gu, ' ')
    .trim();

  if (cleaned.length === 0 || /^[.|/\\\-*·•…\s]+$/u.test(cleaned)) {
    return undefined;
  }
  return cleaned.slice(0, 256);
}

function buildGuardedEnv(
  customEnv: Readonly<Record<string, string | undefined>> | undefined,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  if (customEnv !== undefined) {
    for (const [key, value] of Object.entries(customEnv)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  // Security & non-interactive invariant (SPEC §9.1): force non-interactive env vars last.
  for (const [key, value] of Object.entries(NON_INTERACTIVE_ENV)) {
    merged[key] = value;
  }
  return merged;
}

async function closeWriteStreamSafely(stream: WriteStream | undefined): Promise<void> {
  if (stream === undefined) {
    return;
  }
  if (stream.closed || stream.destroyed) {
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) {
        return;
      }
      done = true;
      resolve();
    };
    stream.once('close', finish);
    stream.once('error', finish);
    stream.end();
  });
}

export async function runGuardedProcess(
  options: GuardedProcessOptions,
): Promise<GuardedProcessResult> {
  const config = GuardedProcessConfigSchema.parse({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    shell: options.shell,
    detectInteractivePrompts: options.detectInteractivePrompts,
    maxOutputBytes: options.maxOutputBytes,
    promptScanWindowChars: options.promptScanWindowChars,
    promptDebounceMs: options.promptDebounceMs,
    logFilePath: options.logFilePath,
    appendLog: options.appendLog,
  });

  const startedAt = Date.now();

  if (options.abortSignal?.aborted === true) {
    return {
      ok: false,
      pid: undefined,
      exitCode: null,
      signal: null,
      terminationReason: 'ABORTED',
      killed: false,
      timedOut: false,
      idleTimedOut: false,
      interactivePromptDetected: false,
      matchedPromptPattern: undefined,
      matchedPromptText: undefined,
      aborted: true,
      spawnError: undefined,
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 0,
      logFilePath: config.logFilePath,
    };
  }

  const promptPatterns: readonly RegExp[] = [
    ...(options.interactivePromptPatterns ?? DEFAULT_INTERACTIVE_PROMPT_PATTERNS),
    ...(options.extraInteractivePromptPatterns ?? []),
  ];

  let logStream: WriteStream | undefined;
  if (config.logFilePath !== undefined) {
    mkdirSync(path.dirname(config.logFilePath), { recursive: true });
    logStream = createWriteStream(config.logFilePath, {
      flags: config.appendLog ? 'a' : 'w',
    });
    logStream.on('error', () => {
      // Log write failures must never crash the watchdog or orphan the child process.
    });
  }

  const stdoutCollector = createBoundedStreamCollector();
  const stderrCollector = createBoundedStreamCollector();
  const mergedEnv = buildGuardedEnv(options.env);

  const hasInitialStdin = options.initialStdin !== undefined;
  const child = spawn(config.command, [...config.args], {
    cwd: config.cwd,
    env: mergedEnv,
    shell: config.shell,
    stdio: [hasInitialStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });

  if (hasInitialStdin && child.stdin !== null) {
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before consuming piped initialStdin.
    });
    try {
      child.stdin.end(options.initialStdin, 'utf8');
    } catch {
      // Child stdin may already be closed if spawn failed synchronously.
    }
  }

  return new Promise<GuardedProcessResult>((resolve) => {
    let settled = false;
    let finalizing = false;
    let terminating = false;
    let terminationReason: WatchdogTerminationReason = 'EXITED';
    let killed = false;
    let matchedPromptPattern: string | undefined;
    let matchedPromptText: string | undefined;
    let spawnError: string | undefined;
    let killPromise: Promise<void> | undefined;

    let hardTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let promptDebounceTimer: NodeJS.Timeout | undefined;
    let postKillCloseTimer: NodeJS.Timeout | undefined;
    let orphanScanTimer: NodeJS.Timeout | undefined;

    let stdoutPromptTail = '';
    let stderrPromptTail = '';
    let lastProgressSignature: string | undefined;
    let repeatedProgressCount = 0;
    const recentSpinnerFrames = new Set<string>();
    const effectivePromptDebounceMs =
      config.promptDebounceMs <= 0
        ? 0
        : Math.min(
            config.promptDebounceMs,
            Math.max(50, Math.floor(Math.min(config.idleTimeoutMs, config.timeoutMs) * 0.5)),
          );

    const clearPromptDebounceTimer = (): void => {
      if (promptDebounceTimer !== undefined) {
        clearTimeout(promptDebounceTimer);
        promptDebounceTimer = undefined;
      }
    };

    const clearAllTimers = (): void => {
      if (hardTimer !== undefined) {
        clearTimeout(hardTimer);
        hardTimer = undefined;
      }
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      clearPromptDebounceTimer();
      if (orphanScanTimer !== undefined) {
        clearTimeout(orphanScanTimer);
        orphanScanTimer = undefined;
      }
      if (postKillCloseTimer !== undefined) {
        clearTimeout(postKillCloseTimer);
        postKillCloseTimer = undefined;
      }
    };

    const detachAbortListener = (): void => {
      if (options.abortSignal !== undefined) {
        options.abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (finalizing || settled) {
        return;
      }
      finalizing = true;
      clearAllTimers();
      detachAbortListener();

      void (async () => {
        if (killPromise !== undefined) {
          await killPromise;
        }
        await closeWriteStreamSafely(logStream);

        if (settled) {
          return;
        }
        settled = true;

        const durationMs = Math.max(0, Date.now() - startedAt);
        resolve({
          ok: terminationReason === 'EXITED' && exitCode === 0 && signal === null,
          pid: child.pid,
          exitCode,
          signal,
          terminationReason,
          killed,
          timedOut: terminationReason === 'HARD_TIMEOUT',
          idleTimedOut: terminationReason === 'IDLE_TIMEOUT',
          interactivePromptDetected: terminationReason === 'INTERACTIVE_PROMPT',
          matchedPromptPattern,
          matchedPromptText,
          aborted: terminationReason === 'ABORTED',
          spawnError,
          stdout: finalizeBoundedCollector(stdoutCollector),
          stderr: finalizeBoundedCollector(stderrCollector),
          stdoutBytes: stdoutCollector.totalBytes,
          stderrBytes: stderrCollector.totalBytes,
          stdoutTruncated: stdoutCollector.truncated,
          stderrTruncated: stderrCollector.truncated,
          durationMs,
          logFilePath: config.logFilePath,
        });
      })();
    };

    const trackedWindowsDescendants = new Set<number>();
    let childExited = false;

    const triggerTermination = (
      reason: Exclude<WatchdogTerminationReason, 'EXITED' | 'SPAWN_ERROR'>,
      promptMatch?: { readonly pattern: string; readonly matchedText: string },
    ): void => {
      if (terminating || finalizing || settled) {
        return;
      }
      terminating = true;
      terminationReason = reason;
      killed = true;
      if (promptMatch !== undefined) {
        matchedPromptPattern = promptMatch.pattern;
        matchedPromptText = promptMatch.matchedText;
      }
      clearAllTimers();

      if (process.platform === 'win32' && child.pid !== undefined && childExited) {
        for (const descPid of listWindowsDescendantPidsSync(child.pid)) {
          trackedWindowsDescendants.add(descPid);
        }
      }

      killPromise = killProcessTree(child.pid, {
        extraPids: Array.from(trackedWindowsDescendants),
      }).finally(() => {
        if (finalizing || settled) {
          return;
        }
        postKillCloseTimer = setTimeout(() => {
          postKillCloseTimer = undefined;
          child.stdout?.destroy();
          child.stderr?.destroy();
          finalize(child.exitCode, child.signalCode);
        }, POST_KILL_CLOSE_FALLBACK_MS);
      });
    };

    const resetIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (terminating || finalizing || settled) {
        return;
      }
      idleTimer = setTimeout(() => {
        triggerTermination('IDLE_TIMEOUT');
      }, config.idleTimeoutMs);
    };

    const onAbort = (): void => {
      triggerTermination('ABORTED');
    };

    if (options.abortSignal !== undefined) {
      options.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    hardTimer = setTimeout(() => {
      triggerTermination('HARD_TIMEOUT');
    }, config.timeoutMs);

    resetIdleTimer();

    const schedulePromptCheck = (
      match: { readonly pattern: string; readonly matchedText: string },
    ): void => {
      clearPromptDebounceTimer();
      if (terminating || finalizing || settled) {
        return;
      }
      if (effectivePromptDebounceMs <= 0) {
        triggerTermination('INTERACTIVE_PROMPT', match);
        return;
      }
      promptDebounceTimer = setTimeout(() => {
        promptDebounceTimer = undefined;
        if (!terminating && !finalizing && !settled) {
          triggerTermination('INTERACTIVE_PROMPT', match);
        }
      }, effectivePromptDebounceMs);
    };

    const handleStreamData = (streamKind: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (chunk.byteLength === 0) {
        return;
      }

      if (streamKind === 'stdout') {
        appendToBoundedCollector(stdoutCollector, chunk, config.maxOutputBytes);
      } else {
        appendToBoundedCollector(stderrCollector, chunk, config.maxOutputBytes);
      }

      if (logStream !== undefined && !logStream.destroyed && !logStream.writableEnded) {
        logStream.write(chunk);
      }

      const decoded = chunk.toString('utf8');
      if (!terminating && !finalizing && !settled) {
        const progressSig = extractEffectiveProgressSignature(decoded);
        if (progressSig !== undefined) {
          const isSpinnerLike =
            /[\u2800-\u28ff◐◓◑◒◴◵◶◷]/u.test(decoded) ||
            (decoded.includes('\r') && !decoded.includes('\n'));
          if (isSpinnerLike) {
            if (!recentSpinnerFrames.has(progressSig)) {
              if (recentSpinnerFrames.size >= MAX_RECENT_PROGRESS_FRAMES) {
                recentSpinnerFrames.clear();
              }
              recentSpinnerFrames.add(progressSig);
              resetIdleTimer();
            }
          } else if (progressSig === lastProgressSignature) {
            repeatedProgressCount += 1;
            // Allow at most 2 consecutive identical lines (e.g. duplicate "ok" test outputs);
            // suppress idle-timer resets on 3+ repeated lines (e.g. infinite "Retrying..." loops).
            if (repeatedProgressCount <= 2) {
              resetIdleTimer();
            }
          } else {
            lastProgressSignature = progressSig;
            repeatedProgressCount = 1;
            resetIdleTimer();
          }
        }
      }

      if (streamKind === 'stdout' && options.onStdout !== undefined) {
        options.onStdout(decoded);
      } else if (streamKind === 'stderr' && options.onStderr !== undefined) {
        options.onStderr(decoded);
      }

      if (config.detectInteractivePrompts && !terminating && !finalizing && !settled) {
        // Any new output cancels a previously armed prompt debounce timer until re-verified on the new tail.
        clearPromptDebounceTimer();
        const cleaned = stripAnsiCodes(decoded);
        if (streamKind === 'stdout') {
          stdoutPromptTail = `${stdoutPromptTail}${cleaned}`.slice(-config.promptScanWindowChars);
          const match = matchInteractivePrompt(stdoutPromptTail, promptPatterns);
          if (match !== undefined) {
            schedulePromptCheck(match);
          }
        } else {
          stderrPromptTail = `${stderrPromptTail}${cleaned}`.slice(-config.promptScanWindowChars);
          const match = matchInteractivePrompt(stderrPromptTail, promptPatterns);
          if (match !== undefined) {
            schedulePromptCheck(match);
          }
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      handleStreamData('stdout', chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      handleStreamData('stderr', chunk);
    });

    child.once('exit', () => {
      childExited = true;
      // On Windows, ONLY scan for orphaned descendants if the direct child exited
      // while stdout/stderr pipes remain open past 100ms (zero overhead on normal exits!).
      if (process.platform === 'win32' && child.pid !== undefined && !finalizing && !settled) {
        const exitedPid = child.pid;
        orphanScanTimer = setTimeout(() => {
          orphanScanTimer = undefined;
          if (!finalizing && !settled) {
            for (const descPid of listWindowsDescendantPidsSync(exitedPid)) {
              trackedWindowsDescendants.add(descPid);
            }
          }
        }, 100);
      }
    });

    child.once('error', (error: Error) => {
      if (!terminating) {
        terminationReason = 'SPAWN_ERROR';
        spawnError = error.message;
      }
      finalize(null, null);
    });

    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finalize(code, signal);
    });
  });
}

export function normalizeErrorMessage(rawError: string): string {
  const withoutAnsi = stripAnsiCodes(rawError);
  return withoutAnsi
    .replace(/\r\n/gu, '\n')
    .replace(ISO_TIMESTAMP_REGEX, '<TIMESTAMP>')
    .replace(CLOCK_TIME_REGEX, '<TIME>')
    .replace(UUID_REGEX, '<UUID>')
    .replace(HEX_POINTER_REGEX, '<HEX>')
    .replace(PID_TOKEN_REGEX, 'pid=<PID>')
    .replace(DURATION_TOKEN_REGEX, '<DURATION>')
    .replace(/\\/gu, '/')
    .replace(/\s+/gu, ' ')
    .trim();
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') {
    return `${value.toString()}n`;
  }
  if (typeof value === 'undefined') {
    return null;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'InvalidDate' : value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: normalizeErrorMessage(value.message),
    };
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    if (Array.isArray(value)) {
      const normalized = value.map((item) => canonicalizeValue(item, seen));
      seen.delete(value);
      return normalized;
    }
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const sortedObj: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const entry = record[key];
      if (entry !== undefined) {
        sortedObj[key] = canonicalizeValue(entry, seen);
      }
    }
    seen.delete(value);
    return sortedObj;
  }
  return String(value);
}

export function canonicalizeArgs(args: unknown): string {
  if (args === undefined) {
    return '';
  }
  const canonical = canonicalizeValue(args, new WeakSet<object>());
  return JSON.stringify(canonical);
}

export function computeErrorFingerprint(input: LoopBreakerErrorInput): ErrorFingerprint {
  const normalizedOp = input.op.trim();
  if (normalizedOp.length === 0) {
    throw new Error('LoopBreaker error input requires a non-empty operation name (op)');
  }
  const rawError =
    input.error instanceof Error
      ? `${input.error.name}: ${input.error.message}`
      : input.error;
  const serializedArgs = canonicalizeArgs(input.args);
  const normalizedError = normalizeErrorMessage(rawError);
  const hash = createHash('sha256')
    .update(`${normalizedOp}\0${serializedArgs}\0${normalizedError}`, 'utf8')
    .digest('hex');

  return {
    hash,
    op: normalizedOp,
    serializedArgs,
    normalizedError,
  };
}

export class LoopBreaker {
  readonly maxRepeatedErrors: number;

  private consecutiveCount = 0;
  private totalErrors = 0;
  private lastFingerprint: ErrorFingerprint | undefined;
  private tripped = false;
  private trippedReason: string | undefined;

  constructor(options?: LoopBreakerOptionsInput) {
    const validated = LoopBreakerOptionsSchema.parse(options ?? {});
    this.maxRepeatedErrors = validated.maxRepeatedErrors;
  }

  recordError(input: LoopBreakerErrorInput): LoopBreakerCheckResult {
    const fingerprint = computeErrorFingerprint(input);
    this.totalErrors += 1;

    if (this.lastFingerprint !== undefined && this.lastFingerprint.hash === fingerprint.hash) {
      this.consecutiveCount += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.consecutiveCount = 1;
    }

    if (this.consecutiveCount >= this.maxRepeatedErrors) {
      this.tripped = true;
      this.trippedReason = `LoopBreaker tripped: repeated error (${this.consecutiveCount}/${this.maxRepeatedErrors}) for op "${fingerprint.op}" [${fingerprint.hash.slice(0, 12)}]: ${fingerprint.normalizedError}`;
    }

    return {
      tripped: this.tripped,
      fingerprint: fingerprint.hash,
      consecutiveCount: this.consecutiveCount,
      maxRepeatedErrors: this.maxRepeatedErrors,
      normalizedError: fingerprint.normalizedError,
      reason: this.tripped ? this.trippedReason : undefined,
    };
  }

  recordErrorOrThrow(input: LoopBreakerErrorInput): LoopBreakerCheckResult {
    const result = this.recordError(input);
    if (result.tripped) {
      throw new LoopBreakerTrippedError({
        message: result.reason ?? 'LoopBreaker tripped',
        fingerprint: result.fingerprint,
        consecutiveCount: result.consecutiveCount,
        maxRepeatedErrors: result.maxRepeatedErrors,
        op: input.op.trim(),
        normalizedError: result.normalizedError,
      });
    }
    return result;
  }

  recordSuccess(): void {
    this.consecutiveCount = 0;
    this.lastFingerprint = undefined;
  }

  isTripped(): boolean {
    return this.tripped;
  }

  getSnapshot(): LoopBreakerSnapshot {
    return {
      tripped: this.tripped,
      maxRepeatedErrors: this.maxRepeatedErrors,
      consecutiveCount: this.consecutiveCount,
      totalErrors: this.totalErrors,
      lastFingerprint: this.lastFingerprint?.hash,
      trippedReason: this.trippedReason,
    };
  }

  reset(): void {
    this.consecutiveCount = 0;
    this.totalErrors = 0;
    this.lastFingerprint = undefined;
    this.tripped = false;
    this.trippedReason = undefined;
  }
}
