import { z } from 'zod';
import type { RunStateSnapshot, RunStatus } from '../blackboard/workspace.js';
import type {
  DeterministicOrchestrator,
  OrchestratorEvent,
  OrchestratorRunResult,
} from '../engine/orchestrator.js';
import type { RegisteredSkillPack } from '../skill-packs/registry.js';
import type {
  BlindQaVerdictKind,
  IsolationMode,
  TaskState,
  WorkerEngine,
  WorkerTier,
} from '../types/protocol.js';
import { stripAnsiCodes } from '../workers/watchdog.js';

export const DEFAULT_DASHBOARD_WIDTH = 96;
export const DEFAULT_MAX_RECENT_EVENTS = 8;

export const TerminalDashboardConfigSchema = z.strictObject({
  title: z.string().trim().min(1).max(80).default('AgentBoss Meta-Agent Orchestrator'),
  color: z.boolean().optional(),
  interactive: z.boolean().optional(),
  width: z.number().int().min(60).max(200).optional(),
  maxRecentEvents: z.number().int().min(1).max(50).default(DEFAULT_MAX_RECENT_EVENTS),
  refreshIntervalMs: z.number().int().min(0).max(10_000).default(0),
});

export type TerminalDashboardConfig = z.infer<typeof TerminalDashboardConfigSchema>;
export type TerminalDashboardConfigInput = z.input<typeof TerminalDashboardConfigSchema>;

export interface DashboardWriteStream {
  write(chunk: string): unknown;
  readonly isTTY?: boolean;
  readonly columns?: number;
}

export interface TerminalDashboardOptions extends TerminalDashboardConfigInput {
  readonly stream?: DashboardWriteStream;
}

export interface DashboardTaskView {
  readonly taskId: string;
  readonly state: TaskState;
  readonly attempt: number;
  readonly tier?: WorkerTier;
  readonly engine?: WorkerEngine;
  readonly isolation?: IsolationMode;
  readonly modelUsed?: string;
  readonly estimatedPacketTokens?: number;
  readonly gate1Passed?: boolean;
  readonly gate2Verdict?: BlindQaVerdictKind;
  readonly gate2Score?: number;
  readonly lastReason?: string;
  readonly updatedAt: string;
}

export interface DashboardBudgetView {
  readonly maxTotalUsd: number;
  readonly spentUsd: number;
  readonly remainingUsd: number;
  readonly totalTokens: number;
  readonly orchestratorLlmTokens: number;
  readonly circuitBroken: boolean;
}

export interface DashboardEventLine {
  readonly timestamp: string;
  readonly level: 'info' | 'ok' | 'warn' | 'error';
  readonly message: string;
}

export interface DashboardState {
  readonly title: string;
  readonly runId?: string;
  readonly goal?: string;
  readonly status: RunStatus;
  readonly startedAtMs?: number;
  readonly durationMs?: number;
  readonly totalTasks: number;
  readonly maxConcurrency: number;
  readonly resumed: boolean;
  readonly circuitBreakReason?: string;
  readonly budget: DashboardBudgetView;
  readonly tasks: readonly DashboardTaskView[];
  readonly recentEvents: readonly DashboardEventLine[];
}

export interface RenderFormatOptions {
  readonly color?: boolean;
  readonly width?: number;
}

interface MutableTaskView {
  taskId: string;
  state: TaskState;
  attempt: number;
  tier?: WorkerTier;
  engine?: WorkerEngine;
  isolation?: IsolationMode;
  modelUsed?: string;
  estimatedPacketTokens?: number;
  gate1Passed?: boolean;
  gate2Verdict?: BlindQaVerdictKind;
  gate2Score?: number;
  lastReason?: string;
  updatedAt: string;
}

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  white: '\u001b[37m',
  gray: '\u001b[90m',
  brightGreen: '\u001b[92m',
  brightCyan: '\u001b[96m',
  bgRedWhite: '\u001b[41;97;1m',
} as const;

function paint(text: string, code: string, colorEnabled: boolean): string {
  if (!colorEnabled) {
    return text;
  }
  return `${code}${text}${ANSI.reset}`;
}

function visibleLength(text: string): number {
  return stripAnsiCodes(text).length;
}

