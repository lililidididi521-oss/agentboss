import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const WINDOWS_DRIVE_PREFIX_REGEX = /^[A-Za-z]:/u;
const MAX_CHAR_CLASS_EXPANSION = 256;
const MAX_BRACE_EXPANSIONS = 64;
export const DEFAULT_CASE_INSENSITIVE_FS =
  process.platform === 'win32' || process.platform === 'darwin';

export interface WriteScopeMatchOptions {
  readonly caseInsensitive?: boolean;
}

export const WRITE_SCOPE_SECURITY_ERROR_CODES = [
  'EMPTY_PATH',
  'NULL_BYTE',
  'ABSOLUTE_PATH',
  'PATH_TRAVERSAL',
  'SYMLINK_ESCAPE',
  'OUTSIDE_WORKSPACE',
  'OUTSIDE_WRITE_SCOPE',
  'INVALID_SCOPE',
] as const;

export const WriteScopeSecurityErrorCodeSchema = z.enum(WRITE_SCOPE_SECURITY_ERROR_CODES);
export type WriteScopeSecurityErrorCode = z.infer<typeof WriteScopeSecurityErrorCodeSchema>;

export const TaskLockIdSchema = z.string().trim().min(1).max(128);
export const WriteScopePatternsSchema = z.array(z.string()).min(1).readonly();

export const AssertPathWithinWriteScopeInputSchema = z.strictObject({
  workingDir: z.string().trim().min(1),
  targetPath: z.string(),
  writeScope: WriteScopePatternsSchema,
  allowAbsoluteWithinWorkspace: z.boolean().default(false),
  checkSymlinks: z.boolean().default(true),
});

export type AssertPathWithinWriteScopeInput = z.input<
  typeof AssertPathWithinWriteScopeInputSchema
>;

export class WriteScopeSecurityError extends Error {
  readonly code: WriteScopeSecurityErrorCode;
  readonly targetPath: string | undefined;

  constructor(code: WriteScopeSecurityErrorCode, message: string, targetPath?: string) {
    super(message);
    this.name = 'WriteScopeSecurityError';
    this.code = code;
    this.targetPath = targetPath;
  }
}

export interface WriteScopeOverlapDetail {
  readonly requestedPattern: string;
  readonly conflictingPattern: string;
}

export interface WriteScopeConflict {
  readonly holderTaskId: string;
  readonly holderWriteScope: readonly string[];
  readonly overlaps: readonly WriteScopeOverlapDetail[];
}

export interface StaticScopeConflictPair {
  readonly taskIdA: string;
  readonly taskIdB: string;
  readonly overlaps: readonly WriteScopeOverlapDetail[];
}

export interface ResolvedWriteTarget {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly matchedPattern: string;
}

export interface PathSecurityFs {
  readonly existsSync: (targetPath: string) => boolean;
  readonly lstatSync: (targetPath: string) => { isSymbolicLink(): boolean };
  readonly readlinkSync: (targetPath: string) => string;
  readonly realpathSync: (targetPath: string) => string;
}

const DEFAULT_PATH_SECURITY_FS: PathSecurityFs = {
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
};

export interface WriteScopeLockLease {
  readonly leaseId: string;
  readonly taskId: string;
  readonly writeScope: readonly string[];
  readonly acquiredAt: string;
  readonly released: boolean;
  release(): boolean;
}

export type TryAcquireResult =
  | {
      readonly acquired: true;
      readonly lease: WriteScopeLockLease;
      readonly conflicts: readonly [];
    }
  | {
      readonly acquired: false;
      readonly conflicts: readonly WriteScopeConflict[];
      readonly holderTaskIds: readonly string[];
    };

export interface AcquireLockOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ActiveWriteScopeLockInfo {
  readonly leaseId: string;
  readonly taskId: string;
  readonly writeScope: readonly string[];
  readonly acquiredAt: string;
}

export interface QueuedLockRequest {
  readonly requestId: string;
  readonly taskId: string;
  readonly writeScope: readonly string[];
  readonly enqueuedAt: string;
}

export interface WriteScopeLockSnapshot {
  readonly activeLocks: readonly ActiveWriteScopeLockInfo[];
  readonly waitingQueue: readonly QueuedLockRequest[];
}

type SegmentToken =
  | { readonly kind: 'star' }
  | { readonly kind: 'any' }
  | { readonly kind: 'char'; readonly value: string }
  | {
      readonly kind: 'class';
      readonly negated: boolean;
      readonly unbounded: boolean;
      readonly chars: readonly string[];
      readonly matches: (ch: string) => boolean;
    };

function isAbsolutePathString(rawPath: string): boolean {
  return (
    path.isAbsolute(rawPath) ||
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_REGEX.test(rawPath)
  );
}

