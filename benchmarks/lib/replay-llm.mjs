import { calculateTokenCostUsd, estimateTextTokens } from '../../dist/index.js';

/**
 * Deterministic zero-API-key Replay LLM client for CI and unit testing (`--mode replay`).
 * Produces realistic valid/defective file outputs to exercise the entire benchmark harness,
 * ground-truth evaluators, Gate 1/Gate 2 catch-and-retry loops, and chart generator
 * without requiring network access or paid API keys.
 */
const PERFECT_CODE_FILES = {
  'src/currency.mjs': [
    'const SYMBOLS = { USD: "$", EUR: "€", GBP: "£" };',
    'export function parseToCents(raw) {',
    '  if (typeof raw === "number") {',
    '    if (!Number.isFinite(raw)) throw new Error("Non-finite amount");',
    '    return parseToCents(String(raw));',
    '  }',
    '  if (typeof raw !== "string") throw new Error("Invalid amount");',
    '  let s = raw.trim();',
    '  if (!s) throw new Error("Empty amount");',
    '  let sign = 1;',
    '  if (s.startsWith("-")) { sign = -1; s = s.slice(1).trim(); }',
    '  else if (s.startsWith("+")) { s = s.slice(1).trim(); }',
    '  s = s.replace(/^[$€£¥]/u, "").trim();',
    '  if (s.startsWith("-")) { sign *= -1; s = s.slice(1).trim(); }',
    '  s = s.replace(/,/gu, "");',
    '  if (!/^\\d+(?:\\.\\d{1,2})?$/u.test(s)) throw new Error(`Invalid decimal: ${raw}`);',
    '  const [whole, frac = ""] = s.split(".");',
    '  const cents = sign * (Number(whole) * 100 + Number(frac.padEnd(2, "0")));',
    '  if (!Number.isSafeInteger(cents)) throw new Error("Unsafe integer cents");',
    '  return cents === 0 ? 0 : cents;',
    '}',
    'export function formatCents(cents, currency = "USD") {',
    '  if (!Number.isSafeInteger(cents)) throw new Error("Non-integer cents");',
    '  const code = String(currency).toUpperCase();',
    '  const sym = SYMBOLS[code] ?? "$";',
    '  const neg = cents < 0;',
    '  const abs = Math.abs(cents);',
    '  const whole = Math.floor(abs / 100).toLocaleString("en-US");',
    '  const frac = String(abs % 100).padStart(2, "0");',
    '  return `${neg ? "-" : ""}${sym}${whole}.${frac}`;',
    '}',
    '',
  ].join('\n'),
  'src/discount.mjs': [
    'export function applyStackedDiscounts(subtotalCents, { percentOff = 0, fixedCouponCents = 0 } = {}) {',
    '  if (!Number.isSafeInteger(subtotalCents) || subtotalCents < 0) throw new Error("Invalid subtotalCents");',
    '  if (typeof percentOff !== "number" || !Number.isFinite(percentOff) || percentOff < 0 || percentOff > 100) throw new Error("Invalid percentOff");',
    '  if (!Number.isSafeInteger(fixedCouponCents) || fixedCouponCents < 0) throw new Error("Invalid fixedCouponCents");',
    '  const percentDiscountCents = Math.round((subtotalCents * percentOff) / 100);',
    '  const afterPercent = subtotalCents - percentDiscountCents;',
    '  const couponDiscountCents = Math.min(fixedCouponCents, afterPercent);',
    '  const finalCents = Math.max(0, afterPercent - couponDiscountCents);',
    '  return { subtotalCents, percentDiscountCents, couponDiscountCents, finalCents };',
    '}',
    '',
  ].join('\n'),
  'src/proration.mjs': [
    'export function prorateByWeights(totalCents, weights) {',
    '  if (!Number.isSafeInteger(totalCents)) throw new Error("Invalid totalCents");',
    '  if (!Array.isArray(weights) || weights.length === 0) throw new Error("Empty weights");',
    '  let weightSum = 0;',
    '  for (const w of weights) {',
    '    if (typeof w !== "number" || !Number.isFinite(w) || w < 0) throw new Error("Invalid weight");',
    '    weightSum += w;',
    '  }',
    '  if (weightSum <= 0) throw new Error("Zero total weight");',
    '  const sign = totalCents < 0 ? -1 : 1;',
    '  const absTotal = Math.abs(totalCents);',
    '  const exact = weights.map((w, idx) => {',
    '    const raw = (absTotal * w) / weightSum;',
    '    const base = Math.floor(raw);',
    '    return { idx, base, rem: raw - base };',
    '  });',
    '  let remainder = absTotal - exact.reduce((s, e) => s + e.base, 0);',
    '  const sorted = [...exact].sort((a, b) => b.rem - a.rem || a.idx - b.idx);',
    '  for (let i = 0; i < remainder; i += 1) { sorted[i].base += 1; }',
    '  return exact.map((e) => (e.base === 0 ? 0 : sign * e.base));',
    '}',
    '',
  ].join('\n'),
  'src/invoice.mjs': [
    'import { formatCents, parseToCents } from "./currency.mjs";',
    'import { applyStackedDiscounts } from "./discount.mjs";',
    'import { prorateByWeights } from "./proration.mjs";',
    'export class CurrencyMismatchError extends Error {',
    '  constructor(message) { super(message); this.name = "CurrencyMismatchError"; }',
    '}',
    'export function buildInvoiceSummary({ currency = "USD", lineItems = [], discount = {}, splitWeights }) {',
    '  if (!Array.isArray(lineItems)) throw new Error("lineItems must be an array");',
    '  const upperCurrency = String(currency).toUpperCase();',
    '  let grossChargesCents = 0;',
    '  let refundsCents = 0;',
    '  for (const item of lineItems) {',
    '    if (String(item.currency).toUpperCase() !== upperCurrency) {',
    '      throw new CurrencyMismatchError(`Expected ${upperCurrency}, received ${item.currency}`);',
    '    }',
    '    const parsed = parseToCents(item.amount);',
    '    if (item.type === "REFUND") { refundsCents -= Math.abs(parsed); }',
    '    else { grossChargesCents += parsed; }',
    '  }',
    '  const discountResult = applyStackedDiscounts(grossChargesCents, discount);',
    '  const netCents = discountResult.finalCents + refundsCents;',
    '  const formattedNet = formatCents(netCents, upperCurrency);',
    '  const allocations = splitWeights ? prorateByWeights(netCents, splitWeights) : null;',
    '  return { currency: upperCurrency, grossChargesCents, discountResult, refundsCents, netCents, formattedNet, allocations };',
    '}',
    '',
  ].join('\n'),
};