function truncatePlain(text: string, maxLen: number): string {
  if (maxLen <= 0) {
    return '';
  }
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  if (maxLen <= 3) {
    return normalized.slice(0, maxLen);
  }
  return `${normalized.slice(0, maxLen - 3)}...`;
}

function padRightVisible(text: string, width: number): string {
  const len = visibleLength(text);
  if (len >= width) {
    return text;
  }
  return `${text}${' '.repeat(width - len)}`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return '0.0s';
  }
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

function formatShortTime(isoTimestamp: string): string {
  const tIndex = isoTimestamp.indexOf('T');
  if (tIndex >= 0 && isoTimestamp.length >= tIndex + 9) {
    return isoTimestamp.slice(tIndex + 1, tIndex + 9);
  }
  return isoTimestamp.slice(0, 8);
}

function formatTaskStateBadge(state: TaskState, color: boolean): string {
  switch (state) {
    case 'DONE':
      return paint('DONE', `${ANSI.bold}${ANSI.brightGreen}`, color);
    case 'RUNNING':
      return paint('RUNNING', `${ANSI.bold}${ANSI.brightCyan}`, color);
    case 'VERIFYING_SCRIPT':
      return paint('GATE-1', `${ANSI.bold}${ANSI.blue}`, color);
    case 'VERIFYING_BLIND_QA':
      return paint('BLIND-QA', `${ANSI.bold}${ANSI.magenta}`, color);
    case 'MERGING':
      return paint('MERGING', `${ANSI.bold}${ANSI.cyan}`, color);
    case 'RETRY_SCHEDULED':
      return paint('RETRYING', `${ANSI.bold}${ANSI.yellow}`, color);
    case 'LOCK_WAITING':
      return paint('LOCK_WAIT', ANSI.yellow, color);
    case 'ARBITRATING':
      return paint('ARBITRATE', `${ANSI.bold}${ANSI.magenta}`, color);
    case 'CIRCUIT_BROKEN':
      return paint('BROKEN', `${ANSI.bold}${ANSI.red}`, color);
    case 'FAILED':
      return paint('FAILED', `${ANSI.bold}${ANSI.red}`, color);
    case 'READY':
      return paint('READY', ANSI.cyan, color);
    case 'PENDING':
      return paint('PENDING', ANSI.gray, color);
  }
}

function formatRunStatusBadge(status: RunStatus, color: boolean): string {
  switch (status) {
    case 'COMPLETED':
      return paint('COMPLETED', `${ANSI.bold}${ANSI.brightGreen}`, color);
    case 'RUNNING':
      return paint('RUNNING', `${ANSI.bold}${ANSI.brightCyan}`, color);
    case 'CIRCUIT_BROKEN':
      return paint('CIRCUIT_BROKEN', ANSI.bgRedWhite, color);
    case 'FAILED':
      return paint('FAILED', `${ANSI.bold}${ANSI.red}`, color);
    case 'PENDING':
      return paint('PENDING', ANSI.gray, color);
  }
}

