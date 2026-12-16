import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { formatRejectionSummary, truncateTextSafely } from '../blackboard/slicer.js';
import { resolveSafeRelativePath } from '../blackboard/workspace.js';
import type { BudgetLedger } from '../ledger/budget-ledger.js';
import {
  ExpectedOutputSchema,
  ScriptCheckRuleSchema,
  TaskPacketSchema,
  type ExpectedOutput,
  type ScriptCheckRule,
  type TaskPacket,
} from '../types/protocol.js';
import { SkillPackSpecSchema, type SkillPackSpec } from '../workers/adapter.js';
import { runGuardedProcess } from '../workers/watchdog.js';

export const DEFAULT_SCRIPT_COMMAND_TIMEOUT_SEC = 60;
export const DEFAULT_SCRIPT_COMMAND_IDLE_TIMEOUT_SEC = 30;
export const DEFAULT_URL_CHECK_TIMEOUT_SEC = 10;
export const DEFAULT_URL_CHECK_CONCURRENCY = 6;
export const DEFAULT_URL_BODY_SNIPPET_BYTES = 32_768;
export const MAX_CHECK_DETAIL_CHARS = 320;
export const MAX_SCRIPT_GATE_SUMMARY_CHARS = 600;

const CODE_PLACEHOLDER_BASELINE_REGEX =
  /\b(?:TODO|FIXME|HACK)\b|\bnot\s+implemented\b|throw\s+new\s+Error\s*\(\s*['"`](?:todo|not\s+implemented|placeholder)/iu;
const EMPTY_CATCH_BASELINE_REGEX = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/u;
const FORMAT_SELECTOR_REGEX = /^@format:(code|markdown|json|csv|text|any)$/u;
const EXPECTED_OUTPUT_INDEX_TEMPLATE_REGEX = /^\{\{\s*expectedOutputs\[(\d+)\]\.path\s*\}\}$/u;

export const SCRIPT_CHECK_SOURCES = ['expected_output', 'skill_pack', 'task_node'] as const;
export const ScriptCheckSourceSchema = z.enum(SCRIPT_CHECK_SOURCES);
export type ScriptCheckSource = z.infer<typeof ScriptCheckSourceSchema>;

export const SCRIPT_CHECK_TYPES = [
  'expected_output',
  'file_exists',
  'min_bytes',
  'json_valid',
  'csv_schema',
  'regex_match',
  'command',
  'urls_alive',
] as const;
export const ScriptCheckTypeSchema = z.enum(SCRIPT_CHECK_TYPES);
export type ScriptCheckType = z.infer<typeof ScriptCheckTypeSchema>;

export const ScriptCheckOutcomeSchema = z.strictObject({
  id: z.string().min(1).max(120),
  source: ScriptCheckSourceSchema,
  type: ScriptCheckTypeSchema,
  target: z.string().min(1).max(240),
  passed: z.boolean(),
  durationMs: z.number().int().min(0),
  detail: z.string().min(1).max(MAX_CHECK_DETAIL_CHARS),
  errorCode: z.string().min(1).max(64).optional(),
});

export type ScriptCheckOutcome = z.infer<typeof ScriptCheckOutcomeSchema>;

export const ScriptGateReportSchema = z.strictObject({
  passed: z.boolean(),
  shortCircuited: z.boolean(),
  skipBlindQa: z.boolean(),
  totalChecks: z.number().int().min(0),
  executedChecks: z.number().int().min(0),
  passedChecks: z.number().int().min(0),
  failedChecks: z.number().int().min(0),
  skippedChecks: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  checks: z.array(ScriptCheckOutcomeSchema),
  defects: z.array(z.string().min(1).max(240)),
  summary: z.string().min(1).max(MAX_SCRIPT_GATE_SUMMARY_CHARS),
  rejectionSummary: z.string().min(1).max(300).optional(),
});

export type ScriptGateReport = z.infer<typeof ScriptGateReportSchema>;

export const ScriptGateVerifierConfigSchema = z.strictObject({
  defaultFailFast: z.boolean().default(true),
  defaultCommandTimeoutSec: z
    .number()
    .int()
    .min(1)
    .max(600)
    .default(DEFAULT_SCRIPT_COMMAND_TIMEOUT_SEC),
  defaultCommandIdleTimeoutSec: z
    .number()
    .int()
    .min(1)
    .max(600)
    .default(DEFAULT_SCRIPT_COMMAND_IDLE_TIMEOUT_SEC),
  commandTimeoutOverrideMs: z.number().int().min(50).max(600_000).optional(),
  commandIdleTimeoutOverrideMs: z.number().int().min(50).max(600_000).optional(),
  defaultUrlTimeoutSec: z.number().int().min(1).max(60).default(DEFAULT_URL_CHECK_TIMEOUT_SEC),
  maxUrlConcurrency: z.number().int().min(1).max(32).default(DEFAULT_URL_CHECK_CONCURRENCY),
});

export type ScriptGateVerifierConfig = z.infer<typeof ScriptGateVerifierConfigSchema>;
export type ScriptGateVerifierConfigInput = z.input<typeof ScriptGateVerifierConfigSchema>;

export interface ScriptGateVerifierOptions extends ScriptGateVerifierConfigInput {
  readonly fetchImpl?: typeof fetch;
}

export interface RunScriptGateOptions {
  readonly workingDir: string;
  readonly packet?: TaskPacket;
  readonly expectedOutputs?: readonly ExpectedOutput[];
  readonly skillPack?: SkillPackSpec;
  readonly nodeScriptChecks?: readonly ScriptCheckRule[];
  readonly failFast?: boolean;
  readonly abortSignal?: AbortSignal;
  readonly ledger?: BudgetLedger;
  readonly fetchImpl?: typeof fetch;
  readonly commandTimeoutOverrideMs?: number;
  readonly commandIdleTimeoutOverrideMs?: number;
  readonly maxUrlConcurrency?: number;
}

export type StrictCsvParseResult =
  | {
      readonly ok: true;
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface UrlCheckResult {
  readonly url: string;
  readonly alive: boolean;
  readonly method: 'HEAD' | 'GET';
  readonly statusCode?: number;
  readonly bodySnippet?: string;
  readonly error?: string;
}

export interface CheckUrlAliveOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly abortSignal?: AbortSignal;
  readonly captureBodySnippet?: boolean;
  readonly maxBodyBytes?: number;
}

const HTTP_URL_REGEX = /https?:\/\/[^\s<>"'`]+/giu;
const TRAILING_URL_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', '"', "'", '`', '>', ']', '}']);

function truncateDetail(text: string): string {
  const normalized = text.replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
  const truncated = truncateTextSafely(normalized, MAX_CHECK_DETAIL_CHARS);
  return truncated.length > 0 ? truncated : 'Check completed.';
}

function truncateDefect(text: string): string {
  const normalized = text.replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
  const truncated = truncateTextSafely(normalized, 240);
  return truncated.length > 0 ? truncated : 'Deterministic Gate 1 check failed.';
}

/**
 * Strict RFC-4180 style CSV parser that detects unterminated quotes,
 * stray characters after closing quotes, empty headers, and inconsistent column counts.
 */
export function parseCsvStrict(rawText: string): StrictCsvParseResult {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  if (text.trim().length === 0) {
    return { ok: false, error: 'CSV file is empty' };
  }

  const parsedRows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldStarted = false;
  let afterClosingQuote = false;

  const pushRowIfNotTrailingEmpty = (): void => {
    currentRow.push(currentField);
    parsedRows.push(currentRow);
    currentRow = [];
    currentField = '';
    fieldStarted = false;
    afterClosingQuote = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) {
      break;
    }

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (afterClosingQuote) {
      if (ch === ',') {
        currentRow.push(currentField);
        currentField = '';
        fieldStarted = false;
        afterClosingQuote = false;
        continue;
      }
      if (ch === '\r') {
        if (text[i + 1] === '\n') {
          i += 1;
        }
        pushRowIfNotTrailingEmpty();
        continue;
      }
      if (ch === '\n') {
        pushRowIfNotTrailingEmpty();
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        continue;
      }
      return {
        ok: false,
        error: `Unexpected character "${ch}" after closing quote in CSV row ${parsedRows.length + 1}`,
      };
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i += 1;
      }
      pushRowIfNotTrailingEmpty();
      continue;
    }

    if (ch === '\n') {
      pushRowIfNotTrailingEmpty();
      continue;
    }

    if (ch === '"') {
      return {
        ok: false,
        error: `Unexpected quote inside unquoted CSV field in row ${parsedRows.length + 1}`,
      };
    }

    currentField += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    return {
      ok: false,
      error: `Unterminated quoted field in CSV row ${parsedRows.length + 1}`,
    };
  }

  if (fieldStarted || currentRow.length > 0) {
    currentRow.push(currentField);
    parsedRows.push(currentRow);
  }

  // Drop trailing blank lines (a single empty cell) at EOF.
  while (parsedRows.length > 0) {
    const last = parsedRows[parsedRows.length - 1];
    if (last !== undefined && last.length === 1 && (last[0] ?? '').trim().length === 0) {
      parsedRows.pop();
    } else {
      break;
    }
  }

  const headerRow = parsedRows[0];
  if (headerRow === undefined || headerRow.length === 0) {
    return { ok: false, error: 'CSV file is missing a header row' };
  }

  const trimmedHeaders = headerRow.map((cell) => cell.trim());
  if (trimmedHeaders.some((header) => header.length === 0)) {
    return { ok: false, error: 'CSV header row contains an empty column name' };
  }

  const expectedCols = trimmedHeaders.length;
  const dataRows: string[][] = [];

  for (let rowIndex = 1; rowIndex < parsedRows.length; rowIndex += 1) {
    const row = parsedRows[rowIndex];
    if (row === undefined) {
      continue;
    }
    if (row.length !== expectedCols) {
      return {
        ok: false,
        error: `CSV row ${rowIndex + 1} has ${row.length} column(s), expected ${expectedCols}`,
      };
    }
    dataRows.push(row);
  }

  return {
    ok: true,
    headers: trimmedHeaders,
    rows: dataRows,
  };
}

export interface StreamingCsvValidationOptions {
  readonly requiredColumns?: readonly string[];
  readonly minRows?: number;
  readonly allowEmptyCells?: boolean;
  readonly requireAtLeastOneNonEmptyDataCell?: boolean;
}

export type StreamingCsvValidationResult =
  | {
      readonly ok: true;
      readonly headers: readonly string[];
      readonly rowCount: number;
      readonly hasNonEmptyDataCell: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly errorCode:
        | 'INVALID_CSV'
        | 'CSV_MISSING_COLUMNS'
        | 'CSV_TOO_FEW_ROWS'
        | 'CSV_EMPTY_CELL'
        | 'CSV_NO_DATA_ROWS';
    };

/**
 * Streaming RFC-4180 CSV validator backed by fs.createReadStream.
 * Processes arbitrary multi-dozen-MB CSV files in O(1) memory without loading
 * all rows into V8 heap or blocking the event loop.
 */
export async function parseCsvFileStreaming(
  absolutePath: string,
  options?: StreamingCsvValidationOptions,
): Promise<StreamingCsvValidationResult> {
  const requiredColumns = options?.requiredColumns;
  const minRows = options?.minRows;
  const allowEmptyCells = options?.allowEmptyCells ?? true;
  const requireAtLeastOneNonEmptyDataCell = options?.requireAtLeastOneNonEmptyDataCell ?? false;

  let headers: string[] | undefined;
  let dataRowCount = 0;
  let totalPhysicalRows = 0;
  let pendingBlankRows = 0;
  let hasNonEmptyDataCell = false;

  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldStarted = false;
  let afterClosingQuote = false;
  let pendingQuoteInQuotedField = false;
  let pendingCr = false;
  let isFirstChunk = true;

  let failure:
    | {
        readonly error: string;
        readonly errorCode:
          | 'INVALID_CSV'
          | 'CSV_MISSING_COLUMNS'
          | 'CSV_TOO_FEW_ROWS'
          | 'CSV_EMPTY_CELL'
          | 'CSV_NO_DATA_ROWS';
      }
    | undefined;

  const isBlankSingleCellRow = (row: readonly string[]): boolean =>
    row.length === 1 && (row[0] ?? '').trim().length === 0;

  const processDataRow = (row: readonly string[]): void => {
    if (headers === undefined) {
      return;
    }
    const rowNumber = dataRowCount + 2;
    if (row.length !== headers.length) {
      failure = {
        error: `CSV row ${rowNumber} has ${row.length} column(s), expected ${headers.length}`,
        errorCode: 'INVALID_CSV',
      };
      return;
    }
    dataRowCount += 1;
    for (let colIdx = 0; colIdx < row.length; colIdx += 1) {
      const cell = row[colIdx] ?? '';
      if (cell.trim().length > 0) {
        hasNonEmptyDataCell = true;
      } else if (!allowEmptyCells) {
        const colName = headers[colIdx] ?? `col#${colIdx + 1}`;
        failure = {
          error: `CSV has empty cell at row ${rowNumber}, column "${colName}"`,
          errorCode: 'CSV_EMPTY_CELL',
        };
        return;
      }
    }
  };

  const commitCompletedRow = (row: string[]): void => {
    totalPhysicalRows += 1;
    if (headers === undefined) {
      if (row.length === 0 || isBlankSingleCellRow(row)) {
        failure = {
          error: 'CSV file is missing a header row',
          errorCode: 'INVALID_CSV',
        };
        return;
      }
      const trimmedHeaders = row.map((cell) => cell.trim());
      if (trimmedHeaders.some((header) => header.length === 0)) {
        failure = {
          error: 'CSV header row contains an empty column name',
          errorCode: 'INVALID_CSV',
        };
        return;
      }
      headers = trimmedHeaders;

      if (requiredColumns !== undefined && requiredColumns.length > 0) {
        const headerSet = new Set(headers);
        const missingCols = requiredColumns.filter((col) => !headerSet.has(col));
        if (missingCols.length > 0) {
          failure = {
            error: `CSV missing required column(s): ${missingCols.join(', ')}`,
            errorCode: 'CSV_MISSING_COLUMNS',
          };
        }
      }
      return;
    }

    // Buffer blank lines until we know whether another non-blank row follows (trailing blank lines at EOF are ignored).
    if (isBlankSingleCellRow(row)) {
      pendingBlankRows += 1;
      return;
    }

    // Any buffered blank rows before a real data row are interior blank rows -> validate them strictly.
    while (pendingBlankRows > 0 && failure === undefined) {
      pendingBlankRows -= 1;
      processDataRow(['']);
    }
    if (failure === undefined) {
      processDataRow(row);
    }
  };

  const finalizeRow = (): void => {
    currentRow.push(currentField);
    const completed = currentRow;
    currentRow = [];
    currentField = '';
    fieldStarted = false;
    afterClosingQuote = false;
    commitCompletedRow(completed);
  };

  const processChar = (ch: string): void => {
    if (failure !== undefined) {
      return;
    }

    if (pendingCr) {
      pendingCr = false;
      if (ch === '\n') {
        return;
      }
    }

    if (pendingQuoteInQuotedField) {
      pendingQuoteInQuotedField = false;
      if (ch === '"') {
        currentField += '"';
        return;
      }
      // Previous quote closed the quoted field; fall through to handle `ch` in afterClosingQuote state.
      inQuotes = false;
      afterClosingQuote = true;
    }

    if (inQuotes) {
      if (ch === '"') {
        pendingQuoteInQuotedField = true;
      } else {
        currentField += ch;
      }
      return;
    }

    if (afterClosingQuote) {
      if (ch === ',') {
        currentRow.push(currentField);
        currentField = '';
        fieldStarted = false;
        afterClosingQuote = false;
        return;
      }
      if (ch === '\r') {
        pendingCr = true;
        finalizeRow();
        return;
      }
      if (ch === '\n') {
        finalizeRow();
        return;
      }
      if (ch === ' ' || ch === '\t') {
        return;
      }
      failure = {
        error: `Unexpected character "${ch}" after closing quote in CSV row ${totalPhysicalRows + 1}`,
        errorCode: 'INVALID_CSV',
      };
      return;
    }

    if (!fieldStarted && ch === '"') {
      inQuotes = true;
      fieldStarted = true;
      return;
    }

    if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
      fieldStarted = false;
      return;
    }

    if (ch === '\r') {
      pendingCr = true;
      finalizeRow();
      return;
    }

    if (ch === '\n') {
      finalizeRow();
      return;
    }

    if (ch === '"') {
      failure = {
        error: `Unexpected quote inside unquoted CSV field in row ${totalPhysicalRows + 1}`,
        errorCode: 'INVALID_CSV',
      };
      return;
    }

    currentField += ch;
    fieldStarted = true;
  };

  const stream = createReadStream(absolutePath, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024,
  });

  try {
    for await (const rawChunk of stream) {
      let chunk = typeof rawChunk === 'string' ? rawChunk : String(rawChunk);
      if (isFirstChunk) {
        isFirstChunk = false;
        if (chunk.startsWith('\uFEFF')) {
          chunk = chunk.slice(1);
        }
      }
      for (let i = 0; i < chunk.length; i += 1) {
        const ch = chunk[i];
        if (ch !== undefined) {
          processChar(ch);
          if (failure !== undefined) {
            break;
          }
        }
      }
      if (failure !== undefined) {
        break;
      }
    }
  } finally {
    stream.destroy();
  }

  if (failure !== undefined) {
    return {
      ok: false,
      error: failure.error,
      errorCode: failure.errorCode,
    };
  }

  if (pendingQuoteInQuotedField) {
    pendingQuoteInQuotedField = false;
    inQuotes = false;
    afterClosingQuote = true;
  }

  if (inQuotes) {
    return {
      ok: false,
      error: `Unterminated quoted field in CSV row ${totalPhysicalRows + 1}`,
      errorCode: 'INVALID_CSV',
    };
  }

  const getFailure = () => failure;

  if (fieldStarted || currentRow.length > 0) {
    finalizeRow();
    const finalFailure = getFailure();
    if (finalFailure !== undefined) {
      return {
        ok: false,
        error: finalFailure.error,
        errorCode: finalFailure.errorCode,
      };
    }
  }

  if (headers === undefined || headers.length === 0) {
    return {
      ok: false,
      error: 'CSV file is missing a header row',
      errorCode: 'INVALID_CSV',
    };
  }

  if (minRows !== undefined && dataRowCount < minRows) {
    return {
      ok: false,
      error:
        minRows === 1 && dataRowCount === 0
          ? 'CSV contains only headers with 0 data rows'
          : `CSV has ${dataRowCount} data row(s), minimum required is ${minRows}`,
      errorCode: minRows === 1 && dataRowCount === 0 ? 'CSV_NO_DATA_ROWS' : 'CSV_TOO_FEW_ROWS',
    };
  }

  if (requireAtLeastOneNonEmptyDataCell && dataRowCount > 0 && !hasNonEmptyDataCell) {
    return {
      ok: false,
      error: 'CSV contains only empty data cells',
      errorCode: 'CSV_EMPTY_CELL',
    };
  }

  return {
    ok: true,
    headers,
    rowCount: dataRowCount,
    hasNonEmptyDataCell,
  };
}