const PERFECT_DATA_FILES = {
  'out/cleaned_orders.csv': [
    'record_id,date,region,record_type,amount_usd',
    'ORD-2001,2026-07-03,NA,ORDER,1200.00',
    'ORD-2002,2026-07-05,EMEA,ORDER,880.00',
    'ORD-2003,2026-07-08,APAC,ORDER,540.00',
    'ORD-2004,2026-07-10,NA,ORDER,500.00',
    'ORD-2006,2026-07-15,APAC,ORDER,660.00',
    'ORD-2007,2026-07-18,EMEA,ORDER,400.00',
    'ORD-2009,2026-07-22,NA,ORDER,950.50',
    'ORD-2012,2026-08-02,EMEA,ORDER,1100.00',
    'ORD-2014,2026-08-06,APAC,ORDER,250.00',
    'ORD-2015,2026-08-10,NA,ORDER,725.25',
    '',
  ].join('\n'),
  'out/unified_ledger.csv': [
    'record_id,date,region,record_type,amount_usd',
    'ORD-2001,2026-07-03,NA,ORDER,1200.00',
    'ORD-2002,2026-07-05,EMEA,ORDER,880.00',
    'ORD-2003,2026-07-08,APAC,ORDER,540.00',
    'ORD-2004,2026-07-10,NA,ORDER,500.00',
    'ORD-2006,2026-07-15,APAC,ORDER,660.00',
    'ORD-2007,2026-07-18,EMEA,ORDER,400.00',
    'ORD-2009,2026-07-22,NA,ORDER,950.50',
    'ORD-2012,2026-08-02,EMEA,ORDER,1100.00',
    'ORD-2014,2026-08-06,APAC,ORDER,250.00',
    'ORD-2015,2026-08-10,NA,ORDER,725.25',
    'REF-901,2026-07-14,NA,REFUND,-150.00',
    'REF-902,2026-07-21,EMEA,REFUND,-220.00',
    'REF-903,2026-08-01,APAC,REFUND,-100.00',
    'REF-905,2026-08-09,NA,REFUND,-75.25',
    '',
  ].join('\n'),
  'out/reconciliation.json': `${JSON.stringify(
    {
      rawTotalRows: 25,
      cleanTotalRows: 14,
      duplicateDropped: 4,
      cancelledDropped: 3,
      invalidDropped: 4,
      grossOrdersUsd: 7205.75,
      refundTotalUsd: -545.25,
      netTotalUsd: 6660.5,
      regionNetTotals: { NA: 3150.5, EMEA: 2160.0, APAC: 1350.0 },
    },
    null,
    2,
  )}\n`,
  'out/audit_summary.md': [
    '# Q3 Multi-Source Revenue & Refund Audit Summary',
    '',
    '- **Raw Records Ingested**: 25 total rows (18 Stripe orders + 7 ERP refunds).',
    '- **Rows Retained**: 14 clean rows (10 ORDER + 4 REFUND); dropped 4 duplicates, 3 cancelled/void, and 4 invalid records.',
    '- **Gross Orders (USD)**: $7,205.75',
    '- **Approved Refunds (USD)**: -$545.25',
    '- **Reconciled Net Total (USD)**: **$6,660.50**',
    '- **Regional Net Breakdown**: NA $3,150.50 | EMEA $2,160.00 | APAC $1,350.00.',
    '',
  ].join('\n'),
};

