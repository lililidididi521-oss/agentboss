import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { formatRejectionSummary } from '../blackboard/slicer.js';
import { resolveSafeRelativePath } from '../blackboard/workspace.js';
import { ModelProfileSchema, type ModelProfile } from '../config/config.js';
import type { BudgetLedger } from '../ledger/budget-ledger.js';
import {
  LlmClientError,
  type LlmClient,
  type LlmMessage,
  type LlmUsage,
} from '../llm/client.js';
import {
  ModelRouter,
  estimateProfileMinReserveUsd,
} from '../router/model-router.js';
import {
  BlindQaVerdictSchema,
  ExpectedOutputSchema,
  TaskPacketSchema,
  type BlindQaVerdict,
  type ExpectedOutput,
  type TaskPacket,
  type WorkerTier,
} from '../types/protocol.js';
import { SkillPackSpecSchema, type SkillPackSpec } from '../workers/adapter.js';
import { ScriptGateReportSchema, type ScriptGateReport } from './script-gate.js';

export const MAX_BLIND_QA_ARTIFACT_CHARS = 5_000;
export const DEFAULT_BLIND_QA_TIMEOUT_MS = 60_000;
export const DEFAULT_BLIND_QA_TEMPERATURE = 0;

export const BLIND_QA_ERROR_CODES = [
  'BUDGET_EXCEEDED',
  'MODEL_PROFILE_MISSING',
  'INVALID_INPUT',
  'INVALID_VERDICT',
  'LLM_ERROR',
  'ABORTED',
] as const;

export const BlindQaErrorCodeSchema = z.enum(BLIND_QA_ERROR_CODES);
export type BlindQaErrorCode = z.infer<typeof BlindQaErrorCodeSchema>;

export class BlindQaError extends Error {
  public readonly code: BlindQaErrorCode;

