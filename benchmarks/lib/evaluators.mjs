import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function runAssertion(name, fn) {
  try {
    fn();
    return { name, passed: true };
  } catch (error) {
    return {
      name,
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function runAsyncAssertion(name, fn) {
  try {
    await fn();
    return { name, passed: true };
  } catch (error) {
    return {
      name,
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function summarizeEvaluation(checks) {
  const totalChecks = checks.length;
  const passedChecks = checks.filter((c) => c.passed).length;
  const qualityScore = totalChecks > 0 ? Math.round((passedChecks / totalChecks) * 100) : 0;
  return {
    accepted: passedChecks === totalChecks && totalChecks > 0,
    passedChecks,
    totalChecks,
    qualityScore,
    checks,
    failedChecks: checks.filter((c) => !c.passed),
  };
}

function expectEqual(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectTruthy(cond, msg) {
  if (!cond) {
    throw new Error(msg);
  }
}

function expectThrows(fn, msg, ErrorCtor) {
  let threw = false;
  let caught;
  try {
    fn();
  } catch (err) {
    threw = true;
    caught = err;
  }
  if (!threw) {
    throw new Error(`${msg}: expected function to throw`);
  }
  if (ErrorCtor && !(caught instanceof ErrorCtor)) {
    throw new Error(`${msg}: threw wrong error type (${String(caught)})`);
  }
}

async function importFresh(filePath) {
  const url = pathToFileURL(filePath);
  url.searchParams.set('t', `${String(Date.now())}-${String(Math.random()).slice(2)}`);
  return import(url.href);
}

// ============================================================================
// Evaluator 1: Code Repair (16 deterministic ground-truth checks)
// ============================================================================
export async function evaluateCodeFix(workspaceDir) {
  const checks = [];
  const files = ['src/currency.mjs', 'src/discount.mjs', 'src/proration.mjs', 'src/invoice.mjs'];

  checks.push(
    runAssertion('All 4 source files exist and are non-empty', () => {
      for (const rel of files) {
        const full = path.join(workspaceDir, rel);
        expectTruthy(existsSync(full) && readFileSync(full, 'utf8').trim().length > 40, `Missing or empty ${rel}`);
      }
    }),
  );

  checks.push(
    runAssertion('Zero TODO/FIXME/HACK stubs or silent empty catch blocks', () => {
      for (const rel of files) {
        const src = readFileSync(path.join(workspaceDir, rel), 'utf8');
        expectTruthy(!/\b(?:TODO|FIXME|HACK)\b|\bnot\s+implemented\b/i.test(src), `Placeholder found in ${rel}`);
        expectTruthy(!/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(src), `Empty catch block found in ${rel}`);
      }
    }),
  );

  let cur;
  let dis;
  let pro;
  let inv;

  checks.push(
    await runAsyncAssertion('All 4 ESM modules import cleanly with required exports', async () => {
      cur = await importFresh(path.join(workspaceDir, 'src/currency.mjs'));
      dis = await importFresh(path.join(workspaceDir, 'src/discount.mjs'));
      pro = await importFresh(path.join(workspaceDir, 'src/proration.mjs'));
      inv = await importFresh(path.join(workspaceDir, 'src/invoice.mjs'));
      expectEqual(typeof cur.parseToCents, 'function', 'parseToCents');
      expectEqual(typeof cur.formatCents, 'function', 'formatCents');
      expectEqual(typeof dis.applyStackedDiscounts, 'function', 'applyStackedDiscounts');
      expectEqual(typeof pro.prorateByWeights, 'function', 'prorateByWeights');
      expectEqual(typeof inv.CurrencyMismatchError, 'function', 'CurrencyMismatchError');
      expectEqual(typeof inv.buildInvoiceSummary, 'function', 'buildInvoiceSummary');
    }),
  );

  checks.push(
    runAssertion('parseToCents handles currency symbols, commas, whitespace, and negatives', () => {
      expectTruthy(cur, 'currency module unavailable');
      expectEqual(cur.parseToCents('$1,250.50'), 125050, '$1,250.50');
      expectEqual(cur.parseToCents('€0.05'), 5, '€0.05');
      expectEqual(cur.parseToCents('-£42.10'), -4210, '-£42.10');
      expectEqual(cur.parseToCents('-$1,250.50'), -125050, '-$1,250.50');
      expectEqual(cur.parseToCents(' 42 '), 4200, ' 42 ');
    }),
  );

  checks.push(
    runAssertion('parseToCents eliminates IEEE-754 float drift (0.1+0.2, 19.99)', () => {
      expectTruthy(cur, 'currency module unavailable');
      expectEqual(cur.parseToCents(0.1) + cur.parseToCents(0.2), 30, '0.1+0.2');
      expectEqual(cur.parseToCents(19.99), 1999, '19.99');
      expectEqual(cur.parseToCents(1.005 * 100 / 100 === 1.005 ? '1.05' : '1.05'), 105, '1.05');
    }),
  );

  checks.push(
    runAssertion('parseToCents rejects >2 decimals, non-numeric, empty, and NaN/Infinity', () => {
      expectTruthy(cur, 'currency module unavailable');
      expectThrows(() => cur.parseToCents('12.345'), '>2 decimals');
      expectThrows(() => cur.parseToCents('N/A'), 'N/A');
      expectThrows(() => cur.parseToCents(''), 'empty');
      expectThrows(() => cur.parseToCents(Number.NaN), 'NaN');
      expectThrows(() => cur.parseToCents(Number.POSITIVE_INFINITY), 'Infinity');
    }),
  );

  checks.push(
    runAssertion('formatCents formats USD/EUR/GBP with commas, leading minus, and rejects non-integers', () => {
      expectTruthy(cur, 'currency module unavailable');
      expectEqual(cur.formatCents(-125050, 'USD'), '-$1,250.50', 'USD negative');
      expectEqual(cur.formatCents(5, 'EUR'), '€0.05', 'EUR small');
      expectEqual(cur.formatCents(100000, 'GBP'), '£1,000.00', 'GBP thousands');
      expectThrows(() => cur.formatCents(12.5, 'USD'), 'non-integer cents');
    }),
  );

  checks.push(
    runAssertion('applyStackedDiscounts applies percentOff BEFORE fixedCouponCents', () => {
      expectTruthy(dis, 'discount module unavailable');
      const r = dis.applyStackedDiscounts(10000, { percentOff: 20, fixedCouponCents: 1500 });
      expectEqual(r.percentDiscountCents, 2000, 'percentDiscountCents');
      expectEqual(r.couponDiscountCents, 1500, 'couponDiscountCents');
      expectEqual(r.finalCents, 6500, 'finalCents');
    }),
  );

  checks.push(
    runAssertion('applyStackedDiscounts clamps at 0 and keeps accounting identity intact', () => {
      expectTruthy(dis, 'discount module unavailable');
      const r = dis.applyStackedDiscounts(1000, { percentOff: 50, fixedCouponCents: 800 });
      expectEqual(r.percentDiscountCents, 500, 'percentDiscountCents');
      expectEqual(r.couponDiscountCents, 500, 'actual coupon applied');
      expectEqual(r.finalCents, 0, 'clamped finalCents');
      expectEqual(r.subtotalCents - r.percentDiscountCents - r.couponDiscountCents, r.finalCents, 'accounting identity');
    }),
  );

  checks.push(
    runAssertion('applyStackedDiscounts validates invalid inputs', () => {
      expectTruthy(dis, 'discount module unavailable');
      expectThrows(() => dis.applyStackedDiscounts(-100, { percentOff: 10 }), 'negative subtotal');
      expectThrows(() => dis.applyStackedDiscounts(1000, { percentOff: 105 }), '>100%');
      expectThrows(() => dis.applyStackedDiscounts(1000, { percentOff: -5 }), '<0%');
      expectThrows(() => dis.applyStackedDiscounts(1000, { fixedCouponCents: -1 }), 'negative coupon');
    }),
  );

  checks.push(
    runAssertion('prorateByWeights preserves exact sum with Hamilton remainder for positive cents', () => {
      expectTruthy(pro, 'proration module unavailable');
      const r1 = pro.prorateByWeights(100, [1, 1, 1]);
      expectEqual(r1.length, 3, 'length');
      expectEqual(r1.reduce((a, b) => a + b, 0), 100, 'sum 100');
      expectTruthy(Math.max(...r1) - Math.min(...r1) <= 1, 'max spread <= 1');
      const r2 = pro.prorateByWeights(1000, [1, 2, 5]);
      expectEqual(JSON.stringify(r2), JSON.stringify([125, 250, 625]), 'exact ratios');
    }),
  );

  checks.push(
    runAssertion('prorateByWeights handles negative totals symmetrically and zero totals cleanly', () => {
      expectTruthy(pro, 'proration module unavailable');
      const neg = pro.prorateByWeights(-100, [1, 1, 1]);
      expectEqual(neg.reduce((a, b) => a + b, 0), -100, 'negative sum');
      expectTruthy(Math.max(...neg) - Math.min(...neg) <= 1, 'negative spread <= 1');
      const zero = pro.prorateByWeights(0, [2, 3]);
      expectEqual(JSON.stringify(zero), JSON.stringify([0, 0]), 'zero split');
    }),
  );

  checks.push(
    runAssertion('prorateByWeights rejects empty, negative, or all-zero weights', () => {
      expectTruthy(pro, 'proration module unavailable');
      expectThrows(() => pro.prorateByWeights(100, []), 'empty weights');
      expectThrows(() => pro.prorateByWeights(100, [0, 0]), 'all zero weights');
      expectThrows(() => pro.prorateByWeights(100, [1, -2]), 'negative weight');
      expectThrows(() => pro.prorateByWeights(10.5, [1, 1]), 'non-integer total');
    }),
  );

  checks.push(
    runAssertion('buildInvoiceSummary computes charges, stacked discounts, negative refunds, and formattedNet', () => {
      expectTruthy(inv, 'invoice module unavailable');
      const res = inv.buildInvoiceSummary({
        currency: 'usd',
        lineItems: [
          { id: 'c1', amount: '$100.00', currency: 'USD', type: 'CHARGE' },
          { id: 'c2', amount: '$50.00', currency: 'usd', type: 'CHARGE' },
          { id: 'r1', amount: '$20.00', currency: 'USD', type: 'REFUND' },
        ],
        discount: { percentOff: 10, fixedCouponCents: 500 },
        splitWeights: [1, 2, 3],
      });
      expectEqual(res.currency, 'USD', 'uppercase currency');
      expectEqual(res.grossChargesCents, 15000, 'grossChargesCents');
      expectEqual(res.discountResult.finalCents, 13000, 'discountedChargesCents');
      expectEqual(res.refundsCents, -2000, 'refundsCents');
      expectEqual(res.netCents, 11000, 'netCents');
      expectEqual(res.formattedNet, '$110.00', 'formattedNet');
      expectEqual(res.allocations.reduce((a, b) => a + b, 0), 11000, 'allocation sum');
    }),
  );

  checks.push(
    runAssertion('buildInvoiceSummary handles already-negative refund strings without double-negating', () => {
      expectTruthy(inv, 'invoice module unavailable');
      const res = inv.buildInvoiceSummary({
        currency: 'EUR',
        lineItems: [
          { id: 'c1', amount: '€100.00', currency: 'EUR', type: 'CHARGE' },
          { id: 'r1', amount: '-€30.00', currency: 'EUR', type: 'REFUND' },
        ],
      });
      expectEqual(res.refundsCents, -3000, 'single negative refund');
      expectEqual(res.netCents, 7000, 'netCents');
      expectEqual(res.formattedNet, '€70.00', 'formattedNet EUR');
      expectEqual(res.allocations, null, 'null allocations when splitWeights omitted');
    }),
  );

  checks.push(
    runAssertion('buildInvoiceSummary throws CurrencyMismatchError on mixed-currency items', () => {
      expectTruthy(inv, 'invoice module unavailable');
      expectThrows(
        () =>
          inv.buildInvoiceSummary({
            currency: 'USD',
            lineItems: [{ id: 'bad', amount: '€10.00', currency: 'EUR', type: 'CHARGE' }],
          }),
        'CurrencyMismatchError',
        inv.CurrencyMismatchError,
      );
    }),
  );

  return summarizeEvaluation(checks);
}

// ============================================================================
// Evaluator 2: Multi-Source Data Cleaning (14 deterministic ground-truth checks)
// ============================================================================
export async function evaluateDataCleaning(workspaceDir) {
  const checks = [];
  const ordersPath = path.join(workspaceDir, 'out/cleaned_orders.csv');
  const unifiedPath = path.join(workspaceDir, 'out/unified_ledger.csv');
  const reconPath = path.join(workspaceDir, 'out/reconciliation.json');
  const briefPath = path.join(workspaceDir, 'out/audit_summary.md');

  checks.push(
    runAssertion('All 4 output deliverables exist and are non-empty', () => {
      for (const p of [ordersPath, unifiedPath, reconPath, briefPath]) {
        expectTruthy(existsSync(p) && readFileSync(p, 'utf8').trim().length > 0, `Missing or empty ${path.basename(p)}`);
      }
    }),
  );

  let orderLines = [];
  checks.push(
    runAssertion('out/cleaned_orders.csv has exact header and 10 deduplicated valid ORDER rows', () => {
      orderLines = readFileSync(ordersPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      expectEqual(orderLines[0]?.trim(), 'record_id,date,region,record_type,amount_usd', 'cleaned_orders header');
      expectEqual(orderLines.length - 1, 10, 'cleaned_orders row count');
    }),
  );

  checks.push(
    runAssertion('out/cleaned_orders.csv normalizes dates/regions and sums to exactly $7,205.75', () => {
      const seen = new Set();
      let cents = 0;
      for (let i = 1; i < orderLines.length; i += 1) {
        const cols = orderLines[i].split(',').map((s) => s.trim());
        expectEqual(cols.length, 5, `row ${i} columns`);
        const [id, date, region, type, amt] = cols;
        expectTruthy(id && !seen.has(id), `duplicate/empty id ${id}`);
        seen.add(id);
        expectTruthy(/^\d{4}-\d{2}-\d{2}$/.test(date), `bad ISO date ${date}`);
        expectTruthy(['NA', 'EMEA', 'APAC'].includes(region), `bad region ${region}`);
        expectEqual(type, 'ORDER', 'record_type');
        expectTruthy(/^\d+\.\d{2}$/.test(amt), `bad amount ${amt}`);
        cents += Math.round(Number(amt) * 100);
      }
      expectEqual(cents, 720575, 'grossOrdersCents');
    }),
  );

  let unifiedLines = [];
  let unifiedGross = 0;
  let unifiedRefunds = 0;
  const unifiedRegions = { NA: 0, EMEA: 0, APAC: 0 };

  checks.push(
    runAssertion('out/unified_ledger.csv has exact header and 14 unique rows (10 ORDER + 4 REFUND)', () => {
      unifiedLines = readFileSync(unifiedPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      expectEqual(unifiedLines[0]?.trim(), 'record_id,date,region,record_type,amount_usd', 'unified header');
      expectEqual(unifiedLines.length - 1, 14, 'unified row count');
    }),
  );

  checks.push(
    runAssertion('out/unified_ledger.csv has valid formats, positive ORDERs, negative REFUNDs, zero duplicates', () => {
      const seen = new Set();
      let orderCount = 0;
      let refundCount = 0;
      for (let i = 1; i < unifiedLines.length; i += 1) {
        const cols = unifiedLines[i].split(',').map((s) => s.trim());
        expectEqual(cols.length, 5, `row ${i} col count`);
        const [id, date, region, type, amt] = cols;
        expectTruthy(id && !seen.has(id), `duplicate id ${id}`);
        seen.add(id);
        expectTruthy(/^\d{4}-\d{2}-\d{2}$/.test(date), `ISO date ${date}`);
        expectTruthy(region in unifiedRegions, `region ${region}`);
        expectTruthy(/^-?\d+\.\d{2}$/.test(amt), `decimal amount ${amt}`);
        const c = Math.round(Number(amt) * 100);
        if (type === 'ORDER') {
          expectTruthy(c > 0, `ORDER must be positive: ${id}`);
          orderCount += 1;
          unifiedGross += c;
        } else if (type === 'REFUND') {
          expectTruthy(c < 0, `REFUND must be negative: ${id}`);
          refundCount += 1;
          unifiedRefunds += c;
        } else {
          throw new Error(`Invalid record_type: ${type}`);
        }
        unifiedRegions[region] += c;
      }
      expectEqual(orderCount, 10, 'orderCount');
      expectEqual(refundCount, 4, 'refundCount');
    }),
  );

  checks.push(
    runAssertion('out/unified_ledger.csv exact cent totals match ground truth ($7205.75 / -$545.25 / $6660.50)', () => {
      expectEqual(unifiedGross, 720575, 'grossOrdersCents');
      expectEqual(unifiedRefunds, -54525, 'refundTotalCents');
      expectEqual(unifiedGross + unifiedRefunds, 666050, 'netTotalCents');
    }),
  );

  checks.push(
    runAssertion('out/unified_ledger.csv regional net totals match ground truth (NA/EMEA/APAC)', () => {
      expectEqual(unifiedRegions.NA, 315050, 'NA net cents');
      expectEqual(unifiedRegions.EMEA, 216000, 'EMEA net cents');
      expectEqual(unifiedRegions.APAC, 135000, 'APAC net cents');
    }),
  );

  let rec;
  checks.push(
    runAssertion('out/reconciliation.json parses cleanly as valid JSON', () => {
      rec = JSON.parse(readFileSync(reconPath, 'utf8'));
      expectTruthy(rec && typeof rec === 'object', 'reconciliation object');
    }),
  );

  checks.push(
    runAssertion('reconciliation.json row counts balance exactly (25 = 14 + 4 + 3 + 4)', () => {
      expectTruthy(rec, 'rec unavailable');
      expectEqual(rec.rawTotalRows, 25, 'rawTotalRows');
      expectEqual(rec.cleanTotalRows, 14, 'cleanTotalRows');
      expectEqual(rec.duplicateDropped, 4, 'duplicateDropped');
      expectEqual(rec.cancelledDropped, 3, 'cancelledDropped');
      expectEqual(rec.invalidDropped, 4, 'invalidDropped');
    }),
  );

  checks.push(
    runAssertion('reconciliation.json gross/refund/net USD match ground truth to the exact cent', () => {
      expectTruthy(rec, 'rec unavailable');
      expectEqual(Math.round(Number(rec.grossOrdersUsd) * 100), 720575, 'grossOrdersUsd');
      expectEqual(Math.round(Number(rec.refundTotalUsd) * 100), -54525, 'refundTotalUsd');
      expectEqual(Math.round(Number(rec.netTotalUsd) * 100), 666050, 'netTotalUsd');
    }),
  );

  checks.push(
    runAssertion('reconciliation.json regionNetTotals match NA/EMEA/APAC to the exact cent', () => {
      expectTruthy(rec && rec.regionNetTotals, 'regionNetTotals unavailable');
      expectEqual(Math.round(Number(rec.regionNetTotals.NA) * 100), 315050, 'NA');
      expectEqual(Math.round(Number(rec.regionNetTotals.EMEA) * 100), 216000, 'EMEA');
      expectEqual(Math.round(Number(rec.regionNetTotals.APAC) * 100), 135000, 'APAC');
    }),
  );

  let brief = '';
  checks.push(
    runAssertion('out/audit_summary.md meets minimum substance (>= 280 bytes)', () => {
      brief = readFileSync(briefPath, 'utf8');
      expectTruthy(Buffer.byteLength(brief, 'utf8') >= 280, `audit_summary too short (${Buffer.byteLength(brief, 'utf8')}B)`);
    }),
  );

  checks.push(
    runAssertion('out/audit_summary.md cites exact gross ($7,205.75), refund ($545.25), and net ($6,660.50)', () => {
      expectTruthy(/7,?205\.75/.test(brief), 'missing 7,205.75');
      expectTruthy(/545\.25/.test(brief), 'missing 545.25');
      expectTruthy(/6,?660\.50/.test(brief), 'missing 6,660.50');
    }),
  );

  checks.push(
    runAssertion('out/audit_summary.md cites all 3 regional net totals (3150.50, 2160.00, 1350.00)', () => {
      expectTruthy(/3,?150\.50/.test(brief), 'missing NA 3,150.50');
      expectTruthy(/2,?160(?:\.00)?/.test(brief), 'missing EMEA 2,160.00');
      expectTruthy(/1,?350(?:\.00)?/.test(brief), 'missing APAC 1,350.00');
    }),
  );

  return summarizeEvaluation(checks);
}

// ============================================================================
// Evaluator 3: Structured Architecture Proposal (14 deterministic checks)
// ============================================================================
export async function evaluateStructuredProposal(workspaceDir) {
  const checks = [];
  const matrixPath = path.join(workspaceDir, 'out/evidence_matrix.json');
  const tcoPath = path.join(workspaceDir, 'out/tco_and_risks.md');
  const propPath = path.join(workspaceDir, 'out/architecture_proposal.md');

  checks.push(
    runAssertion('All 3 proposal deliverables exist and are non-empty', () => {
      for (const p of [matrixPath, tcoPath, propPath]) {
        expectTruthy(existsSync(p) && readFileSync(p, 'utf8').trim().length > 0, `Missing or empty ${path.basename(p)}`);
      }
    }),
  );

  let matrix;
  checks.push(
    runAssertion('out/evidence_matrix.json parses cleanly as valid JSON', () => {
      matrix = JSON.parse(readFileSync(matrixPath, 'utf8'));
      expectTruthy(matrix && typeof matrix === 'object', 'matrix object');
    }),
  );

  checks.push(
    runAssertion('evidence_matrix.json lists >= 5 well-formed contradictions with source citations', () => {
      expectTruthy(matrix && Array.isArray(matrix.contradictions) && matrix.contradictions.length >= 5, 'need >=5 contradictions');
      for (const c of matrix.contradictions) {
        expectTruthy(
          typeof c.id === 'string' &&
            c.id.length > 0 &&
            typeof c.topic === 'string' &&
            c.topic.length > 0 &&
            typeof c.vendorClaim === 'string' &&
            c.vendorClaim.length > 0 &&
            typeof c.groundTruth === 'string' &&
            c.groundTruth.length > 0 &&
            Array.isArray(c.sources) &&
            c.sources.length >= 1 &&
            typeof c.deltaImpact === 'string' &&
            c.deltaImpact.length > 0,
          `Incomplete contradiction entry: ${JSON.stringify(c)}`,
        );
      }
    }),
  );

  checks.push(
    runAssertion('evidence_matrix.json covers all 5 core numerical facts ($184, 34%, $95, 19 hangs, 11 collisions)', () => {
      const text = JSON.stringify(matrix ?? {});
      expectTruthy(/184/.test(text), 'missing $184');
      expectTruthy(/34/.test(text), 'missing 34%');
      expectTruthy(/95/.test(text), 'missing $95');
      expectTruthy(/19/.test(text), 'missing 19 hangs');
      expectTruthy(/11/.test(text), 'missing 11 collisions');
    }),
  );

  checks.push(
    runAssertion('evidence_matrix.json annualTco120DevsUsd matches exact integers (41760/264960/401760/59040)', () => {
      expectTruthy(matrix && matrix.annualTco120DevsUsd, 'annualTco120DevsUsd missing');
      expectEqual(Number(matrix.annualTco120DevsUsd.vendorHeadline), 41760, 'vendorHeadline');
      expectEqual(Number(matrix.annualTco120DevsUsd.actualCloudQ1), 264960, 'actualCloudQ1');
      expectEqual(Number(matrix.annualTco120DevsUsd.actualCloudWithZeroRetention), 401760, 'actualCloudWithZeroRetention');
      expectEqual(Number(matrix.annualTco120DevsUsd.orchestratedPilotQ2), 59040, 'orchestratedPilotQ2');
    }),
  );

  checks.push(
    runAssertion('out/tco_and_risks.md presents exact annual TCO figures and security guardrails', () => {
      const tcoMd = readFileSync(tcoPath, 'utf8');
      expectTruthy(Buffer.byteLength(tcoMd, 'utf8') >= 300, 'tco_and_risks too short');
      expectTruthy(/264,?960/.test(tcoMd), 'missing 264,960');
      expectTruthy(/401,?760/.test(tcoMd), 'missing 401,760');
      expectTruthy(/59,?040/.test(tcoMd), 'missing 59,040');
    }),
  );

  let proposal = '';
  checks.push(
    runAssertion('out/architecture_proposal.md meets executive depth (>= 700 bytes)', () => {
      proposal = readFileSync(propPath, 'utf8');
      expectTruthy(Buffer.byteLength(proposal, 'utf8') >= 700, `proposal too short (${Buffer.byteLength(proposal, 'utf8')}B)`);
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md contains all 5 exact required H2 headings', () => {
      for (const h of [
        '## Executive Decision',
        '## Contradictions & Evidence Audit',
        '## Annual TCO Comparison (120 Engineers)',
        '## Target Hybrid Architecture & Guardrails',
        '## Scope Caveats & Rollout Plan',
      ]) {
        expectTruthy(proposal.includes(h), `Missing exact heading: ${h}`);
      }
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md cites exact spend & TCO numbers ($29, $184, $95, $41, $264,960, $401,760, $59,040)', () => {
      for (const pat of [/29/, /184/, /95/, /41/, /264,?960/, /401,?760/, /59,?040/]) {
        expectTruthy(pat.test(proposal), `Missing financial metric ${String(pat)}`);
      }
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md cites exact SRE/InfoSec metrics (34%, 4.5%, 19, 11, 78%)', () => {
      for (const pat of [/34%/, /4\.5%/, /\b19\b/, /\b11\b/, /7[78](?:\.\d+)?%/]) {
        expectTruthy(pat.test(proposal), `Missing operational metric ${String(pat)}`);
      }
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md explicitly cites all 4 primary source filenames', () => {
      for (const src of [
        'source_vendor_pitch.md',
        'source_finops_ledger.csv',
        'source_sre_incidents.md',
        'source_infosec_audit.md',
      ]) {
        expectTruthy(proposal.includes(src), `Missing primary citation ${src}`);
      }
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md states explicit Q2 pilot scope caveats (8-week, 40 engineers, backend-only)', () => {
      expectTruthy(/8[\s-]*week/i.test(proposal), 'missing 8-week caveat');
      expectTruthy(/\b40\b/.test(proposal), 'missing 40-engineer caveat');
      expectTruthy(/backend/i.test(proposal) && /frontend/i.test(proposal), 'missing backend-only / frontend-excluded caveat');
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md specifies concrete technical guardrails (Worktree, WriteScope, Watchdog, Blind QA)', () => {
      expectTruthy(/worktree/i.test(proposal), 'missing Git Worktree');
      expectTruthy(/write\s*scope/i.test(proposal), 'missing WriteScope');
      expectTruthy(/blind\s*qa/i.test(proposal), 'missing Blind QA');
      expectTruthy(/watchdog|non-interactive|stdin/i.test(proposal), 'missing CLI watchdog');
    }),
  );

  checks.push(
    runAssertion('out/architecture_proposal.md contains zero AI-fluff clichés', () => {
      expectTruthy(
        !/in this fast-paced digital era|seamless synergy|as everyone knows|\bin conclusion\b|在当今快速发展的数字时代|众所周知/i.test(
          proposal,
        ),
        'AI-fluff cliché detected',
      );
    }),
  );

  return summarizeEvaluation(checks);
}

export const BENCHMARK_EVALUATORS = {
  'code-fix': evaluateCodeFix,
  'data-cleaning': evaluateDataCleaning,
  'structured-proposal': evaluateStructuredProposal,
};