function cleanExtractedUrl(rawCandidate: string): string | undefined {
  let candidate = rawCandidate.trim();
  while (candidate.length > 0) {
    const lastChar = candidate[candidate.length - 1];
    if (lastChar === undefined) {
      break;
    }
    if (TRAILING_URL_PUNCTUATION.has(lastChar)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (lastChar === ')') {
      const openCount = (candidate.match(/\(/gu) ?? []).length;
      const closeCount = (candidate.match(/\)/gu) ?? []).length;
      if (closeCount > openCount) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    break;
  }

  if (candidate.length === 0) {
    return undefined;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return candidate;
  } catch {
    // Discard malformed URL fragments extracted from prose.
    return undefined;
  }
}

export function extractHttpUrls(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  HTTP_URL_REGEX.lastIndex = 0;

  let match = HTTP_URL_REGEX.exec(text);
  while (match !== null) {
    const cleaned = cleanExtractedUrl(match[0]);
    if (cleaned !== undefined && !seen.has(cleaned)) {
      seen.add(cleaned);
      urls.push(cleaned);
    }
    match = HTTP_URL_REGEX.exec(text);
  }

  return urls;
}

async function cancelResponseBodySafely(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore stream cancellation errors when closing probe responses.
  }
}

async function readBoundedResponseSnippet(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (response.body === null) {
    try {
      const text = await response.text();
      return text.slice(0, maxBytes);
    } catch {
      return '';
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const step = await reader.read();
      if (step.done || step.value === undefined) {
        break;
      }
      const remaining = maxBytes - totalBytes;
      if (step.value.byteLength <= remaining) {
        chunks.push(step.value);
        totalBytes += step.value.byteLength;
      } else {
        chunks.push(step.value.subarray(0, remaining));
        totalBytes += remaining;
        break;
      }
    }
  } catch {
    // Return partial body snippet captured before any stream read interruption.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore reader cancellation errors on already-closed streams.
    }
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

async function fetchSingleMethod(
  url: string,
  method: 'HEAD' | 'GET',
  timeoutMs: number,
  fetchImpl: typeof fetch,
  parentSignal?: AbortSignal,
  captureBody?: { readonly enabled: boolean; readonly maxBytes: number },
): Promise<{ readonly statusCode: number; readonly bodySnippet?: string } | { readonly error: string }> {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal !== undefined) {
    if (parentSignal.aborted) {
      return { error: 'URL check aborted' };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`URL check timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method,
      redirect: 'follow',
      signal: controller.signal,
    });
    const statusCode = response.status;
    if (captureBody?.enabled === true && method === 'GET' && statusCode >= 200 && statusCode < 400) {
      const bodySnippet = await readBoundedResponseSnippet(response, captureBody.maxBytes);
      return { statusCode, bodySnippet };
    }
    await cancelResponseBodySafely(response);
    return { statusCode };
  } catch (error: unknown) {
    if (timedOut) {
      return { error: `Timed out after ${timeoutMs}ms` };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { error: message };
  } finally {
    clearTimeout(timer);
    if (parentSignal !== undefined) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

export async function checkUrlAlive(
  url: string,
  options: CheckUrlAliveOptions = {},
): Promise<UrlCheckResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_URL_CHECK_TIMEOUT_SEC * 1_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const captureBody = options.captureBodySnippet === true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_URL_BODY_SNIPPET_BYTES;

  if (captureBody) {
    const getOutcome = await fetchSingleMethod(
      url,
      'GET',
      timeoutMs,
      fetchImpl,
      options.abortSignal,
      { enabled: true, maxBytes: maxBodyBytes },
    );
    if ('statusCode' in getOutcome) {
      const alive = getOutcome.statusCode >= 200 && getOutcome.statusCode < 400;
      return {
        url,
        alive,
        method: 'GET',
        statusCode: getOutcome.statusCode,
        ...(getOutcome.bodySnippet !== undefined ? { bodySnippet: getOutcome.bodySnippet } : {}),
        ...(!alive ? { error: `HTTP ${getOutcome.statusCode}` } : {}),
      };
    }
    return {
      url,
      alive: false,
      method: 'GET',
      error: getOutcome.error,
    };
  }

  const headOutcome = await fetchSingleMethod(
    url,
    'HEAD',
    timeoutMs,
    fetchImpl,
    options.abortSignal,
  );

  if ('statusCode' in headOutcome) {
    if (headOutcome.statusCode >= 200 && headOutcome.statusCode < 400) {
      return {
        url,
        alive: true,
        method: 'HEAD',
        statusCode: headOutcome.statusCode,
      };
    }

    // Some servers disallow HEAD (405/501/403); retry with GET before declaring dead.
    if (
      headOutcome.statusCode === 405 ||
      headOutcome.statusCode === 501 ||
      headOutcome.statusCode === 403
    ) {
      const getOutcome = await fetchSingleMethod(
        url,
        'GET',
        timeoutMs,
        fetchImpl,
        options.abortSignal,
      );
      if ('statusCode' in getOutcome) {
        return {
          url,
          alive: getOutcome.statusCode >= 200 && getOutcome.statusCode < 400,
          method: 'GET',
          statusCode: getOutcome.statusCode,
          ...(getOutcome.statusCode >= 400
            ? { error: `HTTP ${getOutcome.statusCode}` }
            : {}),
        };
      }
      return {
        url,
        alive: false,
        method: 'GET',
        error: getOutcome.error,
      };
    }

    return {
      url,
      alive: false,
      method: 'HEAD',
      statusCode: headOutcome.statusCode,
      error: `HTTP ${headOutcome.statusCode}`,
    };
  }

  return {
    url,
    alive: false,
    method: 'HEAD',
    error: headOutcome.error,
  };
}

async function runWithConcurrency<TInput, TResult>(
  items: readonly TInput[],
  concurrency: number,
  worker: (item: TInput) => Promise<TResult>,
): Promise<TResult[]> {
  const results = new Array<TResult>(items.length);
  let nextIndex = 0;

  const runners: Promise<void>[] = [];
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  for (let w = 0; w < workerCount; w += 1) {
    runners.push(
      (async () => {
        while (true) {
          const current = nextIndex;
          nextIndex += 1;
          if (current >= items.length) {
            return;
          }
          const item = items[current];
          if (item !== undefined) {
            results[current] = await worker(item);
          }
        }
      })(),
    );
  }

  await Promise.all(runners);
  return results;
}

function resolveFileInWorkingDir(
  resolvedWorkingDir: string,
  rawPath: string,
): { readonly ok: true; readonly absolutePath: string; readonly relativePath: string } | { readonly ok: false; readonly error: string } {
  try {
    const resolved = resolveSafeRelativePath(resolvedWorkingDir, rawPath);
    return {
      ok: true,
      absolutePath: resolved.absolutePath,
      relativePath: resolved.relativePath,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: `Invalid path "${rawPath}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

interface PlannedCheck {
  readonly id: string;
  readonly source: ScriptCheckSource;
  readonly type: ScriptCheckType;
  readonly target: string;
  readonly run: () => Promise<{
    readonly passed: boolean;
    readonly detail: string;
    readonly errorCode?: string;
  }>;
}

function createExpectedOutputCheck(
  resolvedWorkingDir: string,
  output: ExpectedOutput,
  index: number,
): PlannedCheck {
  return {
    id: `expected-output-${index + 1}`,
    source: 'expected_output',
    type: 'expected_output',
    target: output.path,
    run: async () => {
      const resolved = resolveFileInWorkingDir(resolvedWorkingDir, output.path);
      if (!resolved.ok) {
        return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
      }

      if (!existsSync(resolved.absolutePath)) {
        return {
          passed: false,
          detail: `Expected output "${resolved.relativePath}" does not exist`,
          errorCode: 'FILE_MISSING',
        };
      }

      const stats = statSync(resolved.absolutePath);
      if (!stats.isFile()) {
        return {
          passed: false,
          detail: `Expected output "${resolved.relativePath}" is not a regular file`,
          errorCode: 'NOT_A_FILE',
        };
      }

      if (stats.size <= 0) {
        return {
          passed: false,
          detail: `Expected output "${resolved.relativePath}" is empty (0 bytes)`,
          errorCode: 'EMPTY_FILE',
        };
      }

      if (output.format === 'csv') {
        const streamedCsv = await parseCsvFileStreaming(resolved.absolutePath, {
          minRows: 1,
          requireAtLeastOneNonEmptyDataCell: true,
        });
        if (!streamedCsv.ok) {
          return {
            passed: false,
            detail: `Expected CSV output "${resolved.relativePath}" failed validation: ${streamedCsv.error}`,
            errorCode: streamedCsv.errorCode,
          };
        }
      } else if (output.format !== 'any') {
        const content = readFileSync(resolved.absolutePath, 'utf8');
        if (content.trim().length === 0) {
          return {
            passed: false,
            detail: `Expected ${output.format} output "${resolved.relativePath}" contains only whitespace`,
            errorCode: 'EMPTY_FILE',
          };
        }

        if (output.format === 'json') {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(content);
          } catch (error: unknown) {
            return {
              passed: false,
              detail: `Expected JSON output "${resolved.relativePath}" failed JSON.parse: ${error instanceof Error ? error.message : String(error)}`,
              errorCode: 'INVALID_JSON',
            };
          }
          if (
            parsedJson === null ||
            (Array.isArray(parsedJson) && parsedJson.length === 0) ||
            (typeof parsedJson === 'object' &&
              !Array.isArray(parsedJson) &&
              Object.keys(parsedJson as Record<string, unknown>).length === 0)
          ) {
            return {
              passed: false,
              detail: `Expected JSON output "${resolved.relativePath}" is empty (${JSON.stringify(parsedJson)})`,
              errorCode: 'EMPTY_JSON',
            };
          }
        } else if (output.format === 'code') {
          const placeholderMatch = CODE_PLACEHOLDER_BASELINE_REGEX.exec(content);
          if (placeholderMatch !== null) {
            return {
              passed: false,
              detail: `Code output "${resolved.relativePath}" contains forbidden placeholder marker "${placeholderMatch[0]}"`,
              errorCode: 'CODE_PLACEHOLDER_DETECTED',
            };
          }
          if (EMPTY_CATCH_BASELINE_REGEX.test(content)) {
            return {
              passed: false,
              detail: `Code output "${resolved.relativePath}" contains a silent empty catch {} block`,
              errorCode: 'EMPTY_CATCH_BLOCK',
            };
          }
        }
      }

      return {
        passed: true,
        detail: `Expected ${output.format} output "${resolved.relativePath}" exists (${stats.size} bytes)`,
      };
    },
  };
}

export function resolveRuleTargetPaths(
  selector: string,
  expectedOutputs: readonly ExpectedOutput[],
): { readonly paths: readonly string[]; readonly isDynamic: boolean } {
  const trimmed = selector.trim();
  if (trimmed === '@expectedOutputs') {
    return {
      paths: expectedOutputs.map((item) => item.path),
      isDynamic: true,
    };
  }

  const formatMatch = FORMAT_SELECTOR_REGEX.exec(trimmed);
  if (formatMatch !== null && formatMatch[1] !== undefined) {
    const targetFormat = formatMatch[1];
    return {
      paths: expectedOutputs
        .filter((item) => item.format === targetFormat)
        .map((item) => item.path),
      isDynamic: true,
    };
  }

  const templateMatch = EXPECTED_OUTPUT_INDEX_TEMPLATE_REGEX.exec(trimmed);
  if (templateMatch !== null && templateMatch[1] !== undefined) {
    const idx = Number.parseInt(templateMatch[1], 10);
    const matched = expectedOutputs[idx];
    return {
      paths: matched !== undefined ? [matched.path] : [],
      isDynamic: true,
    };
  }

  return {
    paths: [trimmed],
    isDynamic: false,
  };
}

function createRuleCheck(
  resolvedWorkingDir: string,
  rule: ScriptCheckRule,
  resolvedTargetPath: string | undefined,
  source: 'skill_pack' | 'task_node',
  idSuffix: string,
  config: ScriptGateVerifierConfig,
  runtime: {
    readonly fetchImpl: typeof fetch;
    readonly abortSignal?: AbortSignal;
    readonly commandTimeoutOverrideMs?: number;
    readonly commandIdleTimeoutOverrideMs?: number;
    readonly maxUrlConcurrency: number;
  },
): PlannedCheck {
  const id = `${source}-${rule.type}-${idSuffix}`;
  const target = rule.type === 'command' ? rule.command : (resolvedTargetPath ?? rule.target ?? rule.path ?? '');

  return {
    id,
    source,
    type: rule.type,
    target,
    run: async () => {
      switch (rule.type) {
        case 'file_exists': {
          const resolved = resolveFileInWorkingDir(resolvedWorkingDir, target);
          if (!resolved.ok) {
            return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
          }
          if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
            return {
              passed: false,
              detail: `Required file "${resolved.relativePath}" not found`,
              errorCode: 'FILE_MISSING',
            };
          }
          return { passed: true, detail: `File "${resolved.relativePath}" exists` };
        }

        case 'min_bytes': {
          const resolved = resolveFileInWorkingDir(resolvedWorkingDir, target);
          if (!resolved.ok) {
            return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
          }
          if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" missing for min_bytes check`,
              errorCode: 'FILE_MISSING',
            };
          }
          const bytes = statSync(resolved.absolutePath).size;
          if (bytes < rule.minBytes) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" is ${bytes} bytes, minimum required is ${rule.minBytes} bytes`,
              errorCode: 'MIN_BYTES_FAILED',
            };
          }
          return {
            passed: true,
            detail: `File "${resolved.relativePath}" size ${bytes} >= ${rule.minBytes} bytes`,
          };
        }

        case 'json_valid': {
          const resolved = resolveFileInWorkingDir(resolvedWorkingDir, target);
          if (!resolved.ok) {
            return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
          }
          if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
            return {
              passed: false,
              detail: `JSON file "${resolved.relativePath}" not found`,
              errorCode: 'FILE_MISSING',
            };
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'));
          } catch (error: unknown) {
            return {
              passed: false,
              detail: `JSON parse failed for "${resolved.relativePath}": ${error instanceof Error ? error.message : String(error)}`,
              errorCode: 'INVALID_JSON',
            };
          }

          if (rule.requiredKeys !== undefined && rule.requiredKeys.length > 0) {
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              return {
                passed: false,
                detail: `JSON file "${resolved.relativePath}" must be a JSON object to satisfy requiredKeys`,
                errorCode: 'JSON_NOT_OBJECT',
              };
            }
            const record = parsed as Record<string, unknown>;
            const missingKeys = rule.requiredKeys.filter(
              (key) => !Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined,
            );
            if (missingKeys.length > 0) {
              return {
                passed: false,
                detail: `JSON file "${resolved.relativePath}" is missing required key(s): ${missingKeys.join(', ')}`,
                errorCode: 'JSON_MISSING_KEYS',
              };
            }
          }

          return {
            passed: true,
            detail: `JSON file "${resolved.relativePath}" parsed successfully`,
          };
        }

        case 'csv_schema': {
          const resolved = resolveFileInWorkingDir(resolvedWorkingDir, target);
          if (!resolved.ok) {
            return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
          }
          if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
            return {
              passed: false,
              detail: `CSV file "${resolved.relativePath}" not found`,
              errorCode: 'FILE_MISSING',
            };
          }
          const csv = await parseCsvFileStreaming(resolved.absolutePath, {
            ...(rule.requiredColumns !== undefined ? { requiredColumns: rule.requiredColumns } : {}),
            ...(rule.minRows !== undefined ? { minRows: rule.minRows } : {}),
            ...(rule.allowEmptyCells !== undefined ? { allowEmptyCells: rule.allowEmptyCells } : {}),
          });
          if (!csv.ok) {
            return {
              passed: false,
              detail: `CSV schema validation failed for "${resolved.relativePath}": ${csv.error}`,
              errorCode: csv.errorCode,
            };
          }

          return {
            passed: true,
            detail: `CSV "${resolved.relativePath}" valid (${csv.headers.length} cols, ${csv.rowCount} rows)`,
          };
        }

        case 'regex_match': {
          const resolved = resolveFileInWorkingDir(resolvedWorkingDir, target);
          if (!resolved.ok) {
            return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
          }
          if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" not found for regex_match`,
              errorCode: 'FILE_MISSING',
            };
          }

          let regex: RegExp;
          try {
            regex = new RegExp(rule.pattern, rule.flags ?? '');
          } catch (error: unknown) {
            return {
              passed: false,
              detail: `Invalid regex pattern /${rule.pattern}/${rule.flags ?? ''}: ${error instanceof Error ? error.message : String(error)}`,
              errorCode: 'INVALID_REGEX',
            };
          }

          const content = readFileSync(resolved.absolutePath, 'utf8');
          const matched = regex.test(content);
          const mustMatch = rule.mustMatch ?? true;

          if (mustMatch && !matched) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" did not match required regex /${rule.pattern}/${rule.flags ?? ''}`,
              errorCode: 'REGEX_MISMATCH',
            };
          }
          if (!mustMatch && matched) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" matched forbidden regex /${rule.pattern}/${rule.flags ?? ''}`,
              errorCode: 'FORBIDDEN_REGEX_MATCH',
            };
          }

          return {
            passed: true,
            detail: mustMatch
              ? `File "${resolved.relativePath}" matched /${rule.pattern}/${rule.flags ?? ''}`
              : `File "${resolved.relativePath}" is clean of forbidden /${rule.pattern}/${rule.flags ?? ''}`,
          };
        }

        case 'command': {
          let execCwd = resolvedWorkingDir;
          if (rule.cwd !== undefined) {
            const resolvedCwd = resolveFileInWorkingDir(resolvedWorkingDir, rule.cwd);
            if (!resolvedCwd.ok) {
              return {
                passed: false,
                detail: `Invalid command cwd: ${resolvedCwd.error}`,
                errorCode: 'INVALID_CWD',
              };
            }
            if (!existsSync(resolvedCwd.absolutePath) || !statSync(resolvedCwd.absolutePath).isDirectory()) {
              return {
                passed: false,
                detail: `Command cwd "${resolvedCwd.relativePath}" does not exist or is not a directory`,
                errorCode: 'CWD_NOT_FOUND',
              };
            }
            execCwd = resolvedCwd.absolutePath;
          }

          const timeoutMs =
            runtime.commandTimeoutOverrideMs ??
            (rule.timeoutSec ?? config.defaultCommandTimeoutSec) * 1_000;
          const idleTimeoutMs = Math.min(
            timeoutMs,
            runtime.commandIdleTimeoutOverrideMs ?? config.defaultCommandIdleTimeoutSec * 1_000,
          );

          const procResult = await runGuardedProcess({
            command: rule.command,
            args: rule.args ?? [],
            cwd: execCwd,
            timeoutMs,
            idleTimeoutMs,
            detectInteractivePrompts: true,
            promptDebounceMs: 1_500,
            ...(runtime.abortSignal !== undefined ? { abortSignal: runtime.abortSignal } : {}),
          });

          if (procResult.ok) {
            return {
              passed: true,
              detail: `Command "${rule.command}" exited 0 in ${procResult.durationMs}ms`,
            };
          }

          const outputSnippet = truncateTextSafely(
            (procResult.stderr.trim() || procResult.stdout.trim()).replace(/\s+/gu, ' '),
            140,
          );
          const reasonDetail =
            procResult.terminationReason !== 'EXITED'
              ? `terminated by watchdog (${procResult.terminationReason})`
              : `failed with exit code ${String(procResult.exitCode)}`;

          return {
            passed: false,
            detail: `Command "${rule.command}" ${reasonDetail}${outputSnippet.length > 0 ? `: ${outputSnippet}` : ''}`,
            errorCode:
              procResult.terminationReason !== 'EXITED'
                ? procResult.terminationReason
                : 'COMMAND_NON_ZERO',
          };
        }

        case 'urls_alive': {
          const resolved = resolveFileInWorkingDir(resolvedWorkingDir, target);
          if (!resolved.ok) {
            return { passed: false, detail: resolved.error, errorCode: 'INVALID_PATH' };
          }
          if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" not found for urls_alive check`,
              errorCode: 'FILE_MISSING',
            };
          }

          const content = readFileSync(resolved.absolutePath, 'utf8');
          const urls = extractHttpUrls(content);
          const minUrls = rule.minUrls ?? 0;

          if (urls.length < minUrls) {
            return {
              passed: false,
              detail: `File "${resolved.relativePath}" contains ${urls.length} URL(s), requires minUrls >= ${minUrls}`,
              errorCode: 'INSUFFICIENT_URLS',
            };
          }

          if (urls.length === 0) {
            return {
              passed: true,
              detail: `File "${resolved.relativePath}" contains 0 URLs (minUrls=0)`,
            };
          }

          const requiredKeywords = rule.requiredKeywords ?? [];
          const captureBodySnippet = requiredKeywords.length > 0;
          const timeoutMs = (rule.timeoutSec ?? config.defaultUrlTimeoutSec) * 1_000;
          const urlResults = await runWithConcurrency(
            urls,
            runtime.maxUrlConcurrency,
            (url) =>
              checkUrlAlive(url, {
                timeoutMs,
                fetchImpl: runtime.fetchImpl,
                captureBodySnippet,
                ...(rule.maxBodyBytes !== undefined ? { maxBodyBytes: rule.maxBodyBytes } : {}),
                ...(runtime.abortSignal !== undefined ? { abortSignal: runtime.abortSignal } : {}),
              }),
          );

          const dead = urlResults.filter((item) => !item.alive);
          if (dead.length > 0) {
            const sample = dead
              .slice(0, 3)
              .map(
                (item) =>
                  `${item.url} (${item.statusCode !== undefined ? `HTTP ${item.statusCode}` : (item.error ?? 'unreachable')})`,
              )
              .join('; ');
            return {
              passed: false,
              detail: `${dead.length}/${urls.length} URL(s) unreachable in "${resolved.relativePath}": ${sample}`,
              errorCode: 'DEAD_URLS',
            };
          }

          if (requiredKeywords.length > 0) {
            const combinedBodyLower = urlResults
              .map((item) => item.bodySnippet ?? '')
              .join('\n')
              .toLowerCase();
            const missingKeywords = requiredKeywords.filter(
              (kw) => !combinedBodyLower.includes(kw.toLowerCase()),
            );
            if (missingKeywords.length > 0) {
              return {
                passed: false,
                detail: `Cited URL(s) in "${resolved.relativePath}" did not contain required keyword(s): ${missingKeywords.join(', ')}`,
                errorCode: 'URL_KEYWORD_MISSING',
              };
            }
          }

          return {
            passed: true,
            detail:
              requiredKeywords.length > 0
                ? `All ${urls.length} URL(s) in "${resolved.relativePath}" are alive and matched ${requiredKeywords.length} required keyword(s)`
                : `All ${urls.length} URL(s) in "${resolved.relativePath}" are alive`,
          };
        }
      }
    },
  };
}