  public constructor(
    message: string,
    options: {
      readonly code: BlindQaErrorCode;
      readonly cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'BlindQaError';
    this.code = options.code;
  }
}

export const BlindQaArtifactSliceSchema = z.strictObject({
  path: z.string().min(1),
  format: z.string().min(1).max(32).optional(),
  content: z.string(),
  truncated: z.boolean(),
});

export type BlindQaArtifactSlice = z.infer<typeof BlindQaArtifactSliceSchema>;

/**
 * Iron Curtain Schema (SPEC §8.2):
 * Strictly restricts Blind QA input to objective criteria, checklist, Gate 1 summary,
 * and final artifact/diff slices. Any worker summary, raw log, chat history, or reasoning
 * field is rejected at runtime by z.strictObject.
 */
export const BlindQaInputSchema = z.strictObject({
  taskId: z.string().min(1).max(64),
  attempt: z.number().int().min(1).max(10),
  goal: z.string().min(1).max(360),
  acceptanceCriteria: z.array(z.string().min(1).max(120)).max(6).readonly(),
  blindQaChecklist: z.array(z.string().min(1).max(200)).max(12).readonly().default([]),
  gate1Summary: z.string().min(1).max(600),
  artifacts: z.array(BlindQaArtifactSliceSchema).max(16).readonly(),
  gitDiff: z.string().max(MAX_BLIND_QA_ARTIFACT_CHARS).optional(),
});

export type BlindQaInput = z.infer<typeof BlindQaInputSchema>;
export type BlindQaInputData = z.input<typeof BlindQaInputSchema>;

export interface CollectBlindQaArtifactsOptions {
  readonly workingDir: string;
  readonly expectedOutputs: readonly ExpectedOutput[];
  readonly gitDiff?: string;
  readonly maxTotalChars?: number;
}

export interface CollectedBlindQaArtifacts {
  readonly artifacts: readonly BlindQaArtifactSlice[];
  readonly gitDiff?: string;
  readonly totalChars: number;
  readonly truncated: boolean;
}

export interface BuiltBlindQaPrompt {
  readonly messages: readonly LlmMessage[];
  readonly system: string;
  readonly user: string;
}

export interface BlindQaVerifierOptions {
  readonly llmClient: LlmClient;
  readonly router?: ModelRouter;
  readonly defaultModelProfile?: ModelProfile;
  readonly maxArtifactChars?: number;
  readonly timeoutMs?: number;
  readonly temperature?: number;
}

export interface RunBlindQaOptions {
  readonly workingDir: string;
  readonly packet: TaskPacket;
  readonly skillPack?: SkillPackSpec;
  readonly gate1Report: ScriptGateReport;
  readonly gitDiff?: string;
  readonly highRisk?: boolean;
  readonly llmClient: LlmClient;
  readonly router?: ModelRouter;
  readonly modelProfile?: ModelProfile;
  readonly ledger?: BudgetLedger;
  readonly maxArtifactChars?: number;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly abortSignal?: AbortSignal;
}

export type BlindQaVerifierRunOptions = Omit<RunBlindQaOptions, 'llmClient' | 'router'> & {
  readonly llmClient?: LlmClient;
  readonly router?: ModelRouter;
};

export interface BlindQaExecutionResult {
  readonly passed: boolean;
  readonly verdict: BlindQaVerdict;
  readonly modelUsed: string;
  readonly tier?: WorkerTier;
  readonly usage: LlmUsage;
  readonly durationMs: number;
  readonly artifactCharsIncluded: number;
  readonly artifactTruncated: boolean;
  readonly rejectionSummary?: string;
}

function sliceStringToCharBudget(
  text: string,
  budget: number,
): { readonly content: string; readonly truncated: boolean } {
  if (budget <= 0) {
    return { content: '', truncated: text.length > 0 };
  }
  if (text.length <= budget) {
    return { content: text, truncated: false };
  }

  const marker = '\n...[truncated]';
  if (budget <= marker.length + 4) {
    return {
      content: text.slice(0, budget),
      truncated: true,
    };
  }

  const headBudget = budget - marker.length;
  let cut = headBudget;
  // Avoid splitting a UTF-16 surrogate pair.
  const lastCodeUnit = text.charCodeAt(cut - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    cut -= 1;
  }

  return {
    content: `${text.slice(0, Math.max(0, cut))}${marker}`,
    truncated: true,
  };
}

function readArtifactTextSafely(absolutePath: string): string {
  const buffer = readFileSync(absolutePath);
  // Detect likely binary content via NUL bytes in the first 4KB sample.
  const sampleLength = Math.min(buffer.byteLength, 4_096);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) {
      return `[Binary file omitted: ${buffer.byteLength} bytes]`;
    }
  }
  return buffer.toString('utf8');
}

/**
 * Collects final artifacts and optional git diff from the workspace,
 * strictly bounded by `maxTotalChars` (default 5000 chars per SPEC §8.2).
 */
