import type {
  DeterministicOrchestrator,
  OrchestratorEvent,
  OrchestratorRunResult,
} from '../engine/orchestrator.js';
import type { RunStatus } from '../blackboard/workspace.js';
import type { TaskState, WorkerEngine, WorkerTier } from '../types/protocol.js';
import { stripAnsiCodes } from '../workers/watchdog.js';

export interface PlannerUsageSummary {
  readonly modelUsed: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export interface Gate1RejectionRecord {
  readonly taskId: string;
  readonly attempt: number;
  readonly summary: string;
}

export interface Gate2RejectionRecord {
  readonly taskId: string;
  readonly attempt: number;
  readonly score: number;
  readonly summary: string;
}

export interface StepBattleDetail {
  readonly taskId: string;
  readonly title: string;
  readonly skillPack: string;
  readonly finalState: TaskState;
  readonly attempts: number;
  readonly tiersUsed: readonly WorkerTier[];
  readonly enginesUsed: readonly WorkerEngine[];
  readonly modelsUsed: readonly string[];
  readonly packetTokens: readonly number[];
  readonly gate1Runs: number;
  readonly gate1Rejects: number;
  readonly gate2Runs: number;
  readonly gate2Rejects: number;
  readonly gate2FinalScore?: number;
  readonly escalatedToTier2: boolean;
  readonly workerTokens: number;
  readonly workerUsd: number;
  readonly artifacts: readonly string[];
}

export interface DomainBattleRecord {
  readonly domainLabel: string;
  readonly domainTag: string;
  readonly runId: string;
  readonly goal: string;
  readonly status: RunStatus;
  readonly durationMs: number;
  readonly stepCount: number;
  readonly waveCount: number;
  readonly waves: readonly (readonly string[])[];
  readonly orchestratorFsmTokens: number;
  readonly tier0ScriptChecksCount: number;
  readonly plannerModel?: string;
  readonly plannerTokens: number;
  readonly plannerUsd: number;
  readonly tier1WorkerTokens: number;
  readonly tier1WorkerUsd: number;
  readonly tier1StepIds: readonly string[];
  readonly tier2WorkerTokens: number;
  readonly tier2WorkerUsd: number;
  readonly tier2StepIds: readonly string[];
  readonly blindQaTokens: number;
  readonly blindQaUsd: number;
  readonly arbitratorTokens: number;
  readonly arbitratorUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalTokens: number;
  readonly totalUsd: number;
  readonly gate1Rejections: readonly Gate1RejectionRecord[];
  readonly gate2Rejections: readonly Gate2RejectionRecord[];
  readonly totalDraftsIntercepted: number;
  readonly escalationsCount: number;
  readonly maxPacketTokens: number;
  readonly avgPacketTokens: number;
  readonly steps: readonly StepBattleDetail[];
}

export interface BuildDomainRecordInput {
  readonly domainLabel: string;
  readonly domainTag: string;
  readonly result: OrchestratorRunResult;
  readonly plannerUsage?: PlannerUsageSummary;
}

export interface RenderBattleReportOptions {
  readonly color?: boolean;
  readonly title?: string;
}

interface MutableStepTelemetry {
  tiersUsed: WorkerTier[];
  enginesUsed: WorkerEngine[];
  modelsUsed: string[];
  packetTokens: number[];
  gate1Runs: number;
  gate1Rejects: number;
  gate2Runs: number;
  gate2Rejects: number;
  gate2FinalScore?: number;
}

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  cyan: '\u001b[36m',
  brightCyan: '\u001b[96m',
  green: '\u001b[32m',
  brightGreen: '\u001b[92m',
  yellow: '\u001b[33m',
  magenta: '\u001b[35m',
  red: '\u001b[31m',
  gray: '\u001b[90m',
} as const;

function paint(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fffd)
  );
}