function buildGate1Summary(report: {
  readonly passed: boolean;
  readonly shortCircuited: boolean;
  readonly executedChecks: number;
  readonly totalChecks: number;
  readonly passedChecks: number;
  readonly failedChecks: number;
  readonly skippedChecks: number;
  readonly checks: readonly ScriptCheckOutcome[];
  readonly skippedDynamicTargets: readonly string[];
  readonly defects: readonly string[];
}): string {
  const countsByType = new Map<string, number>();
  for (const check of report.checks) {
    countsByType.set(check.type, (countsByType.get(check.type) ?? 0) + 1);
  }
  const breakdown = Array.from(countsByType.entries())
    .map(([type, count]) => `${type}:${count}`)
    .join(', ');
  const hasCommandCheck = (countsByType.get('command') ?? 0) > 0;
  const skippedNote =
    report.skippedDynamicTargets.length > 0
      ? `; skipped unmatched dynamic rules: ${report.skippedDynamicTargets.slice(0, 3).join(', ')}`
      : '';

  if (report.passed) {
    const scopeCaution = !hasCommandCheck
      ? ' [Scope note: no automated command/test suite executed; audit content thoroughly]'
      : '';
    return truncateTextSafely(
      `Gate 1 PASSED (${report.passedChecks}/${report.totalChecks} deterministic checks: ${breakdown || 'none'}${skippedNote}).${scopeCaution}`,
      MAX_SCRIPT_GATE_SUMMARY_CHARS,
    );
  }
  const leadDefects = report.defects.slice(0, 3).join(' | ');
  return truncateTextSafely(
    `Gate 1 FAILED (${report.failedChecks} failed, ${report.executedChecks}/${report.totalChecks} executed${report.shortCircuited ? ', short-circuited' : ''}): ${leadDefects}`,
    MAX_SCRIPT_GATE_SUMMARY_CHARS,
  );
}