const PERFECT_PROPOSAL_FILES = {
  'out/evidence_matrix.json': `${JSON.stringify(
    {
      contradictions: [
        {
          id: 'C1',
          topic: 'Monthly Spend vs Headline Price',
          vendorClaim: '$29/developer/month flat pricing',
          groundTruth: '$184/developer/month actual Q1 spend (6.3x headline) due to overages after 500 fast requests',
          sources: ['source_vendor_pitch.md', 'source_finops_ledger.csv'],
          deltaImpact: '$264,960/yr actual vs $41,760/yr headline for 120 engineers (+$223,200/yr)',
        },
        {
          id: 'C2',
          topic: 'Autonomous Completion Quality',
          vendorClaim: '92% self-reported task success rate',
          groundTruth: '34% broken PR rework rate in Q1; reduced to 4.5% in Q2 pilot with Gate 1 + Blind QA',
          sources: ['source_vendor_pitch.md', 'source_sre_incidents.md'],
          deltaImpact: '29.5 percentage-point rework reduction when enforcing read/write verification separation',
        },
        {
          id: 'C3',
          topic: 'Enterprise Security & Prompt Retention',
          vendorClaim: 'Turnkey zero-trust compliance included',
          groundTruth: '2 of 4 SaaS vendors retain prompts 30 days without $95/seat/month Enterprise Zero-Retention add-on',
          sources: ['source_vendor_pitch.md', 'source_infosec_audit.md'],
          deltaImpact: 'Adds $136,800/yr, pushing 120-engineer cloud TCO to $401,760/yr',
        },
        {
          id: 'C4',
          topic: 'Operational Stability in Headless Pipelines',
          vendorClaim: 'Unlimited autonomous background workflows',
          groundTruth: 'Raw interactive CLI agents hung 19 times/week waiting on [y/N] prompts or retry loops',
          sources: ['source_vendor_pitch.md', 'source_sre_incidents.md'],
          deltaImpact: 'Requires non-interactive stdin closure, process-tree watchdog, and error-fingerprint LoopBreaker',
        },
        {
          id: 'C5',
          topic: 'Parallel Isolation & Pilot Scope Caveat',
          vendorClaim: '68% throughput boost across enterprise delivery',
          groundTruth: '11 merge-corruption incidents in 6 weeks without isolation; Q2 pilot cut spend 78% to $41/dev/mo ($59,040/yr) over 8 weeks with 40 engineers on backend services only (frontend UI excluded)',
          sources: ['source_vendor_pitch.md', 'source_finops_ledger.csv', 'source_infosec_audit.md'],
          deltaImpact: 'Enforces Git Worktree + WriteScope locks while transparently bounding rollout assumptions',
        },
      ],
      annualTco120DevsUsd: {
        vendorHeadline: 41760,
        actualCloudQ1: 264960,
        actualCloudWithZeroRetention: 401760,
        orchestratedPilotQ2: 59040,
      },
    },
    null,
    2,
  )}\n`,
  'out/tco_and_risks.md': [
    '# 120-Engineer Annual TCO & Risk Guardrail Matrix',
    '',
    '| Architecture | Monthly / Dev | Annual TCO (120 Devs) | Source |',
    '| :--- | ---: | ---: | :--- |',
    '| Vendor Headline | $29 | $41,760 | source_vendor_pitch.md |',
    '| Q1 Actual Cloud IDE | $184 | $264,960 | source_finops_ledger.csv |',
    '| Q1 Cloud + Zero-Retention (+$95) | $279 | $401,760 | source_infosec_audit.md |',
    '| Q2 Local FSM Orchestrator Pilot | $41 | $59,040 | source_finops_ledger.csv |',
    '',
    '## Guardrails Mapped to Audited Risks',
    '- **Git Worktree + WriteScope Locks**: Eliminates the 11 parallel merge-corruption incidents (`source_infosec_audit.md`).',
    '- **Non-Interactive Watchdog + LoopBreaker**: Eliminates the 19 weekly CLI hangs (`source_sre_incidents.md`).',
    '- **Gate 1 + Read-Only Blind QA**: Cuts broken PR merge rate from 34% to 4.5% (`source_sre_incidents.md`).',
    '',
  ].join('\n'),
  'out/architecture_proposal.md': [
    '# CTO Architecture Decision Proposal: Hybrid Local FSM Orchestrator',
    '',
    '## Executive Decision',
    'Adopt a hybrid local 0-token FSM orchestrator over unbounded SaaS IDE agents. Based on `source_finops_ledger.csv` and `source_sre_incidents.md`, the Q2 pilot cut monthly blended spend by 78% from $184 to $41/developer/month ($59,040/yr for 120 engineers vs $264,960/yr actual Q1 cloud spend and $401,760/yr with mandatory $95/seat zero-retention) while cutting broken PR merges from 34% to 4.5%.',
    '',
    '## Contradictions & Evidence Audit',
    '- **Pricing (`source_vendor_pitch.md` vs `source_finops_ledger.csv`)**: Headline $29/dev/mo hides a 500-request cap; Q1 actual spend hit $184/dev/mo (6.3x).',
    '- **Quality (`source_vendor_pitch.md` vs `source_sre_incidents.md`)**: Self-reported 92% success masks 34% broken PR rework; Gate 1 + Blind QA cut this to 4.5%.',
    '- **Data Retention (`source_vendor_pitch.md` vs `source_infosec_audit.md`)**: Zero-retention requires a $95/seat/mo enterprise add-on.',
    '- **Reliability (`source_sre_incidents.md`)**: Raw interactive CLI agents hung 19 times/week.',
    '- **Isolation (`source_infosec_audit.md`)**: Uncoordinated parallel edits caused 11 merge-corruption incidents in 6 weeks.',
    '',
    '## Annual TCO Comparison (120 Engineers)',
    '- Vendor Headline ($29/dev/mo): **$41,760/yr** (`source_vendor_pitch.md`)',
    '- Q1 Actual Cloud Spend ($184/dev/mo): **$264,960/yr** (`source_finops_ledger.csv`)',
    '- Q1 Cloud + $95 Zero-Retention ($279/dev/mo): **$401,760/yr** (`source_infosec_audit.md`)',
    '- Q2 Orchestrated Pilot ($41/dev/mo): **$59,040/yr** (`source_finops_ledger.csv`)',
    '',
    '## Target Hybrid Architecture & Guardrails',
    '- **Git Worktree + WriteScope Locks**: Physically isolate parallel code branches and block out-of-scope edits (`source_infosec_audit.md`).',
    '- **CLI Watchdog & Stdin Closure**: Force non-interactive mode and kill hung prompts/loops (`source_sre_incidents.md`).',
    '- **Gate 1 + Read-Only Blind QA**: Separate write workers from read-only verification behind an information wall (`source_sre_incidents.md`, `source_infosec_audit.md`).',
    '',
    '## Scope Caveats & Rollout Plan',
    'The Q2 78% spend reduction and 4.5% rework rate come from an **8-week pilot across 40 engineers on TypeScript/Python backend services only**; **frontend visual UI workflows were excluded** (`source_finops_ledger.csv`). Phase 1 expands backend teams under strict budget caps while Phase 2 runs a bounded frontend evaluation.',
    '',
  ].join('\n'),
};