function assertNoNullOrTraversal(rawPath: string): void {
  if (rawPath.includes('\0')) {
    throw new WriteScopeSecurityError(
      'NULL_BYTE',
      `Path contains forbidden null byte: "${rawPath}"`,
      rawPath,
    );
  }
  const slashNormalized = rawPath.replaceAll('\\', '/');
  for (const segment of slashNormalized.split('/')) {
    if (segment === '..') {
      throw new WriteScopeSecurityError(
        'PATH_TRAVERSAL',
        `Path traversal ("..") is forbidden: "${rawPath}"`,
        rawPath,
      );
    }
  }
}

export function normalizeWriteScopePattern(rawPattern: string): string {
  const trimmed = rawPattern.trim();
  if (trimmed.length === 0) {
    throw new WriteScopeSecurityError(
      'EMPTY_PATH',
      'Write scope pattern must not be empty',
      rawPattern,
    );
  }

  assertNoNullOrTraversal(trimmed);

  if (isAbsolutePathString(trimmed)) {
    throw new WriteScopeSecurityError(
      'ABSOLUTE_PATH',
      `Write scope pattern must be relative, received absolute path: "${rawPattern}"`,
      rawPattern,
    );
  }

  const slashNormalized = trimmed.replaceAll('\\', '/');
  const hasTrailingSlash = slashNormalized.endsWith('/');
  const rawSegments = slashNormalized.split('/');

  const collapsed: string[] = [];
  for (const segment of rawSegments) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }
    if (segment === '**' && collapsed[collapsed.length - 1] === '**') {
      continue;
    }
    collapsed.push(segment);
  }

  if (collapsed.length === 0) {
    return '**';
  }

  if (hasTrailingSlash && collapsed[collapsed.length - 1] !== '**') {
    collapsed.push('**');
  }

  return collapsed.join('/');
}

export function expandBracePattern(pattern: string): string[] {
  const openIdx = pattern.indexOf('{');
  if (openIdx === -1) {
    return [pattern];
  }

  // Find matching closing brace supporting flat or nested braces.
  let depth = 0;
  let closeIdx = -1;
  const commas: number[] = [];
  for (let i = openIdx; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    } else if (ch === ',' && depth === 1) {
      commas.push(i);
    }
  }

  if (closeIdx === -1 || commas.length === 0) {
    return [pattern];
  }

  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const branches: string[] = [];
  let prev = openIdx + 1;
  for (const commaIdx of commas) {
    branches.push(pattern.slice(prev, commaIdx));
    prev = commaIdx + 1;
  }
  branches.push(pattern.slice(prev, closeIdx));

  const expanded: string[] = [];
  for (const branch of branches) {
    for (const sub of expandBracePattern(`${prefix}${branch}${suffix}`)) {
      expanded.push(sub);
      if (expanded.length >= MAX_BRACE_EXPANSIONS) {
        throw new WriteScopeSecurityError(
          'INVALID_SCOPE',
          `Brace expansion in writeScope pattern "${pattern}" exceeded maximum limit (${MAX_BRACE_EXPANSIONS})`,
          pattern,
        );
      }
    }
  }
  return expanded;
}

export function normalizeWriteScope(writeScope: readonly string[]): string[] {
  const parsed = WriteScopePatternsSchema.safeParse(writeScope);
  if (!parsed.success) {
    throw new WriteScopeSecurityError(
      'INVALID_SCOPE',
      `writeScope must contain at least one pattern: ${parsed.error.message}`,
    );
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawPattern of parsed.data) {
    for (const branchPattern of expandBracePattern(rawPattern)) {
      const pattern = normalizeWriteScopePattern(branchPattern);
      if (!seen.has(pattern)) {
        seen.add(pattern);
        normalized.push(pattern);
      }
    }
  }
  return normalized;
}

function normalizeTargetRelativePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new WriteScopeSecurityError('EMPTY_PATH', 'Target path must not be empty', rawPath);
  }

  assertNoNullOrTraversal(trimmed);

  if (isAbsolutePathString(trimmed)) {
    throw new WriteScopeSecurityError(
      'ABSOLUTE_PATH',
      `Target path must be relative, received absolute path: "${rawPath}"`,
      rawPath,
    );
  }

  const slashNormalized = trimmed.replaceAll('\\', '/');
  const segments = slashNormalized
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');

  if (segments.length === 0) {
    throw new WriteScopeSecurityError(
      'OUTSIDE_WORKSPACE',
      `Target path must point to a file inside workspace: "${rawPath}"`,
      rawPath,
    );
  }

  return segments.join('/');
}

