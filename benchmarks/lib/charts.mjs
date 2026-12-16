import { STRATEGY_META } from './metrics.mjs';

function esc(str) {
  return String(str)
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function fmtUsd(n) {
  return `$${(Number(n) || 0).toFixed(4)}`;
}

function fmtPct(n) {
  return `${(Number(n) || 0).toFixed(1)}%`;
}

// ============================================================================
// Chart 1: Hero Executive Overview SVG (1120 x 490)
// ============================================================================
export function renderOverviewSvg(report) {
  const W = 1120;
  const H = 490;
  const { byStrategy, comparisons } = report.summary;
  const ab = byStrategy['agentboss'];
  const naive = byStrategy['naive-subagent'];
  const mono = byStrategy['monolith'];

  const modeBadge =
    report.metadata.mode === 'replay'
      ? 'REPLAY MODE (CI VERIFICATION)'
      : `LIVE LLM · ${report.metadata.models.tier1} / ${report.metadata.models.tier2}`;

  const tokenStrategies = [naive, mono, ab].filter(Boolean);
  const maxTokens = Math.max(1, ...tokenStrategies.map((s) => s.totalTokens));

  const leftBars = tokenStrategies
    .map((s, idx) => {
      const y = 248 + idx * 66;
      const meta = STRATEGY_META[s.strategyId];
      const barMaxW = 365;
      const barW = Math.max(10, Math.round((s.totalTokens / maxTokens) * barMaxW));
      const suffix =
        s.strategyId === 'agentboss' && comparisons.tokenSavingsVsNaivePct > 0
          ? ` (-${comparisons.tokenSavingsVsNaivePct.toFixed(1)}% vs Naive)`
          : '';
      return [
        `<text x="48" y="${y - 8}" fill="#E6EDF3" font-size="13" font-weight="600">${esc(meta.label)}</text>`,
        `<text x="48" y="${y + 42}" fill="#8B949E" font-size="11">Control: ${fmtInt(s.totalControlTokens)} tok · Worker: ${fmtInt(s.totalWorkerTokens)} tok · QA: ${fmtInt(s.totalVerificationTokens)} tok</text>`,
        `<rect x="48" y="${y}" width="${barMaxW}" height="24" rx="6" fill="#21262D"/>`,
        `<rect x="48" y="${y}" width="${barW}" height="24" rx="6" fill="${meta.color}"/>`,
        `<text x="${56 + barW}" y="${y + 16}" fill="#F0F6FC" font-size="12" font-weight="700">${fmtInt(s.totalTokens)} tok${esc(suffix)}</text>`,
      ].join('\n');
    })
    .join('\n');

  const rightBars = tokenStrategies
    .map((s, idx) => {
      const y = 248 + idx * 66;
      const meta = STRATEGY_META[s.strategyId];
      const barMaxW = 310;
      const passW = Math.max(6, Math.round((s.firstPassAcceptanceRate / 100) * barMaxW));
      const qualW = Math.max(6, Math.round((s.avgQualityScore / 100) * barMaxW));
      return [
        `<text x="610" y="${y - 8}" fill="#E6EDF3" font-size="13" font-weight="600">${esc(meta.shortLabel)} · ${s.acceptedCount}/${s.taskCount} Tasks Accepted</text>`,
        `<rect x="610" y="${y}" width="${barMaxW}" height="12" rx="4" fill="#21262D"/>`,
        `<rect x="610" y="${y}" width="${passW}" height="12" rx="4" fill="${meta.color}"/>`,
        `<text x="${618 + barMaxW}" y="${y + 10}" fill="#E6EDF3" font-size="11" font-weight="700">Pass ${fmtPct(s.firstPassAcceptanceRate)}</text>`,
        `<rect x="610" y="${y + 17}" width="${barMaxW}" height="12" rx="4" fill="#21262D"/>`,
        `<rect x="610" y="${y + 17}" width="${qualW}" height="12" rx="4" fill="#38BDF8"/>`,
        `<text x="${618 + barMaxW}" y="${y + 27}" fill="#79C0FF" font-size="11" font-weight="600">Score ${s.avgQualityScore.toFixed(1)}/100</text>`,
        `<text x="610" y="${y + 44}" fill="#8B949E" font-size="11">Ground-truth checks: ${s.totalPassedChecks}/${s.totalChecks} · Est. Cost: ${fmtUsd(s.totalCostUsd)}</text>`,
      ].join('\n');
    })
    .join('\n');

  const ratioLabel =
    comparisons.tokenRatioNaiveOverAgentBoss > 0
      ? `${comparisons.tokenRatioNaiveOverAgentBoss.toFixed(2)}x fewer tokens · -${comparisons.costSavingsVsNaivePct.toFixed(1)}% cost vs Naive`
      : 'Measured end-to-end across 3 domains';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="AgentBoss Benchmark Overview">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0D1117"/>
      <stop offset="100%" stop-color="#161B22"/>
    </linearGradient>
    <style>
      text { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    </style>
  </defs>

  <rect x="0" y="0" width="${W}" height="${H}" rx="16" fill="url(#bgGrad)" stroke="#30363D" stroke-width="1.5"/>

  <!-- Header -->
  <text x="36" y="42" fill="#F0F6FC" font-size="22" font-weight="800">AgentBoss Golden Benchmark — Real 3-Way Comparison</text>
  <text x="36" y="64" fill="#8B949E" font-size="13">Standardized Cross-Domain Suite: Code Repair · Multi-Source Data Cleaning · Structured Architecture Proposal</text>
  <rect x="716" y="24" width="368" height="28" rx="14" fill="#1F2937" stroke="#30363D"/>
  <text x="900" y="42" fill="#79C0FF" font-size="11.5" font-weight="700" text-anchor="middle">${esc(modeBadge)}</text>

  <!-- KPI Cards -->
  <rect x="36" y="84" width="336" height="84" rx="12" fill="#161B22" stroke="#238636" stroke-width="1.5"/>
  <text x="54" y="108" fill="#8B949E" font-size="12" font-weight="600">TOKEN SAVINGS VS NAIVE SUB-AGENT</text>
  <text x="54" y="142" fill="#10B981" font-size="30" font-weight="800">-${fmtPct(comparisons.tokenSavingsVsNaivePct)}</text>
  <text x="54" y="160" fill="#A7F3D0" font-size="11.5">${esc(ratioLabel)}</text>

  <rect x="392" y="84" width="336" height="84" rx="12" fill="#161B22" stroke="#1F6FEB" stroke-width="1.5"/>
  <text x="410" y="108" fill="#8B949E" font-size="12" font-weight="600">FIRST-PASS ACCEPTANCE &amp; QUALITY</text>
  <text x="410" y="142" fill="#38BDF8" font-size="30" font-weight="800">${fmtPct(ab?.firstPassAcceptanceRate ?? 0)}</text>
  <text x="550" y="140" fill="#79C0FF" font-size="15" font-weight="700">(${(ab?.avgQualityScore ?? 0).toFixed(1)}/100)</text>
  <text x="410" y="160" fill="#C9D1D9" font-size="11.5">vs Naive ${fmtPct(naive?.firstPassAcceptanceRate ?? 0)} · vs Single LLM ${fmtPct(mono?.firstPassAcceptanceRate ?? 0)}</text>

  <rect x="748" y="84" width="336" height="84" rx="12" fill="#161B22" stroke="#8957E5" stroke-width="1.5"/>
  <text x="766" y="108" fill="#8B949E" font-size="12" font-weight="600">ORCHESTRATION CONTROL OVERHEAD</text>
  <text x="766" y="142" fill="#A78BFA" font-size="30" font-weight="800">${fmtInt(ab?.totalControlTokens ?? 0)} Tokens</text>
  <text x="766" y="160" fill="#D2A8FF" font-size="11.5">Tier-0 FSM vs ${fmtInt(naive?.totalControlTokens ?? 0)} supervisor tokens (Naive)</text>

  <!-- Left Panel: Total Tokens -->
  <rect x="36" y="188" width="540" height="270" rx="12" fill="#0F141B" stroke="#21262D"/>
  <text x="48" y="214" fill="#F0F6FC" font-size="15" font-weight="700">Total Tokens Consumed Across 3 Tasks (Lower is Better)</text>
  ${leftBars}

  <!-- Right Panel: Quality & Acceptance -->
  <rect x="594" y="188" width="490" height="270" rx="12" fill="#0F141B" stroke="#21262D"/>
  <text x="610" y="214" fill="#F0F6FC" font-size="15" font-weight="700">Acceptance Pass Rate &amp; Quality Score (Higher is Better)</text>
  ${rightBars}

  <text x="36" y="476" fill="#6E7681" font-size="11">Generated by benchmarks/run-benchmark.mjs · Accounting: ${esc(report.metadata.accountingMode)} · Timestamp: ${esc(report.metadata.timestamp)}</text>
</svg>
`;
}

// ============================================================================
// Chart 2: Per-Domain Token Breakdown Grouped Bar Chart SVG (1120 x 440)
// ============================================================================
export function renderTokenBreakdownSvg(report) {
  const W = 1120;
  const H = 440;
  const tasks = report.tasks;
  const maxTokens = Math.max(1, ...report.runs.map((r) => r.telemetry.totalTokens));
  const chartLeft = 84;
  const chartTop = 104;
  const chartW = 990;
  const chartH = 250;
  const chartBottom = chartTop + chartH;

  // 4 horizontal gridlines
  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((frac) => {
      const y = Math.round(chartBottom - frac * chartH);
      const val = Math.round(maxTokens * frac);
      return [
        `<line x1="${chartLeft}" y1="${y}" x2="${chartLeft + chartW}" y2="${y}" stroke="#21262D" stroke-dasharray="4 4"/>`,
        `<text x="${chartLeft - 10}" y="${y + 4}" fill="#8B949E" font-size="11" text-anchor="end">${fmtInt(val)}</text>`,
      ].join('\n');
    })
    .join('\n');

  const groupWidth = chartW / Math.max(1, tasks.length);
  const barWidth = 68;
  const barGap = 18;
  const order = ['naive-subagent', 'monolith', 'agentboss'];

  const groups = tasks
    .map((task, tIdx) => {
      const groupCenter = chartLeft + groupWidth * tIdx + groupWidth / 2;
      const totalGroupBarsW = order.length * barWidth + (order.length - 1) * barGap;
      const startX = groupCenter - totalGroupBarsW / 2;

      const bars = order
        .map((sid, bIdx) => {
          const run = report.runs.find((r) => r.taskId === task.id && r.strategyId === sid);
          const tokens = run?.telemetry.totalTokens ?? 0;
          const h = Math.max(6, Math.round((tokens / maxTokens) * chartH));
          const x = Math.round(startX + bIdx * (barWidth + barGap));
          const y = chartBottom - h;
          const meta = STRATEGY_META[sid];
          return [
            `<rect x="${x}" y="${y}" width="${barWidth}" height="${h}" rx="6" fill="${meta.color}"/>`,
            `<text x="${x + barWidth / 2}" y="${y - 7}" fill="#F0F6FC" font-size="11.5" font-weight="700" text-anchor="middle">${fmtInt(tokens)}</text>`,
          ].join('\n');
        })
        .join('\n');

      const naiveRun = report.runs.find((r) => r.taskId === task.id && r.strategyId === 'naive-subagent');
      const abRun = report.runs.find((r) => r.taskId === task.id && r.strategyId === 'agentboss');
      const saved =
        naiveRun && abRun && naiveRun.telemetry.totalTokens > 0
          ? (((naiveRun.telemetry.totalTokens - abRun.telemetry.totalTokens) / naiveRun.telemetry.totalTokens) * 100).toFixed(1)
          : '0.0';

      return [
        bars,
        `<text x="${groupCenter}" y="${chartBottom + 24}" fill="#F0F6FC" font-size="14" font-weight="700" text-anchor="middle">${esc(task.name)}</text>`,
        `<text x="${groupCenter}" y="${chartBottom + 44}" fill="#10B981" font-size="12" font-weight="600" text-anchor="middle">AgentBoss saves ${saved}% vs Naive</text>`,
      ].join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Per-Task Token Consumption Breakdown">
  <defs>
    <style>
      text { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    </style>
  </defs>
  <rect x="0" y="0" width="${W}" height="${H}" rx="16" fill="#0D1117" stroke="#30363D" stroke-width="1.5"/>

  <text x="36" y="40" fill="#F0F6FC" font-size="20" font-weight="800">Token Consumption by Task Domain (Lower is Better)</text>
  <text x="36" y="62" fill="#8B949E" font-size="12.5">Naive Sub-Agents snowball full workspace + history across every wave; AgentBoss sends &lt;500-token sliced TaskPackets with 0-Token FSM control.</text>

  <!-- Legend -->
  <rect x="36" y="74" width="14" height="14" rx="3" fill="#EF4444"/>
  <text x="56" y="85" fill="#E6EDF3" font-size="12" font-weight="600">Naive Full-Context Sub-Agent</text>
  <rect x="260" y="74" width="14" height="14" rx="3" fill="#F59E0B"/>
  <text x="280" y="85" fill="#E6EDF3" font-size="12" font-weight="600">Single Monolithic LLM</text>
  <rect x="444" y="74" width="14" height="14" rx="3" fill="#10B981"/>
  <text x="464" y="85" fill="#E6EDF3" font-size="12" font-weight="600">AgentBoss (0-Token FSM + Slicer)</text>

  ${gridLines}
  <line x1="${chartLeft}" y1="${chartBottom}" x2="${chartLeft + chartW}" y2="${chartBottom}" stroke="#30363D" stroke-width="1.5"/>
  ${groups}
</svg>
`;
}

// ============================================================================
// Chart 3: Per-Task Quality Matrix & Blended Cost Comparison SVG (1120 x 430)
// ============================================================================
export function renderQualityAndCostSvg(report) {
  const W = 1120;
  const H = 430;
  const { byStrategy, comparisons } = report.summary;
  const order = ['naive-subagent', 'monolith', 'agentboss'];

  // Left panel: Task x Strategy Quality Score Matrix
  const rows = report.tasks
    .map((task, idx) => {
      const y = 148 + idx * 78;
      const cells = order
        .map((sid, cIdx) => {
          const x = 216 + cIdx * 134;
          const run = report.runs.find((r) => r.taskId === task.id && r.strategyId === sid);
          const score = run?.evaluation.qualityScore ?? 0;
          const ok = run?.evaluation.accepted === true;
          const badgeFill = ok ? '#064E3B' : '#450A0A';
          const badgeStroke = ok ? '#10B981' : '#EF4444';
          const badgeText = ok ? '#6EE7B7' : '#FCA5A5';
          const checkStr = run ? `${run.evaluation.passedChecks}/${run.evaluation.totalChecks}` : '0/0';
          return [
            `<rect x="${x}" y="${y}" width="120" height="58" rx="8" fill="${badgeFill}" stroke="${badgeStroke}" stroke-width="1.2"/>`,
            `<text x="${x + 60}" y="${y + 23}" fill="#F0F6FC" font-size="16" font-weight="800" text-anchor="middle">${score}/100</text>`,
            `<text x="${x + 60}" y="${y + 42}" fill="${badgeText}" font-size="11" font-weight="700" text-anchor="middle">${ok ? 'PASS' : 'FAIL'} (${checkStr})</text>`,
          ].join('\n');
        })
        .join('\n');

      return [
        `<text x="52" y="${y + 24}" fill="#F0F6FC" font-size="13.5" font-weight="700">${esc(task.name)}</text>`,
        `<text x="52" y="${y + 44}" fill="#8B949E" font-size="11.5">${esc(task.nameZh)}</text>`,
        cells,
      ].join('\n');
    })
    .join('\n');

  // Right panel: Total Blended USD Cost comparison
  const costStats = order.map((sid) => byStrategy[sid]).filter(Boolean);
  const maxUsd = Math.max(0.0001, ...costStats.map((s) => s.totalCostUsd));
  const costBars = costStats
    .map((s, idx) => {
      const y = 160 + idx * 78;
      const meta = STRATEGY_META[s.strategyId];
      const barMaxW = 300;
      const w = Math.max(8, Math.round((s.totalCostUsd / maxUsd) * barMaxW));
      const tag =
        s.strategyId === 'agentboss' && comparisons.costSavingsVsNaivePct > 0
          ? ` (-${comparisons.costSavingsVsNaivePct.toFixed(1)}% cost)`
          : '';
      return [
        `<text x="656" y="${y - 8}" fill="#E6EDF3" font-size="13" font-weight="600">${esc(meta.label)}</text>`,
        `<rect x="656" y="${y}" width="${barMaxW}" height="24" rx="6" fill="#21262D"/>`,
        `<rect x="656" y="${y}" width="${w}" height="24" rx="6" fill="${meta.color}"/>`,
        `<text x="${664 + w}" y="${y + 16}" fill="#F0F6FC" font-size="12" font-weight="700">${fmtUsd(s.totalCostUsd)}${esc(tag)}</text>`,
        `<text x="656" y="${y + 42}" fill="#8B949E" font-size="11">Input: ${fmtInt(s.totalInputTokens)} tok · Output: ${fmtInt(s.totalOutputTokens)} tok</text>`,
      ].join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Quality Acceptance Matrix and Blended Cost Comparison">
  <defs>
    <style>
      text { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    </style>
  </defs>
  <rect x="0" y="0" width="${W}" height="${H}" rx="16" fill="#0D1117" stroke="#30363D" stroke-width="1.5"/>

  <text x="36" y="40" fill="#F0F6FC" font-size="20" font-weight="800">Ground-Truth Acceptance Matrix &amp; Cost Efficiency</text>
  <text x="36" y="62" fill="#8B949E" font-size="12.5">All deliverables are graded identically by hidden deterministic evaluators (44 total assertions across 3 domains).</text>

  <!-- Left panel -->
  <rect x="36" y="84" width="588" height="316" rx="12" fill="#0F141B" stroke="#21262D"/>
  <text x="52" y="112" fill="#F0F6FC" font-size="14.5" font-weight="700">Task Domain</text>
  <text x="276" y="112" fill="#FCA5A5" font-size="12" font-weight="700" text-anchor="middle">Naive Sub-Agent</text>
  <text x="410" y="112" fill="#FCD34D" font-size="12" font-weight="700" text-anchor="middle">Single LLM</text>
  <text x="544" y="112" fill="#6EE7B7" font-size="12" font-weight="700" text-anchor="middle">AgentBoss</text>
  <line x1="52" y1="126" x2="606" y2="126" stroke="#21262D"/>
  ${rows}

  <!-- Right panel -->
  <rect x="640" y="84" width="444" height="316" rx="12" fill="#0F141B" stroke="#21262D"/>
  <text x="656" y="114" fill="#F0F6FC" font-size="14.5" font-weight="700">Blended API Cost (3-Task Suite, USD)</text>
  <text x="656" y="134" fill="#8B949E" font-size="11.5">Tier-1 default + selective Tier-2 escalation cuts USD spend dramatically.</text>
  ${costBars}
</svg>
`;
}

// ============================================================================
// Markdown Report Renderer
// ============================================================================
export function renderBenchmarkMarkdown(report) {
  const { byStrategy, comparisons } = report.summary;
  const order = ['monolith', 'naive-subagent', 'agentboss'];

  const summaryRows = order
    .map((sid) => {
      const s = byStrategy[sid];
      if (!s) return '';
      const bold = sid === 'agentboss' ? '**' : '';
      return `| ${bold}${s.label} (${s.labelZh})${bold} | ${bold}${s.acceptedCount}/${s.taskCount} (${s.firstPassAcceptanceRate.toFixed(1)}%)${bold} | ${bold}${s.avgQualityScore.toFixed(1)}/100${bold} | ${bold}${fmtInt(s.totalTokens)}${bold} | ${bold}${fmtInt(s.totalControlTokens)}${bold} | ${bold}${fmtUsd(s.totalCostUsd)}${bold} |`;
    })
    .filter(Boolean)
    .join('\n');

  const taskRows = report.tasks
    .map((task) => {
      const m = report.runs.find((r) => r.taskId === task.id && r.strategyId === 'monolith');
      const n = report.runs.find((r) => r.taskId === task.id && r.strategyId === 'naive-subagent');
      const a = report.runs.find((r) => r.taskId === task.id && r.strategyId === 'agentboss');
      const cell = (r) =>
        r
          ? `${r.evaluation.accepted ? 'PASS' : 'FAIL'} (${r.evaluation.qualityScore}/100) · ${fmtInt(r.telemetry.totalTokens)} tok`
          : '—';
      const savedVsNaive =
        n && a && n.telemetry.totalTokens > 0
          ? `-${(((n.telemetry.totalTokens - a.telemetry.totalTokens) / n.telemetry.totalTokens) * 100).toFixed(1)}%`
          : '—';
      return `| **${task.name}** (${task.nameZh}) | ${cell(m)} | ${cell(n)} | **${cell(a)}** | **${savedVsNaive}** |`;
    })
    .join('\n');

  const failureDetails = report.runs
    .filter((r) => r.evaluation.failedChecks.length > 0)
    .map((r) => {
      const list = r.evaluation.failedChecks
        .map((c) => `  - ${c.name}: \`${(c.detail ?? 'failed').slice(0, 140)}\``)
        .join('\n');
      return `- **${STRATEGY_META[r.strategyId].label} / ${r.taskId}** (${r.evaluation.passedChecks}/${r.evaluation.totalChecks} checks):\n${list}`;
    })
    .join('\n');

  return [
    '# AgentBoss Golden Benchmark Report',
    '',
    `- **Execution Mode**: \`${report.metadata.mode}\` (Token Accounting: \`${report.metadata.accountingMode}\`)`,
    `- **Models**: Tier-1 = \`${report.metadata.models.tier1}\`, Tier-2 = \`${report.metadata.models.tier2}\``,
    `- **Timestamp**: \`${report.metadata.timestamp}\``,
    `- **Reproduce Command**: \`${report.metadata.reproduceCommand}\``,
    '',
    '## Executive Comparison',
    '',
    '![AgentBoss Benchmark Overview](./benchmark-overview.svg)',
    '',
    '| Architecture | First-Pass Acceptance | Avg Quality Score | Total Tokens (3 Tasks) | Orchestrator Control Tokens | Est. Cost (USD) |',
    '| :--- | :---: | :---: | ---: | ---: | ---: |',
    summaryRows,
    '',
    `> **Measured Highlights**: AgentBoss cuts total tokens by **${comparisons.tokenSavingsVsNaivePct.toFixed(1)}%** (**${comparisons.tokenRatioNaiveOverAgentBoss.toFixed(2)}x fewer tokens**) vs Naive Full-Context Sub-Agents and **${comparisons.tokenSavingsVsMonolithPct.toFixed(1)}%** vs Single Monolithic LLMs, with **${fmtInt(byStrategy['agentboss']?.totalControlTokens ?? 0)} orchestrator LLM tokens** and **-${comparisons.costSavingsVsNaivePct.toFixed(1)}%** USD cost savings vs Naive Sub-Agents.`,
    '',
    '## Per-Domain Breakdown',
    '',
    '![Token Breakdown](./token-breakdown.svg)',
    '',
    '![Quality and Cost](./quality-and-cost.svg)',
    '',
    '| Benchmark Domain | Single Monolithic LLM | Naive Full-Context Sub-Agent | AgentBoss (0-Token FSM) | Token Savings vs Naive |',
    '| :--- | :--- | :--- | :--- | :---: |',
    taskRows,
    '',
    '## Failed Ground-Truth Assertions Audit',
    '',
    failureDetails || '_No failed assertions recorded._',
    '',
  ].join('\n');
}