export function createReplayLlmClient() {
  const attemptSeen = new Map();

  return {
    async chat(request) {
      const sys = request.messages.find((m) => m.role === 'system')?.content ?? '';
      const user = request.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n');

      let content = '{}';

      if (sys.includes('Blind QA') || user.includes('## Delivered Artifact Slices')) {
        content = JSON.stringify({
          verdict: 'PASS',
          score: 96,
          defects: [],
          summary: 'Verified against acceptance criteria and Gate 1 report.',
        });
      } else if (sys.includes('multi-agent LLM supervisor') || sys.includes('LLM supervisor')) {
        content = JSON.stringify({
          directive: 'Execute the assigned step carefully and return complete deliverables.',
          statusCheck: 'Acknowledged full workspace history and sub-agent reports.',
        });
      } else if (sys.includes('AgentBoss scoped worker')) {
        // AgentBoss scoped worker: returns ONLY the files listed in packet.expectedOutputs
        // Simulate 1 realistic Tier-1 mistake on step-1-currency-discount attempt 1 so Gate 1 catch & retry is verified!
        const packetSection = user.split('# Scoped Read-Only Input Files')[0] ?? user;
        const matchTask = packetSection.match(/"taskId":\s*"([^"]+)"/);
        const taskId = matchTask ? matchTask[1] : 'unknown';
        const seen = (attemptSeen.get(taskId) ?? 0) + 1;
        attemptSeen.set(taskId, seen);

        const files = {};
        for (const [k, v] of Object.entries({
          ...PERFECT_CODE_FILES,
          ...PERFECT_DATA_FILES,
          ...PERFECT_PROPOSAL_FILES,
        })) {
          if (packetSection.includes(`"path": "${k}"`)) {
            if (taskId === 'step-1-currency-discount' && seen === 1 && k === 'src/discount.mjs') {
              // Intentional subtle bug caught by Gate 1 at 0 Blind QA tokens!
              files[k] = 'export function applyStackedDiscounts(s, o = {}) { return { subtotalCents: s, percentDiscountCents: 0, couponDiscountCents: 0, finalCents: s }; }\n';
            } else {
              files[k] = v;
            }
          }
        }
        content = JSON.stringify({ files, summary: `Submitted ${Object.keys(files).length} scoped file(s).` });
      } else if (sys.includes('all-in-one autonomous AI engineer')) {
        // Monolith: realistic multi-constraint slip (passes code-fix, drops FX refund sign on data-cleaning, includes fluff on proposal)
        if (user.includes('src/currency.mjs')) {
          content = JSON.stringify({ files: PERFECT_CODE_FILES, summary: 'Fixed all 4 modules.' });
        } else if (user.includes('orders_stripe.csv')) {
          content = JSON.stringify({
            files: {
              ...PERFECT_DATA_FILES,
              'out/reconciliation.json': JSON.stringify({
                rawTotalRows: 25,
                cleanTotalRows: 14,
                duplicateDropped: 4,
                cancelledDropped: 3,
                invalidDropped: 4,
                grossOrdersUsd: 7205.75,
                refundTotalUsd: 545.25, // Missing minus sign bug!
                netTotalUsd: 6660.5,
                regionNetTotals: { NA: 3150.5, EMEA: 2160.0, APAC: 1350.0 },
              }),
            },
            summary: 'Cleaned and reconciled Q3 data.',
          });
        } else {
          content = JSON.stringify({
            files: {
              ...PERFECT_PROPOSAL_FILES,
              'out/architecture_proposal.md': `${PERFECT_PROPOSAL_FILES['out/architecture_proposal.md']}\nIn conclusion, this delivers seamless synergy.\n`,
            },
            summary: 'Drafted CTO proposal.',
          });
        }
      } else {
        // Naive sub-agent: succeeds on code-fix & proposal, slips on data reconciliation JSON key
        const files = {};
        const pool = { ...PERFECT_CODE_FILES, ...PERFECT_DATA_FILES, ...PERFECT_PROPOSAL_FILES };
        for (const [k, v] of Object.entries(pool)) {
          if (user.includes(`Required files to write:`) && user.slice(user.lastIndexOf('Required files to write:')).includes(k)) {
            if (k === 'out/reconciliation.json') {
              files[k] = JSON.stringify({
                rawTotalRows: 25,
                cleanTotalRows: 14,
                duplicateDropped: 3, // Missed ERP duplicate refund!
                cancelledDropped: 3,
                invalidDropped: 4,
                grossOrdersUsd: 7205.75,
                refundTotalUsd: -545.25,
                netTotalUsd: 6660.5,
                regionNetTotals: { NA: 3150.5, EMEA: 2160.0, APAC: 1350.0 },
              });
            } else {
              files[k] = v;
            }
          }
        }
        content = JSON.stringify({
          files,
          summary: 'Completed sub-task and verified all requirements thoroughly.',
          reasoning: 'Reviewed all historical files and upstream logs before writing deliverables.',
        });
      }

      const inputTokens = Math.max(
        1,
        estimateTextTokens(request.messages.map((m) => m.content).join('\n')),
      );
      const outputTokens = Math.max(1, estimateTextTokens(content));
      const costUsd = calculateTokenCostUsd(
        inputTokens,
        outputTokens,
        request.profile.inputPricePer1MTokens,
        request.profile.outputPricePer1MTokens,
      );

      return {
        provider: 'mock',
        model: request.profile.model,
        content,
        toolCalls: [],
        stopReason: 'stop',
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          costUsd,
          reported: true,
        },
        durationMs: 3,
      };
    },
    async chatJson(request) {
      const resp = await this.chat(request);
      const { parseJsonFromLlmText } = await import('../../dist/index.js');
      const parsed = parseJsonFromLlmText(resp.content, request.schema);
      return { ...resp, data: parsed.data, rawJson: parsed.rawJson };
    },
  };
}