function parseCharClassToken(
  pattern: string,
  startIndex: number,
): { readonly token: SegmentToken; readonly nextIndex: number } | undefined {
  let cursor = startIndex + 1;
  if (cursor >= pattern.length) {
    return undefined;
  }

  let negated = false;
  if (pattern[cursor] === '!' || pattern[cursor] === '^') {
    negated = true;
    cursor += 1;
  }

  const closeIndex = pattern.indexOf(']', cursor);
  if (closeIndex === -1 || closeIndex === cursor) {
    return undefined;
  }

  const body = pattern.slice(cursor, closeIndex);
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const singles = new Set<string>();
  const sampleChars: string[] = [];
  let unbounded = negated;

  for (let i = 0; i < body.length; i += 1) {
    const current = body[i];
    if (current === undefined) {
      break;
    }
    const next = body[i + 1];
    const rangeEnd = body[i + 2];
    if (next === '-' && rangeEnd !== undefined) {
      const startCode = current.charCodeAt(0);
      const endCode = rangeEnd.charCodeAt(0);
      const lo = Math.min(startCode, endCode);
      const hi = Math.max(startCode, endCode);
      ranges.push({ start: lo, end: hi });
      if (hi - lo + 1 > MAX_CHAR_CLASS_EXPANSION) {
        unbounded = true;
      } else {
        for (let code = lo; code <= hi; code += 1) {
          if (sampleChars.length >= MAX_CHAR_CLASS_EXPANSION) {
            unbounded = true;
            break;
          }
          sampleChars.push(String.fromCharCode(code));
        }
      }
      i += 2;
    } else {
      singles.add(current);
      if (sampleChars.length < MAX_CHAR_CLASS_EXPANSION) {
        sampleChars.push(current);
      } else {
        unbounded = true;
      }
    }
  }

  const matches = (ch: string): boolean => {
    const code = ch.charCodeAt(0);
    let inSet = singles.has(ch);
    if (!inSet) {
      for (const range of ranges) {
        if (code >= range.start && code <= range.end) {
          inSet = true;
          break;
        }
      }
    }
    return negated ? !inSet : inSet;
  };

  return {
    token: {
      kind: 'class',
      negated,
      unbounded,
      chars: sampleChars,
      matches,
    },
    nextIndex: closeIndex + 1,
  };
}

function parseSegmentTokens(pattern: string): SegmentToken[] {
  const tokens: SegmentToken[] = [];
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i];
    if (ch === undefined) {
      break;
    }
    if (ch === '*') {
      if (tokens[tokens.length - 1]?.kind !== 'star') {
        tokens.push({ kind: 'star' });
      }
      i += 1;
      continue;
    }
    if (ch === '?') {
      tokens.push({ kind: 'any' });
      i += 1;
      continue;
    }
    if (ch === '[') {
      const parsedClass = parseCharClassToken(pattern, i);
      if (parsedClass !== undefined) {
        tokens.push(parsedClass.token);
        i = parsedClass.nextIndex;
        continue;
      }
    }
    tokens.push({ kind: 'char', value: ch });
    i += 1;
  }
  return tokens;
}