function displayWidth(text: string): number {
  const plain = stripAnsiCodes(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

function padEndDisplay(text: string, targetWidth: number): string {
  const current = displayWidth(text);
  if (current >= targetWidth) {
    return text;
  }
  return `${text}${' '.repeat(targetWidth - current)}`;
}

function truncateDisplay(text: string, maxWidth: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (displayWidth(normalized) <= maxWidth) {
    return normalized;
  }
  let acc = '';
  let w = 0;
  const budget = Math.max(0, maxWidth - 3);
  for (const ch of normalized) {
    const cp = ch.codePointAt(0) ?? 0;
    const chWidth = isWideCodePoint(cp) ? 2 : 1;
    if (w + chWidth > budget) {
      break;
    }
    acc += ch;
    w += chWidth;
  }
  return `${acc}...`;
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

function pushUnique<T>(list: T[], value: T): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

export class BattleReportCollector {
  private readonly stepMap = new Map<string, MutableStepTelemetry>();
  private readonly gate1Rejections: Gate1RejectionRecord[] = [];
  private readonly gate2Rejections: Gate2RejectionRecord[] = [];
  private tier0ScriptChecksCount = 0;

  public reset(): void {
    this.stepMap.clear();
    this.gate1Rejections.length = 0;
    this.gate2Rejections.length = 0;
    this.tier0ScriptChecksCount = 0;
  }

  public attach(orchestrator: DeterministicOrchestrator): () => void {
    return orchestrator.onEvent((event) => {
      this.handleEvent(event);
    });
  }

  public handleEvent(event: OrchestratorEvent): void {
    switch (event.type) {
      case 'task_dispatched': {
        const step = this.ensureStep(event.taskId);
        pushUnique(step.tiersUsed, event.tier);
        pushUnique(step.enginesUsed, event.engine);
        step.packetTokens.push(event.estimatedTokens);
        break;
      }
      case 'task_receipt_received': {
        const step = this.ensureStep(event.taskId);
        pushUnique(step.modelsUsed, event.modelUsed);
        break;
      }
      case 'gate1_completed': {
        const step = this.ensureStep(event.taskId);
        step.gate1Runs += 1;
        this.tier0ScriptChecksCount += 1;
        if (!event.passed) {
          step.gate1Rejects += 1;
          this.gate1Rejections.push({
            taskId: event.taskId,
            attempt: event.attempt,
            summary: event.summary,
          });
        }
        break;
      }
      case 'gate2_completed': {
        const step = this.ensureStep(event.taskId);
        step.gate2Runs += 1;
        step.gate2FinalScore = event.score;
        if (!event.passed) {
          step.gate2Rejects += 1;
          this.gate2Rejections.push({
            taskId: event.taskId,
            attempt: event.attempt,
            score: event.score,
            summary: event.summary,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  public buildDomainRecord(input: BuildDomainRecordInput): DomainBattleRecord {
    const { result, plannerUsage } = input;
    const budget = result.budget;

    // Tally worker usage split precisely by tier from ledger entries.
    let tier1WorkerTokens = 0;
    let tier1WorkerUsd = 0;
    let tier2WorkerTokens = 0;
    let tier2WorkerUsd = 0;

    for (const entry of budget.entries) {
      if (entry.category === 'worker') {
        if (entry.tier === 'tier-2') {
          tier2WorkerTokens += entry.totalTokens;
          tier2WorkerUsd += entry.costUsd;
        } else {
          tier1WorkerTokens += entry.totalTokens;
          tier1WorkerUsd += entry.costUsd;
        }
      }
    }

    // Include planner usage if planner ran outside the orchestrator ledger (or avoid double counting if already recorded).
    const ledgerPlannerTokens = budget.planner.totalTokens;
    const ledgerPlannerUsd = budget.planner.costUsd;
    const externalPlannerTokens =
      ledgerPlannerTokens === 0 && plannerUsage !== undefined
        ? plannerUsage.inputTokens + plannerUsage.outputTokens
        : 0;
    const externalPlannerUsd =
      ledgerPlannerTokens === 0 && plannerUsage !== undefined ? plannerUsage.costUsd : 0;

    const plannerTokens = ledgerPlannerTokens + externalPlannerTokens;
    const plannerUsd = ledgerPlannerUsd + externalPlannerUsd;
    const plannerInputExtra =
      ledgerPlannerTokens === 0 && plannerUsage !== undefined ? plannerUsage.inputTokens : 0;
    const plannerOutputExtra =
      ledgerPlannerTokens === 0 && plannerUsage !== undefined ? plannerUsage.outputTokens : 0;

    const tier1StepIds: string[] = [];
    const tier2StepIds: string[] = [];
    const allPacketTokens: number[] = [];
    let escalationsCount = 0;

    const steps: StepBattleDetail[] = result.topology.orderedTasks.map((node) => {
      const runtime = result.tasks[node.id];
      const tele = this.stepMap.get(node.id);
      const taskSummary = budget.tasks[node.id];
      const tiersUsed =
        tele !== undefined && tele.tiersUsed.length > 0
          ? [...tele.tiersUsed]
          : runtime?.tier !== undefined
            ? [runtime.tier]
            : [];
      const escalatedToTier2 = tiersUsed.includes('tier-1') && tiersUsed.includes('tier-2');
      if (escalatedToTier2) {
        escalationsCount += 1;
      }
      if (tiersUsed.includes('tier-1')) {
        tier1StepIds.push(node.id);
      }
      if (tiersUsed.includes('tier-2')) {
        tier2StepIds.push(node.id);
      }
      const packetTokens = tele !== undefined ? [...tele.packetTokens] : [];
      allPacketTokens.push(...packetTokens);

      return {
        taskId: node.id,
        title: node.title,
        skillPack: node.skillPack,
        finalState: runtime?.state ?? 'PENDING',
        attempts: runtime?.attempt ?? 0,
        tiersUsed,
        enginesUsed: tele !== undefined ? [...tele.enginesUsed] : [],
        modelsUsed: tele !== undefined ? [...tele.modelsUsed] : [],
        packetTokens,
        gate1Runs: tele?.gate1Runs ?? 0,
        gate1Rejects: tele?.gate1Rejects ?? 0,
        gate2Runs: tele?.gate2Runs ?? 0,
        gate2Rejects: tele?.gate2Rejects ?? 0,
        ...(tele?.gate2FinalScore !== undefined ? { gate2FinalScore: tele.gate2FinalScore } : {}),
        escalatedToTier2,
        workerTokens: taskSummary?.total.totalTokens ?? 0,
        workerUsd: taskSummary?.total.costUsd ?? 0,
        artifacts: runtime !== undefined ? runtime.artifacts.map((a) => a.path) : [],
      };
    });

    const maxPacketTokens =
      allPacketTokens.length > 0 ? Math.max(...allPacketTokens) : 0;
    const avgPacketTokens =
      allPacketTokens.length > 0
        ? Math.round(allPacketTokens.reduce((sum, n) => sum + n, 0) / allPacketTokens.length)
        : 0;

    return {
      domainLabel: input.domainLabel,
      domainTag: input.domainTag,
      runId: result.runId,
      goal: result.goal,
      status: result.status,
      durationMs: result.durationMs,
      stepCount: result.plan.tasks.length,
      waveCount: result.topology.waves.length,
      waves: result.topology.waves.map((wave) => [...wave]),
      orchestratorFsmTokens: budget.orchestratorLlmTokens,
      tier0ScriptChecksCount: this.tier0ScriptChecksCount,
      ...(plannerUsage?.modelUsed !== undefined ? { plannerModel: plannerUsage.modelUsed } : {}),
      plannerTokens,
      plannerUsd,
      tier1WorkerTokens,
      tier1WorkerUsd,
      tier1StepIds,
      tier2WorkerTokens,
      tier2WorkerUsd,
      tier2StepIds,
      blindQaTokens: budget.blindQa.totalTokens,
      blindQaUsd: budget.blindQa.costUsd,
      arbitratorTokens: budget.arbitrator.totalTokens,
      arbitratorUsd: budget.arbitrator.costUsd,
      totalInputTokens: budget.total.inputTokens + plannerInputExtra,
      totalOutputTokens: budget.total.outputTokens + plannerOutputExtra,
      totalTokens: budget.totalTokens + externalPlannerTokens,
      totalUsd: Math.round((budget.spentUsd + externalPlannerUsd) * 1e9) / 1e9,
      gate1Rejections: [...this.gate1Rejections],
      gate2Rejections: [...this.gate2Rejections],
      totalDraftsIntercepted: this.gate1Rejections.length + this.gate2Rejections.length,
      escalationsCount,
      maxPacketTokens,
      avgPacketTokens,
      steps,
    };
  }

  private ensureStep(taskId: string): MutableStepTelemetry {
    let existing = this.stepMap.get(taskId);
    if (existing === undefined) {
      existing = {
        tiersUsed: [],
        enginesUsed: [],
        modelsUsed: [],
        packetTokens: [],
        gate1Runs: 0,
        gate1Rejects: 0,
        gate2Runs: 0,
        gate2Rejects: 0,
      };
      this.stepMap.set(taskId, existing);
    }
    return existing;
  }
}

export function renderBattleReport(
  records: readonly DomainBattleRecord[],
  options: RenderBattleReportOptions = {},
): string {
  const color = options.color ?? false;
  const title = options.title ?? 'AgentBoss 端到端实战验收 · 《战报账单》';
  const width = 104;
  const borderDouble = paint('═'.repeat(width), ANSI.cyan, color);
  const borderSingle = paint('─'.repeat(width), ANSI.gray, color);

  const totalCompleted = records.filter((r) => r.status === 'COMPLETED').length;
  const totalSteps = records.reduce((s, r) => s + r.stepCount, 0);
  const totalDurationMs = records.reduce((s, r) => s + r.durationMs, 0);
  const totalFsmTokens = records.reduce((s, r) => s + r.orchestratorFsmTokens, 0);
  const totalScriptChecks = records.reduce((s, r) => s + r.tier0ScriptChecksCount, 0);
  const totalPlannerTokens = records.reduce((s, r) => s + r.plannerTokens, 0);
  const totalPlannerUsd = records.reduce((s, r) => s + r.plannerUsd, 0);
  const totalTier1Tokens = records.reduce((s, r) => s + r.tier1WorkerTokens, 0);
  const totalTier1Usd = records.reduce((s, r) => s + r.tier1WorkerUsd, 0);
  const totalTier2Tokens = records.reduce((s, r) => s + r.tier2WorkerTokens, 0);
  const totalTier2Usd = records.reduce((s, r) => s + r.tier2WorkerUsd, 0);
  const totalBlindQaTokens = records.reduce((s, r) => s + r.blindQaTokens, 0);
  const totalBlindQaUsd = records.reduce((s, r) => s + r.blindQaUsd, 0);
  const totalArbTokens = records.reduce((s, r) => s + r.arbitratorTokens, 0);
  const totalArbUsd = records.reduce((s, r) => s + r.arbitratorUsd, 0);
  const grandTotalTokens = records.reduce((s, r) => s + r.totalTokens, 0);
  const grandTotalInput = records.reduce((s, r) => s + r.totalInputTokens, 0);
  const grandTotalOutput = records.reduce((s, r) => s + r.totalOutputTokens, 0);
  const grandTotalUsd = records.reduce((s, r) => s + r.totalUsd, 0);
  const totalGate1Rejects = records.reduce((s, r) => s + r.gate1Rejections.length, 0);
  const totalGate2Rejects = records.reduce((s, r) => s + r.gate2Rejections.length, 0);
  const totalIntercepted = totalGate1Rejects + totalGate2Rejects;
  const totalEscalations = records.reduce((s, r) => s + r.escalationsCount, 0);

  const allPackets = records.flatMap((r) => r.steps.flatMap((s) => s.packetTokens));
  const maxPkt = allPackets.length > 0 ? Math.max(...allPackets) : 0;
  const avgPkt =
    allPackets.length > 0
      ? Math.round(allPackets.reduce((s, n) => s + n, 0) / allPackets.length)
      : 0;

  const lines: string[] = [
    '',
    borderDouble,
    `  ${paint(title, `${ANSI.bold}${ANSI.brightCyan}`, color)}`,
    borderDouble,
    `  验收总览 : ${paint(`${totalCompleted}/${records.length} 领域 COMPLETED`, totalCompleted === records.length ? `${ANSI.bold}${ANSI.brightGreen}` : `${ANSI.bold}${ANSI.yellow}`, color)}  |  共拆解 ${paint(String(totalSteps), ANSI.bold, color)} 个 DAG 子任务  |  总耗时 ${formatDuration(totalDurationMs)}`,
    `  调度零耗 : Tier-0 FSM 主循环 ${paint(`${formatInt(totalFsmTokens)} Tokens / $0.0000`, totalFsmTokens === 0 ? `${ANSI.bold}${ANSI.brightGreen}` : ANSI.yellow, color)}  |  Gate 1 纯脚本校验 ${paint(`${totalScriptChecks} 次 (0 Token)`, ANSI.brightGreen, color)}`,
    `  外科切片 : 派单包 TaskPacket 平均 ${paint(`${avgPkt} Tokens`, ANSI.cyan, color)} / 峰值 ${paint(`${maxPkt} Tokens`, maxPkt <= 500 ? ANSI.brightGreen : ANSI.red, color)} (硬上限 <= 500 Tokens，零聊天历史透传)`,
    `  铁面拦截 : 共拦截 ${paint(`${totalIntercepted} 次不合格初稿`, totalIntercepted > 0 ? `${ANSI.bold}${ANSI.yellow}` : ANSI.green, color)}（Gate 1 纯脚本秒拒 ${totalGate1Rejects} 次 + Gate 2 只读盲审打回 ${totalGate2Rejects} 次，触发自动升档 ${totalEscalations} 次）`,
    borderSingle,
    paint('  [分层算力与 Token 账单]', ANSI.bold, color),
    `  • Tier-0 纯代码层 (FSM 状态机 + Gate 1 机检 ${totalScriptChecks} 次) : ${padEndDisplay('0 Tokens', 18)}  $0.0000`,
    `  • Tier-1 廉价小模型 Worker 执行                       : ${padEndDisplay(`${formatInt(totalTier1Tokens)} Tokens`, 18)}  ${formatUsd(totalTier1Usd)}`,
    `  • Tier-2 顶级模型 一次拆单 (Planner)                  : ${padEndDisplay(`${formatInt(totalPlannerTokens)} Tokens`, 18)}  ${formatUsd(totalPlannerUsd)}`,
    `  • Tier-2 顶级模型 升档/攻坚 Worker                    : ${padEndDisplay(`${formatInt(totalTier2Tokens)} Tokens`, 18)}  ${formatUsd(totalTier2Usd)}`,
    `  • Gate 2 只读盲审微代理 (Blind QA 隔离墙)             : ${padEndDisplay(`${formatInt(totalBlindQaTokens)} Tokens`, 18)}  ${formatUsd(totalBlindQaUsd)}`,
    ...(totalArbTokens > 0
      ? [
          `  • Tier-2 异常仲裁器 (Arbitrator)                      : ${padEndDisplay(`${formatInt(totalArbTokens)} Tokens`, 18)}  ${formatUsd(totalArbUsd)}`,
        ]
      : []),
    `  ▶ 总计真实消耗 : ${paint(`${formatInt(grandTotalTokens)} Tokens`, `${ANSI.bold}${ANSI.brightCyan}`, color)} (In ${formatInt(grandTotalInput)} / Out ${formatInt(grandTotalOutput)})  |  总花费 ${paint(formatUsd(grandTotalUsd), `${ANSI.bold}${ANSI.brightGreen}`, color)}`,
    borderSingle,
    paint('  [三大领域战报总表]', ANSI.bold, color),
    paint(
      `  ${padEndDisplay('领域任务', 20)} ${padEndDisplay('拆单/波次', 11)} ${padEndDisplay('Tier1/脚本', 12)} ${padEndDisplay('拦截初稿', 12)} ${padEndDisplay('切片均值', 10)} ${padEndDisplay('总 Token', 12)} ${padEndDisplay('总花费', 9)} 状态`,
      ANSI.bold,
      color,
    ),
  ];

  for (const r of records) {
    const statusBadge =
      r.status === 'COMPLETED'
        ? paint('COMPLETED', `${ANSI.bold}${ANSI.brightGreen}`, color)
        : paint(r.status, `${ANSI.bold}${ANSI.red}`, color);
    const tier1ScriptLabel = `${r.tier1StepIds.length}步/${r.tier0ScriptChecksCount}检`;
    const interceptLabel = `G1:${r.gate1Rejections.length} G2:${r.gate2Rejections.length}`;
    lines.push(
      `  ${padEndDisplay(truncateDisplay(r.domainLabel, 19), 20)}` +
        ` ${padEndDisplay(`${r.stepCount}步/${r.waveCount}波`, 11)}` +
        ` ${padEndDisplay(tier1ScriptLabel, 12)}` +
        ` ${padEndDisplay(interceptLabel, 12)}` +
        ` ${padEndDisplay(`${r.avgPacketTokens}t`, 10)}` +
        ` ${padEndDisplay(formatInt(r.totalTokens), 12)}` +
        ` ${padEndDisplay(formatUsd(r.totalUsd), 9)}` +
        ` ${statusBadge}`,
    );
  }

  for (const r of records) {
    lines.push(borderSingle);
    lines.push(
      `  ${paint(`■ ${r.domainLabel}`, `${ANSI.bold}${ANSI.cyan}`, color)}  (Run: ${r.runId} | 拆解 ${r.stepCount} 步 / ${r.waveCount} 波次 | FSM: ${r.orchestratorFsmTokens} Tokens | 耗时 ${formatDuration(r.durationMs)})`,
    );
    lines.push(`    目标 : ${truncateDisplay(r.goal, width - 12)}`);
    lines.push(
      `    波次 : ${r.waves.map((wave, idx) => `Wave ${idx + 1}[${wave.join(', ')}]`).join('  -->  ')}`,
    );
    if (r.plannerTokens > 0) {
      lines.push(
        `    拆单 : Tier-2 Planner (${r.plannerModel ?? 'tier-2'}) 一次性拆单耗 ${formatInt(r.plannerTokens)} Tokens (${formatUsd(r.plannerUsd)})`,
      );
    }
    lines.push(
      paint(
        `    ${padEndDisplay('步骤 ID', 22)} ${padEndDisplay('工种卡带', 22)} ${padEndDisplay('层级路径', 15)} ${padEndDisplay('切片Tok', 9)} ${padEndDisplay('门禁拦截', 12)} ${padEndDisplay('实耗Tok', 10)} 结果`,
        ANSI.dim,
        color,
      ),
    );

    for (const s of r.steps) {
      const tierPath =
        s.tiersUsed.length > 0 ? s.tiersUsed.join('->') : 'tier-0';
      const pktLabel =
        s.packetTokens.length > 0 ? `${Math.max(...s.packetTokens)}t` : '-';
      const gateLabel = `G1:${s.gate1Rejects} G2:${s.gate2Rejects}`;
      const scoreSuffix = s.gate2FinalScore !== undefined ? `(${s.gate2FinalScore})` : '';
      const stateColored =
        s.finalState === 'DONE'
          ? paint(`DONE${scoreSuffix}`, ANSI.brightGreen, color)
          : paint(s.finalState, ANSI.red, color);
      lines.push(
        `    ${padEndDisplay(truncateDisplay(s.taskId, 21), 22)}` +
          ` ${padEndDisplay(truncateDisplay(s.skillPack, 21), 22)}` +
          ` ${padEndDisplay(tierPath, 15)}` +
          ` ${padEndDisplay(pktLabel, 9)}` +
          ` ${padEndDisplay(gateLabel, 12)}` +
          ` ${padEndDisplay(formatInt(s.workerTokens), 10)}` +
          ` ${stateColored}`,
      );
      if (s.artifacts.length > 0) {
        lines.push(`      ↳ 产物: ${truncateDisplay(s.artifacts.join(', '), width - 16)}`);
      }
    }

    if (r.gate1Rejections.length > 0 || r.gate2Rejections.length > 0) {
      lines.push(paint('    [初稿拦截实录]', ANSI.yellow, color));
      for (const g1 of r.gate1Rejections) {
        lines.push(
          `      ✗ [Gate 1 0-Token 机检秒拒] ${g1.taskId} #${g1.attempt}: ${truncateDisplay(g1.summary, width - 38)}`,
        );
      }
      for (const g2 of r.gate2Rejections) {
        lines.push(
          `      ✗ [Gate 2 只读盲审打回 ${g2.score}/100] ${g2.taskId} #${g2.attempt}: ${truncateDisplay(g2.summary, width - 44)}`,
        );
      }
    }
  }

  lines.push(borderDouble);
  lines.push('');
  return lines.join('\n');
}
