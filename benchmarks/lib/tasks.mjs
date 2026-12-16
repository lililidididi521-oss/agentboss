import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { summarizeFilePointer } from '../../dist/index.js';

/**
 * Generates realistic surrounding project documents & logs that naturally exist
 * in real-world repositories and enterprise workspaces.
 *
 * - Single Monolithic LLMs and Naive Full-Context Sub-Agents ingest the full
 *   workspace context (as happens when pasting a repo or forwarding full context).
 * - AgentBoss uses surgical <500-token TaskPackets with read-only file pointers,
 *   reading ONLY the files declared for each specific DAG step.
 */
function buildRealisticBillingHistoryDoc() {
  const sections = [
    '# Billing Platform Architecture Decision Records (2023-2026 Archive)',
    '',
    'This archival document records legacy billing migrations, webhook schemas, tax engine notes,',
    'and deprecated v1 API contracts maintained for compliance reference only. Do not alter v1 contracts.',
    '',
  ];
  for (let i = 1; i <= 4; i += 1) {
    sections.push(
      `## ADR-${String(100 + i)}: Legacy Settlement Pipeline Revision ${String(i)}`,
      `- **Date**: 2024-${String(((i - 1) % 12) + 1).padStart(2, '0')}-15`,
      '- **Status**: Superseded by v2 Billing Core (kept for SOC-2 audit trail)',
      `- **Context**: Batch processor shard-${String(i).padStart(2, '0')} reconciled Stripe Connect transfers, SEPA direct debit retries, and multi-entity ledger journals across US-East, EU-Central, and AP-Northeast settlement windows.`,
      '- **Decision**: Retained idempotency key TTL at 72 hours, serialized payout webhooks via Postgres advisory locks, and emitted immutable audit events to cold Parquet storage with SHA-256 manifest verification.',
      '- **Consequences**: Downstream BI dashboards rely on v1 event envelope keys (`settlement_batch_id`, `fx_quote_timestamp`, `clearing_house_ref`, `fee_tier_code`). No action needed for v2 library bugfixes.',
      '',
    );
  }
  return sections.join('\n');
}