export class ScriptGateVerifier {
  private readonly config: ScriptGateVerifierConfig;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: ScriptGateVerifierOptions = {}) {
    const { fetchImpl, ...rawConfig } = options;
    this.config = ScriptGateVerifierConfigSchema.parse(rawConfig);
    this.fetchImpl = fetchImpl ?? fetch;
  }

  public async verify(options: RunScriptGateOptions): Promise<ScriptGateReport> {
    const startedAt = Date.now();
    const resolvedWorkingDir = path.resolve(options.workingDir);
    const packet = options.packet !== undefined ? TaskPacketSchema.parse(options.packet) : undefined;
    const skillPack =
      options.skillPack !== undefined ? SkillPackSpecSchema.parse(options.skillPack) : undefined;
    const expectedOutputs: readonly ExpectedOutput[] =
      options.expectedOutputs !== undefined
        ? z.array(ExpectedOutputSchema).parse(options.expectedOutputs)
        : (packet?.expectedOutputs ?? []);
    const skillPackRules = skillPack?.scriptChecks ?? [];
    const nodeRules =
      options.nodeScriptChecks !== undefined
        ? z.array(ScriptCheckRuleSchema).parse(options.nodeScriptChecks)
        : [];

    const failFast = options.failFast ?? this.config.defaultFailFast;
    const fetchImpl = options.fetchImpl ?? this.fetchImpl;
    const commandTimeoutOverrideMs =
      options.commandTimeoutOverrideMs ?? this.config.commandTimeoutOverrideMs;
    const commandIdleTimeoutOverrideMs =
      options.commandIdleTimeoutOverrideMs ?? this.config.commandIdleTimeoutOverrideMs;
    const maxUrlConcurrency = options.maxUrlConcurrency ?? this.config.maxUrlConcurrency;

    if (options.ledger !== undefined) {
      options.ledger.recordDeterministicOp('gate1-script-check', packet?.taskId, packet?.attempt);
    }

    const plannedChecks: PlannedCheck[] = [];
    for (let i = 0; i < expectedOutputs.length; i += 1) {
      const output = expectedOutputs[i];
      if (output !== undefined) {
        plannedChecks.push(createExpectedOutputCheck(resolvedWorkingDir, output, i));
      }
    }

    const runtime = {
      fetchImpl,
      ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
      ...(commandTimeoutOverrideMs !== undefined ? { commandTimeoutOverrideMs } : {}),
      ...(commandIdleTimeoutOverrideMs !== undefined ? { commandIdleTimeoutOverrideMs } : {}),
      maxUrlConcurrency,
    };

    const skippedDynamicTargets: string[] = [];
    const appendRuleChecks = (
      rules: readonly ScriptCheckRule[],
      source: 'skill_pack' | 'task_node',
    ): void => {
      for (let i = 0; i < rules.length; i += 1) {
        const rule = rules[i];
        if (rule === undefined) {
          continue;
        }
        if (rule.type === 'command') {
          plannedChecks.push(
            createRuleCheck(resolvedWorkingDir, rule, undefined, source, String(i + 1), this.config, runtime),
          );
          continue;
        }
        const selector = rule.target ?? rule.path ?? '';
        const resolvedTargets = resolveRuleTargetPaths(selector, expectedOutputs);
        if (resolvedTargets.paths.length === 0 && resolvedTargets.isDynamic) {
          skippedDynamicTargets.push(`${rule.type}(${selector})`);
          continue;
        }
        for (let tIdx = 0; tIdx < resolvedTargets.paths.length; tIdx += 1) {
          const targetPath = resolvedTargets.paths[tIdx];
          if (targetPath === undefined) {
            continue;
          }
          const suffix =
            resolvedTargets.paths.length === 1 ? String(i + 1) : `${i + 1}.${tIdx + 1}`;
          plannedChecks.push(
            createRuleCheck(resolvedWorkingDir, rule, targetPath, source, suffix, this.config, runtime),
          );
        }
      }
    };

    appendRuleChecks(skillPackRules, 'skill_pack');
    appendRuleChecks(nodeRules, 'task_node');

    const outcomes: ScriptCheckOutcome[] = [];
    const defects: string[] = [];
    let passedChecks = 0;
    let failedChecks = 0;
    let shortCircuited = false;

    for (let i = 0; i < plannedChecks.length; i += 1) {
      const check = plannedChecks[i];
      if (check === undefined) {
        continue;
      }

      if (options.abortSignal?.aborted === true) {
        shortCircuited = true;
        failedChecks += 1;
        const detail = truncateDetail(`Gate 1 check "${check.id}" aborted before execution`);
        outcomes.push({
          id: check.id,
          source: check.source,
          type: check.type,
          target: check.target,
          passed: false,
          durationMs: 0,
          detail,
          errorCode: 'ABORTED',
        });
        defects.push(truncateDefect(detail));
        break;
      }

      const checkStart = Date.now();
      const result = await check.run();
      const checkDurationMs = Math.max(0, Date.now() - checkStart);
      const detail = truncateDetail(result.detail);

      outcomes.push({
        id: check.id,
        source: check.source,
        type: check.type,
        target: check.target,
        passed: result.passed,
        durationMs: checkDurationMs,
        detail,
        ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
      });

      if (result.passed) {
        passedChecks += 1;
      } else {
        failedChecks += 1;
        defects.push(truncateDefect(detail));
        if (failFast && i < plannedChecks.length - 1) {
          shortCircuited = true;
          break;
        }
      }
    }

    const totalChecks = plannedChecks.length;
    const executedChecks = outcomes.length;
    const skippedChecks = Math.max(0, totalChecks - executedChecks);
    const passed = failedChecks === 0;
    const durationMs = Math.max(0, Date.now() - startedAt);
    const summary = buildGate1Summary({
      passed,
      shortCircuited,
      executedChecks,
      totalChecks,
      passedChecks,
      failedChecks,
      skippedChecks,
      checks: outcomes,
      skippedDynamicTargets,
      defects,
    });

    const rejectionSummary = !passed
      ? formatRejectionSummary(defects, 'Gate 1 rejected')
      : undefined;

    return ScriptGateReportSchema.parse({
      passed,
      shortCircuited,
      skipBlindQa: !passed,
      totalChecks,
      executedChecks,
      passedChecks,
      failedChecks,
      skippedChecks,
      durationMs,
      checks: outcomes,
      defects,
      summary,
      ...(rejectionSummary !== undefined ? { rejectionSummary } : {}),
    });
  }
}

export async function runScriptGate(options: RunScriptGateOptions): Promise<ScriptGateReport> {
  const verifier = new ScriptGateVerifier({
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.commandTimeoutOverrideMs !== undefined
      ? { commandTimeoutOverrideMs: options.commandTimeoutOverrideMs }
      : {}),
    ...(options.commandIdleTimeoutOverrideMs !== undefined
      ? { commandIdleTimeoutOverrideMs: options.commandIdleTimeoutOverrideMs }
      : {}),
    ...(options.maxUrlConcurrency !== undefined
      ? { maxUrlConcurrency: options.maxUrlConcurrency }
      : {}),
  });
  return verifier.verify(options);
}
