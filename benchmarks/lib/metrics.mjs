import { calculateTokenCostUsd, estimateTextTokens } from '../../dist/index.js';

export const STRATEGY_META = {
  monolith: {
    id: 'monolith',
    label: 'Single Monolithic LLM',
    labelZh: '单一大模型一锅炖',
    shortLabel: 'Single LLM',
    color: '#F59E0B',
  },
  'naive-subagent': {
    id: 'naive-subagent',
    label: 'Naive Full-Context Sub-Agent',
    labelZh: '普通全量上下文子代理',
    shortLabel: 'Naive Sub-Agent',
    color: '#EF4444',
  },
  agentboss: {
    id: 'agentboss',
    label: 'AgentBoss (0-Token FSM)',
    labelZh: 'AgentBoss (本项目)',
    shortLabel: 'AgentBoss',
    color: '#10B981',
  },
};

export const STRATEGY_IDS = ['monolith', 'naive-subagent', 'agentboss'];

function serializeMessagesForCounting(messages) {
  return messages
    .map((m) => {
      const parts = [m.role, m.content ?? ''];
      if (m.name) parts.push(m.name);
      if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
        parts.push(JSON.stringify(m.toolCalls));
      }
      return parts.join('\n');
    })
    .join('\n---\n');
}

/**
 * Transparent telemetry wrapper over any LlmClient.
 *
 * - In `provider` accounting mode (direct OpenAI/DeepSeek/Anthropic/Gemini API or replay),
 *   records exact provider-reported `usage.inputTokens` and `usage.outputTokens`.
 * - In `protocol-payload` accounting mode (local CLI bridges like `agy` that inject a
 *   fixed ~12.5k-token IDE harness prompt per invocation), records exact prompt+completion
 *   tokens exchanged by each orchestration architecture while preserving raw CLI wrapper
 *   token totals separately for full auditability.
 */
export class MeasuredLlmClient {
  constructor({ inner, accountingMode = 'provider' }) {
    this.inner = inner;
    this.accountingMode = accountingMode;
    this.calls = [];
    this.activeCategory = 'worker';
  }

  withCategory(category, fn) {
    const prev = this.activeCategory;
    this.activeCategory = category;
    const done = () => {
      this.activeCategory = prev;
    };
    try {
      const result = fn();
      if (result && typeof result.then === 'function') {
        return result.finally(done);
      }
      done();
      return result;
    } catch (err) {
      done();
      throw err;
    }
  }

  reset() {
    this.calls = [];
  }

  async chat(request) {
    const category = this.activeCategory;
    const response = await this.inner.chat(request);

    const payloadInputTokens = Math.max(
      1,
      estimateTextTokens(serializeMessagesForCounting(request.messages)),
    );
    const payloadOutputTokens = Math.max(1, estimateTextTokens(response.content ?? ''));
    const rawProviderInputTokens = response.usage.inputTokens;
    const rawProviderOutputTokens = response.usage.outputTokens;

    const usePayload = this.accountingMode === 'protocol-payload';
    const inputTokens = usePayload ? payloadInputTokens : rawProviderInputTokens;
    const outputTokens = usePayload ? payloadOutputTokens : rawProviderOutputTokens;
    const totalTokens = inputTokens + outputTokens;
    const costUsd = calculateTokenCostUsd(
      inputTokens,
      outputTokens,
      request.profile.inputPricePer1MTokens,
      request.profile.outputPricePer1MTokens,
    );

    this.calls.push({
      category,
      model: response.model,
      inputTokens,
      outputTokens,
      totalTokens,
      costUsd,
      rawProviderTokens: rawProviderInputTokens + rawProviderOutputTokens,
      durationMs: response.durationMs,
    });

    return {
      ...response,
      usage: {
        ...response.usage,
        inputTokens,
        outputTokens,
        totalTokens,
        costUsd,
      },
    };
  }

  async chatJson(request) {
    const response = await this.chat(request);
    // Delegate strict JSON extraction to inner client's contract via dynamic import-free helper:
    // Re-use inner.chatJson only if we avoid double-counting; instead parse via protocol helper.
    const { parseJsonFromLlmText } = await import('../../dist/index.js');
    const parsed = parseJsonFromLlmText(response.content, request.schema);
    return {
      ...response,
      data: parsed.data,
      rawJson: parsed.rawJson,
    };
  }

