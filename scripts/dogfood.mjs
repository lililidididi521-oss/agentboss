#!/usr/bin/env node
/**
 * AgentBoss Real End-to-End Dogfooding Acceptance Suite (3 Cross-Domain Tasks)
 *
 * Domains:
 *   1. Software Engineering (software-engineering, Git Worktree physical isolation + real `node --test`)
 *   2. Tabular Data Cleaning (tabular-data-cleaning, dirty Q3 CSV invoice cleaning + exact cent reconciliation)
 *   3. Deep Research & Structured Proposal (deep-research, parallel multi-track evidence + contradiction cross-check)
 *
 * Usage:
 *   node scripts/dogfood.mjs                       # Auto-detect API keys or AGENTBOSS_ENGINE from .env
 *   node scripts/dogfood.mjs --mode api            # Force standard LLM API mode (Tier-1 + Tier-2 from .env)
 *   node scripts/dogfood.mjs --mode cli            # Force local Claude CLI mode (Tier-1=haiku, Tier-2=sonnet)
 *   node scripts/dogfood.mjs --mode hybrid         # API for Planner/Blind QA + local Claude CLI for Workers
 *   node scripts/dogfood.mjs --tasks 1,2,3         # Select subset of domains (1, 2, 3)
 *   node scripts/dogfood.mjs --check-env           # Validate .env / CLI readiness without spending tokens
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApiWorkerAdapter,
  BattleReportCollector,
  BlindQaVerifier,
  BudgetLedger,
  CliLlmClient,
  CliWorkerAdapter,
  DeterministicOrchestrator,
  ModelRouter,
  ScriptGateVerifier,
  TaskPlanner,
  TerminalDashboard,
  UnifiedLlmClient,
  createSkillPackRegistry,
  generateRunId,
  isCommandAvailable,
  loadConfig,
  mergeConfig,
  renderBattleReport,
  resolveModelApiKey,
  resolveWindowsCmdShim,
  summarizeFilePointer,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseCliArgs(argv) {
  let mode = 'auto';
  let tasks = [1, 2, 3];
  let maxUsdOverride;
  let checkEnvOnly = false;
  let color = process.stdout.isTTY === true && !process.env['NO_COLOR'];
  let cliPresetOverride;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) {
      mode = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (arg === '--cli-preset' && argv[i + 1]) {
      cliPresetOverride = argv[i + 1].trim();
      i += 1;
    } else if (arg === '--tasks' && argv[i + 1]) {
      tasks = argv[i + 1]
        .split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => n === 1 || n === 2 || n === 3);
      i += 1;
    } else if (arg === '--max-usd' && argv[i + 1]) {
      const num = Number(argv[i + 1]);
      if (Number.isFinite(num) && num > 0) {
        maxUsdOverride = num;
      }
      i += 1;
    } else if (arg === '--check-env') {
      checkEnvOnly = true;
    } else if (arg === '--no-color') {
      color = false;
    }
  }

  return { mode, tasks, maxUsdOverride, checkEnvOnly, color, cliPresetOverride };
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

// ============================================================================
// Domain 1 Fixture: Isolated Real Git Repo for Software Engineering Task
// ============================================================================
function prepareTask1Workspace(workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'tests'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });

  writeFileSync(
    path.join(workspaceDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dogfood-money-ledger',
        version: '1.0.0',
        type: 'module',
        scripts: {
          test: 'node --test tests/money-ledger.test.mjs',
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, '.gitignore'),
    '.agentboss/\nnode_modules/\n',
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'SPEC_MODULE.md'),
    [
      '# Money Ledger Module Specification',
      '',
      'Implement `src/money-ledger.mjs` (pure ESM, zero external dependencies) exporting 4 functions:',
      '1. `parseToCents(raw)`: accepts string or finite number (e.g. `"$1,250.50"`, `"¥880.00"`, `"-150.25"`, `" 42 "`, `0.1`, `"€0.05"`).',
      '   - Must parse via decimal string arithmetic (zero IEEE-754 floating-point drift on 0.1+0.2, 19.99*100, etc.).',
      '   - Must throw Error on empty/non-numeric strings, NaN/Infinity, >2 decimal places (e.g. `"12.345"`), or unsafe integer cents.',
      '2. `formatCents(cents, currency = "USD")`: formats integer cents with currency symbol (`USD`->`$`, `CNY`->`¥`, `EUR`->`€`), thousands separators, 2 decimal places, and leading minus sign (`-$1,250.50`). Must throw if `cents` is not a safe integer.',
      '3. `allocateByWeights(totalCents, weights)`: splits integer `totalCents` (positive, zero, or negative) across positive weight numbers using Largest Remainder Method (Hamilton method) so `sum(result) === totalCents` ALWAYS holds with zero rounding loss. Reject empty weights, negative/NaN weights, or all-zero weights.',
      '4. `reconcileByCurrency(entries)`: given array of `{ id, amount, currency }`, parses each `amount` via `parseToCents`, groups by uppercase currency code, and returns `{ totalsByCurrency: Record<string, number>, formattedTotals: Record<string, string>, count: number }`. Rejects non-array input or invalid entry.',
      '',
      'Implement comprehensive edge-case tests in `tests/money-ledger.test.mjs` using `node:test` and `node:assert/strict` (at least 8 `it(...)` test cases covering negative values, currency symbols, float precision traps, Hamilton remainder split, and invalid input rejections).',
      '',
    ].join('\n'),
    'utf8',
  );

  // Deterministic Tier-0 Gate 1 Verifier A (runs on Step 1: src/money-ledger.mjs)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-ledger-module.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { pathToFileURL } from 'node:url';",
      "import path from 'node:path';",
      '',
      "const modPath = path.resolve(process.cwd(), 'src/money-ledger.mjs');",
      'const mod = await import(pathToFileURL(modPath).href);',
      '',
      "for (const fn of ['parseToCents', 'formatCents', 'allocateByWeights', 'reconcileByCurrency']) {",
      "  assert.equal(typeof mod[fn], 'function', `Missing exported function: ${fn}`);",
      '}',
      '',
      '// Exact parsing & float precision guards',
      "assert.equal(mod.parseToCents('$1,250.50'), 125050);",
      "assert.equal(mod.parseToCents('¥880.00'), 88000);",
      "assert.equal(mod.parseToCents('-150.25'), -15025);",
      "assert.equal(mod.parseToCents(' 42 '), 4200);",
      'assert.equal(mod.parseToCents(0.1) + mod.parseToCents(0.2), 30);',
      'assert.equal(mod.parseToCents(19.99), 1999);',
      "assert.throws(() => mod.parseToCents('12.345'));",
      "assert.throws(() => mod.parseToCents('N/A'));",
      "assert.throws(() => mod.parseToCents(''));",
      '',
      '// Exact formatting',
      "assert.equal(mod.formatCents(-125050, 'USD'), '-$1,250.50');",
      "assert.equal(mod.formatCents(88000, 'CNY'), '¥880.00');",
      "assert.equal(mod.formatCents(5, 'EUR'), '€0.05');",
      "assert.throws(() => mod.formatCents(12.5, 'USD'));",
      '',
      '// Exact Hamilton remainder split (zero cent drift)',
      'const s1 = mod.allocateByWeights(100, [1, 1, 1]);',
      'assert.equal(s1.length, 3);',
      'assert.equal(s1.reduce((a, b) => a + b, 0), 100);',
      'assert.ok(Math.max(...s1) - Math.min(...s1) <= 1);',
      'const sNeg = mod.allocateByWeights(-100, [1, 1, 1]);',
      'assert.equal(sNeg.reduce((a, b) => a + b, 0), -100);',
      'assert.throws(() => mod.allocateByWeights(100, []));',
      'assert.throws(() => mod.allocateByWeights(100, [0, 0]));',
      'assert.throws(() => mod.allocateByWeights(100, [1, -2]));',
      '',
      '// Exact reconciliation',
      'const rec = mod.reconcileByCurrency([',
      "  { id: '1', amount: '$0.10', currency: 'usd' },",
      "  { id: '2', amount: '$0.20', currency: 'USD' },",
      "  { id: '3', amount: '¥100.50', currency: 'CNY' },",
      ']);',
      'assert.equal(rec.totalsByCurrency.USD, 30);',
      'assert.equal(rec.totalsByCurrency.CNY, 10050);',
      "assert.equal(rec.formattedTotals.USD, '$0.30');",
      'assert.equal(rec.count, 3);',
      "console.log('GATE1_LEDGER_MODULE_CONTRACT_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  // Deterministic Tier-0 Gate 1 Verifier B (runs on Step 2: tests/money-ledger.test.mjs)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-ledger-tests.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import path from 'node:path';",
      '',
      "const testPath = path.resolve(process.cwd(), 'tests/money-ledger.test.mjs');",
      "const testSrc = readFileSync(testPath, 'utf8');",
      "const testMatches = testSrc.match(/\\b(?:it|test)\\s*\\(/g) ?? [];",
      'assert.ok(testMatches.length >= 6, `Expected at least 6 unit tests, found ${testMatches.length}`);',
      "console.log(`GATE1_LEDGER_TESTS_COUNT_OK (${testMatches.length} tests)`);",
      '',
    ].join('\n'),
    'utf8',
  );

  // Initialize isolated Git repo so AgentBoss genuinely uses GitWorktreeManager!
  runGit(workspaceDir, ['init', '-b', 'main']);
  runGit(workspaceDir, ['config', 'user.name', 'AgentBoss Dogfood']);
  runGit(workspaceDir, ['config', 'user.email', 'dogfood@agentboss.local']);
  runGit(workspaceDir, ['add', '.']);
  runGit(workspaceDir, ['commit', '-m', 'chore: initialize dogfood task1 repo']);

  return {
    workspaceDir,
    specPointer: summarizeFilePointer({
      rootDir: workspaceDir,
      filePath: 'SPEC_MODULE.md',
      summary: 'Spec for src/money-ledger.mjs (4 currency/split functions + edge tests)',
    }),
  };
}

// ============================================================================
// Domain 2 Fixture: Dirty Q3 Invoice CSV + Ground-Truth Reconciliation Verifier
// ============================================================================
function prepareTask2Workspace(workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(path.join(workspaceDir, 'input'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });

  // 22 raw rows:
  // - 14 unique valid rows (13 positive charges + 1 negative refund/credit memo)
  // - 3 duplicate rows (INV-1002 x1 dup, INV-1007 x2 dups)
  // - 2 cancelled/void rows (INV-1005 CANCELLED, INV-1013 VOID)
  // - 3 invalid/corrupt rows (INV-1009 N/A amount, INV-1012 missing dept, INV-1015 invalid-date)
  // Exact ground truth (all USD):
  //   Engineering: 1250.50 + 480.00 + 320.50 + 610.25 - 150.00 + 890.00 = 3401.25 (6 rows, incl -150.00 refund)
  //   Marketing  : 750.00 + 425.75 + 1120.00 = 2295.75 (3 rows)
  //   Sales      : 310.00 + 945.50 + 515.00 = 1770.50 (3 rows)
  //   Operations : 280.40 + 640.60 = 921.00 (2 rows)
  //   Grand Net Total: 3401.25 + 2295.75 + 1770.50 + 921.00 = 8388.50 (838850 cents)
  //   Gross Positive : 8538.50, Refunds Total: -150.00
  const rawCsvLines = [
    'invoice_id,date,department,vendor,amount,status',
    'INV-1001,2026/07/03, engineering ,CloudHost Inc,"$1,250.50",PAID',
    'INV-1002,2026-07-05,Marketing,AdPulse Media,$750.00,paid',
    'INV-1002,2026-07-05, Marketing ,AdPulse Media,"$750.00",PAID',
    'INV-1003,07-08-2026,ENGINEERING,DevTools Pro,480,PAID',
    'INV-1004,2026-07-10, sales ,CRM Suite,310.00,PAID',
    'INV-1005,2026-07-12,Operations,OfficeSupply Co,$199.99,CANCELLED',
    'INV-1006,2026.07.15,Engineering,CI Runner Cloud, 320.5 ,PAID',
    'INV-1007,2026-07-18,SALES,LeadGen Analytics,$945.50,PAID',
    'INV-1007,2026-07-18,sales,LeadGen Analytics,945.5,paid',
    'INV-1007,2026/07/18,Sales,LeadGen Analytics,$945.50,PAID',
    'INV-1008,2026-07-21,marketing,DesignStudio,"$425.75",PAID',
    'INV-1009,2026-07-23,Engineering,GhostVendor,N/A,PAID',
    'INV-1010,2026-07-25,OPERATIONS,Logistics Hub,$280.40,PAID',
    'INV-1011,2026-07-28,Engineering,CloudHost Inc,-$150.00,REFUND',
    'INV-1012,2026-08-01,,UnknownSaaS,$500.00,PAID',
    'INV-1013,2026-08-03,Sales,CancelledEvent,"$1,400.00",VOID',
    'INV-1014,2026/08/06,engineering,ObservabilityHQ,610.25,PAID',
    'INV-1015,invalid-date,Marketing,BrokenDate Co,$215.00,PAID',
    'INV-1016,2026-08-11,Marketing,VideoAds Corp,"$1,120.00",PAID',
    'INV-1017,08-14-2026,Sales,TravelDesk,$515,PAID',
    'INV-1018,2026-08-19,operations,SecurityAudit LLC,$640.60,PAID',
    'INV-1019,2026-08-24,ENGINEERING,GPU Compute Lab,$890.00,PAID',
    '',
  ].join('\n');

  writeFileSync(path.join(workspaceDir, 'input', 'raw_invoices_2026q3.csv'), rawCsvLines, 'utf8');

  writeFileSync(
    path.join(workspaceDir, 'input', 'CLEANING_RULES.md'),
    [
      '# Q3 Invoice Cleaning & Reconciliation Rules',
      '',
      'Input file: `input/raw_invoices_2026q3.csv` (22 data rows).',
      '1. Deduplicate by `invoice_id` (keep first valid occurrence; drop repeated `invoice_id` rows as duplicates).',
      '2. Exclude `CANCELLED` and `VOID` status rows from `out/cleaned_invoices.csv` (count them as `cancelledDropped`).',
      '3. Exclude rows with missing `department`, unparseable/non-numeric `amount` (`N/A`), or invalid dates (`invalid-date`) (count them as `invalidDropped`).',
      '4. Normalize valid rows:',
      '   - `date`: ISO-8601 `YYYY-MM-DD` (interpret `MM-DD-YYYY` like `07-08-2026` as `2026-07-08`, replace `/` and `.` with `-`).',
      '   - `department`: Title Case (`Engineering`, `Marketing`, `Sales`, `Operations`).',
      '   - `amount_usd`: plain decimal string with 2 decimal places (no `$`, no commas, preserve negative `-150.00` for `REFUND`).',
      '   - `status`: UPPERCASE (`PAID` or `REFUND`).',
      '5. Output files:',
      '   - `out/cleaned_invoices.csv` with exact headers: `invoice_id,date,department,vendor,amount_usd,status`',
      '   - `out/reconciliation.json` with exact keys: `rawRowCount`, `cleanRowCount`, `duplicateDropped`, `cancelledDropped`, `invalidDropped`, `netTotalUsd`, `grossSpendUsd`, `refundTotalUsd`, `departmentTotals` (map of department -> net USD number)',
      '   - `out/executive_brief.md` concise Chinese/English executive financial brief explaining anomalies found, exact reconciled totals, and department spend breakdown.',
      '6. Workspace hygiene: perform any script calculations inline (e.g. `node -e "..."`) without leaving temporary files outside your declared `writeScope`.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Deterministic Tier-0 Gate 1 Verifier A (runs on Step 1: out/cleaned_invoices.csv)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-cleaned-csv.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import path from 'node:path';",
      '',
      "const csvPath = path.resolve(process.cwd(), 'out/cleaned_invoices.csv');",
      "const rawCsv = readFileSync(csvPath, 'utf8').trim();",
      "const lines = rawCsv.split(/\\r?\\n/).filter((l) => l.trim().length > 0);",
      'assert.ok(lines.length >= 2, "cleaned_invoices.csv must contain header + data rows");',
      '',
      "const headers = lines[0].split(',').map((h) => h.trim());",
      "assert.deepEqual(headers, ['invoice_id', 'date', 'department', 'vendor', 'amount_usd', 'status']);",
      '',
      'const seenIds = new Set();',
      'const deptCents = new Map();',
      'let netCents = 0;',
      'let grossCents = 0;',
      'let refundCents = 0;',
      '',
      'for (let i = 1; i < lines.length; i += 1) {',
      "  const cols = lines[i].split(',').map((c) => c.trim());",
      '  assert.equal(cols.length, 6, `Row ${i + 1} must have 6 columns`);',
      '  const [id, date, dept, vendor, amtStr, status] = cols;',
      '  assert.ok(id && !seenIds.has(id), `Duplicate or empty invoice_id: ${id}`);',
      '  seenIds.add(id);',
      '  assert.match(date, /^\\d{4}-\\d{2}-\\d{2}$/, `Invalid ISO date: ${date}`);',
      '  assert.ok(["Engineering", "Marketing", "Sales", "Operations"].includes(dept), `Unnormalized department: ${dept}`);',
      '  assert.ok(vendor.length > 0, "Empty vendor");',
      '  assert.match(amtStr, /^-?\\d+\\.\\d{2}$/, `Unnormalized amount_usd: ${amtStr}`);',
      '  assert.ok(status === "PAID" || status === "REFUND", `Invalid status in clean table: ${status}`);',
      '  const cents = Math.round(Number(amtStr) * 100);',
      '  netCents += cents;',
      '  if (cents >= 0) grossCents += cents; else refundCents += cents;',
      '  deptCents.set(dept, (deptCents.get(dept) ?? 0) + cents);',
      '}',
      '',
      'assert.equal(seenIds.size, 14, `Expected exactly 14 clean rows, got ${seenIds.size}`);',
      'assert.equal(netCents, 838850, `Expected net total 8388.50 USD, got ${netCents / 100}`);',
      'assert.equal(grossCents, 853850, `Expected gross spend 8538.50 USD, got ${grossCents / 100}`);',
      'assert.equal(refundCents, -15000, `Expected refund total -150.00 USD, got ${refundCents / 100}`);',
      'assert.equal(deptCents.get("Engineering"), 340125, "Engineering subtotal mismatch");',
      'assert.equal(deptCents.get("Marketing"), 229575, "Marketing subtotal mismatch");',
      'assert.equal(deptCents.get("Sales"), 177050, "Sales subtotal mismatch");',
      'assert.equal(deptCents.get("Operations"), 92100, "Operations subtotal mismatch");',
      "console.log('GATE1_CLEANED_CSV_EXACT_MATCH_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  // Deterministic Tier-0 Gate 1 Verifier B (runs on Step 2: out/reconciliation.json)
  writeFileSync(
    path.join(workspaceDir, 'scripts', 'verify-invoices.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import path from 'node:path';",
      '',
      "const jsonPath = path.resolve(process.cwd(), 'out/reconciliation.json');",
      "const rec = JSON.parse(readFileSync(jsonPath, 'utf8'));",
      'assert.equal(rec.rawRowCount, 22, "rawRowCount must be 22");',
      'assert.equal(rec.cleanRowCount, 14, "cleanRowCount must be 14");',
      'assert.equal(rec.duplicateDropped, 3, "duplicateDropped must be 3");',
      'assert.equal(rec.cancelledDropped, 2, "cancelledDropped must be 2");',
      'assert.equal(rec.invalidDropped, 3, "invalidDropped must be 3");',
      'assert.equal(rec.cleanRowCount + rec.duplicateDropped + rec.cancelledDropped + rec.invalidDropped, rec.rawRowCount, "Row balance equation failed");',
      'assert.equal(Math.round(Number(rec.netTotalUsd) * 100), 838850, "JSON netTotalUsd mismatch");',
      'assert.equal(Math.round(Number(rec.grossSpendUsd) * 100), 853850, "JSON grossSpendUsd mismatch");',
      'assert.equal(Math.round(Number(rec.refundTotalUsd) * 100), -15000, "JSON refundTotalUsd mismatch");',
      'assert.equal(Math.round(Number(rec.departmentTotals?.Engineering) * 100), 340125, "JSON Engineering mismatch");',
      'assert.equal(Math.round(Number(rec.departmentTotals?.Marketing) * 100), 229575, "JSON Marketing mismatch");',
      'assert.equal(Math.round(Number(rec.departmentTotals?.Sales) * 100), 177050, "JSON Sales mismatch");',
      'assert.equal(Math.round(Number(rec.departmentTotals?.Operations) * 100), 92100, "JSON Operations mismatch");',
      "console.log('GATE1_INVOICE_RECONCILIATION_EXACT_MATCH_OK');",
      '',
    ].join('\n'),
    'utf8',
  );

  return {
    workspaceDir,
    csvPointer: summarizeFilePointer({
      rootDir: workspaceDir,
      filePath: 'input/raw_invoices_2026q3.csv',
      summary: '22-row dirty Q3 CSV invoices with duplicates, bad dates, N/A, voids',
    }),
    rulesPointer: summarizeFilePointer({
      rootDir: workspaceDir,
      filePath: 'input/CLEANING_RULES.md',
      summary: 'Normalization, dedup, schema, and reconciliation JSON rules',
    }),
  };
}

// ============================================================================
// Domain 3 Fixture: Contradictory Industry Evidence Pack for Deep Research
// ============================================================================
function prepareTask3Workspace(workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(path.join(workspaceDir, 'input'), { recursive: true });
  mkdirSync(path.join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(path.join(workspaceDir, '.agentboss', 'skill-packs', 'deep-research'), {
    recursive: true,
  });

  // Project-level Skill Pack override (SPEC §10.1): allows citing both live HTTP(S) URLs
  // and local primary input/*.md audit documents while still running Gate 1 urls_alive!
  writeFileSync(
    path.join(workspaceDir, '.agentboss', 'skill-packs', 'deep-research', 'pack.yaml'),
    [
      'id: deep-research',
      'name: Deep Research & Multi-Source Cross-Verification',
      'description: Conducts parallel evidence gathering, contradiction cross-checking, and structured proposal drafting with live URL verification and anti-hallucination blind audits.',
      'version: 1.0.0',
      'defaultTier: tier-1',
      'defaultEngine: api',
      'isolation: task-sandbox',
      'allowedTools:',
      '  - read_file',
      '  - write_file',
      '  - list_dir',
      '  - web_search',
      '  - web_fetch',
      'mcpServers: []',
      'scriptChecks:',
      '  - type: min_bytes',
      '    target: "@format:markdown"',
      '    minBytes: 180',
      '  - type: urls_alive',
      '    target: "@format:markdown"',
      '    minUrls: 0',
      'blindQaChecklist:',
      '  - Every factual claim, metric, or cost figure explicitly cites its exact source (input/source_*.md or a verified live HTTP(S) URL).',
      '  - Zero fabricated citations, invented statistics, dead links, or unsupported extrapolations.',
      '  - Conflicting evidence and numerical discrepancies between sources are called out explicitly with root-cause analysis rather than glossed over.',
      '  - Writing is crisp, concrete, structured, and free of generic AI-fluff filler.',
      '  - Scope boundaries, pilot caveats, and operational risks are stated transparently.',
      'maxRetries: 2',
      'blindQaEnabled: true',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(workspaceDir, '.agentboss', 'skill-packs', 'deep-research', 'SKILL.md'),
    [
      'Read assigned input/*.md primary sources (and optionally verify live public facts via web tools without fabricating URLs).',
      'Cite every number to its exact source file or verified URL, highlight numerical contradictions explicitly, and avoid generic filler.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_a_vendor_whitepaper.md'),
    [
      '# Source A: CloudIDE-Pro 2026 Enterprise Whitepaper (Vendor Marketing)',
      '- Claim 1 (Productivity): Adopting CloudIDE-Pro all-in-one hosted coding agents boosts engineering throughput by **68%** within 30 days.',
      '- Claim 2 (Pricing): Predictable flat pricing at **$29/developer/month** for unlimited autonomous agent workflows.',
      '- Claim 3 (Security): Enterprise-ready zero-trust cloud sandbox with automated compliance certification.',
      '- Claim 4 (Autonomy): Full end-to-end feature completion with **92% self-reported task success rate**.',
      '- Footnote (Page 27, fine print): Productivity metric was measured on 18 greenfield single-file CRUD demos; flat $29/seat tier caps fast-model requests at 500/month before metered overage billing kicks in; success rate is self-reported by the agent ending its chat turn without CI verification.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_b_enterprise_finops_report.md'),
    [
      '# Source B: FinTechCo Q1-Q2 2026 Internal FinOps & SRE Retrospective (120 Engineers)',
      '- Finding 1 (Real Spend): During Q1 cloud agent rollout, actual blended spend hit **$184/developer/month** (6.3x the $29 headline price) because multi-turn chat-history snowballing triggered heavy metered token overages on large monorepos.',
      '- Finding 2 (Quality / Rework): **34% of agent-declared "done" PRs** failed CI typecheck/tests or contained placeholder stubs (`TODO` / empty catches), requiring senior engineer rework.',
      '- Finding 3 (Operational Hangs): Raw interactive CLI agents launched in CI/background pipelines hung **19 times per week** waiting on interactive `[y/N]` prompts or runaway retry loops.',
      '- Finding 4 (Orchestrated CLI Pilot in Q2): Moving 40 engineers to a deterministic 0-token FSM orchestrator with `<500-token` sliced task packets, Tier-1 cheap worker default + Tier-2 escalation, and Gate 1/Gate 2 blind QA cut average token spend by **78%** (down to **$41/developer/month**) and reduced broken PR merge rate from **34% to 4.5%**.',
      '- Caveat: Q2 pilot lasted 8 weeks on TypeScript/Python backend services; frontend visual UI tasks were excluded from the pilot.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(workspaceDir, 'input', 'source_c_infosec_audit.md'),
    [
      '# Source C: Enterprise InfoSec & Architecture Review (2026-Q2)',
      '- Risk 1 (Data Boundary): Cloud-hosted IDE agents stream broad multi-file repository context to third-party SaaS endpoints; 2 of 4 evaluated SaaS vendors retained prompt telemetry for 30 days unless upgraded to a **$95/seat/month Enterprise Zero-Retention add-on**.',
      '- Risk 2 (Parallel Write Collisions): Uncoordinated multi-agent edits on shared repository branches caused **11 merge-corruption incidents** in 6 weeks until Git Worktree physical isolation + WriteScope path locks were enforced.',
      '- Risk 3 (Local CLI Unconfined Shell): Running raw local CLI agents (`claude`/`opencode`) without tool restrictions or writeScope audits creates local privilege-escalation risk (modifying `.env` or running arbitrary destructive shell commands).',
      '- Recommendation: Adopt a hybrid architecture—strictly isolate code execution via local Git worktrees & writeScope guards, disable shell tools on research/content tasks, and separate read-only Blind QA from write-enabled workers.',
      '',
    ].join('\n'),
    'utf8',
  );

  return {
    workspaceDir,
    pointers: [
      summarizeFilePointer({
        rootDir: workspaceDir,
        filePath: 'input/source_a_vendor_whitepaper.md',
        summary: 'Vendor whitepaper: 68% boost, $29/seat headline, fine-print caveats',
      }),
      summarizeFilePointer({
        rootDir: workspaceDir,
        filePath: 'input/source_b_enterprise_finops_report.md',
        summary: '120-eng FinOps log: $184/seat real spend, 34% rework, 78% cut in Q2',
      }),
      summarizeFilePointer({
        rootDir: workspaceDir,
        filePath: 'input/source_c_infosec_audit.md',
        summary: 'InfoSec review: $95 zero-retention add-on, 11 collisions, CLI shell risks',
      }),
    ],
  };
}

// ============================================================================
// Runtime Backend Resolution (API / Local Claude CLI / Hybrid)
// ============================================================================
function resolveRuntimeBackends(args) {
  const loaded = loadConfig({ projectRoot: REPO_ROOT, loadDotEnv: true });
  const env = loaded.resolvedEnv;
  let config = loaded.config;

  const hasTier1Key = resolveModelApiKey(config.models['tier-1'], env).apiKey !== undefined;
  const hasTier2Key = resolveModelApiKey(config.models['tier-2'], env).apiKey !== undefined;
  const hasAnyApiKey = hasTier1Key || hasTier2Key;

  const agyCmd = config.cli.presets['agy']?.command ?? 'agy';
  const claudeCmd = config.cli.presets['claude']?.command ?? 'claude';
  const codexCmd = config.cli.presets['codex']?.command ?? 'codex';
  const opencodeCmd = config.cli.presets['opencode']?.command ?? 'opencode';
  const agyAvailable = isCommandAvailable(agyCmd, env);
  const claudeAvailable = isCommandAvailable(claudeCmd, env);
  const codexAvailable = isCommandAvailable(codexCmd, env);
  const opencodeAvailable = isCommandAvailable(opencodeCmd, env);
  const agyShim = resolveWindowsCmdShim(agyCmd, env);
  const claudeShim = resolveWindowsCmdShim(claudeCmd, env);
  const codexShim = resolveWindowsCmdShim(codexCmd, env);
  const opencodeShim = resolveWindowsCmdShim(opencodeCmd, env);

  let effectiveMode = args.mode;
  if (effectiveMode === 'auto') {
    if (config.defaults.engine === 'cli' && !hasAnyApiKey) {
      effectiveMode = 'cli';
    } else if (config.defaults.engine === 'cli' && hasAnyApiKey) {
      effectiveMode = 'hybrid';
    } else if (hasAnyApiKey) {
      effectiveMode = 'api';
    } else if (agyAvailable) {
      effectiveMode = 'cli';
    } else {
      effectiveMode = 'unconfigured';
    }
  }

  const cliPreset = args.cliPresetOverride ?? config.defaults.cliPreset ?? (agyAvailable ? 'agy' : 'claude');

  if (effectiveMode === 'cli') {
    const isAgy = cliPreset === 'agy';
    config = mergeConfig(config, {
      defaults: {
        engine: 'cli',
        cliPreset,
        maxConcurrency: 2,
        maxRetries: 2,
        blindQaEnabled: true,
        arbitratorEnabled: true,
      },
      budget: {
        maxTotalUsd: args.maxUsdOverride ?? Math.max(config.budget.maxTotalUsd, 5.0),
        defaultTaskBudget: {
          maxTokens: isAgy ? 250_000 : 120_000,
          maxUsd: 1.5,
          timeoutSec: 300,
          idleTimeoutSec: 240,
          maxRepeatedErrors: 3,
        },
      },
      models: isAgy
        ? {
            'tier-1': {
              provider: 'openai-compatible',
              model: 'gemini-4-carbon-low',
              inputPricePer1MTokens: 0.15,
              outputPricePer1MTokens: 0.6,
              timeoutMs: 180_000,
            },
            'tier-2': {
              provider: 'openai-compatible',
              model: 'gemini-4-neon-high',
              inputPricePer1MTokens: 1.25,
              outputPricePer1MTokens: 10.0,
              timeoutMs: 240_000,
            },
          }
        : {
            'tier-1': {
              provider: 'anthropic',
              model: 'haiku',
              inputPricePer1MTokens: 0.8,
              outputPricePer1MTokens: 4.0,
              timeoutMs: 120_000,
            },
            'tier-2': {
              provider: 'anthropic',
              model: 'sonnet',
              inputPricePer1MTokens: 3.0,
              outputPricePer1MTokens: 15.0,
              timeoutMs: 180_000,
            },
          },
    });
  } else if (effectiveMode === 'api' || effectiveMode === 'hybrid') {
    config = mergeConfig(config, {
      defaults: {
        engine: effectiveMode === 'hybrid' ? 'cli' : 'api',
        cliPreset,
        maxRetries: 2,
        blindQaEnabled: true,
        arbitratorEnabled: true,
      },
      budget: {
        maxTotalUsd: args.maxUsdOverride ?? config.budget.maxTotalUsd,
        defaultTaskBudget: {
          maxTokens: 48_000,
          maxUsd: 0.6,
          timeoutSec: 240,
          idleTimeoutSec: 90,
          maxRepeatedErrors: 3,
        },
      },
    });
  }

  return {
    effectiveMode,
    config,
    env,
    hasAnyApiKey,
    hasTier1Key,
    hasTier2Key,
    agyAvailable,
    claudeAvailable,
    codexAvailable,
    opencodeAvailable,
    agyShim,
    claudeShim,
    codexShim,
    opencodeShim,
    agyCmd,
    claudeCmd,
    cliPreset,
  };
}

function createClientsForWorkspace(runtime, workingDir) {
  const router = new ModelRouter(runtime.config);
  const readOnlyCwd = path.join(workingDir, '.agentboss', 'readonly-qa-cwd');
  mkdirSync(readOnlyCwd, { recursive: true });
  const isAgy = runtime.cliPreset === 'agy';
  const llmClient =
    runtime.effectiveMode === 'cli'
      ? new CliLlmClient({
          backend: isAgy ? 'agy' : 'claude',
          command: isAgy ? runtime.agyCmd : runtime.claudeCmd,
          cwd: readOnlyCwd,
          env: runtime.env,
          defaultModel: isAgy ? 'gemini-4-neon-high' : 'sonnet',
          idleTimeoutMs: 240_000,
        })
      : new UnifiedLlmClient({ env: runtime.env });

  const adapters = [
    new ApiWorkerAdapter({ llmClient, modelRouter: router }),
    new CliWorkerAdapter({
      defaultPreset: runtime.cliPreset,
      presets: runtime.config.cli.presets,
      env: runtime.env,
    }),
  ];

  return { router, llmClient, adapters };
}

// ============================================================================
// Post-Planner Deterministic Enrichment (preserves Planner DAG, enforces Gate 1)
// ============================================================================
function filterSafePlannerChecks(checks) {
  return (checks ?? []).filter((c) => c.type !== 'command');
}

function ensureWriteScopeCoversOutputs(writeScope, expectedOutputs) {
  const scopes = [...(writeScope ?? [])];
  for (const out of expectedOutputs ?? []) {
    if (out.path && !scopes.includes(out.path)) {
      scopes.push(out.path);
    }
  }
  return scopes;
}

function enrichTask1Plan(plan, specPointer, engine) {
  const tasks = plan.tasks.map((task) => {
    const outputs = task.expectedOutputs.map((o) => o.path);
    const writesModule = outputs.some((p) => p.includes('money-ledger.mjs'));
    const writesTest = outputs.some((p) => p.includes('money-ledger.test.mjs'));
    const extraChecks = filterSafePlannerChecks(task.scriptChecks);

    if (writesModule) {
      const hasModuleContract = extraChecks.some(
        (c) =>
          c.type === 'command' &&
          (c.args ?? []).some((a) => a.includes('verify-ledger-module.mjs')),
      );
      if (!hasModuleContract) {
        extraChecks.push({
          type: 'command',
          command: 'node',
          args: ['scripts/verify-ledger-module.mjs'],
        });
      }
    }

    if (writesTest) {
      const hasNodeTest = extraChecks.some(
        (c) => c.type === 'command' && c.command === 'node' && (c.args ?? []).includes('--test'),
      );
      if (!hasNodeTest) {
        extraChecks.push({
          type: 'command',
          command: 'node',
          args: ['--test', 'tests/money-ledger.test.mjs'],
        });
      }
      const hasTestsCount = extraChecks.some(
        (c) =>
          c.type === 'command' &&
          (c.args ?? []).some((a) => a.includes('verify-ledger-tests.mjs')),
      );
      if (!hasTestsCount) {
        extraChecks.push({
          type: 'command',
          command: 'node',
          args: ['scripts/verify-ledger-tests.mjs'],
        });
      }
    }

    const inputs = [...task.inputs];
    if ((writesModule || writesTest) && !inputs.some((i) => i.path === 'SPEC_MODULE.md')) {
      inputs.push(specPointer);
    }

    return {
      ...task,
      skillPack: 'software-engineering',
      engine,
      isolation: 'git-worktree',
      blindQaEnabled: true,
      writeScope: ensureWriteScopeCoversOutputs(task.writeScope, task.expectedOutputs),
      inputs,
      scriptChecks: extraChecks,
    };
  });

  return { ...plan, maxConcurrency: 2, tasks };
}

function enrichTask2Plan(plan, csvPointer, rulesPointer, engine) {
  const tasks = plan.tasks.map((task) => {
    const outputs = task.expectedOutputs.map((o) => o.path);
    const writesCleanCsv = outputs.some((p) => p.includes('cleaned_invoices.csv'));
    const writesReconJson = outputs.some((p) => p.includes('reconciliation.json'));
    const writesBrief = outputs.some((p) => p.includes('executive_brief.md'));
    const extraChecks = filterSafePlannerChecks(task.scriptChecks);

    if (writesCleanCsv) {
      extraChecks.push(
        {
          type: 'csv_schema',
          path: 'out/cleaned_invoices.csv',
          requiredColumns: ['invoice_id', 'date', 'department', 'vendor', 'amount_usd', 'status'],
          minRows: 10,
          allowEmptyCells: false,
        },
        {
          type: 'command',
          command: 'node',
          args: ['scripts/verify-cleaned-csv.mjs'],
        },
      );
    }
    if (writesReconJson) {
      extraChecks.push(
        {
          type: 'json_valid',
          path: 'out/reconciliation.json',
          requiredKeys: [
            'rawRowCount',
            'cleanRowCount',
            'duplicateDropped',
            'cancelledDropped',
            'invalidDropped',
            'netTotalUsd',
            'grossSpendUsd',
            'refundTotalUsd',
            'departmentTotals',
          ],
        },
        {
          type: 'command',
          command: 'node',
          args: ['scripts/verify-invoices.mjs'],
        },
      );
    }
    if (writesBrief) {
      extraChecks.push(
        {
          type: 'min_bytes',
          path: 'out/executive_brief.md',
          minBytes: 260,
        },
        {
          type: 'regex_match',
          path: 'out/executive_brief.md',
          pattern: '8,?388\\.50',
          mustMatch: true,
        },
      );
    }

    const inputs = [...task.inputs];
    if (!inputs.some((i) => i.path === 'input/raw_invoices_2026q3.csv')) {
      inputs.push(csvPointer);
    }
    if (!inputs.some((i) => i.path === 'input/CLEANING_RULES.md')) {
      inputs.push(rulesPointer);
    }

    return {
      ...task,
      skillPack: 'tabular-data-cleaning',
      engine,
      isolation: 'task-sandbox',
      blindQaEnabled: true,
      writeScope: ensureWriteScopeCoversOutputs(task.writeScope, task.expectedOutputs),
      inputs: inputs.slice(0, 8),
      scriptChecks: extraChecks,
    };
  });

  return { ...plan, maxConcurrency: 2, tasks };
}

function enrichTask3Plan(plan, pointers, engine) {
  const tasks = plan.tasks.map((task) => {
    const outputs = task.expectedOutputs.map((o) => o.path);
    const writesContradictions = outputs.some((p) => p.includes('contradictions'));
    const writesProposal = outputs.some((p) => p.includes('proposal'));
    const extraChecks = filterSafePlannerChecks(task.scriptChecks);

    if (writesContradictions) {
      extraChecks.push(
        {
          type: 'min_bytes',
          path: outputs.find((p) => p.includes('contradictions')) ?? outputs[0],
          minBytes: 300,
        },
        {
          type: 'regex_match',
          path: outputs.find((p) => p.includes('contradictions')) ?? outputs[0],
          pattern: '184',
          mustMatch: true,
        },
      );
    }
    if (writesProposal) {
      const proposalPath = outputs.find((p) => p.includes('proposal')) ?? outputs[0];
      extraChecks.push(
        {
          type: 'min_bytes',
          path: proposalPath,
          minBytes: 500,
        },
        {
          type: 'regex_match',
          path: proposalPath,
          pattern: '在当今快速发展的数字时代|众所周知|seamless synergy|in this fast-paced digital era',
          flags: 'i',
          mustMatch: false,
        },
      );
    }

    const inputs = [...task.inputs];
    if (task.dependsOn.length === 0) {
      for (const ptr of pointers) {
        if (inputs.length < 8 && !inputs.some((i) => i.path === ptr.path)) {
          inputs.push(ptr);
        }
      }
    }

    return {
      ...task,
      skillPack: 'deep-research',
      engine,
      isolation: 'task-sandbox',
      blindQaEnabled: true,
      writeScope: ensureWriteScopeCoversOutputs(task.writeScope, task.expectedOutputs),
      inputs,
      scriptChecks: extraChecks,
    };
  });

  return { ...plan, maxConcurrency: 2, tasks };
}

// ============================================================================
// Execute One Domain End-to-End (Tier-2 Planner -> 0-Token FSM -> Gate 1 & 2)
// ============================================================================
async function runSingleDomain({
  domainLabel,
  domainTag,
  workspaceDir,
  runtime,
  plannerGoal,
  plannerProjectSummary,
  plannerConstraints,
  enrichPlan,
  color,
}) {
  const runId = generateRunId(domainTag);
  const registry = createSkillPackRegistry({
    projectRoot: workspaceDir,
    config: runtime.config,
    stateDir: runtime.config.runtime.stateDir,
  });
  const { router, llmClient, adapters } = createClientsForWorkspace(runtime, workspaceDir);
  const sharedLedger = BudgetLedger.fromConfig(runId, runtime.config);

  console.log(`\n================================================================================`);
  console.log(`▶ 开始实战验收 [${domainLabel}]  (runId=${runId}, engine=${runtime.config.defaults.engine})`);
  console.log(`  工作目录: ${workspaceDir}`);
  console.log(`  [Step A] 唤醒 Tier-2 Planner 进行一次性 DAG 拆单...`);

  const planner = new TaskPlanner({ llmClient, router });
  const planResult = await planner.plan({
    input: {
      goal: plannerGoal,
      runId,
      projectSummary: plannerProjectSummary,
      constraints: plannerConstraints,
      availableSkillPacks: registry.toPlannerHints(),
      maxTasks: 4,
      maxConcurrency: 2,
    },
    allowedSkillPacks: registry.listIds(),
    ledger: sharedLedger,
  });

  console.log(
    `  ✓ Tier-2 Planner 拆单完成 (${planResult.modelUsed}): 共拆出 ${planResult.plan.tasks.length} 步 / ${planResult.topology.waves.length} 波次, 耗时 ${planResult.durationMs}ms, 消耗 ${planResult.usage.totalTokens} Tokens ($${planResult.usage.costUsd.toFixed(4)})`,
  );

  const workerEngine = runtime.config.defaults.engine;
  const enrichedPlan = enrichPlan(planResult.plan, workerEngine);

  const orchestrator = new DeterministicOrchestrator({
    projectRoot: workspaceDir,
    config: runtime.config,
    router,
    adapters,
    skillPacks: (id) => registry.get(id),
    scriptGate: new ScriptGateVerifier(),
    blindQa: new BlindQaVerifier({ llmClient, router }),
    llmClient,
  });

  const collector = new BattleReportCollector();
  const detachCollector = collector.attach(orchestrator);
  const detachProgressLog = orchestrator.onEvent((ev) => {
    if (ev.type === 'task_dispatched') {
      console.log(`  [派单] ${ev.taskId} try #${ev.attempt} -> ${ev.engine}/${ev.tier} (切片=${ev.estimatedTokens}t)`);
    } else if (ev.type === 'task_receipt_received') {
      console.log(`  [回执] ${ev.taskId} try #${ev.attempt} ${ev.status} (${ev.modelUsed}, in=${ev.metrics.inputTokens}, out=${ev.metrics.outputTokens}, $${ev.metrics.costUsd.toFixed(4)})`);
    } else if (ev.type === 'gate1_completed') {
      console.log(`  [Gate 1 纯脚本] ${ev.taskId} try #${ev.attempt} ${ev.passed ? 'PASS' : 'REJECT (0盲审Tok)'}: ${ev.summary.slice(0, 140)}`);
    } else if (ev.type === 'gate2_completed') {
      console.log(`  [Gate 2 盲审] ${ev.taskId} try #${ev.attempt} ${ev.verdict} (${ev.score}/100): ${ev.summary.slice(0, 140)}`);
    } else if (ev.type === 'task_state_changed' && (ev.to === 'RETRY_SCHEDULED' || ev.to === 'CIRCUIT_BROKEN' || ev.to === 'DONE')) {
      console.log(`  [FSM] ${ev.taskId}: ${ev.from} -> ${ev.to} (${ev.reason})`);
    }
  });
  const dashboard = new TerminalDashboard({
    stream: process.stdout,
    color,
    interactive: false,
    title: `AgentBoss Dogfood · ${domainLabel}`,
  });
  const detachDashboard = dashboard.attach(orchestrator);

  try {
    const result = await orchestrator.runPlan(enrichedPlan, {
      runId,
      ledger: sharedLedger,
      cliPreset: runtime.cliPreset,
    });

    return collector.buildDomainRecord({
      domainLabel,
      domainTag,
      result,
      plannerUsage: {
        modelUsed: planResult.modelUsed,
        inputTokens: planResult.usage.inputTokens,
        outputTokens: planResult.usage.outputTokens,
        costUsd: planResult.usage.costUsd,
      },
    });
  } finally {
    detachCollector();
    detachProgressLog();
    detachDashboard();
    dashboard.stop();
  }
}

// ============================================================================
// Main Entrypoint
// ============================================================================
async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const runtime = resolveRuntimeBackends(args);

  console.log('AgentBoss Dogfooding 环境自检:');
  console.log(`  - 运行模式      : ${runtime.effectiveMode}`);
  console.log(`  - 默认引擎      : ${runtime.config.defaults.engine} (CLI Preset: ${runtime.cliPreset})`);
  console.log(`  - Tier-1 廉价档 : ${runtime.config.models['tier-1'].provider} / ${runtime.config.models['tier-1'].model}`);
  console.log(`  - Tier-2 顶级档 : ${runtime.config.models['tier-2'].provider} / ${runtime.config.models['tier-2'].model}`);
  console.log(`  - 本机 agy      : ${runtime.agyAvailable ? `可用 -> ${runtime.agyShim.command}` : '未检测到'}`);
  console.log(`  - 本机 codex    : ${runtime.codexAvailable ? `检测到 -> ${runtime.codexShim.command}` : '未检测到'}`);
  console.log(`  - 本机 claude   : ${runtime.claudeAvailable ? `检测到 -> ${runtime.claudeShim.command}` : '未检测到'}`);
  console.log(`  - API Keys      : Tier-1=${runtime.hasTier1Key ? '已配置' : '未配置'}, Tier-2=${runtime.hasTier2Key ? '已配置' : '未配置'}`);

  if (args.checkEnvOnly) {
    process.exitCode = runtime.effectiveMode === 'unconfigured' ? 2 : 0;
    return;
  }

  if (runtime.effectiveMode === 'unconfigured') {
    console.error(
      [
        '',
        '❌ 未检测到可用的 API Key，且未开启本机 CLI 模式。请任选一种方式配置 .env 后重试：',
        '  1) API 模式（推荐）：在 .env 第 14/18/22/26/29 行 任填一个 API Key（DeepSeek / OpenAI / Anthropic / OpenRouter / Gemini）',
        '  2) 本机 CLI 模式（零 API Key）：把 .env 第 51 行改为 AGENTBOSS_ENGINE=cli，或直接运行：',
        '     node scripts/dogfood.mjs --mode cli',
        '',
      ].join('\n'),
    );
    process.exitCode = 2;
    return;
  }

  const sessionId = generateRunId('dogfood');
  const sessionRoot = path.join(REPO_ROOT, '.agentboss', 'dogfooding', sessionId);
  mkdirSync(sessionRoot, { recursive: true });
  const records = [];

  if (args.tasks.includes(1)) {
    const t1 = prepareTask1Workspace(path.join(sessionRoot, 'task1-coding'));
    const rec1 = await runSingleDomain({
      domainLabel: '1. 编程开发活',
      domainTag: 'coding',
      workspaceDir: t1.workspaceDir,
      runtime,
      plannerGoal:
        'Implement the zero-dependency ESM currency & weighted-split utility module src/money-ledger.mjs per SPEC_MODULE.md and write comprehensive edge-case tests in tests/money-ledger.test.mjs.',
      plannerProjectSummary:
        'Standalone Node 22 ESM Git repo with SPEC_MODULE.md and Gate 1 contract script scripts/verify-ledger.mjs.',
      plannerConstraints: [
        'Split into exactly 2 sequential tasks using skillPack "software-engineering" with tier "tier-1".',
        'Task 1 outputs exact path "src/money-ledger.mjs" (format "code") with writeScope ["src/money-ledger.mjs"].',
        'Task 2 dependsOn Task 1 and outputs exact path "tests/money-ledger.test.mjs" (format "code") with writeScope ["tests/money-ledger.test.mjs"].',
        'Never modify scripts/verify-ledger.mjs or package.json; zero TODOs or empty catch blocks.',
      ],
      enrichPlan: (plan, engine) => enrichTask1Plan(plan, t1.specPointer, engine),
      color: args.color,
    });
    records.push(rec1);
  }

  if (args.tasks.includes(2)) {
    const t2 = prepareTask2Workspace(path.join(sessionRoot, 'task2-data'));
    const rec2 = await runSingleDomain({
      domainLabel: '2. 数据处理活',
      domainTag: 'data',
      workspaceDir: t2.workspaceDir,
      runtime,
      plannerGoal:
        'Clean dirty Q3 CSV invoices (input/raw_invoices_2026q3.csv) per input/CLEANING_RULES.md, cross-reconcile exact totals into out/reconciliation.json, and write an executive brief in out/executive_brief.md.',
      plannerProjectSummary:
        'Task sandbox containing 22-row dirty CSV with duplicates, voids, missing fields, mixed currencies/dates, plus CLEANING_RULES.md.',
      plannerConstraints: [
        'Split into exactly 3 sequential tasks using skillPack "tabular-data-cleaning" with tier "tier-1".',
        'Task 1 cleans CSV and outputs exact path "out/cleaned_invoices.csv" (format "csv") with writeScope ["out/cleaned_invoices.csv"].',
        'Task 2 dependsOn Task 1, cross-verifies exact cent totals, and outputs "out/reconciliation.json" (format "json") with writeScope ["out/reconciliation.json"].',
        'Task 3 dependsOn Task 2 and outputs "out/executive_brief.md" (format "markdown") with writeScope ["out/executive_brief.md"].',
      ],
      enrichPlan: (plan, engine) => enrichTask2Plan(plan, t2.csvPointer, t2.rulesPointer, engine),
      color: args.color,
    });
    records.push(rec2);
  }

  if (args.tasks.includes(3)) {
    const t3 = prepareTask3Workspace(path.join(sessionRoot, 'task3-research'));
    const rec3 = await runSingleDomain({
      domainLabel: '3. 深度调研/内容活',
      domainTag: 'research',
      workspaceDir: t3.workspaceDir,
      runtime,
      plannerGoal:
        'Research 2026 Enterprise AI Coding Agents (Cloud Hosted IDE Agents vs Local CLI Orchestrators) using input/ sources: gather parallel evidence tracks, cross-check numerical contradictions, and write a structured CTO decision proposal.',
      plannerProjectSummary:
        'Task sandbox containing 3 contradictory evidence documents in input/ (vendor whitepaper, FinOps log, InfoSec audit).',
      plannerConstraints: [
        'Split into 4 tasks across 3 waves: Wave 1 runs 2 parallel tasks, Wave 2 cross-checks contradictions, Wave 3 drafts CTO proposal.',
        'Wave 1 Task A (skillPack "deep-research", tier "tier-1"): output "out/track_a_cloud_ide.md", writeScope ["out/track_a_cloud_ide.md"].',
        'Wave 1 Task B (skillPack "deep-research", tier "tier-1"): output "out/track_b_local_cli.md", writeScope ["out/track_b_local_cli.md"].',
        'Wave 2 Task C (dependsOn A & B, "deep-research", tier "tier-1"): output "out/contradictions_matrix.md", writeScope ["out/contradictions_matrix.md"].',
        'Wave 3 Task D (dependsOn C, "deep-research", tier "tier-1"): output "out/cto_decision_proposal.md", writeScope ["out/cto_decision_proposal.md"].',
      ],
      enrichPlan: (plan, engine) => enrichTask3Plan(plan, t3.pointers, engine),
      color: args.color,
    });
    records.push(rec3);
  }

  const reportText = renderBattleReport(records, {
    color: args.color,
    title: `AgentBoss 端到端实战验收 · 《战报账单》 (mode=${runtime.effectiveMode})`,
  });
  console.log(reportText);

  const reportJsonPath = path.join(sessionRoot, 'battle-report.json');
  writeFileSync(
    reportJsonPath,
    `${JSON.stringify({ sessionId, mode: runtime.effectiveMode, records }, null, 2)}\n`,
    'utf8',
  );
  console.log(`完整战报 JSON 与三领域真实交付物已落盘至: ${sessionRoot}`);

  const allCompleted = records.every((r) => r.status === 'COMPLETED');
  process.exitCode = allCompleted ? 0 : 1;
}

await main();