function singleCharTokensCanIntersect(left: SegmentToken, right: SegmentToken): boolean {
  if (left.kind === 'any' || right.kind === 'any') {
    return true;
  }
  if (left.kind === 'char' && right.kind === 'char') {
    return left.value === right.value;
  }
  if (left.kind === 'char' && right.kind === 'class') {
    return right.matches(left.value);
  }
  if (left.kind === 'class' && right.kind === 'char') {
    return left.matches(right.value);
  }
  if (left.kind === 'class' && right.kind === 'class') {
    if (left.unbounded || right.unbounded) {
      return true;
    }
    for (const candidate of left.chars) {
      if (right.matches(candidate)) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function isLiteralSegment(segment: string): boolean {
  return (
    segment !== '**' &&
    !segment.includes('*') &&
    !segment.includes('?') &&
    !segment.includes('[')
  );
}

function matchSegment(literalSegment: string, patternSegment: string): boolean {
  if (patternSegment === '*') {
    return literalSegment.length > 0;
  }
  if (isLiteralSegment(patternSegment)) {
    return literalSegment === patternSegment;
  }

  const chars = Array.from(literalSegment);
  const tokens = parseSegmentTokens(patternSegment);
  const rows = chars.length + 1;
  const cols = tokens.length + 1;
  const memo = new Int8Array(rows * cols);

  const dp = (ci: number, ti: number): boolean => {
    const key = ci * cols + ti;
    const cached = memo[key];
    if (cached !== undefined && cached !== 0) {
      return cached === 1;
    }

    let result = false;
    if (ci === chars.length && ti === tokens.length) {
      result = true;
    } else if (ti < tokens.length) {
      const token = tokens[ti];
      if (token?.kind === 'star') {
        result = dp(ci, ti + 1) || (ci < chars.length && dp(ci + 1, ti));
      } else if (ci < chars.length && token !== undefined) {
        const ch = chars[ci];
        if (ch !== undefined) {
          const charMatches =
            token.kind === 'any' ||
            (token.kind === 'char' && token.value === ch) ||
            (token.kind === 'class' && token.matches(ch));
          result = charMatches && dp(ci + 1, ti + 1);
        }
      }
    }

    memo[key] = result ? 1 : -1;
    return result;
  };

  return dp(0, 0);
}

function segmentsCanIntersect(segmentA: string, segmentB: string): boolean {
  if (segmentA === segmentB) {
    return true;
  }
  if (isLiteralSegment(segmentA) && isLiteralSegment(segmentB)) {
    return false;
  }
  if (isLiteralSegment(segmentA)) {
    return matchSegment(segmentA, segmentB);
  }
  if (isLiteralSegment(segmentB)) {
    return matchSegment(segmentB, segmentA);
  }

  const tokensA = parseSegmentTokens(segmentA);
  const tokensB = parseSegmentTokens(segmentB);
  const rows = tokensA.length + 1;
  const cols = tokensB.length + 1;
  const memo = new Int8Array(rows * cols);

  const dp = (i: number, j: number): boolean => {
    const key = i * cols + j;
    const cached = memo[key];
    if (cached !== undefined && cached !== 0) {
      return cached === 1;
    }

    let result = false;
    if (i === tokensA.length && j === tokensB.length) {
      result = true;
    } else {
      const tokA = tokensA[i];
      const tokB = tokensB[j];
      if (tokA?.kind === 'star') {
        result = dp(i + 1, j) || (j < tokensB.length && dp(i, j + 1));
      } else if (tokB?.kind === 'star') {
        result = dp(i, j + 1) || (i < tokensA.length && dp(i + 1, j));
      } else if (tokA !== undefined && tokB !== undefined) {
        result = singleCharTokensCanIntersect(tokA, tokB) && dp(i + 1, j + 1);
      }
    }

    memo[key] = result ? 1 : -1;
    return result;
  };

  return dp(0, 0);
}

function segmentArraysIntersect(segsA: readonly string[], segsB: readonly string[]): boolean {
  const rows = segsA.length + 1;
  const cols = segsB.length + 1;
  const memo = new Int8Array(rows * cols);

  const dp = (i: number, j: number): boolean => {
    const key = i * cols + j;
    const cached = memo[key];
    if (cached !== undefined && cached !== 0) {
      return cached === 1;
    }

    let result = false;
    if (i === segsA.length && j === segsB.length) {
      result = true;
    } else {
      const segA = segsA[i];
      const segB = segsB[j];
      if (segA === '**') {
        result = dp(i + 1, j) || (j < segsB.length && dp(i, j + 1));
      } else if (segB === '**') {
        result = dp(i, j + 1) || (i < segsA.length && dp(i + 1, j));
      } else if (segA !== undefined && segB !== undefined) {
        result = segmentsCanIntersect(segA, segB) && dp(i + 1, j + 1);
      }
    }

    memo[key] = result ? 1 : -1;
    return result;
  };

  return dp(0, 0);
}

function isLiteralStrictPrefixOf(
  literalSegs: readonly string[],
  otherSegs: readonly string[],
): boolean {
  if (otherSegs.length <= literalSegs.length) {
    return false;
  }
  for (const seg of literalSegs) {
    if (!isLiteralSegment(seg)) {
      return false;
    }
  }
  for (let i = 0; i < literalSegs.length; i += 1) {
    const left = literalSegs[i];
    const right = otherSegs[i];
    if (left === undefined || right === undefined || right === '**') {
      return false;
    }
    if (!segmentsCanIntersect(left, right)) {
      return false;
    }
  }
  return true;
}

function applyCaseSensitivity(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

export function patternsOverlap(
  patternA: string,
  patternB: string,
  options: WriteScopeMatchOptions = {},
): boolean {
  const caseInsensitive = options.caseInsensitive ?? DEFAULT_CASE_INSENSITIVE_FS;
  const expandedA = expandBracePattern(patternA).map((p) =>
    applyCaseSensitivity(normalizeWriteScopePattern(p), caseInsensitive),
  );
  const expandedB = expandBracePattern(patternB).map((p) =>
    applyCaseSensitivity(normalizeWriteScopePattern(p), caseInsensitive),
  );

  for (const normA of expandedA) {
    for (const normB of expandedB) {
      if (normA === normB || normA === '**' || normB === '**') {
        return true;
      }

      const segsA = normA.split('/');
      const segsB = normB.split('/');

      if (segmentArraysIntersect(segsA, segsB)) {
        return true;
      }

      if (isLiteralStrictPrefixOf(segsA, segsB) || isLiteralStrictPrefixOf(segsB, segsA)) {
        return true;
      }
    }
  }

  return false;
}

export function findWriteScopeOverlaps(
  scopeA: readonly string[],
  scopeB: readonly string[],
  options: WriteScopeMatchOptions = {},
): WriteScopeOverlapDetail[] {
  const normalizedA = normalizeWriteScope(scopeA);
  const normalizedB = normalizeWriteScope(scopeB);
  const overlaps: WriteScopeOverlapDetail[] = [];

  for (const patternA of normalizedA) {
    for (const patternB of normalizedB) {
      if (patternsOverlap(patternA, patternB, options)) {
        overlaps.push({
          requestedPattern: patternA,
          conflictingPattern: patternB,
        });
      }
    }
  }

  return overlaps;
}

export function writeScopesOverlap(
  scopeA: readonly string[],
  scopeB: readonly string[],
  options: WriteScopeMatchOptions = {},
): boolean {
  return findWriteScopeOverlaps(scopeA, scopeB, options).length > 0;
}

export function detectStaticScopeConflicts(
  tasks: ReadonlyArray<{ readonly taskId: string; readonly writeScope: readonly string[] }>,
): StaticScopeConflictPair[] {
  const normalizedTasks = tasks.map((task) => ({
    taskId: TaskLockIdSchema.parse(task.taskId),
    writeScope: normalizeWriteScope(task.writeScope),
  }));

  const conflicts: StaticScopeConflictPair[] = [];
  for (let i = 0; i < normalizedTasks.length; i += 1) {
    const left = normalizedTasks[i];
    if (left === undefined) {
      continue;
    }
    for (let j = i + 1; j < normalizedTasks.length; j += 1) {
      const right = normalizedTasks[j];
      if (right === undefined) {
        continue;
      }
      const overlaps = findWriteScopeOverlaps(left.writeScope, right.writeScope);
      if (overlaps.length > 0) {
        conflicts.push({
          taskIdA: left.taskId,
          taskIdB: right.taskId,
          overlaps,
        });
      }
    }
  }

  return conflicts;
}

function matchNormalizedPathAgainstPattern(
  normalizedFilePath: string,
  normalizedPattern: string,
): boolean {
  if (normalizedPattern === '**') {
    return true;
  }

  const pathSegs = normalizedFilePath.split('/');
  const rawPatSegs = normalizedPattern.split('/');

  // Trailing "/**" (e.g., "src/**") requires at least one child segment under "src/".
  const patSegs =
    rawPatSegs.length >= 2 && rawPatSegs[rawPatSegs.length - 1] === '**'
      ? [...rawPatSegs.slice(0, -1), '*', '**']
      : rawPatSegs;

  const rows = pathSegs.length + 1;
  const cols = patSegs.length + 1;
  const memo = new Int8Array(rows * cols);

  const dp = (pi: number, gi: number): boolean => {
    const key = pi * cols + gi;
    const cached = memo[key];
    if (cached !== undefined && cached !== 0) {
      return cached === 1;
    }

    let result = false;
    if (pi === pathSegs.length && gi === patSegs.length) {
      result = true;
    } else if (gi < patSegs.length) {
      const patSeg = patSegs[gi];
      if (patSeg === '**') {
        result = dp(pi, gi + 1) || (pi < pathSegs.length && dp(pi + 1, gi));
      } else if (pi < pathSegs.length && patSeg !== undefined) {
        const pathSeg = pathSegs[pi];
        if (pathSeg !== undefined) {
          result = matchSegment(pathSeg, patSeg) && dp(pi + 1, gi + 1);
        }
      }
    }

    memo[key] = result ? 1 : -1;
    return result;
  };

  return dp(0, 0);
}

export function isPathInWriteScope(
  relativePath: string,
  writeScope: readonly string[],
  options: WriteScopeMatchOptions = {},
): boolean {
  const caseInsensitive = options.caseInsensitive ?? DEFAULT_CASE_INSENSITIVE_FS;
  const normalizedTarget = applyCaseSensitivity(
    normalizeTargetRelativePath(relativePath),
    caseInsensitive,
  );
  const normalizedScope = normalizeWriteScope(writeScope);
  return normalizedScope.some((pattern) =>
    matchNormalizedPathAgainstPattern(
      normalizedTarget,
      applyCaseSensitivity(pattern, caseInsensitive),
    ),
  );
}

function isContainedPath(baseDir: string, candidatePath: string, allowEqual: boolean): boolean {
  const relative = path.relative(baseDir, candidatePath);
  if (relative.length === 0) {
    return allowEqual;
  }
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertNoSymlinkEscape(
  resolvedWorkingDir: string,
  absoluteTargetPath: string,
  fsAdapter: PathSecurityFs = DEFAULT_PATH_SECURITY_FS,
): void {
  if (!fsAdapter.existsSync(resolvedWorkingDir)) {
    return;
  }

  const realWorkingDir = fsAdapter.realpathSync(resolvedWorkingDir);
  let cursor = absoluteTargetPath;

  while (true) {
    let stats: { isSymbolicLink(): boolean } | undefined;
    try {
      stats = fsAdapter.lstatSync(cursor);
    } catch {
      // Path segment does not exist yet; continue walking toward workspace root.
      stats = undefined;
    }

    if (stats !== undefined) {
      if (stats.isSymbolicLink() && !fsAdapter.existsSync(cursor)) {
        const rawLinkTarget = fsAdapter.readlinkSync(cursor);
        const resolvedLinkTarget = path.resolve(path.dirname(cursor), rawLinkTarget);
        if (!isContainedPath(realWorkingDir, resolvedLinkTarget, true)) {
          throw new WriteScopeSecurityError(
            'SYMLINK_ESCAPE',
            `Dangling symlink escapes working directory: "${absoluteTargetPath}"`,
            absoluteTargetPath,
          );
        }
      } else {
        const realCursor = fsAdapter.realpathSync(cursor);
        if (!isContainedPath(realWorkingDir, realCursor, true)) {
          throw new WriteScopeSecurityError(
            'SYMLINK_ESCAPE',
            `Path resolves outside working directory via symlink: "${absoluteTargetPath}"`,
            absoluteTargetPath,
          );
        }
        return;
      }
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return;
    }
    cursor = parent;
  }
}

export function assertPathWithinWriteScope(
  input: AssertPathWithinWriteScopeInput,
  fsAdapter: PathSecurityFs = DEFAULT_PATH_SECURITY_FS,
): ResolvedWriteTarget {
  const validated = AssertPathWithinWriteScopeInputSchema.parse(input);
  const resolvedWorkingDir = path.resolve(validated.workingDir);
  const trimmedTarget = validated.targetPath.trim();

  if (trimmedTarget.length === 0) {
    throw new WriteScopeSecurityError(
      'EMPTY_PATH',
      'Target path must not be empty',
      validated.targetPath,
    );
  }

  assertNoNullOrTraversal(trimmedTarget);

  let relativePath: string;
  let absolutePath: string;

  if (isAbsolutePathString(trimmedTarget)) {
    if (!validated.allowAbsoluteWithinWorkspace) {
      throw new WriteScopeSecurityError(
        'ABSOLUTE_PATH',
        `Absolute target path is forbidden: "${validated.targetPath}"`,
        validated.targetPath,
      );
    }
    absolutePath = path.resolve(trimmedTarget);
    if (!isContainedPath(resolvedWorkingDir, absolutePath, false)) {
      throw new WriteScopeSecurityError(
        'OUTSIDE_WORKSPACE',
        `Target path escapes working directory: "${validated.targetPath}"`,
        validated.targetPath,
      );
    }
    relativePath = path.relative(resolvedWorkingDir, absolutePath).replaceAll('\\', '/');
  } else {
    relativePath = normalizeTargetRelativePath(trimmedTarget);
    absolutePath = path.resolve(resolvedWorkingDir, ...relativePath.split('/'));
    if (!isContainedPath(resolvedWorkingDir, absolutePath, false)) {
      throw new WriteScopeSecurityError(
        'OUTSIDE_WORKSPACE',
        `Target path escapes working directory: "${validated.targetPath}"`,
        validated.targetPath,
      );
    }
  }

  if (validated.checkSymlinks) {
    assertNoSymlinkEscape(resolvedWorkingDir, absolutePath, fsAdapter);
  }

  const normalizedScope = normalizeWriteScope(validated.writeScope);
  const matchedPattern = normalizedScope.find((pattern) =>
    matchNormalizedPathAgainstPattern(relativePath, pattern),
  );

  if (matchedPattern === undefined) {
    throw new WriteScopeSecurityError(
      'OUTSIDE_WRITE_SCOPE',
      `Target path "${relativePath}" is outside allowed writeScope [${normalizedScope.join(', ')}]`,
      validated.targetPath,
    );
  }

  return {
    absolutePath,
    relativePath,
    matchedPattern,
  };
}

interface ActiveLockRecord {
  readonly leaseId: string;
  readonly taskId: string;
  readonly writeScope: readonly string[];
  readonly acquiredAt: string;
  released: boolean;
}

interface InternalWaiter {
  readonly requestId: string;
  readonly taskId: string;
  readonly writeScope: readonly string[];
  readonly enqueuedAt: string;
  readonly resolve: (lease: WriteScopeLockLease) => void;
  readonly reject: (error: Error) => void;
  cleanup: () => void;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return new Error(`WriteScope lock acquisition aborted: ${reason}`);
  }
  return new Error('WriteScope lock acquisition aborted');
}

export class WriteScopeLockManager {
  private readonly activeLocks: ActiveLockRecord[] = [];
  private readonly waitingQueue: InternalWaiter[] = [];
  private readonly fairWaiters: Array<{ readonly taskId: string; readonly writeScope: readonly string[] }> =
    [];
  private readonly matchOptions: WriteScopeMatchOptions;
  private leaseCounter = 0;
  private requestCounter = 0;

  constructor(options: WriteScopeMatchOptions = {}) {
    this.matchOptions = options;
  }

  inspectConflicts(writeScope: readonly string[]): WriteScopeConflict[] {
    const normalizedScope = normalizeWriteScope(writeScope);
    return this.findActiveConflictsNormalized(normalizedScope);
  }

  /**
   * Starvation-free polling acquisition for deterministic event-loop schedulers:
   * remembers failed broad-scope waiters in FIFO order so later overlapping narrow-scope
   * tasks cannot jump the queue and starve them, while disjoint tasks still proceed immediately.
   */
  tryAcquireFair(taskId: string, writeScope: readonly string[]): TryAcquireResult {
    const safeTaskId = TaskLockIdSchema.parse(taskId);
    const normalizedScope = normalizeWriteScope(writeScope);

    const conflicts = this.findActiveConflictsNormalized(normalizedScope);
    const myIndex = this.fairWaiters.findIndex((entry) => entry.taskId === safeTaskId);
    const priorEnd = myIndex === -1 ? this.fairWaiters.length : myIndex;

    const priorBlockingConflicts: WriteScopeConflict[] = [];
    for (let i = 0; i < priorEnd; i += 1) {
      const earlier = this.fairWaiters[i];
      if (earlier === undefined) {
        continue;
      }
      const overlaps = findWriteScopeOverlaps(normalizedScope, earlier.writeScope, this.matchOptions);
      if (overlaps.length > 0) {
        priorBlockingConflicts.push({
          holderTaskId: earlier.taskId,
          holderWriteScope: [...earlier.writeScope],
          overlaps,
        });
      }
    }

    const allConflicts = [...conflicts, ...priorBlockingConflicts];
    if (allConflicts.length > 0) {
      if (myIndex === -1) {
        this.fairWaiters.push({ taskId: safeTaskId, writeScope: normalizedScope });
      }
      return {
        acquired: false,
        conflicts: allConflicts,
        holderTaskIds: Array.from(new Set(allConflicts.map((c) => c.holderTaskId))),
      };
    }

    if (myIndex !== -1) {
      this.fairWaiters.splice(myIndex, 1);
    }

    const lease = this.createActiveLease(safeTaskId, normalizedScope);
    return {
      acquired: true,
      lease,
      conflicts: [],
    };
  }

  cancelFairWaiter(taskId: string): boolean {
    const idx = this.fairWaiters.findIndex((entry) => entry.taskId === taskId);
    if (idx !== -1) {
      this.fairWaiters.splice(idx, 1);
      return true;
    }
    return false;
  }

  tryAcquire(taskId: string, writeScope: readonly string[]): TryAcquireResult {
    const safeTaskId = TaskLockIdSchema.parse(taskId);
    const normalizedScope = normalizeWriteScope(writeScope);

    const conflicts = this.findActiveConflictsNormalized(normalizedScope);
    if (conflicts.length > 0) {
      return {
        acquired: false,
        conflicts,
        holderTaskIds: conflicts.map((conflict) => conflict.holderTaskId),
      };
    }

    const lease = this.createActiveLease(safeTaskId, normalizedScope);
    return {
      acquired: true,
      lease,
      conflicts: [],
    };
  }

  acquire(
    taskId: string,
    writeScope: readonly string[],
    options: AcquireLockOptions = {},
  ): Promise<WriteScopeLockLease> {
    const safeTaskId = TaskLockIdSchema.parse(taskId);
    const normalizedScope = normalizeWriteScope(writeScope);

    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      return Promise.reject(
        new RangeError(`Acquire timeoutMs must be a positive finite number, got ${options.timeoutMs}`),
      );
    }

    if (options.signal?.aborted) {
      return Promise.reject(toAbortError(options.signal.reason));
    }

    const activeConflicts = this.findActiveConflictsNormalized(normalizedScope);
    const queuedConflicts = this.hasQueuedConflictNormalized(normalizedScope);

    if (activeConflicts.length === 0 && !queuedConflicts) {
      return Promise.resolve(this.createActiveLease(safeTaskId, normalizedScope));
    }

    return new Promise<WriteScopeLockLease>((resolve, reject) => {
      this.requestCounter += 1;
      const waiter: InternalWaiter = {
        requestId: `req-${this.requestCounter}`,
        taskId: safeTaskId,
        writeScope: normalizedScope,
        enqueuedAt: new Date().toISOString(),
        resolve,
        reject,
        cleanup: () => {
          // Replaced below when timers or abort listeners are attached.
        },
      };

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      waiter.cleanup = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
        if (options.signal !== undefined && onAbort !== undefined) {
          options.signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      if (options.signal !== undefined) {
        onAbort = () => {
          this.removeWaiter(waiter);
          waiter.cleanup();
          this.drainQueue();
          reject(toAbortError(options.signal?.reason));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      if (options.timeoutMs !== undefined) {
        const timeoutMs = options.timeoutMs;
        timeoutHandle = setTimeout(() => {
          this.removeWaiter(waiter);
          waiter.cleanup();
          this.drainQueue();
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for writeScope lock for task "${safeTaskId}"`,
            ),
          );
        }, timeoutMs);
      }

      this.waitingQueue.push(waiter);
    });
  }

  async withLock<T>(
    taskId: string,
    writeScope: readonly string[],
    fn: (lease: WriteScopeLockLease) => Promise<T> | T,
    options: AcquireLockOptions = {},
  ): Promise<T> {
    const lease = await this.acquire(taskId, writeScope, options);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  release(taskIdOrLeaseId: string): boolean {
    const trimmed = taskIdOrLeaseId.trim();
    if (trimmed.length === 0) {
      return false;
    }

    let removed = false;
    for (let i = this.activeLocks.length - 1; i >= 0; i -= 1) {
      const record = this.activeLocks[i];
      if (record !== undefined && (record.leaseId === trimmed || record.taskId === trimmed)) {
        record.released = true;
        this.activeLocks.splice(i, 1);
        removed = true;
      }
    }

    if (removed) {
      this.drainQueue();
    }

    return removed;
  }

  hasActiveLock(taskId: string): boolean {
    return this.activeLocks.some((record) => record.taskId === taskId);
  }

  getActiveLocks(): ActiveWriteScopeLockInfo[] {
    return this.activeLocks.map((record) => ({
      leaseId: record.leaseId,
      taskId: record.taskId,
      writeScope: [...record.writeScope],
      acquiredAt: record.acquiredAt,
    }));
  }

  getWaitingQueue(): QueuedLockRequest[] {
    return this.waitingQueue.map((waiter) => ({
      requestId: waiter.requestId,
      taskId: waiter.taskId,
      writeScope: [...waiter.writeScope],
      enqueuedAt: waiter.enqueuedAt,
    }));
  }

  getSnapshot(): WriteScopeLockSnapshot {
    return {
      activeLocks: this.getActiveLocks(),
      waitingQueue: this.getWaitingQueue(),
    };
  }

  clear(): void {
    for (const record of this.activeLocks) {
      record.released = true;
    }
    this.activeLocks.length = 0;
    this.fairWaiters.length = 0;

    const cancelledWaiters = this.waitingQueue.splice(0, this.waitingQueue.length);
    for (const waiter of cancelledWaiters) {
      waiter.cleanup();
      waiter.reject(new Error(`WriteScopeLockManager cleared while task "${waiter.taskId}" was waiting`));
    }
  }

  private createActiveLease(
    taskId: string,
    normalizedScope: readonly string[],
  ): WriteScopeLockLease {
    this.leaseCounter += 1;
    const record: ActiveLockRecord = {
      leaseId: `lease-${this.leaseCounter}`,
      taskId,
      writeScope: Object.freeze([...normalizedScope]),
      acquiredAt: new Date().toISOString(),
      released: false,
    };
    this.activeLocks.push(record);

    const releaseLease = (): boolean => {
      if (record.released) {
        return false;
      }
      return this.release(record.leaseId);
    };

    return {
      leaseId: record.leaseId,
      taskId: record.taskId,
      writeScope: record.writeScope,
      acquiredAt: record.acquiredAt,
      get released(): boolean {
        return record.released;
      },
      release: releaseLease,
    };
  }

  private findActiveConflictsNormalized(normalizedScope: readonly string[]): WriteScopeConflict[] {
    const conflicts: WriteScopeConflict[] = [];
    for (const active of this.activeLocks) {
      const overlaps = findWriteScopeOverlaps(normalizedScope, active.writeScope, this.matchOptions);
      if (overlaps.length > 0) {
        conflicts.push({
          holderTaskId: active.taskId,
          holderWriteScope: [...active.writeScope],
          overlaps,
        });
      }
    }
    return conflicts;
  }

  private hasQueuedConflictNormalized(normalizedScope: readonly string[]): boolean {
    for (const waiter of this.waitingQueue) {
      if (findWriteScopeOverlaps(normalizedScope, waiter.writeScope, this.matchOptions).length > 0) {
        return true;
      }
    }
    return false;
  }

  private removeWaiter(target: InternalWaiter): void {
    const index = this.waitingQueue.indexOf(target);
    if (index !== -1) {
      this.waitingQueue.splice(index, 1);
    }
  }

  private drainQueue(): void {
    const blockingWaiterScopes: Array<readonly string[]> = [];
    let index = 0;

    while (index < this.waitingQueue.length) {
      const waiter = this.waitingQueue[index];
      if (waiter === undefined) {
        break;
      }

      const blockedByActive = this.findActiveConflictsNormalized(waiter.writeScope).length > 0;
      const blockedByEarlierWaiter =
        !blockedByActive &&
        blockingWaiterScopes.some(
          (earlierScope) => findWriteScopeOverlaps(waiter.writeScope, earlierScope).length > 0,
        );

      if (!blockedByActive && !blockedByEarlierWaiter) {
        this.waitingQueue.splice(index, 1);
        waiter.cleanup();
        const lease = this.createActiveLease(waiter.taskId, waiter.writeScope);
        waiter.resolve(lease);
      } else {
        blockingWaiterScopes.push(waiter.writeScope);
        index += 1;
      }
    }
  }
}