  getSummary() {
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let rawProviderTokens = 0;
    let controlTokens = 0;
    let workerTokens = 0;
    let verificationTokens = 0;

    for (const c of this.calls) {
      inputTokens += c.inputTokens;
      outputTokens += c.outputTokens;
      totalTokens += c.totalTokens;
      costUsd += c.costUsd;
      rawProviderTokens += c.rawProviderTokens;
      if (c.category === 'control') {
        controlTokens += c.totalTokens;
      } else if (c.category === 'verification') {
        verificationTokens += c.totalTokens;
      } else {
        workerTokens += c.totalTokens;
      }
    }

    return {
      llmCalls: this.calls.length,
      inputTokens,
      outputTokens,
      totalTokens,
      costUsd: Number(costUsd.toFixed(6)),
      rawProviderTokens,
      controlTokens,
      workerTokens,
      verificationTokens,
    };
  }
}

export function computeSavingsPct(baselineValue, candidateValue) {
  if (!Number.isFinite(baselineValue) || baselineValue <= 0) {
    return 0;
  }
  return Number((((baselineValue - candidateValue) / baselineValue) * 100).toFixed(1));
}

export function aggregateBenchmarkResults(runs) {
  const byStrategy = {};

  for (const strategyId of STRATEGY_IDS) {
    const items = runs.filter((r) => r.strategyId === strategyId);
    const taskCount = items.length;
    const acceptedCount = items.filter((r) => r.evaluation.accepted).length;
    const totalTokens = items.reduce((s, r) => s + r.telemetry.totalTokens, 0);
    const totalInputTokens = items.reduce((s, r) => s + r.telemetry.inputTokens, 0);
    const totalOutputTokens = items.reduce((s, r) => s + r.telemetry.outputTokens, 0);
    const totalControlTokens = items.reduce((s, r) => s + r.telemetry.controlTokens, 0);
    const totalWorkerTokens = items.reduce((s, r) => s + r.telemetry.workerTokens, 0);
    const totalVerificationTokens = items.reduce((s, r) => s + r.telemetry.verificationTokens, 0);
    const totalCostUsd = Number(items.reduce((s, r) => s + r.telemetry.costUsd, 0).toFixed(6));
    const totalDurationMs = items.reduce((s, r) => s + r.durationMs, 0);
    const totalPassedChecks = items.reduce((s, r) => s + r.evaluation.passedChecks, 0);
    const totalChecks = items.reduce((s, r) => s + r.evaluation.totalChecks, 0);
    const avgQualityScore =
      taskCount > 0
        ? Number((items.reduce((s, r) => s + r.evaluation.qualityScore, 0) / taskCount).toFixed(1))
        : 0;
    const firstPassAcceptanceRate =
      taskCount > 0 ? Number(((acceptedCount / taskCount) * 100).toFixed(1)) : 0;

    byStrategy[strategyId] = {
      strategyId,
      label: STRATEGY_META[strategyId].label,
      labelZh: STRATEGY_META[strategyId].labelZh,
      taskCount,
      acceptedCount,
      firstPassAcceptanceRate,
      avgQualityScore,
      totalPassedChecks,
      totalChecks,
      totalTokens,
      avgTokensPerTask: taskCount > 0 ? Math.round(totalTokens / taskCount) : 0,
      totalInputTokens,
      totalOutputTokens,
      totalControlTokens,
      totalWorkerTokens,
      totalVerificationTokens,
      totalCostUsd,
      totalDurationMs,
    };
  }

  const ab = byStrategy['agentboss'];
  const naive = byStrategy['naive-subagent'];
  const mono = byStrategy['monolith'];

  const comparisons = {
    tokenSavingsVsNaivePct: computeSavingsPct(naive?.totalTokens ?? 0, ab?.totalTokens ?? 0),
    tokenSavingsVsMonolithPct: computeSavingsPct(mono?.totalTokens ?? 0, ab?.totalTokens ?? 0),
    costSavingsVsNaivePct: computeSavingsPct(naive?.totalCostUsd ?? 0, ab?.totalCostUsd ?? 0),
    costSavingsVsMonolithPct: computeSavingsPct(mono?.totalCostUsd ?? 0, ab?.totalCostUsd ?? 0),
    tokenRatioNaiveOverAgentBoss:
      ab && ab.totalTokens > 0 && naive
        ? Number((naive.totalTokens / ab.totalTokens).toFixed(2))
        : 0,
    tokenRatioMonolithOverAgentBoss:
      ab && ab.totalTokens > 0 && mono
        ? Number((mono.totalTokens / ab.totalTokens).toFixed(2))
        : 0,
  };

  return { byStrategy, comparisons };
}