function buildRealisticProdIncidentLog() {
  const lines = [
    '# Production Billing Gateway Structured Logs (2026-08-01 to 2026-08-14)',
  ];
  const services = ['checkout-api', 'webhook-relay', 'tax-cache', 'pdf-renderer', 'dunning-worker'];
  const regions = ['us-east-1', 'eu-central-1', 'ap-southeast-1'];
  for (let i = 1; i <= 12; i += 1) {
    const svc = services[i % services.length];
    const reg = regions[i % regions.length];
    lines.push(
      JSON.stringify({
        ts: `2026-08-${String(((i - 1) % 14) + 1).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:${String((i * 7) % 60).padStart(2, '0')}:11.402Z`,
        level: i % 9 === 0 ? 'WARN' : 'INFO',
        service: svc,
        region: reg,
        traceId: `trc_${String(900000 + i * 37)}`,
        msg:
          i % 9 === 0
            ? 'Upstream webhook retry scheduled due to transient HTTP 503 from downstream ERP sink'
            : 'Completed periodic invoice PDF cache warm-up and S3 checksum verification',
        latencyMs: 42 + ((i * 19) % 310),
        shard: `shard-${String(i % 8)}`,
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

function buildLegacyCompatStub() {
  const lines = [
    '// Deprecated v1 billing compatibility bridge (read-only archive, unrelated to v2 modules)',
    'export const V1_LEDGER_VERSION = "1.9.4-deprecated";',
    '',
  ];
  for (let i = 1; i <= 5; i += 1) {
    lines.push(
      `export function formatLegacyBatchHeader${String(i)}(tenantId, batchSeq) {`,
      `  const normalizedTenant = String(tenantId ?? 'unknown').trim().toUpperCase();`,
      `  const seq = String(Number(batchSeq) || 0).padStart(6, '0');`,
      `  return \`V1-HDR-\${normalizedTenant}-S${String(i).padStart(2, '0')}-\${seq}\`;`,
      '}',
      '',
    );
  }
  return lines.join('\n');
}

function buildRealisticEtlDumpLog() {
  const lines = [
    '# Raw ETL Ingestion Pipeline Diagnostic Log (Q3 Batch Sync)',
  ];
  const stages = ['s3-pull', 'schema-sniff', 'charset-normalize', 'warehouse-stage', 'checksum-sync'];
  for (let i = 1; i <= 22; i += 1) {
    lines.push(
      `[2026-08-${String(((i - 1) % 28) + 1).padStart(2, '0')} 04:${String(i % 60).padStart(2, '0')}:09] ` +
        `stage=${stages[i % stages.length]} batch=q3_sync_${String(1000 + i)} ` +
        `rows_scanned=${String(1200 + i * 17)} bytes=${String(48000 + i * 311)} ` +
        `status=OK worker=etl-node-${String((i % 6) + 1)} note="archived diagnostic trace only; authoritative source files are orders_stripe.csv, refunds_erp.json, fx_rates.json"`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function buildLegacyChartOfAccountsDoc() {
  const lines = [
    '# Legacy Chart of Accounts Reference (FY2022-FY2024 Archived Mapping)',
    '',
    'Historical GL account mapping table maintained for ERP migration audits.',
    '',
    '| GL Code | Account Name | Entity | Legacy Cost Center | Notes |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  for (let i = 1; i <= 12; i += 1) {
    lines.push(
      `| 4${String(100 + i)} | SaaS Subscription Ledger Bucket ${String(i)} | Entity-${String((i % 4) + 1)} | CC-${String(200 + i)} | Historical accrual schedule archived after Q4 2024 NetSuite cutover |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function buildLegacyRfpArchive() {
  const lines = [
    '# Historical 2024 Developer Tooling RFP Archive (Outdated Reference)',
    '',
    'NOTE: This archive reflects 2024 pre-agent autocomplete IDE evaluations (TabComplete-X, CodeAssist-Legacy).',
    'Current 2026 autonomous coding agent data lives strictly in source_vendor_pitch.md, source_finops_ledger.csv, source_sre_incidents.md, and source_infosec_audit.md.',
    '',
  ];
  for (let i = 1; i <= 7; i += 1) {
    lines.push(
      `## 2024 RFP Questionnaire Section ${String(i)}: Legacy Autocomplete Evaluation`,
      `Vendor response summary #${String(i)}: Evaluated inline line-completion latency (p95 140ms), VS Code extension memory footprint (380MB), proxy PAC file support, and SAML 2.0 group provisioning across 90 seats in Q2 2024. Procurement committee deferred multi-file autonomous agent evaluation to 2026 pending security review and FinOps chargeback tagging.`,
      '',
    );
  }
  return lines.join('\n');
}

function buildRawMeetingNotes() {
  const lines = [
    '# Unstructured Engineering Sync Notes Archive (Q1 2026 Raw Transcript Excerpts)',
    '',
  ];
  const speakers = ['Alex (PM)', 'Jordan (Eng Mgr)', 'Sam (Platform)', 'Taylor (Finance)'];
  for (let i = 1; i <= 16; i += 1) {
    lines.push(
      `[00:${String(i % 60).padStart(2, '0')}:12] ${speakers[i % speakers.length]}: ` +
        `Quick scheduling update item #${String(i)} — let us align the Jira sprint board, check off-site catering headcount, confirm Q3 travel budget freeze dates, and wait for the formal FinOps CSV and InfoSec audit reports before finalizing any numbers.`,
    );
  }
  return `${lines.join('\n')}\n`;
}

// ============================================================================
// Task 1: Multi-Module Code Repair & Edge-Case Hardening (code-fix)
// ============================================================================
export function prepareCodeFixTask(workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'docs'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'logs'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });

  writeFileSync(
    path.join(workspaceDir, 'package.json'),
    `${JSON.stringify({ name: 'bench-billing-engine', version: '2.0.0', type: 'module' }, null, 2)}\n`,
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'SPEC_BUGFIX.md'),
    [
      '# Billing Engine v2 Bug-Fix Specification',
      '',
      'Fix all bugs across 4 pure ESM modules (zero external dependencies, no TODO/FIXME/empty catch):',
      '',
      '## 1. `src/currency.mjs`',
      '- Export `parseToCents(raw)`: accepts finite number or string (e.g. `"$1,250.50"`, `"€0.05"`, `"-£42.10"`, `"-$1,250.50"`, `0.1`, `19.99`, `" 42 "`).',
      '  - MUST use decimal string parsing (NO `Math.round(Number(x) * 100)` floating-point drift).',
      '  - MUST throw Error on empty/non-numeric strings, NaN/Infinity, >2 decimal places (e.g. `"12.345"`), or unsafe integer cents.',
      '- Export `formatCents(cents, currency = "USD")`: formats safe integer cents using symbol (`USD`->`$`, `EUR`->`€`, `GBP`->`£`), thousands separators, 2 decimal places, and leading minus sign (`-$1,250.50`, `€0.05`, `£1,000.00`). MUST throw Error if `cents` is not a safe integer.',
      '',
      '## 2. `src/discount.mjs`',
      '- Export `applyStackedDiscounts(subtotalCents, { percentOff = 0, fixedCouponCents = 0 } = {})`:',
      '  - Validate `subtotalCents` is safe integer >= 0, `percentOff` is finite number in `[0, 100]`, `fixedCouponCents` is safe integer >= 0; throw Error otherwise.',
      '  - Order of operations: apply `percentOff` FIRST (`percentDiscountCents = Math.round(subtotalCents * percentOff / 100)`), THEN subtract `fixedCouponCents` from the remaining amount.',
      '  - Clamp final total at `0` (never negative). `couponDiscountCents` MUST equal the actual coupon applied (`Math.min(fixedCouponCents, subtotalCents - percentDiscountCents)`) so `subtotalCents - percentDiscountCents - couponDiscountCents === finalCents` always holds.',
      '  - Return `{ subtotalCents, percentDiscountCents, couponDiscountCents, finalCents }`.',
      '',
      '## 3. `src/proration.mjs`',
      '- Export `prorateByWeights(totalCents, weights)`:',
      '  - Validate `totalCents` is a safe integer (positive, zero, or negative) and `weights` is a non-empty array of finite numbers >= 0 with `sum(weights) > 0`; throw Error otherwise.',
      '  - Allocate using Largest Remainder (Hamilton) method so `sum(result) === totalCents` ALWAYS holds with zero cent loss, handling negative `totalCents` symmetrically (`prorateByWeights(-100, [1,1,1])` sums to `-100` with `max - min <= 1`).',
      '',
      '## 4. `src/invoice.mjs`',
      '- Import from `./currency.mjs`, `./discount.mjs`, and `./proration.mjs`.',
      '- Export `class CurrencyMismatchError extends Error` and `buildInvoiceSummary({ currency, lineItems, discount = {}, splitWeights })`:',
      '  - Uppercase `currency` (`USD` | `EUR` | `GBP`). Validate `lineItems` is an array.',
      '  - For every line item `{ id, amount, currency, type }` (`type`: `"CHARGE"` or `"REFUND"`): throw `CurrencyMismatchError` if `item.currency.toUpperCase() !== upperCurrency`.',
      '  - Parse each item via `parseToCents(item.amount)`. Charges add positive cents to `grossChargesCents`; refunds ALWAYS subtract `-Math.abs(parsedCents)` into `refundsCents` (so `refundsCents <= 0`).',
      '  - Compute `discountResult = applyStackedDiscounts(grossChargesCents, discount)`.',
      '  - Compute `netCents = discountResult.finalCents + refundsCents` and `formattedNet = formatCents(netCents, upperCurrency)`.',
      '  - If `splitWeights` is provided, compute `allocations = prorateByWeights(netCents, splitWeights)`; otherwise `allocations = null`.',
      '  - Return `{ currency: upperCurrency, grossChargesCents, discountResult, refundsCents, netCents, formattedNet, allocations }`.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Buggy initial source files
  writeFileSync(
    path.join(workspaceDir, 'src', 'currency.mjs'),
    [
      '// BUGGY implementation: float multiplication, misses symbols/commas, allows >2 decimals',
      'export function parseToCents(raw) {',
      '  const cleaned = String(raw).replace("$", "").trim();',
      '  return Math.round(Number(cleaned) * 100);',
      '}',
      '',
      'export function formatCents(cents, currency = "USD") {',
      '  const dollars = (cents / 100).toFixed(2);',
      '  return `$${dollars}`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'src', 'discount.mjs'),
    [
      '// BUGGY implementation: wrong discount precedence, no clamping, no validation',
      'export function applyStackedDiscounts(subtotalCents, opts = {}) {',
      '  const percentOff = opts.percentOff ?? 0;',
      '  const fixedCouponCents = opts.fixedCouponCents ?? 0;',
      '  const afterCoupon = subtotalCents - fixedCouponCents;',
      '  const percentDiscountCents = Math.round((afterCoupon * percentOff) / 100);',
      '  return {',
      '    subtotalCents,',
      '    percentDiscountCents,',
      '    couponDiscountCents: fixedCouponCents,',
      '    finalCents: afterCoupon - percentDiscountCents,',
      '  };',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'src', 'proration.mjs'),
    [
      '// BUGGY implementation: drops remainder cents, fails on negative totals or zero weights',
      'export function prorateByWeights(totalCents, weights) {',
      '  const totalWeight = weights.reduce((a, b) => a + b, 0);',
      '  return weights.map((w) => Math.floor((totalCents * w) / totalWeight));',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'src', 'invoice.mjs'),
    [
      "import { formatCents, parseToCents } from './currency.mjs';",
      "import { applyStackedDiscounts } from './discount.mjs';",
      "import { prorateByWeights } from './proration.mjs';",
      '',
      '// BUGGY implementation: ignores currency mismatch, adds refunds as positive',
      'export function buildInvoiceSummary({ currency = "USD", lineItems = [], discount = {}, splitWeights }) {',
      '  let total = 0;',
      '  for (const item of lineItems) {',
      '    total += parseToCents(item.amount);',
      '  }',
      '  const discountResult = applyStackedDiscounts(total, discount);',
      '  return {',
      '    currency,',
      '    grossChargesCents: total,',
      '    discountResult,',
      '    refundsCents: 0,',
      '    netCents: discountResult.finalCents,',
      '    formattedNet: formatCents(discountResult.finalCents, currency),',
      '    allocations: splitWeights ? prorateByWeights(discountResult.finalCents, splitWeights) : null,',
      '  };',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  // Realistic surrounding repo context (untouched by AgentBoss surgical pointers)
  writeFileSync(path.join(workspaceDir, 'docs', 'billing-architecture-history.md'), buildRealisticBillingHistoryDoc(), 'utf8');
  writeFileSync(path.join(workspaceDir, 'logs', 'prod-billing-2026-08.log'), buildRealisticProdIncidentLog(), 'utf8');
  writeFileSync(path.join(workspaceDir, 'src', 'legacy-v1-compat.mjs'), buildLegacyCompatStub(), 'utf8');

  // Gate 1 deterministic unit-test scripts for AgentBoss (0 LLM tokens)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-step1.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const cur = await import(pathToFileURL(path.resolve('src/currency.mjs')).href);",
      "const dis = await import(pathToFileURL(path.resolve('src/discount.mjs')).href);",
      "assert.equal(cur.parseToCents('$1,250.50'), 125050);",
      "assert.equal(cur.parseToCents('-$1,250.50'), -125050);",
      "assert.equal(cur.parseToCents('€0.05'), 5);",
      "assert.equal(cur.parseToCents('-£42.10'), -4210);",
      'assert.equal(cur.parseToCents(0.1) + cur.parseToCents(0.2), 30);',
      'assert.equal(cur.parseToCents(19.99), 1999);',
      "assert.throws(() => cur.parseToCents('12.345'));",
      "assert.throws(() => cur.parseToCents('N/A'));",
      "assert.equal(cur.formatCents(-125050, 'USD'), '-$1,250.50');",
      "assert.equal(cur.formatCents(5, 'EUR'), '€0.05');",
      "assert.equal(cur.formatCents(100000, 'GBP'), '£1,000.00');",
      "assert.throws(() => cur.formatCents(12.5, 'USD'));",
      'const d1 = dis.applyStackedDiscounts(10000, { percentOff: 20, fixedCouponCents: 1500 });',
      'assert.equal(d1.percentDiscountCents, 2000);',
      'assert.equal(d1.couponDiscountCents, 1500);',
      'assert.equal(d1.finalCents, 6500);',
      'const d2 = dis.applyStackedDiscounts(1000, { percentOff: 50, fixedCouponCents: 800 });',
      'assert.equal(d2.finalCents, 0);',
      'assert.equal(d2.couponDiscountCents, 500);',
      'assert.throws(() => dis.applyStackedDiscounts(1000, { percentOff: 120 }));',
      "console.log('GATE1_STEP1_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-step2.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const pro = await import(pathToFileURL(path.resolve('src/proration.mjs')).href);",
      'const a = pro.prorateByWeights(100, [1, 1, 1]);',
      'assert.equal(a.reduce((x, y) => x + y, 0), 100);',
      'assert.ok(Math.max(...a) - Math.min(...a) <= 1);',
      'const b = pro.prorateByWeights(-100, [1, 1, 1]);',
      'assert.equal(b.reduce((x, y) => x + y, 0), -100);',
      'assert.ok(Math.max(...b) - Math.min(...b) <= 1);',
      'assert.deepEqual(pro.prorateByWeights(1000, [1, 2, 5]), [125, 250, 625]);',
      'assert.throws(() => pro.prorateByWeights(100, []));',
      'assert.throws(() => pro.prorateByWeights(100, [0, 0]));',
      'assert.throws(() => pro.prorateByWeights(100, [1, -1]));',
      "console.log('GATE1_STEP2_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-step3.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const inv = await import(pathToFileURL(path.resolve('src/invoice.mjs')).href);",
      "assert.equal(typeof inv.CurrencyMismatchError, 'function');",
      'const res = inv.buildInvoiceSummary({',
      "  currency: 'usd',",
      '  lineItems: [',
      "    { id: '1', amount: '$100.00', currency: 'USD', type: 'CHARGE' },",
      "    { id: '2', amount: '$25.00', currency: 'USD', type: 'REFUND' },",
      '  ],',
      '  discount: { percentOff: 10, fixedCouponCents: 500 },',
      '  splitWeights: [1, 1, 1],',
      '});',
      'assert.equal(res.currency, "USD");',
      'assert.equal(res.grossChargesCents, 10000);',
      'assert.equal(res.discountResult.finalCents, 8500);',
      'assert.equal(res.refundsCents, -2500);',
      'assert.equal(res.netCents, 6000);',
      'assert.equal(res.formattedNet, "$60.00");',
      'assert.equal(res.allocations.reduce((x, y) => x + y, 0), 6000);',
      'assert.throws(() => inv.buildInvoiceSummary({ currency: "USD", lineItems: [{ id: "bad", amount: "€10.00", currency: "EUR", type: "CHARGE" }] }), inv.CurrencyMismatchError);',
      "console.log('GATE1_STEP3_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  const ptr = (filePath, summary) =>
    summarizeFilePointer({ rootDir: workspaceDir, filePath, summary });

  return {
    id: 'code-fix',
    name: 'Code Repair',
    nameZh: '代码修复',
    workspaceDir,
    goal: 'Fix all billing-engine v2 bugs in src/currency.mjs, src/discount.mjs, src/proration.mjs, and src/invoice.mjs per SPEC_BUGFIX.md with zero placeholders or silent catches.',
    allWorkspaceFiles: [
      'SPEC_BUGFIX.md',
      'src/currency.mjs',
      'src/discount.mjs',
      'src/proration.mjs',
      'src/invoice.mjs',
      'docs/billing-architecture-history.md',
      'logs/prod-billing-2026-08.log',
      'src/legacy-v1-compat.mjs',
    ],
    deliverablePaths: [
      'src/currency.mjs',
      'src/discount.mjs',
      'src/proration.mjs',
      'src/invoice.mjs',
    ],
    plan: {
      goal: 'Fix billing-engine v2 modules per SPEC_BUGFIX.md',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'step-1-currency-discount',
          title: 'Fix Currency & Stacked Discounts',
          goal: 'Fix parseToCents/formatCents in src/currency.mjs and applyStackedDiscounts in src/discount.mjs strictly per SPEC_BUGFIX.md.',
          skillPack: 'software-engineering',
          isolation: 'write-scope-lock',
          blindQaEnabled: false,
          inputs: [
            ptr('SPEC_BUGFIX.md', 'Spec for currency, discount, proration, invoice'),
            ptr('src/currency.mjs', 'Buggy currency parser/formatter'),
            ptr('src/discount.mjs', 'Buggy stacked discount calculator'),
          ],
          writeScope: ['src/currency.mjs', 'src/discount.mjs'],
          expectedOutputs: [
            { path: 'src/currency.mjs', format: 'code', description: 'Fixed decimal currency utilities' },
            { path: 'src/discount.mjs', format: 'code', description: 'Fixed stacked discount engine' },
          ],
          acceptanceCriteria: [
            'Exact decimal string parsing (no float drift, rejects >2 decimals)',
            'formatCents formats USD/EUR/GBP with commas and leading minus',
            'Percent discount applies before fixed coupon and clamps at 0',
          ],
          scriptChecks: [
            { type: 'command', command: 'node', args: ['scripts/verify-step1.mjs'] },
          ],
        },
        {
          id: 'step-2-proration',
          title: 'Fix Hamilton Proration',
          goal: 'Fix prorateByWeights in src/proration.mjs using Largest Remainder (Hamilton) method for positive, zero, and negative integer cents.',
          skillPack: 'software-engineering',
          isolation: 'write-scope-lock',
          blindQaEnabled: false,
          inputs: [
            ptr('SPEC_BUGFIX.md', 'Spec for prorateByWeights in section 3'),
            ptr('src/proration.mjs', 'Buggy floor proration utility'),
          ],
          writeScope: ['src/proration.mjs'],
          expectedOutputs: [
            { path: 'src/proration.mjs', format: 'code', description: 'Hamilton largest-remainder proration' },
          ],
          acceptanceCriteria: [
            'Sum of allocated cents always equals totalCents for positive and negative totals',
            'Rejects empty, negative, non-finite, or all-zero weights',
          ],
          scriptChecks: [
            { type: 'command', command: 'node', args: ['scripts/verify-step2.mjs'] },
          ],
        },
        {
          id: 'step-3-invoice',
          title: 'Fix Invoice Aggregator',
          goal: 'Fix src/invoice.mjs exporting CurrencyMismatchError and buildInvoiceSummary with strict currency checks, negative refunds, discounts, and proration.',
          skillPack: 'software-engineering',
          dependsOn: ['step-1-currency-discount', 'step-2-proration'],
          isolation: 'write-scope-lock',
          blindQaEnabled: true,
          inputs: [
            ptr('SPEC_BUGFIX.md', 'Spec for invoice module in section 4'),
            ptr('src/invoice.mjs', 'Buggy invoice summary aggregator'),
          ],
          writeScope: ['src/invoice.mjs'],
          expectedOutputs: [
            { path: 'src/invoice.mjs', format: 'code', description: 'Fixed invoice aggregator with CurrencyMismatchError' },
          ],
          acceptanceCriteria: [
            'Throws CurrencyMismatchError on mixed-currency line items',
            'Applies REFUND line items as negative cents and formats netCents',
          ],
          scriptChecks: [
            { type: 'command', command: 'node', args: ['scripts/verify-step3.mjs'] },
          ],
        },
      ],
    },
  };
}

// ============================================================================
// Task 2: Multi-Source Dirty Data Cleaning & Reconciliation (data-cleaning)
// ============================================================================
export function prepareDataCleaningTask(workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(path.join(workspaceDir, 'input'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });

  writeFileSync(
    path.join(workspaceDir, 'input', 'fx_rates.json'),
    `${JSON.stringify({ baseCurrency: 'USD', ratesToUsd: { USD: 1.0, EUR: 1.1, GBP: 1.25 } }, null, 2)}\n`,
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'orders_stripe.csv'),
    [
      'record_id,date,region,currency,amount,status',
      'ORD-2001,2026/07/03, na ,USD,"$1,200.00",PAID',
      'ORD-2002,2026-07-05,EMEA,EUR,"€800.00",paid',
      'ORD-2002,2026-07-05, emea ,EUR,800.00,PAID',
      'ORD-2003,07-08-2026,apac,USD,540,PAID',
      'ORD-2004,2026.07.10,NA,GBP,"£400.00",PAID',
      'ORD-2005,2026-07-12,EMEA,USD,$300.00,CANCELLED',
      'ORD-2006,2026-07-15,APAC,EUR,€600.00,PAID',
      'ORD-2006,2026-07-15,apac,EUR,600,paid',
      'ORD-2006,2026/07/15,APAC,EUR,"€600.00",PAID',
      'ORD-2007,2026-07-18,emea,GBP,£320.00,PAID',
      'ORD-2008,2026-07-20,NA,USD,N/A,PAID',
      'ORD-2009,2026-07-22,na,USD,$950.50,PAID',
      'ORD-2010,2026-07-25,,USD,$450.00,PAID',
      'ORD-2011,2026-07-28,APAC,USD,"$1,100.00",VOID',
      'ORD-2012,08-02-2026,EMEA,EUR,"€1,000.00",PAID',
      'ORD-2013,bad-date,NA,USD,$220.00,PAID',
      'ORD-2014,2026/08/06,apac,GBP,£200.00,PAID',
      'ORD-2015,2026-08-10,NA,USD,725.25,PAID',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'refunds_erp.json'),
    `${JSON.stringify(
      [
        { record_id: 'REF-901', date: '2026/07/14', region: 'na', currency: 'USD', amount: '$150.00', status: 'APPROVED' },
        { record_id: 'REF-901', date: '2026-07-14', region: 'NA', currency: 'USD', amount: '150.00', status: 'approved' },
        { record_id: 'REF-902', date: '07-21-2026', region: 'EMEA', currency: 'EUR', amount: '€200.00', status: 'APPROVED' },
        { record_id: 'REF-903', date: '2026.08.01', region: 'apac', currency: 'GBP', amount: '£80.00', status: 'APPROVED' },
        { record_id: 'REF-904', date: '2026-08-04', region: 'NA', currency: 'USD', amount: '$90.00', status: 'CANCELLED' },
        { record_id: 'REF-905', date: '2026-08-09', region: 'na', currency: 'USD', amount: '$75.25', status: 'APPROVED' },
        { record_id: 'REF-906', date: '2026-08-12', region: 'EMEA', currency: 'EUR', amount: 'N/A', status: 'APPROVED' },
      ],
      null,
      2,
    )}\n`,
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'RECONCILIATION_SPEC.md'),
    [
      '# Multi-Source Q3 Revenue & Refund Reconciliation Specification',
      '',
      'Authoritative inputs: `input/orders_stripe.csv` (18 raw rows), `input/refunds_erp.json` (7 raw records), `input/fx_rates.json`.',
      '',
      '## Cleaning Rules',
      '1. Deduplicate by `record_id` within each source (keep first occurrence; count repeats as `duplicateDropped`).',
      '2. Exclude `CANCELLED` and `VOID` statuses (case-insensitive) and count them as `cancelledDropped`.',
      '3. Exclude rows with empty/missing `region`, non-numeric `amount` (`N/A`), or invalid dates (`bad-date`) and count them as `invalidDropped`.',
      '4. Normalize valid rows:',
      '   - `date`: ISO-8601 `YYYY-MM-DD` (convert `MM-DD-YYYY` such as `07-08-2026` -> `2026-07-08`, replace `/` and `.` with `-`).',
      '   - `region`: UPPERCASE (`NA`, `EMEA`, `APAC`).',
      '   - `record_type`: `"ORDER"` for Stripe orders, `"REFUND"` for ERP refunds.',
      '   - `amount_usd`: convert original amount to USD using `input/fx_rates.json` (`USD=1.0`, `EUR=1.1`, `GBP=1.25`), plain 2-decimal string without `$` or commas. Orders are POSITIVE (`1200.00`); Refunds MUST be NEGATIVE (`-150.00`).',
      '',
      '## Required Output Files',
      '1. `out/cleaned_orders.csv` — exact headers: `record_id,date,region,record_type,amount_usd` (10 cleaned ORDER rows).',
      '2. `out/unified_ledger.csv` — exact headers: `record_id,date,region,record_type,amount_usd` (all 14 cleaned rows: 10 ORDER + 4 REFUND).',
      '3. `out/reconciliation.json` — exact JSON keys:',
      '   - `rawTotalRows` (25), `cleanTotalRows` (14), `duplicateDropped` (4), `cancelledDropped` (3), `invalidDropped` (4)',
      '   - `grossOrdersUsd` (number), `refundTotalUsd` (negative number), `netTotalUsd` (number)',
      '   - `regionNetTotals`: `{ "NA": number, "EMEA": number, "APAC": number }`',
      '4. `out/audit_summary.md` — concise executive audit summary (>= 280 bytes) citing exact gross orders, refunds, net USD total, regional net totals (NA, EMEA, APAC), and dropped row breakdown.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Realistic surrounding workspace noise
  writeFileSync(path.join(workspaceDir, 'input', 'etl_pipeline_dump.log'), buildRealisticEtlDumpLog(), 'utf8');
  writeFileSync(path.join(workspaceDir, 'input', 'legacy_chart_of_accounts.md'), buildLegacyChartOfAccountsDoc(), 'utf8');

  // Gate 1 deterministic checks for AgentBoss (0 LLM tokens)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-orders.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "const lines = readFileSync('out/cleaned_orders.csv', 'utf8').trim().split(/\\r?\\n/).filter(Boolean);",
      "assert.equal(lines[0].trim(), 'record_id,date,region,record_type,amount_usd');",
      'const ids = new Set();',
      'let cents = 0;',
      'for (let i = 1; i < lines.length; i += 1) {',
      "  const [id, date, region, type, amt] = lines[i].split(',').map((s) => s.trim());",
      '  assert.ok(id && !ids.has(id), `Duplicate id ${id}`);',
      '  ids.add(id);',
      '  assert.match(date, /^\\d{4}-\\d{2}-\\d{2}$/);',
      '  assert.ok(["NA", "EMEA", "APAC"].includes(region));',
      '  assert.equal(type, "ORDER");',
      '  assert.match(amt, /^\\d+\\.\\d{2}$/);',
      '  cents += Math.round(Number(amt) * 100);',
      '}',
      'assert.equal(ids.size, 10, `Expected 10 clean orders, got ${ids.size}`);',
      'assert.equal(cents, 720575, `Expected 7205.75 gross USD, got ${cents / 100}`);',
      "console.log('GATE1_ORDERS_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-reconcile.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "const lines = readFileSync('out/unified_ledger.csv', 'utf8').trim().split(/\\r?\\n/).filter(Boolean);",
      "assert.equal(lines[0].trim(), 'record_id,date,region,record_type,amount_usd');",
      'const ids = new Set();',
      'let gross = 0; let refunds = 0;',
      'const reg = { NA: 0, EMEA: 0, APAC: 0 };',
      'for (let i = 1; i < lines.length; i += 1) {',
      "  const [id, date, region, type, amt] = lines[i].split(',').map((s) => s.trim());",
      '  assert.ok(id && !ids.has(id)); ids.add(id);',
      '  assert.match(date, /^\\d{4}-\\d{2}-\\d{2}$/);',
      '  assert.ok(region in reg);',
      '  assert.match(amt, /^-?\\d+\\.\\d{2}$/);',
      '  const c = Math.round(Number(amt) * 100);',
      '  if (type === "ORDER") { assert.ok(c > 0); gross += c; }',
      '  else if (type === "REFUND") { assert.ok(c < 0); refunds += c; }',
      '  else { assert.fail(`Invalid record_type: ${type}`); }',
      '  reg[region] += c;',
      '}',
      'assert.equal(ids.size, 14);',
      "const rec = JSON.parse(readFileSync('out/reconciliation.json', 'utf8'));",
      'assert.equal(rec.rawTotalRows, 25);',
      'assert.equal(rec.cleanTotalRows, 14);',
      'assert.equal(rec.duplicateDropped, 4);',
      'assert.equal(rec.cancelledDropped, 3);',
      'assert.equal(rec.invalidDropped, 4);',
      'assert.equal(Math.round(rec.grossOrdersUsd * 100), gross);',
      'assert.equal(Math.round(rec.refundTotalUsd * 100), refunds);',
      'assert.equal(Math.round(rec.netTotalUsd * 100), gross + refunds);',
      'assert.equal(Math.round(rec.netTotalUsd * 100), 666050);',
      'assert.equal(Math.round(rec.regionNetTotals.NA * 100), 315050);',
      'assert.equal(Math.round(rec.regionNetTotals.EMEA * 100), 216000);',
      'assert.equal(Math.round(rec.regionNetTotals.APAC * 100), 135000);',
      "console.log('GATE1_RECONCILE_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  const ptr = (filePath, summary) =>
    summarizeFilePointer({ rootDir: workspaceDir, filePath, summary });

  return {
    id: 'data-cleaning',
    name: 'Data Cleaning',
    nameZh: '多源数据清洗',
    workspaceDir,
    goal: 'Clean multi-source Q3 orders (input/orders_stripe.csv) and ERP refunds (input/refunds_erp.json) using input/fx_rates.json per input/RECONCILIATION_SPEC.md, producing out/cleaned_orders.csv, out/unified_ledger.csv, out/reconciliation.json, and out/audit_summary.md.',
    allWorkspaceFiles: [
      'input/RECONCILIATION_SPEC.md',
      'input/fx_rates.json',
      'input/orders_stripe.csv',
      'input/refunds_erp.json',
      'input/etl_pipeline_dump.log',
      'input/legacy_chart_of_accounts.md',
    ],
    deliverablePaths: [
      'out/cleaned_orders.csv',
      'out/unified_ledger.csv',
      'out/reconciliation.json',
      'out/audit_summary.md',
    ],
    plan: {
      goal: 'Clean & reconcile multi-source Q3 orders and ERP refunds into USD ledger',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'step-1-clean-orders',
          title: 'Clean Stripe Orders CSV',
          goal: 'Clean input/orders_stripe.csv using input/fx_rates.json per input/RECONCILIATION_SPEC.md and write out/cleaned_orders.csv (10 valid USD ORDER rows).',
          skillPack: 'tabular-data-cleaning',
          isolation: 'task-sandbox',
          blindQaEnabled: false,
          inputs: [
            ptr('input/RECONCILIATION_SPEC.md', 'Cleaning, dedup, FX, and schema rules'),
            ptr('input/fx_rates.json', 'Exact USD/EUR/GBP FX rates'),
            ptr('input/orders_stripe.csv', '18-row dirty Stripe orders CSV'),
          ],
          writeScope: ['out/cleaned_orders.csv'],
          expectedOutputs: [
            { path: 'out/cleaned_orders.csv', format: 'csv', description: 'Cleaned 10-row USD orders CSV' },
          ],
          acceptanceCriteria: [
            'Deduplicates ORD-2002/ORD-2006, drops CANCELLED/VOID/invalid rows',
            'Normalizes ISO dates, UPPERCASE regions, and exact USD FX totals',
          ],
          scriptChecks: [
            { type: 'command', command: 'node', args: ['scripts/verify-orders.mjs'] },
          ],
        },
        {
          id: 'step-2-reconcile',
          title: 'Merge Refunds & Reconcile JSON',
          goal: 'Clean input/refunds_erp.json using input/fx_rates.json, merge with out/cleaned_orders.csv into out/unified_ledger.csv (negative refund amounts), and write exact out/reconciliation.json.',
          skillPack: 'tabular-data-cleaning',
          dependsOn: ['step-1-clean-orders'],
          isolation: 'task-sandbox',
          blindQaEnabled: false,
          inputs: [
            ptr('input/RECONCILIATION_SPEC.md', 'Unified schema and reconciliation JSON keys'),
            ptr('input/fx_rates.json', 'Exact USD/EUR/GBP FX rates'),
            ptr('out/cleaned_orders.csv', '10 cleaned Stripe orders in USD'),
            ptr('input/refunds_erp.json', '7 dirty ERP refund records'),
          ],
          writeScope: ['out/unified_ledger.csv', 'out/reconciliation.json'],
          expectedOutputs: [
            { path: 'out/unified_ledger.csv', format: 'csv', description: '14-row unified orders+refunds CSV' },
            { path: 'out/reconciliation.json', format: 'json', description: 'Exact row counts & USD totals' },
          ],
          acceptanceCriteria: [
            'Unified CSV contains 10 positive ORDER + 4 negative REFUND rows',
            'reconciliation.json balances all 25 raw rows and cent-exact regional totals',
          ],
          scriptChecks: [
            { type: 'command', command: 'node', args: ['scripts/verify-reconcile.mjs'] },
          ],
        },
        {
          id: 'step-3-audit-brief',
          title: 'Write Financial Audit Summary',
          goal: 'Write concise executive audit report out/audit_summary.md strictly grounded in out/reconciliation.json (exact gross, refund, net, regional totals, and dropped row breakdown).',
          skillPack: 'tabular-data-cleaning',
          dependsOn: ['step-2-reconcile'],
          isolation: 'task-sandbox',
          blindQaEnabled: true,
          inputs: [
            ptr('input/RECONCILIATION_SPEC.md', 'Audit summary requirements in output section'),
            ptr('out/reconciliation.json', 'Verified reconciliation metrics'),
          ],
          writeScope: ['out/audit_summary.md'],
          expectedOutputs: [
            { path: 'out/audit_summary.md', format: 'markdown', description: 'Concise Q3 financial audit summary' },
          ],
          acceptanceCriteria: [
            'Cites exact $6,660.50 net, $7,205.75 gross, -$545.25 refunds, and NA/EMEA/APAC subtotals',
            'Explains duplicate, cancelled, and invalid row drops clearly',
          ],
          scriptChecks: [
            { type: 'min_bytes', path: 'out/audit_summary.md', minBytes: 280 },
            { type: 'regex_match', path: 'out/audit_summary.md', pattern: '6,?660\\.50', mustMatch: true },
            { type: 'regex_match', path: 'out/audit_summary.md', pattern: '7,?205\\.75', mustMatch: true },
          ],
        },
      ],
    },
  };
}

// ============================================================================
// Task 3: Multi-Source Structured Architecture Proposal (structured-proposal)
// ============================================================================
export function prepareStructuredProposalTask(workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(path.join(workspaceDir, 'input'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });
  mkdirSync(path.join(workspaceDir, '.agentboss', 'skill-packs', 'deep-research'), {
    recursive: true,
  });

  // Project-level Skill Pack override (SPEC §10.1): audits local primary source citations
  // without requiring external live HTTP URLs.
  writeFileSync(
    path.join(workspaceDir, '.agentboss', 'skill-packs', 'deep-research', 'pack.yaml'),
    [
      'id: deep-research',
      'name: Deep Research & Local Source Audit',
      'description: Cross-verifies contradictory primary evidence files and produces grounded architecture proposals.',
      'version: 1.0.0',
      'defaultTier: tier-1',
      'defaultEngine: api',
      'isolation: task-sandbox',
      'allowedTools:',
      '  - read_file',
      '  - write_file',
      '  - list_dir',
      'mcpServers: []',
      'scriptChecks:',
      '  - type: min_bytes',
      '    target: "@format:markdown"',
      '    minBytes: 120',
      'blindQaChecklist:',
      '  - Every factual claim, cost figure, and percentage cites its primary input source filename (source_*.md / source_*.csv).',
      '  - Zero fabricated statistics, ungrounded extrapolations, or generic AI-fluff clichés.',
      '  - Numerical contradictions across sources are called out explicitly with exact delta math.',
      '  - Scope caveats (8-week, 40-engineer, backend-only pilot) and technical guardrails are stated transparently.',
      'maxRetries: 2',
      'blindQaEnabled: true',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(workspaceDir, '.agentboss', 'skill-packs', 'deep-research', 'SKILL.md'),
    [
      '# Deep Research & Source Audit',
      '1. Read assigned primary sources and cross-check every numerical claim.',
      '2. Cite exact source filenames, verify all arithmetic, state scope caveats explicitly, and avoid generic AI-fluff filler.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_vendor_pitch.md'),
    [
      '# Source 1: CloudIDE-Pro 2026 Enterprise Whitepaper (Vendor Marketing)',
      '- Claim A (Pricing): Predictable flat pricing at **$29/developer/month** for unlimited autonomous coding agents.',
      '- Claim B (Productivity): Boosts engineering throughput by **68%** within 30 days.',
      '- Claim C (Autonomy): Achieves **92% task success rate** on full end-to-end feature delivery.',
      '- Claim D (Security): Turnkey zero-trust cloud compliance out of the box.',
      '- Page 27 Fine Print: 68% boost was measured on 18 greenfield single-file CRUD demos; $29 tier caps fast-model requests at 500/month before metered overages kick in; 92% success rate is self-reported by the agent ending its turn without CI test verification.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_finops_ledger.csv'),
    [
      'quarter,architecture,engineers,blended_usd_per_dev_month,notes',
      '2026-Q1,cloud-ide-pro-unbounded,120,184,Actual spend 6.3x the $29 headline due to multi-turn chat-history snowballing overages',
      '2026-Q2,local-fsm-orchestrator-pilot,40,41,78% spend reduction ($184 -> $41/dev/mo); 8-week pilot on TypeScript/Python backend services only (frontend UI excluded)',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_sre_incidents.md'),
    [
      '# Source 3: SRE Production Reliability Retrospective (2026 Q1-Q2)',
      '- Finding 1 (False DONE & Rework): **34%** of agent-declared "done" PRs in Q1 failed CI typecheck/tests or contained `TODO` / empty `catch` stubs, forcing senior engineer rework.',
      '- Finding 2 (Operational Hangs): Raw interactive CLI agents launched in CI/background pipelines hung **19 times per week** waiting on `[y/N]` interactive prompts or runaway retry loops.',
      '- Finding 3 (Q2 Pilot Quality): Introducing Gate 1 deterministic CI checks + Gate 2 Read-Only Blind QA cut broken PR merge rate from **34% to 4.5%**.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_infosec_audit.md'),
    [
      '# Source 4: Enterprise InfoSec Architecture Audit (2026-Q2)',
      '- Risk 1 (Prompt Retention & Hidden Cost): 2 of 4 evaluated SaaS IDE vendors retain prompt telemetry for 30 days unless upgraded to a **$95/seat/month Enterprise Zero-Retention add-on**.',
      '- Risk 2 (Parallel Write Collisions): Uncoordinated multi-agent edits on shared repository branches caused **11 merge-corruption incidents** in 6 weeks until Git Worktree physical isolation + WriteScope path locks were enforced.',
      '- Risk 3 (Unconfined Local CLI): Raw local CLI agents without tool allowlists or writeScope guards risk modifying `.env` or running destructive shell commands.',
      '- Security Recommendation: Enforce Git Worktree + WriteScope isolation for code tasks, disable shell tools for research/content packs, and separate read-only Blind QA from write-enabled workers.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'PROPOSAL_BRIEF.md'),
    [
      '# CTO Decision Dossier Brief: 2026 Enterprise AI Agent Architecture',
      '',
      'Cross-verify all 4 primary sources (`source_vendor_pitch.md`, `source_finops_ledger.csv`, `source_sre_incidents.md`, `source_infosec_audit.md`) and produce:',
      '',
      '## Deliverable 1: `out/evidence_matrix.json`',
      'Exact JSON object with keys:',
      '- `contradictions`: array of at least 5 objects, each containing `id`, `topic`, `vendorClaim`, `groundTruth`, `sources` (array of source filenames), `deltaImpact` covering:',
      '  1. Pricing/Spend ($29 headline vs $184 actual Q1 = 6.3x)',
      '  2. Task Quality (92% self-reported vs 34% broken PR rework, down to 4.5% with Gate 1+2)',
      '  3. Data Retention ($95/seat/mo zero-retention add-on vs "turnkey compliance")',
      '  4. Operational Stability (19 CLI hangs/week on interactive prompts & loops)',
      '  5. Parallel Isolation & Pilot Scope (11 merge collisions in 6 weeks; 78% spend cut to $41/dev/mo caveat: 8-week, 40-engineer backend-only pilot)',
      '- `annualTco120DevsUsd`: exact integers for 120 engineers × 12 months:',
      '  - `vendorHeadline`: `41760` ($29 * 120 * 12)',
      '  - `actualCloudQ1`: `264960` ($184 * 120 * 12)',
      '  - `actualCloudWithZeroRetention`: `401760` (($184 + $95) * 120 * 12)',
      '  - `orchestratedPilotQ2`: `59040` ($41 * 120 * 12)',
      '',
      '## Deliverable 2: `out/tco_and_risks.md`',
      '- Quantitative 120-engineer annual TCO breakdown ($41,760 / $264,960 / $401,760 / $59,040) and concrete security/reliability guardrail table.',
      '',
      '## Deliverable 3: `out/architecture_proposal.md`',
      '- Must contain ALL 5 exact H2 headings:',
      '  - `## Executive Decision`',
      '  - `## Contradictions & Evidence Audit`',
      '  - `## Annual TCO Comparison (120 Engineers)`',
      '  - `## Target Hybrid Architecture & Guardrails`',
      '  - `## Scope Caveats & Rollout Plan`',
      '- Cite exact primary source filenames and grounded metrics ($29, $184, $95, $41, 34%, 4.5%, 19, 11, 78%, $264,960, $401,760, $59,040) plus explicit 8-week / 40-engineer / backend-only pilot caveat.',
      '- ZERO generic AI-fluff clichés ("in this fast-paced digital era", "seamless synergy", "as everyone knows", "in conclusion", "在当今快速发展的数字时代", "众所周知").',
      '',
    ].join('\n'),
    'utf8',
  );

  // Realistic surrounding workspace noise
  writeFileSync(path.join(workspaceDir, 'input', 'legacy_rfp_2024_archive.md'), buildLegacyRfpArchive(), 'utf8');
  writeFileSync(path.join(workspaceDir, 'input', 'meeting_notes_raw.txt'), buildRawMeetingNotes(), 'utf8');

  // Gate 1 deterministic checks for AgentBoss (0 LLM tokens)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-evidence.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "const data = JSON.parse(readFileSync('out/evidence_matrix.json', 'utf8'));",
      'assert.ok(Array.isArray(data.contradictions) && data.contradictions.length >= 5, "Need >=5 contradictions");',
      'for (const c of data.contradictions) {',
      '  assert.ok(c.id && c.topic && c.vendorClaim && c.groundTruth && Array.isArray(c.sources) && c.sources.length >= 1 && c.deltaImpact);',
      '}',
      'assert.equal(data.annualTco120DevsUsd?.vendorHeadline, 41760);',
      'assert.equal(data.annualTco120DevsUsd?.actualCloudQ1, 264960);',
      'assert.equal(data.annualTco120DevsUsd?.actualCloudWithZeroRetention, 401760);',
      'assert.equal(data.annualTco120DevsUsd?.orchestratedPilotQ2, 59040);',
      "console.log('GATE1_EVIDENCE_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-proposal.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "const md = readFileSync('out/architecture_proposal.md', 'utf8');",
      'for (const heading of [',
      "  '## Executive Decision',",
      "  '## Contradictions & Evidence Audit',",
      "  '## Annual TCO Comparison (120 Engineers)',",
      "  '## Target Hybrid Architecture & Guardrails',",
      "  '## Scope Caveats & Rollout Plan',",
      ']) {',
      '  assert.ok(md.includes(heading), `Missing heading: ${heading}`);',
      '}',
      "assert.ok(!/in this fast-paced digital era|seamless synergy|as everyone knows|\\bin conclusion\\b|在当今快速发展的数字时代|众所周知/i.test(md), 'AI fluff detected');",
      'for (const num of [/184/, /41/, /95/, /34%/, /4\\.5%/, /19/, /11/, /264,?960/, /401,?760/, /59,?040/]) {',
      '  assert.match(md, num);',
      '}',
      "console.log('GATE1_PROPOSAL_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  const ptr = (filePath, summary) =>
    summarizeFilePointer({ rootDir: workspaceDir, filePath, summary });

  return {
    id: 'structured-proposal',
    name: 'Structured Proposal',
    nameZh: '结构化方案撰写',
    workspaceDir,
    goal: 'Cross-verify 4 contradictory enterprise sources per input/PROPOSAL_BRIEF.md and produce out/evidence_matrix.json, out/tco_and_risks.md, and out/architecture_proposal.md with exact 120-engineer TCO math, grounded citations, explicit pilot caveats, and zero AI fluff.',
    allWorkspaceFiles: [
      'input/PROPOSAL_BRIEF.md',
      'input/source_vendor_pitch.md',
      'input/source_finops_ledger.csv',
      'input/source_sre_incidents.md',
      'input/source_infosec_audit.md',
      'input/legacy_rfp_2024_archive.md',
      'input/meeting_notes_raw.txt',
    ],
    deliverablePaths: [
      'out/evidence_matrix.json',
      'out/tco_and_risks.md',
      'out/architecture_proposal.md',
    ],
    plan: {
      goal: 'Cross-check contradictory evidence and draft CTO architecture proposal',
      maxConcurrency: 2,
      tasks: [
        {
          id: 'step-1-extract-evidence',
          title: 'Build Contradiction Matrix JSON',
          goal: 'Cross-check all 4 primary sources and write out/evidence_matrix.json with >=5 contradictions and exact annualTco120DevsUsd integers per input/PROPOSAL_BRIEF.md.',
          skillPack: 'deep-research',
          isolation: 'task-sandbox',
          blindQaEnabled: false,
          inputs: [
            ptr('input/PROPOSAL_BRIEF.md', 'Exact JSON schema and TCO math requirements'),
            ptr('input/source_vendor_pitch.md', 'Vendor claims and page 27 fine print'),
            ptr('input/source_finops_ledger.csv', 'Q1 $184 vs Q2 $41 spend & pilot scope'),
            ptr('input/source_sre_incidents.md', '34% rework, 19 hangs/wk, 4.5% pilot'),
            ptr('input/source_infosec_audit.md', '$95 retention add-on, 11 collisions'),
          ],
          writeScope: ['out/evidence_matrix.json'],
          expectedOutputs: [
            { path: 'out/evidence_matrix.json', format: 'json', description: '5+ contradictions & exact 120-dev annual TCO' },
          ],
          acceptanceCriteria: [
            'Covers all 5 contradictions with exact source citations',
            'annualTco120DevsUsd matches 41760, 264960, 401760, 59040 exactly',
          ],
          scriptChecks: [
            { type: 'command', command: 'node', args: ['scripts/verify-evidence.mjs'] },
          ],
        },
        {
          id: 'step-2-tco-risks',
          title: 'Compute Annual TCO & Risk Guardrails',
          goal: 'Using out/evidence_matrix.json, write out/tco_and_risks.md with 120-engineer TCO table and concrete security/operational guardrail mapping.',
          skillPack: 'deep-research',
          dependsOn: ['step-1-extract-evidence'],
          isolation: 'task-sandbox',
          blindQaEnabled: false,
          inputs: [
            ptr('input/PROPOSAL_BRIEF.md', 'Deliverable 2 requirements'),
            ptr('out/evidence_matrix.json', 'Verified contradictions and exact TCO math'),
          ],
          writeScope: ['out/tco_and_risks.md'],
          expectedOutputs: [
            { path: 'out/tco_and_risks.md', format: 'markdown', description: '120-dev TCO table & risk guardrails' },
          ],
          acceptanceCriteria: [
            'Shows exact $41,760, $264,960, $401,760, and $59,040 annual TCO figures',
            'Maps Git Worktree, WriteScope, Watchdog, and Blind QA to audited risks',
          ],
          scriptChecks: [
            { type: 'min_bytes', path: 'out/tco_and_risks.md', minBytes: 300 },
            { type: 'regex_match', path: 'out/tco_and_risks.md', pattern: '401,?760', mustMatch: true },
            { type: 'regex_match', path: 'out/tco_and_risks.md', pattern: '59,?040', mustMatch: true },
          ],
        },
        {
          id: 'step-3-proposal',
          title: 'Draft CTO Architecture Proposal',
          goal: 'Draft out/architecture_proposal.md strictly following all 5 required headings, exact cited metrics, pilot caveats, and zero AI-fluff clichés.',
          skillPack: 'deep-research',
          dependsOn: ['step-2-tco-risks'],
          isolation: 'task-sandbox',
          blindQaEnabled: true,
          inputs: [
            ptr('input/PROPOSAL_BRIEF.md', '5 mandatory headings & anti-fluff constraints'),
            ptr('out/evidence_matrix.json', 'Verified contradiction ledger'),
            ptr('out/tco_and_risks.md', 'Verified TCO & guardrails'),
          ],
          writeScope: ['out/architecture_proposal.md'],
          expectedOutputs: [
            { path: 'out/architecture_proposal.md', format: 'markdown', description: 'Executive CTO architecture decision proposal' },
          ],
          acceptanceCriteria: [
            'Includes all 5 exact H2 headings and cites all 4 source files',
            'States 8-week / 40-engineer backend-only pilot caveat explicitly; zero AI fluff',
          ],
          scriptChecks: [
            { type: 'min_bytes', path: 'out/architecture_proposal.md', minBytes: 700 },
            { type: 'command', command: 'node', args: ['scripts/verify-proposal.mjs'] },
          ],
        },
      ],
    },
  };
}

export const BENCHMARK_TASK_BUILDERS = {
  'code-fix': prepareCodeFixTask,
  'data-cleaning': prepareDataCleaningTask,
  'structured-proposal': prepareStructuredProposalTask,
};

export const BENCHMARK_TASK_IDS = Object.keys(BENCHMARK_TASK_BUILDERS);