export function collectBlindQaArtifacts(
  options: CollectBlindQaArtifactsOptions,
): CollectedBlindQaArtifacts {
  const resolvedWorkingDir = path.resolve(options.workingDir);
  const expectedOutputs = z.array(ExpectedOutputSchema).parse(options.expectedOutputs);
  const maxTotalChars = Math.min(
    MAX_BLIND_QA_ARTIFACT_CHARS,
    Math.max(100, options.maxTotalChars ?? MAX_BLIND_QA_ARTIFACT_CHARS),
  );

  const rawFiles: Array<{
    readonly path: string;
    readonly format: string;
    readonly rawText: string;
  }> = [];

  for (const output of expectedOutputs) {
    let resolved: { readonly absolutePath: string; readonly relativePath: string };
    try {
      resolved = resolveSafeRelativePath(resolvedWorkingDir, output.path);
    } catch (error: unknown) {
      throw new BlindQaError(
        `Artifact path "${output.path}" escaped workingDir: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'INVALID_INPUT', cause: error },
      );
    }

    if (!existsSync(resolved.absolutePath)) {
      rawFiles.push({
        path: resolved.relativePath,
        format: output.format,
        rawText: '[Missing expected output file]',
      });
      continue;
    }

    const stats = statSync(resolved.absolutePath);
    if (!stats.isFile()) {
      rawFiles.push({
        path: resolved.relativePath,
        format: output.format,
        rawText: '[Expected output path is not a regular file]',
      });
      continue;
    }

    rawFiles.push({
      path: resolved.relativePath,
      format: output.format,
      rawText: readArtifactTextSafely(resolved.absolutePath),
    });
  }

  const rawDiff = options.gitDiff !== undefined ? options.gitDiff.trim() : '';
  const hasDiff = rawDiff.length > 0;
  let remainingBudget = maxTotalChars;
  let truncated = false;
  let slicedDiff: string | undefined;

  if (hasDiff) {
    const diffCap =
      rawFiles.length === 0
        ? remainingBudget
        : Math.min(rawDiff.length, Math.max(200, Math.floor(maxTotalChars * 0.4)));
    const effectiveDiffBudget = Math.min(remainingBudget, diffCap);
    const diffResult = sliceStringToCharBudget(rawDiff, effectiveDiffBudget);
    slicedDiff = diffResult.content;
    remainingBudget = Math.max(0, remainingBudget - slicedDiff.length);
    if (diffResult.truncated) {
      truncated = true;
    }
  }

  const artifacts: BlindQaArtifactSlice[] = [];
  for (let i = 0; i < rawFiles.length; i += 1) {
    const item = rawFiles[i];
    if (item === undefined) {
      continue;
    }
    const remainingFiles = rawFiles.length - i;
    const share = Math.floor(remainingBudget / remainingFiles);
    const allocation = i === rawFiles.length - 1 ? remainingBudget : Math.max(0, share);
    const sliced = sliceStringToCharBudget(item.rawText, allocation);

    if (sliced.truncated) {
      truncated = true;
    }
    remainingBudget = Math.max(0, remainingBudget - sliced.content.length);

    artifacts.push({
      path: item.path,
      format: item.format,
      content: sliced.content,
      truncated: sliced.truncated,
    });
  }

  const totalChars =
    artifacts.reduce((sum, artifact) => sum + artifact.content.length, 0) +
    (slicedDiff?.length ?? 0);

  return {
    artifacts,
    ...(slicedDiff !== undefined ? { gitDiff: slicedDiff } : {}),
    totalChars,
    truncated,
  };
}

/**
 * Pure Iron Curtain prompt builder for Gate 2 Blind QA.
 * Contains ONLY goal, acceptanceCriteria, blindQaChecklist, Gate 1 summary, and artifact/diff slices.
 */
export function buildBlindQaPrompt(input: BlindQaInputData): BuiltBlindQaPrompt {
  const validated = BlindQaInputSchema.parse(input);

  const system = [
    'You are an independent, read-only Blind QA Auditor for AgentBoss.',
    'You have NO access to any tools, logs, or worker explanations, and you must evaluate ONLY the delivered artifacts against the objective requirements.',
    'Reject immediately if there are placeholders, TODOs, stubbed/fake implementations, missing evidence, factual contradictions, or unmet acceptance criteria.',
    'Return ONLY a strict JSON object matching this exact schema:',
    '{"verdict":"PASS"|"REJECT","score":0-100,"defects":["concrete defect if any"],"summary":"concise objective verdict summary"}',
    'Rules: when verdict is "REJECT", defects MUST contain at least one actionable defect string (<= 200 chars each).',
  ].join('\n');

  const lines: string[] = [
    `# Blind QA Audit Target`,
    `- Task ID: ${validated.taskId}`,
    `- Attempt: ${validated.attempt}`,
    `- Goal: ${validated.goal}`,
    '',
    '## Acceptance Criteria',
  ];

  if (validated.acceptanceCriteria.length === 0) {
    lines.push('- (No explicit acceptance criteria provided)');
  } else {
    for (const criterion of validated.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }

  lines.push('', '## Skill Pack Blind QA Checklist');
  if (validated.blindQaChecklist.length === 0) {
    lines.push('- Verify artifact completeness, accuracy, and absence of stubs or placeholders.');
  } else {
    for (const checkItem of validated.blindQaChecklist) {
      lines.push(`- ${checkItem}`);
    }
  }

  lines.push('', '## Gate 1 Deterministic Verification Report', validated.gate1Summary);

  lines.push('', '## Delivered Artifact Slices');
  if (validated.artifacts.length === 0) {
    lines.push('(No artifact files available)');
  } else {
    for (const artifact of validated.artifacts) {
      const header = `### File: ${artifact.path}${artifact.format !== undefined ? ` (${artifact.format})` : ''}${artifact.truncated ? ' [truncated]' : ''}`;
      lines.push(header, '```', artifact.content, '```');
    }
  }

  if (validated.gitDiff !== undefined && validated.gitDiff.length > 0) {
    lines.push('', '## Git Diff Slice', '```diff', validated.gitDiff, '```');
  }

  const user = lines.join('\n');
  const messages: readonly LlmMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  return {
    messages,
    system,
    user,
  };
}

function resolveBlindQaModel(options: {
  readonly attempt: number;
  readonly highRisk?: boolean;
  readonly explicitProfile?: ModelProfile;
  readonly defaultProfile?: ModelProfile;
  readonly router?: ModelRouter;
  readonly ledger?: BudgetLedger;
}): { readonly profile: ModelProfile; readonly tier?: WorkerTier } {
  const directProfile = options.explicitProfile ?? options.defaultProfile;
  if (directProfile !== undefined) {
    const validProfile = ModelProfileSchema.parse(directProfile);
    if (options.ledger !== undefined) {
      const reserve = estimateProfileMinReserveUsd(validProfile);
      if (!options.ledger.canAfford(reserve)) {
        throw new BlindQaError(
          `Insufficient remaining run budget for Blind QA reserve ($${reserve})`,
          { code: 'BUDGET_EXCEEDED' },
        );
      }
    }
    return { profile: validProfile };
  }

  if (options.router !== undefined) {
    const decision = options.router.routeBlindQa({
      attempt: options.attempt,
      ...(options.highRisk !== undefined ? { highRisk: options.highRisk } : {}),
      ...(options.ledger !== undefined ? { budgetChecker: options.ledger } : {}),
    });
    if (!decision.allowed) {
      throw new BlindQaError(decision.reason, { code: 'BUDGET_EXCEEDED' });
    }
    return {
      profile: decision.modelProfile,
      tier: decision.tier,
    };
  }

  throw new BlindQaError(
    'Blind QA requires either a ModelRouter or an explicit ModelProfile',
    { code: 'MODEL_PROFILE_MISSING' },
  );
}

export class BlindQaVerifier {
  private readonly llmClient: LlmClient;
  private readonly router?: ModelRouter;
  private readonly defaultModelProfile?: ModelProfile;
  private readonly maxArtifactChars: number;
  private readonly timeoutMs: number;
  private readonly temperature: number;

  public constructor(options: BlindQaVerifierOptions) {
    this.llmClient = options.llmClient;
    if (options.router !== undefined) {
      this.router = options.router;
    }
    if (options.defaultModelProfile !== undefined) {
      this.defaultModelProfile = ModelProfileSchema.parse(options.defaultModelProfile);
    }
    this.maxArtifactChars = Math.min(
      MAX_BLIND_QA_ARTIFACT_CHARS,
      Math.max(100, options.maxArtifactChars ?? MAX_BLIND_QA_ARTIFACT_CHARS),
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BLIND_QA_TIMEOUT_MS;
    this.temperature = options.temperature ?? DEFAULT_BLIND_QA_TEMPERATURE;
  }

  public async verify(options: BlindQaVerifierRunOptions): Promise<BlindQaExecutionResult> {
    const startedAt = Date.now();
    const packet = TaskPacketSchema.parse(options.packet);
    const skillPack =
      options.skillPack !== undefined ? SkillPackSpecSchema.parse(options.skillPack) : undefined;
    const gate1Report = ScriptGateReportSchema.parse(options.gate1Report);

    if (options.abortSignal?.aborted === true) {
      throw new BlindQaError('Blind QA aborted before execution', { code: 'ABORTED' });
    }

    const llmClient = options.llmClient ?? this.llmClient;
    const router = options.router ?? this.router;

    const resolvedModel = resolveBlindQaModel({
      attempt: packet.attempt,
      ...(options.highRisk !== undefined ? { highRisk: options.highRisk } : {}),
      ...(options.modelProfile !== undefined ? { explicitProfile: options.modelProfile } : {}),
      ...(this.defaultModelProfile !== undefined ? { defaultProfile: this.defaultModelProfile } : {}),
      ...(router !== undefined ? { router } : {}),
      ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
    });

    const maxArtifactChars = Math.min(
      MAX_BLIND_QA_ARTIFACT_CHARS,
      Math.max(100, options.maxArtifactChars ?? this.maxArtifactChars),
    );
    const collected = collectBlindQaArtifacts({
      workingDir: options.workingDir,
      expectedOutputs: packet.expectedOutputs,
      ...(options.gitDiff !== undefined ? { gitDiff: options.gitDiff } : {}),
      maxTotalChars: maxArtifactChars,
    });

    const builtPrompt = buildBlindQaPrompt({
      taskId: packet.taskId,
      attempt: packet.attempt,
      goal: packet.goal,
      acceptanceCriteria: [...packet.acceptanceCriteria],
      blindQaChecklist: [...(skillPack?.blindQaChecklist ?? [])],
      gate1Summary: gate1Report.summary,
      artifacts: [...collected.artifacts],
      ...(collected.gitDiff !== undefined ? { gitDiff: collected.gitDiff } : {}),
    });

    let llmResponse;
    try {
      // Read-only invariant (SPEC §8.2): NEVER attach tools or toolChoice to Blind QA requests.
      llmResponse = await llmClient.chatJson({
        profile: resolvedModel.profile,
        messages: builtPrompt.messages,
        schema: BlindQaVerdictSchema,
        jsonMode: true,
        temperature: options.temperature ?? this.temperature,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
      });
    } catch (error: unknown) {
      if (error instanceof LlmClientError) {
        if (error.code === 'JSON_EXTRACTION_FAILED' || error.code === 'SCHEMA_VALIDATION_FAILED') {
          throw new BlindQaError(`Blind QA returned invalid verdict payload: ${error.message}`, {
            code: 'INVALID_VERDICT',
            cause: error,
          });
        }
        if (error.code === 'ABORTED') {
          throw new BlindQaError(`Blind QA aborted: ${error.message}`, {
            code: 'ABORTED',
            cause: error,
          });
        }
        throw new BlindQaError(`Blind QA LLM call failed: ${error.message}`, {
          code: 'LLM_ERROR',
          cause: error,
        });
      }
      throw new BlindQaError(
        `Blind QA execution failed: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'LLM_ERROR', cause: error },
      );
    }

    if (options.ledger !== undefined) {
      options.ledger.recordUsage({
        category: 'blind-qa',
        taskId: packet.taskId,
        attempt: packet.attempt,
        modelUsed: llmResponse.model,
        ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
        operation: 'gate2-blind-qa',
        inputTokens: llmResponse.usage.inputTokens,
        outputTokens: llmResponse.usage.outputTokens,
        costUsd: llmResponse.usage.costUsd,
        durationMs: llmResponse.durationMs,
        toolCalls: 0,
      });
    }

    const verdict = llmResponse.data;
    const passed = verdict.verdict === 'PASS';
    const rejectionSummary = !passed
      ? formatRejectionSummary(verdict.defects, 'Gate 2 Blind QA rejected')
      : undefined;

    return {
      passed,
      verdict,
      modelUsed: llmResponse.model,
      ...(resolvedModel.tier !== undefined ? { tier: resolvedModel.tier } : {}),
      usage: llmResponse.usage,
      durationMs: Math.max(0, Date.now() - startedAt),
      artifactCharsIncluded: collected.totalChars,
      artifactTruncated: collected.truncated,
      ...(rejectionSummary !== undefined ? { rejectionSummary } : {}),
    };
  }
}

export async function runBlindQa(options: RunBlindQaOptions): Promise<BlindQaExecutionResult> {
  const verifier = new BlindQaVerifier({
    llmClient: options.llmClient,
    ...(options.router !== undefined ? { router: options.router } : {}),
    ...(options.modelProfile !== undefined ? { defaultModelProfile: options.modelProfile } : {}),
    ...(options.maxArtifactChars !== undefined ? { maxArtifactChars: options.maxArtifactChars } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  });
  return verifier.verify(options);
}