function renderProgressBar(done: number, total: number, barWidth: number, color: boolean): string {
  const safeTotal = Math.max(0, total);
  const ratio = safeTotal === 0 ? 0 : Math.min(1, Math.max(0, done / safeTotal));
  const filled = Math.round(ratio * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const pct = Math.round(ratio * 100);
  const barInner = `${paint('#'.repeat(filled), ANSI.brightGreen, color)}${paint('-'.repeat(empty), ANSI.gray, color)}`;
  return `[${barInner}] ${String(done)}/${String(safeTotal)} (${String(pct)}%)`;
}

function detectColorSupport(stream: DashboardWriteStream, explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  if (process.env['NO_COLOR'] !== undefined && process.env['NO_COLOR'] !== '') {
    return false;
  }
  if (process.env['FORCE_COLOR'] === '0') {
    return false;
  }
  return stream.isTTY === true;
}

export function renderDashboardFrame(
  state: DashboardState,
  options: RenderFormatOptions = {},
): string {
  const color = options.color ?? false;
  const width = Math.max(60, Math.min(200, options.width ?? DEFAULT_DASHBOARD_WIDTH));
  const hr = paint('─'.repeat(width), ANSI.gray, color);
  const lines: string[] = [];

  const elapsedMs =
    state.durationMs ??
    (state.startedAtMs !== undefined ? Math.max(0, Date.now() - state.startedAtMs) : 0);

  // Header
  lines.push(paint('═'.repeat(width), ANSI.cyan, color));
  const headerLeft = paint(` ${state.title}`, `${ANSI.bold}${ANSI.brightCyan}`, color);
  const headerRight = `${formatRunStatusBadge(state.status, color)}  ${paint(formatDuration(elapsedMs), ANSI.dim, color)}`;
  const gap = Math.max(2, width - visibleLength(headerLeft) - visibleLength(headerRight) - 1);
  lines.push(`${headerLeft}${' '.repeat(gap)}${headerRight}`);
  lines.push(paint('═'.repeat(width), ANSI.cyan, color));

  // Run metadata
  lines.push(
    ` Run ID   : ${paint(state.runId ?? '(not started)', ANSI.bold, color)}   Concurrency: ${String(state.maxConcurrency)}${state.resumed ? '   (resumed)' : ''}`,
  );
  if (state.goal !== undefined) {
    lines.push(` Goal     : ${truncatePlain(state.goal, Math.max(20, width - 13))}`);
  }

  // Progress & Budget
  const doneCount = state.tasks.filter((task) => task.state === 'DONE').length;
  const totalCount = Math.max(state.totalTasks, state.tasks.length);
  const progressBar = renderProgressBar(doneCount, totalCount, 24, color);
  lines.push(` Progress : ${progressBar}`);

  const budgetLine =
    ` Budget   : ${paint(formatUsd(state.budget.spentUsd), ANSI.bold, color)} / ${formatUsd(state.budget.maxTotalUsd)}` +
    ` (rem ${formatUsd(state.budget.remainingUsd)})` +
    ` | Total: ${String(state.budget.totalTokens)} tokens` +
    ` | FSM Control: ${paint(`${String(state.budget.orchestratorLlmTokens)} tokens`, state.budget.orchestratorLlmTokens === 0 ? ANSI.brightGreen : ANSI.yellow, color)}`;
  lines.push(budgetLine);

  if (state.budget.circuitBroken || state.circuitBreakReason !== undefined) {
    const reasonText = truncatePlain(
      state.circuitBreakReason ?? 'Run circuit breaker tripped',
      Math.max(20, width - 22),
    );
    lines.push(
      ` ${paint(' CIRCUIT BREAKER ', ANSI.bgRedWhite, color)} ${paint(reasonText, ANSI.red, color)}`,
    );
  }

  lines.push(hr);

  // Tasks table
  const colTask = 20;
  const colState = 11;
  const colAttempt = 5;
  const colTier = 8;
  const colGates = 18;
  const colNote = Math.max(16, width - (colTask + colState + colAttempt + colTier + colGates + 8));

  lines.push(
    paint(
      ` ${padRightVisible('TASK', colTask)} ${padRightVisible('STATE', colState)} ${padRightVisible('TRY', colAttempt)} ${padRightVisible('TIER', colTier)} ${padRightVisible('GATES', colGates)} NOTE`,
      ANSI.bold,
      color,
    ),
  );

  if (state.tasks.length === 0) {
    lines.push(paint(' (waiting for tasks...)', ANSI.gray, color));
  } else {
    for (const task of state.tasks) {
      const gate1Part =
        task.gate1Passed === undefined
          ? 'G1:-'
          : task.gate1Passed
            ? paint('G1:OK', ANSI.green, color)
            : paint('G1:NO', ANSI.red, color);
      const gate2Part =
        task.gate2Verdict === undefined
          ? 'G2:-'
          : task.gate2Verdict === 'PASS'
            ? paint(`G2:PASS(${String(task.gate2Score ?? 100)})`, ANSI.brightGreen, color)
            : paint(`G2:REJ(${String(task.gate2Score ?? 0)})`, ANSI.yellow, color);
      const gatesCombined = `${gate1Part} ${gate2Part}`;

      const tierText =
        task.tier === 'tier-2'
          ? paint('tier-2', ANSI.magenta, color)
          : task.tier === 'tier-1'
            ? paint('tier-1', ANSI.cyan, color)
            : paint('-', ANSI.gray, color);

      const noteText = truncatePlain(task.lastReason ?? task.isolation ?? '-', colNote);

      lines.push(
        ` ${padRightVisible(truncatePlain(task.taskId, colTask), colTask)}` +
          ` ${padRightVisible(formatTaskStateBadge(task.state, color), colState)}` +
          ` ${padRightVisible(String(task.attempt), colAttempt)}` +
          ` ${padRightVisible(tierText, colTier)}` +
          ` ${padRightVisible(gatesCombined, colGates)}` +
          ` ${noteText}`,
      );
    }
  }

  // Recent events feed
  if (state.recentEvents.length > 0) {
    lines.push(hr);
    lines.push(paint(' RECENT EVENTS', ANSI.bold, color));
    for (const ev of state.recentEvents) {
      const levelColor =
        ev.level === 'ok'
          ? ANSI.green
          : ev.level === 'warn'
            ? ANSI.yellow
            : ev.level === 'error'
              ? ANSI.red
              : ANSI.gray;
      const prefix = paint(`[${formatShortTime(ev.timestamp)}]`, levelColor, color);
      lines.push(` ${prefix} ${truncatePlain(ev.message, Math.max(20, width - 14))}`);
    }
  }

  lines.push(paint('─'.repeat(width), ANSI.gray, color));
  return lines.join('\n');
}

export function renderRunSummary(
  result: OrchestratorRunResult,
  options: RenderFormatOptions = {},
): string {
  const color = options.color ?? false;
  const width = Math.max(60, Math.min(200, options.width ?? DEFAULT_DASHBOARD_WIDTH));
  const taskEntries = Object.values(result.tasks);
  const doneCount = taskEntries.filter((task) => task.state === 'DONE').length;

  const lines: string[] = [
    paint('═'.repeat(width), ANSI.cyan, color),
    ` ${paint('Run Summary', `${ANSI.bold}${ANSI.brightCyan}`, color)}  ${formatRunStatusBadge(result.status, color)}`,
    paint('─'.repeat(width), ANSI.gray, color),
    ` Run ID          : ${paint(result.runId, ANSI.bold, color)}`,
    ` Goal            : ${truncatePlain(result.goal, width - 20)}`,
    ` Tasks Completed : ${String(doneCount)} / ${String(taskEntries.length)}   Duration: ${formatDuration(result.durationMs)}`,
    ` Budget Spent    : ${formatUsd(result.budget.spentUsd)} / ${formatUsd(result.budget.maxTotalUsd)} (remaining ${formatUsd(result.budget.remainingUsd)})`,
    ` Token Usage     : Total ${String(result.budget.totalTokens)} tokens | FSM Control Loop: ${paint(`${String(result.budget.orchestratorLlmTokens)} tokens`, result.budget.orchestratorLlmTokens === 0 ? ANSI.brightGreen : ANSI.yellow, color)}`,
    ` State Snapshot  : ${result.statePath}`,
  ];

  if (result.circuitBreakReason !== undefined) {
    lines.push(
      ` Circuit Breaker : ${paint(result.circuitBreakReason, ANSI.red, color)}`,
    );
  }

  lines.push(paint('─'.repeat(width), ANSI.gray, color));
  lines.push(
    paint(
      ` ${padRightVisible('TASK', 22)} ${padRightVisible('STATE', 12)} ${padRightVisible('ATTEMPT', 8)} ${padRightVisible('TIER', 8)} ARTIFACTS`,
      ANSI.bold,
      color,
    ),
  );

  for (const task of taskEntries) {
    const artifactPaths =
      task.artifacts.length > 0
        ? task.artifacts.map((artifact) => artifact.path).join(', ')
        : '-';
    lines.push(
      ` ${padRightVisible(truncatePlain(task.taskId, 22), 22)}` +
        ` ${padRightVisible(formatTaskStateBadge(task.state, color), 12)}` +
        ` ${padRightVisible(String(task.attempt), 8)}` +
        ` ${padRightVisible(task.tier ?? '-', 8)}` +
        ` ${truncatePlain(artifactPaths, Math.max(20, width - 56))}`,
    );
  }

  lines.push(paint('═'.repeat(width), ANSI.cyan, color));
  return lines.join('\n');
}

export function renderStatusTable(
  snapshots: readonly RunStateSnapshot[],
  options: RenderFormatOptions = {},
): string {
  const color = options.color ?? false;
  const width = Math.max(60, Math.min(200, options.width ?? DEFAULT_DASHBOARD_WIDTH));

  if (snapshots.length === 0) {
    return 'No AgentBoss runs found in this workspace. Try running `agentboss demo` first.';
  }

  const lines: string[] = [
    paint('═'.repeat(width), ANSI.cyan, color),
    ` ${paint(`AgentBoss Runs (${String(snapshots.length)})`, `${ANSI.bold}${ANSI.brightCyan}`, color)}`,
    paint('─'.repeat(width), ANSI.gray, color),
    paint(
      ` ${padRightVisible('RUN ID', 24)} ${padRightVisible('STATUS', 15)} ${padRightVisible('TASKS', 8)} ${padRightVisible('SPENT USD', 11)} ${padRightVisible('FSM TOKENS', 11)} GOAL`,
      ANSI.bold,
      color,
    ),
  ];

  for (const snap of snapshots) {
    const tasks = Object.values(snap.tasks);
    const done = tasks.filter((t) => t.state === 'DONE').length;
    const spent = snap.budget !== undefined ? formatUsd(snap.budget.spentUsd) : '-';
    const fsmTokens =
      snap.budget !== undefined ? `${String(snap.budget.orchestratorLlmTokens)} tokens` : '-';
    const goalMax = Math.max(14, width - 75);

    lines.push(
      ` ${padRightVisible(truncatePlain(snap.runId, 24), 24)}` +
        ` ${padRightVisible(formatRunStatusBadge(snap.status, color), 15)}` +
        ` ${padRightVisible(`${String(done)}/${String(tasks.length)}`, 8)}` +
        ` ${padRightVisible(spent, 11)}` +
        ` ${padRightVisible(fsmTokens, 11)}` +
        ` ${truncatePlain(snap.goal, goalMax)}`,
    );
  }

  lines.push(paint('═'.repeat(width), ANSI.cyan, color));
  return lines.join('\n');
}

export function renderSkillPacksTable(
  entries: readonly RegisteredSkillPack[],
  options: RenderFormatOptions = {},
): string {
  const color = options.color ?? false;
  const width = Math.max(60, Math.min(200, options.width ?? DEFAULT_DASHBOARD_WIDTH));

  const lines: string[] = [
    paint('═'.repeat(width), ANSI.cyan, color),
    ` ${paint(`AgentBoss Skill Packs (${String(entries.length)})`, `${ANSI.bold}${ANSI.brightCyan}`, color)}`,
    paint('─'.repeat(width), ANSI.gray, color),
    paint(
      ` ${padRightVisible('PACK ID', 24)} ${padRightVisible('SOURCE', 9)} ${padRightVisible('TIER', 8)} ${padRightVisible('ISOLATION', 17)} ${padRightVisible('BLIND QA', 9)} NAME`,
      ANSI.bold,
      color,
    ),
  ];

  for (const entry of entries) {
    const qaLabel = entry.spec.blindQaEnabled
      ? paint('ON', ANSI.brightGreen, color)
      : paint('OFF', ANSI.gray, color);
    lines.push(
      ` ${padRightVisible(truncatePlain(entry.spec.id, 24), 24)}` +
        ` ${padRightVisible(entry.sourceTier, 9)}` +
        ` ${padRightVisible(entry.spec.defaultTier, 8)}` +
        ` ${padRightVisible(entry.spec.isolation, 17)}` +
        ` ${padRightVisible(qaLabel, 9)}` +
        ` ${truncatePlain(entry.spec.name, Math.max(16, width - 72))}`,
    );
  }

  lines.push(paint('═'.repeat(width), ANSI.cyan, color));
  return lines.join('\n');
}

export class TerminalDashboard {
  private readonly stream: DashboardWriteStream;
  private readonly color: boolean;
  private readonly interactive: boolean;
  private readonly width: number;
  private readonly maxRecentEvents: number;
  private readonly refreshIntervalMs: number;
  private readonly title: string;

  private runId?: string;
  private goal?: string;
  private status: RunStatus = 'PENDING';
  private startedAtMs?: number;
  private durationMs?: number;
  private totalTasks = 0;
  private maxConcurrency = 1;
  private resumed = false;
  private circuitBreakReason?: string;
  private budget: DashboardBudgetView = {
    maxTotalUsd: 0,
    spentUsd: 0,
    remainingUsd: 0,
    totalTokens: 0,
    orchestratorLlmTokens: 0,
    circuitBroken: false,
  };
  private readonly tasks = new Map<string, MutableTaskView>();
  private readonly recentEvents: DashboardEventLine[] = [];

  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private dirty = false;
  private lastRenderedLineCount = 0;
  private readonly detachCallbacks = new Set<() => void>();

  public constructor(options: TerminalDashboardOptions = {}) {
    const { stream, ...rawConfig } = options;
    const config = TerminalDashboardConfigSchema.parse(rawConfig);
    this.stream = stream ?? process.stdout;
    this.title = config.title;
    this.color = detectColorSupport(this.stream, config.color);
    this.interactive = config.interactive ?? this.stream.isTTY === true;
    const detectedCols =
      typeof this.stream.columns === 'number' && this.stream.columns >= 60
        ? Math.min(140, this.stream.columns)
        : DEFAULT_DASHBOARD_WIDTH;
    this.width = config.width ?? detectedCols;
    this.maxRecentEvents = config.maxRecentEvents;
    this.refreshIntervalMs = config.refreshIntervalMs;

    if (this.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => {
        if (this.dirty) {
          this.render();
        }
      }, this.refreshIntervalMs);
      this.refreshTimer.unref();
    }
  }

  public attach(orchestrator: DeterministicOrchestrator): () => void {
    const unsubscribe = orchestrator.onEvent((event) => {
      this.handleEvent(event);
    });
    const detach = (): void => {
      unsubscribe();
      this.detachCallbacks.delete(detach);
    };
    this.detachCallbacks.add(detach);
    return detach;
  }

  public syncFromSnapshot(snapshot: RunStateSnapshot): void {
    this.runId = snapshot.runId;
    this.goal = snapshot.goal;
    this.status = snapshot.status;
    this.totalTasks = Object.keys(snapshot.tasks).length;
    if (snapshot.budget !== undefined) {
      this.budget = {
        maxTotalUsd: snapshot.budget.maxTotalUsd,
        spentUsd: snapshot.budget.spentUsd,
        remainingUsd: snapshot.budget.remainingUsd,
        totalTokens: snapshot.budget.totalTokens,
        orchestratorLlmTokens: snapshot.budget.orchestratorLlmTokens,
        circuitBroken: snapshot.budget.circuitBroken,
      };
    }
    this.tasks.clear();
    for (const [taskId, runtime] of Object.entries(snapshot.tasks)) {
      this.tasks.set(taskId, {
        taskId,
        state: runtime.state,
        attempt: runtime.attempt,
        ...(runtime.tier !== undefined ? { tier: runtime.tier } : {}),
        ...(runtime.lastRejection !== undefined ? { lastReason: runtime.lastRejection } : {}),
        updatedAt: runtime.updatedAt,
      });
    }
    this.dirty = true;
  }

  public handleEvent(event: OrchestratorEvent): void {
    switch (event.type) {
      case 'run_started': {
        this.runId = event.runId;
        this.goal = event.goal;
        this.status = 'RUNNING';
        this.startedAtMs = Date.now();
        this.durationMs = undefined;
        this.totalTasks = event.totalTasks;
        this.maxConcurrency = event.maxConcurrency;
        this.resumed = event.resumed;
        this.circuitBreakReason = undefined;
        this.budget = {
          maxTotalUsd: event.maxTotalUsd,
          spentUsd: 0,
          remainingUsd: event.maxTotalUsd,
          totalTokens: 0,
          orchestratorLlmTokens: 0,
          circuitBroken: false,
        };
        this.pushEvent(
          event.timestamp,
          'info',
          `Run ${event.runId} started (${String(event.totalTasks)} tasks, cap ${formatUsd(event.maxTotalUsd)})`,
        );
        break;
      }

      case 'task_state_changed': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.state = event.to;
        entry.attempt = event.attempt;
        if (event.tier !== undefined) {
          entry.tier = event.tier;
        }
        entry.lastReason = event.reason;
        entry.updatedAt = event.timestamp;

        const level: DashboardEventLine['level'] =
          event.to === 'DONE'
            ? 'ok'
            : event.to === 'CIRCUIT_BROKEN' || event.to === 'FAILED'
              ? 'error'
              : event.to === 'RETRY_SCHEDULED' || event.to === 'ARBITRATING'
                ? 'warn'
                : 'info';
        this.pushEvent(
          event.timestamp,
          level,
          `[${event.taskId}] ${event.from} -> ${event.to} (try #${String(event.attempt)}${event.tier !== undefined ? `, ${event.tier}` : ''})`,
        );
        break;
      }

      case 'task_dispatched': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.attempt = event.attempt;
        entry.tier = event.tier;
        entry.engine = event.engine;
        entry.isolation = event.isolation;
        entry.estimatedPacketTokens = event.estimatedTokens;
        entry.gate1Passed = undefined;
        entry.gate2Verdict = undefined;
        entry.gate2Score = undefined;
        entry.updatedAt = event.timestamp;
        this.pushEvent(
          event.timestamp,
          'info',
          `[${event.taskId}] Dispatched try #${String(event.attempt)} via ${event.engine}/${event.tier} (${String(event.estimatedTokens)} pkt tokens)`,
        );
        break;
      }

      case 'task_receipt_received': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.attempt = event.attempt;
        entry.modelUsed = event.modelUsed;
        entry.updatedAt = event.timestamp;
        this.pushEvent(
          event.timestamp,
          event.status === 'SUBMITTED' ? 'info' : 'warn',
          `[${event.taskId}] Receipt ${event.status} from ${event.modelUsed} (${formatUsd(event.metrics.costUsd)})`,
        );
        break;
      }

      case 'gate1_completed': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.gate1Passed = event.passed;
        entry.lastReason = event.summary;
        entry.updatedAt = event.timestamp;
        this.pushEvent(
          event.timestamp,
          event.passed ? 'ok' : 'warn',
          `[${event.taskId}] Gate 1 ${event.passed ? 'PASS' : 'FAIL'}: ${event.summary}`,
        );
        break;
      }

      case 'gate2_completed': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.gate2Verdict = event.verdict;
        entry.gate2Score = event.score;
        entry.lastReason = event.summary;
        entry.updatedAt = event.timestamp;
        this.pushEvent(
          event.timestamp,
          event.passed ? 'ok' : 'warn',
          `[${event.taskId}] Gate 2 Blind QA ${event.verdict} (${String(event.score)}/100): ${event.summary}`,
        );
        break;
      }

      case 'task_merged': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.lastReason = `Merge ${event.status}`;
        entry.updatedAt = event.timestamp;
        this.pushEvent(
          event.timestamp,
          event.status === 'CONFLICT' ? 'warn' : 'ok',
          `[${event.taskId}] Worktree merge ${event.status}`,
        );
        break;
      }

      case 'arbitration_completed': {
        const entry = this.ensureTask(event.taskId, event.timestamp);
        entry.lastReason = `Arbitrator: ${event.action}`;
        entry.updatedAt = event.timestamp;
        this.pushEvent(
          event.timestamp,
          event.nextState === 'CIRCUIT_BROKEN' ? 'error' : 'warn',
          `[${event.taskId}] Tier-2 Arbitrator -> ${event.action} (${event.nextState})`,
        );
        break;
      }

      case 'budget_updated': {
        this.budget = {
          maxTotalUsd: this.budget.maxTotalUsd,
          spentUsd: event.spentUsd,
          remainingUsd: event.remainingUsd,
          totalTokens: event.totalTokens,
          orchestratorLlmTokens: event.orchestratorLlmTokens,
          circuitBroken: event.circuitBroken,
        };
        break;
      }

      case 'circuit_breaker_tripped': {
        this.circuitBreakReason = event.reason;
        this.budget = {
          ...this.budget,
          circuitBroken: true,
        };
        this.pushEvent(
          event.timestamp,
          'error',
          `CIRCUIT BREAKER TRIPPED${event.taskId !== undefined ? ` [${event.taskId}]` : ''}: ${event.reason}`,
        );
        break;
      }

      case 'run_completed': {
        this.status = event.status;
        this.durationMs = event.durationMs;
        this.budget = {
          ...this.budget,
          spentUsd: event.spentUsd,
          remainingUsd: Math.max(0, this.budget.maxTotalUsd - event.spentUsd),
          totalTokens: event.totalTokens,
          orchestratorLlmTokens: event.orchestratorLlmTokens,
        };
        this.pushEvent(
          event.timestamp,
          event.status === 'COMPLETED' ? 'ok' : 'error',
          `Run ${event.runId} finished: ${event.status} in ${formatDuration(event.durationMs)} (FSM: ${String(event.orchestratorLlmTokens)} tokens)`,
        );
        break;
      }
    }

    this.dirty = true;
    if (this.interactive) {
      this.render();
    } else if (
      event.type === 'run_started' ||
      event.type === 'run_completed' ||
      event.type === 'circuit_breaker_tripped'
    ) {
      this.render();
    }
  }

  public getState(): DashboardState {
    const taskSnapshots: DashboardTaskView[] = [...this.tasks.values()].map((item) => ({
      taskId: item.taskId,
      state: item.state,
      attempt: item.attempt,
      ...(item.tier !== undefined ? { tier: item.tier } : {}),
      ...(item.engine !== undefined ? { engine: item.engine } : {}),
      ...(item.isolation !== undefined ? { isolation: item.isolation } : {}),
      ...(item.modelUsed !== undefined ? { modelUsed: item.modelUsed } : {}),
      ...(item.estimatedPacketTokens !== undefined
        ? { estimatedPacketTokens: item.estimatedPacketTokens }
        : {}),
      ...(item.gate1Passed !== undefined ? { gate1Passed: item.gate1Passed } : {}),
      ...(item.gate2Verdict !== undefined ? { gate2Verdict: item.gate2Verdict } : {}),
      ...(item.gate2Score !== undefined ? { gate2Score: item.gate2Score } : {}),
      ...(item.lastReason !== undefined ? { lastReason: item.lastReason } : {}),
      updatedAt: item.updatedAt,
    }));

    return {
      title: this.title,
      ...(this.runId !== undefined ? { runId: this.runId } : {}),
      ...(this.goal !== undefined ? { goal: this.goal } : {}),
      status: this.status,
      ...(this.startedAtMs !== undefined ? { startedAtMs: this.startedAtMs } : {}),
      ...(this.durationMs !== undefined ? { durationMs: this.durationMs } : {}),
      totalTasks: this.totalTasks,
      maxConcurrency: this.maxConcurrency,
      resumed: this.resumed,
      ...(this.circuitBreakReason !== undefined
        ? { circuitBreakReason: this.circuitBreakReason }
        : {}),
      budget: { ...this.budget },
      tasks: taskSnapshots,
      recentEvents: [...this.recentEvents],
    };
  }

  public render(): string {
    const frame = renderDashboardFrame(this.getState(), {
      color: this.color,
      width: this.width,
    });
    if (this.interactive) {
      if (this.lastRenderedLineCount > 0) {
        this.stream.write(`\u001b[${String(this.lastRenderedLineCount)}A\u001b[0J`);
      }
      this.stream.write(`${frame}\n`);
      this.lastRenderedLineCount = frame.split('\n').length;
    } else {
      this.stream.write(`${frame}\n`);
    }
    this.dirty = false;
    return frame;
  }

  public stop(): void {
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const detach of [...this.detachCallbacks]) {
      detach();
    }
    this.detachCallbacks.clear();
  }

  private ensureTask(taskId: string, timestamp: string): MutableTaskView {
    let existing = this.tasks.get(taskId);
    if (existing === undefined) {
      existing = {
        taskId,
        state: 'PENDING',
        attempt: 0,
        updatedAt: timestamp,
      };
      this.tasks.set(taskId, existing);
    }
    return existing;
  }

  private pushEvent(
    timestamp: string,
    level: DashboardEventLine['level'],
    message: string,
  ): void {
    this.recentEvents.push({ timestamp, level, message });
    while (this.recentEvents.length > this.maxRecentEvents) {
      this.recentEvents.shift();
    }
  }
}
