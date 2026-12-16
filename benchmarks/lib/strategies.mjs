import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  BlindQaVerifier,
  BudgetLedger,
  DeterministicOrchestrator,
  ModelRouter,
  ScriptGateVerifier,
  assertPathWithinWriteScope,
  collectReceiptArtifacts,
  createSkillPackRegistry,
  generateRunId,
  parseJsonFromLlmText,
  truncateReceiptSummary,
} from '../../dist/index.js';
import { MeasuredLlmClient } from './metrics.mjs';

const FileOutputPayloadSchema = z.object({
  files: z.record(z.string(), z.string()),
  summary: z.string().optional(),
  reasoning: z.string().optional(),
});

const SupervisorNoteSchema = z.object({
  directive: z.string().min(1),
  statusCheck: z.string().optional(),
});

function readWorkspaceFilesBlock(workspaceDir, relPaths) {
  const blocks = [];
  for (const rel of relPaths) {
    const full = path.join(workspaceDir, rel);
    if (!existsSync(full)) {
      continue;
    }
    const content = readFileSync(full, 'utf8');
    blocks.push(`=== FILE: ${rel} ===\n${content}\n=== END FILE: ${rel} ===`);
  }
  return blocks.join('\n\n');
}

function writeAllowedFiles(workspaceDir, filesMap, allowedPaths) {
  const written = [];
  for (const [rawRel, content] of Object.entries(filesMap)) {
    const normalized = rawRel.replace(/\\/gu, '/').replace(/^\.\//u, '');
    if (!allowedPaths.includes(normalized)) {
      continue;
    }
    const fullPath = path.resolve(workspaceDir, normalized);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
    written.push(normalized);
  }
  return written;
}

function parseFilesResponseLenient(rawText) {
  const parsed = parseJsonFromLlmText(rawText, FileOutputPayloadSchema);
  return parsed.data;
}

// ============================================================================
// Strategy 1: Single Monolithic LLM ("单一大模型一锅炖")
// ============================================================================
export async function runMonolithStrategy({ task, innerLlmClient, config, accountingMode }) {
  const startedAt = Date.now();
  const measured = new MeasuredLlmClient({ inner: innerLlmClient, accountingMode });
  const tier2 = config.models['tier-2'];
  const fullContext = readWorkspaceFilesBlock(task.workspaceDir, task.allWorkspaceFiles);

  const systemPrompt = [
    'You are a senior all-in-one autonomous AI engineer completing an entire multi-deliverable project in one conversation.',
    'Return ONLY a valid JSON object matching: { "files": { "<relative-path>": "<full file contents>" }, "summary": "<concise summary>" }.',
    'Every requested deliverable path MUST be included in "files" with complete, production-ready contents (never omit or truncate files).',
  ].join('\n');

  const turn1User = [
    `# Project Goal\n${task.goal}`,
    '',
    `# Required Deliverable Paths\n${task.deliverablePaths.map((p) => `- ${p}`).join('\n')}`,
    '',
    '# Full Project Workspace Context',
    fullContext,
  ].join('\n');

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: turn1User },
  ];

  let turn1Written = [];
  let turn1Raw = '';
  try {
    const resp1 = await measured.withCategory('worker', () =>
      measured.chat({
        profile: tier2,
        messages,
        temperature: 0.1,
        jsonMode: true,
        timeoutMs: tier2.timeoutMs,
      }),
    );
    turn1Raw = resp1.content;
    const data1 = parseFilesResponseLenient(resp1.content);
    turn1Written = writeAllowedFiles(task.workspaceDir, data1.files, task.deliverablePaths);
    messages.push({ role: 'assistant', content: resp1.content });
  } catch (error) {
    messages.push({
      role: 'assistant',
      content: turn1Raw || `Error producing initial output: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // Standard single-LLM conversational self-review turn (full history carried forward,
  // zero deterministic Gate 1 script execution, zero Blind QA isolation).
  messages.push({
    role: 'user',
    content: [
      'Now review your own generated deliverables carefully against every requirement in the workspace specifications.',
      'Check for any edge-case bugs, arithmetic/FX discrepancies, missing JSON keys, missing headings, or formatting violations.',
      'Return ONLY a valid JSON object `{ "files": { ... }, "summary": "..." }` containing the complete final versions of all deliverables.',
    ].join('\n'),
  });

  let finalWritten = [...turn1Written];
  try {
    const resp2 = await measured.withCategory('worker', () =>
      measured.chat({
        profile: tier2,
        messages,
        temperature: 0.1,
        jsonMode: true,
        timeoutMs: tier2.timeoutMs,
      }),
    );
    const data2 = parseFilesResponseLenient(resp2.content);
    const updated = writeAllowedFiles(task.workspaceDir, data2.files, task.deliverablePaths);
    if (updated.length > 0) {
      finalWritten = [...new Set([...finalWritten, ...updated])];
    }
  } catch {
    // Preserve turn-1 deliverables if self-review turn returns malformed JSON.
  }

  return {
    strategyId: 'monolith',
    taskId: task.id,
    durationMs: Date.now() - startedAt,
    telemetry: measured.getSummary(),
    extras: {
      orchestratorFsmTokens: 0,
      writtenFiles: finalWritten,
      gate1Rejections: 0,
      gate2Rejections: 0,
      escalations: 0,
      maxPacketTokens: 0,
    },
  };
}

// ============================================================================
// Strategy 2: Naive Full-Context Sub-Agent ("普通全量上下文子代理")
// ============================================================================
export async function runNaiveSubAgentStrategy({ task, innerLlmClient, config, accountingMode }) {
  const startedAt = Date.now();
  const measured = new MeasuredLlmClient({ inner: innerLlmClient, accountingMode });
  const tier2 = config.models['tier-2'];
  const fullWorkspaceDump = readWorkspaceFilesBlock(task.workspaceDir, task.allWorkspaceFiles);

  // Classic naive multi-agent pattern: shared growing conversation history +
  // LLM-in-the-loop supervisor + forwarding full workspace & upstream raw outputs to every sub-agent.
  const sharedHistory = [
    `[SYSTEM WORKSPACE SNAPSHOT]\n${fullWorkspaceDump}`,
    `[PROJECT GOAL]\n${task.goal}`,
  ];
  const writtenFiles = new Set();

  for (const step of task.plan.tasks) {
    const expectedPaths = step.expectedOutputs.map((o) => o.path);

    // 1. LLM Supervisor orchestration hop (carries full accumulated history)
    const supResp = await measured.withCategory('control', () =>
      measured.chat({
        profile: tier2,
        messages: [
          {
            role: 'system',
            content:
              'You are a multi-agent LLM supervisor coordinating sub-agents. Review the full project transcript and write concise dispatch instructions for the next sub-agent. Reply with JSON: { "directive": "...", "statusCheck": "..." }.',
          },
          {
            role: 'user',
            content: [
              ...sharedHistory,
              `[NEXT SUB-TASK TO DISPATCH]\nID: ${step.id}\nTitle: ${step.title}\nGoal: ${step.goal}\nOutputs: ${expectedPaths.join(', ')}`,
            ].join('\n\n'),
          },
        ],
        temperature: 0.1,
        jsonMode: true,
        timeoutMs: tier2.timeoutMs,
      }),
    );

    let directive = step.goal;
    try {
      directive = parseJsonFromLlmText(supResp.content, SupervisorNoteSchema).data.directive;
    } catch {
      directive = supResp.content.slice(0, 600) || step.goal;
    }
    sharedHistory.push(`[SUPERVISOR -> ${step.id}]\n${supResp.content}`);

    // 2. Full-context sub-agent execution (inherits entire shared history + raw workspace dump)
    const workerResp = await measured.withCategory('worker', () =>
      measured.chat({
        profile: tier2,
        messages: [
          {
            role: 'system',
            content:
              'You are a sub-agent in a multi-agent workflow. Complete the assigned sub-task and return ONLY JSON: { "files": { "<path>": "<full content>" }, "summary": "<detailed completion explanation>", "reasoning": "<step-by-step verification notes>" }.',
          },
          {
            role: 'user',
            content: [
              ...sharedHistory,
              `[ASSIGNED SUB-TASK]\n${directive}\nRequired files to write: ${expectedPaths.join(', ')}`,
            ].join('\n\n'),
          },
        ],
        temperature: 0.1,
        jsonMode: true,
        timeoutMs: tier2.timeoutMs,
      }),
    );

    try {
      const parsed = parseFilesResponseLenient(workerResp.content);
      const written = writeAllowedFiles(task.workspaceDir, parsed.files, expectedPaths);
      for (const rel of written) {
        writtenFiles.add(rel);
      }
    } catch {
      // Sub-agent emitted non-JSON response; record raw output in history as naive frameworks do.
    }

    // Naive frameworks forward the sub-agent's full raw response & self-report downstream (O(N^2) snowball!)
    sharedHistory.push(`[SUB-AGENT ${step.id} SELF-REPORT & RAW OUTPUT]\n${workerResp.content}`);
  }

  // 3. Final LLM Supervisor acceptance review (reads sub-agents' self-reports, NO Gate 1/Blind QA)
  await measured.withCategory('control', () =>
    measured.chat({
      profile: tier2,
      messages: [
        {
          role: 'system',
          content:
            'You are the LLM supervisor performing final sign-off based on sub-agent completion reports. Return JSON: { "directive": "FINAL_SIGN_OFF", "statusCheck": "..." }.',
        },
        {
          role: 'user',
          content: sharedHistory.join('\n\n'),
        },
      ],
      temperature: 0.1,
      jsonMode: true,
      timeoutMs: tier2.timeoutMs,
    }),
  );

  return {
    strategyId: 'naive-subagent',
    taskId: task.id,
    durationMs: Date.now() - startedAt,
    telemetry: measured.getSummary(),
    extras: {
      orchestratorFsmTokens: measured.getSummary().controlTokens,
      writtenFiles: [...writtenFiles],
      gate1Rejections: 0,
      gate2Rejections: 0,
      escalations: 0,
      maxPacketTokens: 0,
    },
  };
}

// ============================================================================
// Strategy 3: AgentBoss (REAL DeterministicOrchestrator + Slicer + Gate 1 & 2)
// ============================================================================
class ScopedBenchmarkWorkerAdapter {
  constructor({ measuredLlmClient, router }) {
    this.engine = 'api';
    this.measured = measuredLlmClient;
    this.router = router;
  }

  async execute(ctx) {
    const startedAt = Date.now();
    const { packet, skillPack, workingDir, blackboard } = ctx;
    const profile = this.router.getModelProfile(packet.tier);

    // Surgical Context Slicing: ONLY read files explicitly declared in packet.inputs!
    // Never touches surrounding repo noise, historical archives, or upstream chat logs.
    const scopedInputs = readWorkspaceFilesBlock(
      workingDir,
      packet.inputs.map((i) => i.path),
    );

    const systemPrompt = [
      `You are an AgentBoss scoped worker executing Skill Pack "${skillPack.id}".`,
      skillPack.instructions,
      'Return ONLY a strict JSON object: { "files": { "<exact expectedOutput path>": "<complete file content>" }, "summary": "<under 180 chars>" }.',
      'Only write files inside writeScope. Never declare DONE (Gate 1 & Gate 2 verify your artifacts).',
    ].join('\n\n');

    const userPrompt = [
      '# Surgical TaskPacket (<500 tokens)',
      JSON.stringify(
        {
          taskId: packet.taskId,
          attempt: packet.attempt,
          goal: packet.goal,
          expectedOutputs: packet.expectedOutputs,
          writeScope: packet.writeScope,
          acceptanceCriteria: packet.acceptanceCriteria,
          ...(packet.lastRejection ? { lastRejection: packet.lastRejection } : {}),
        },
        null,
        2,
      ),
      '',
      '# Scoped Read-Only Input Files',
      scopedInputs,
    ].join('\n');

    let response;
    try {
      response = await this.measured.withCategory('worker', () =>
        this.measured.chat({
          profile,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.1,
          jsonMode: true,
          timeoutMs: Math.min(profile.timeoutMs, packet.budget.timeoutSec * 1000),
          abortSignal: ctx.abortSignal,
        }),
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const logInfo = blackboard.writeLog(packet.taskId, packet.attempt, `LLM_ERROR: ${msg}\n`);
      return {
        taskId: packet.taskId,
        attempt: packet.attempt,
        workerId: 'agentboss-scoped-worker',
        modelUsed: profile.model,
        status: 'FAILED',
        artifacts: [],
        summary: truncateReceiptSummary(`Worker LLM error: ${msg}`),
        logPath: logInfo.relativePath,
        metrics: {
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: Date.now() - startedAt,
          toolCalls: 0,
        },
      };
    }

    const logInfo = blackboard.writeLog(
      packet.taskId,
      packet.attempt,
      `model=${response.model}\ninputTokens=${String(response.usage.inputTokens)}\noutputTokens=${String(response.usage.outputTokens)}\n\n${response.content}\n`,
    );

    let parsed;
    try {
      parsed = parseFilesResponseLenient(response.content);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        taskId: packet.taskId,
        attempt: packet.attempt,
        workerId: 'agentboss-scoped-worker',
        modelUsed: response.model,
        status: 'FAILED',
        artifacts: [],
        summary: truncateReceiptSummary(`Malformed JSON worker response: ${msg}`),
        logPath: logInfo.relativePath,
        metrics: {
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          costUsd: response.usage.costUsd,
          durationMs: Date.now() - startedAt,
          toolCalls: 0,
        },
      };
    }

    let toolCalls = 0;
    const writtenRelPaths = [];
    try {
      for (const [rawRel, content] of Object.entries(parsed.files)) {
        const normalizedRel = rawRel.replace(/\\/gu, '/').replace(/^\.\//u, '');
        const target = assertPathWithinWriteScope({
          workingDir,
          targetPath: normalizedRel,
          writeScope: packet.writeScope,
        });
        mkdirSync(path.dirname(target.absolutePath), { recursive: true });
        writeFileSync(target.absolutePath, content, 'utf8');
        writtenRelPaths.push(target.relativePath);
        toolCalls += 1;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        taskId: packet.taskId,
        attempt: packet.attempt,
        workerId: 'agentboss-scoped-worker',
        modelUsed: response.model,
        status: 'FAILED',
        artifacts: [],
        summary: truncateReceiptSummary(`WriteScope violation rejected: ${msg}`),
        logPath: logInfo.relativePath,
        metrics: {
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          costUsd: response.usage.costUsd,
          durationMs: Date.now() - startedAt,
          toolCalls,
        },
      };
    }

    const artifacts = collectReceiptArtifacts({
      workingDir,
      expectedOutputs: packet.expectedOutputs,
      touchedPaths: writtenRelPaths,
    });

    return {
      taskId: packet.taskId,
      attempt: packet.attempt,
      workerId: 'agentboss-scoped-worker',
      modelUsed: response.model,
      status: 'SUBMITTED',
      artifacts,
      summary: truncateReceiptSummary(
        parsed.summary || `Submitted ${String(artifacts.length)} scoped artifact(s).`,
      ),
      logPath: logInfo.relativePath,
      metrics: {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        costUsd: response.usage.costUsd,
        durationMs: Date.now() - startedAt,
        toolCalls,
      },
    };
  }
}

export async function runAgentBossStrategy({ task, innerLlmClient, config, accountingMode }) {
  const startedAt = Date.now();
  const measured = new MeasuredLlmClient({ inner: innerLlmClient, accountingMode });

  // Category-tagged proxy for Gate 2 Blind QA so verification tokens are tracked cleanly
  const blindQaLlmProxy = {
    chat: (req) => measured.withCategory('verification', () => measured.chat(req)),
    chatJson: (req) => measured.withCategory('verification', () => measured.chatJson(req)),
  };

  const registry = createSkillPackRegistry({
    projectRoot: task.workspaceDir,
    config,
    stateDir: config.runtime.stateDir,
  });
  const router = new ModelRouter(config);
  const runId = generateRunId(`bench-${task.id}`);
  const ledger = BudgetLedger.fromConfig(runId, config);

  const workerAdapter = new ScopedBenchmarkWorkerAdapter({
    measuredLlmClient: measured,
    router,
  });

  const orchestrator = new DeterministicOrchestrator({
    projectRoot: task.workspaceDir,
    config,
    router,
    adapters: [workerAdapter],
    skillPacks: (id) => registry.get(id),
    scriptGate: new ScriptGateVerifier(),
    blindQa: new BlindQaVerifier({ llmClient: blindQaLlmProxy, router }),
    llmClient: blindQaLlmProxy,
  });

  let gate1Rejections = 0;
  let gate2Rejections = 0;
  let escalations = 0;
  let maxPacketTokens = 0;

  const detach = orchestrator.onEvent((ev) => {
    if (ev.type === 'task_dispatched') {
      if (ev.estimatedTokens > maxPacketTokens) {
        maxPacketTokens = ev.estimatedTokens;
      }
      if (ev.attempt > 1 && ev.tier === 'tier-2') {
        escalations += 1;
      }
    } else if (ev.type === 'gate1_completed' && !ev.passed) {
      gate1Rejections += 1;
    } else if (ev.type === 'gate2_completed' && ev.verdict === 'REJECT') {
      gate2Rejections += 1;
    }
  });

  let runResult;
  try {
    runResult = await orchestrator.runPlan(task.plan, {
      runId,
      ledger,
    });
  } finally {
    detach();
  }

  const telemetry = measured.getSummary();
  return {
    strategyId: 'agentboss',
    taskId: task.id,
    durationMs: Date.now() - startedAt,
    telemetry: {
      ...telemetry,
      // Explicitly verified from DeterministicOrchestrator's real BudgetLedger:
      controlTokens: runResult.budget.orchestratorLlmTokens,
    },
    extras: {
      runStatus: runResult.status,
      orchestratorFsmTokens: runResult.budget.orchestratorLlmTokens,
      writtenFiles: task.deliverablePaths.filter((p) => existsSync(path.join(task.workspaceDir, p))),
      gate1Rejections,
      gate2Rejections,
      escalations,
      maxPacketTokens,
    },
  };
}
