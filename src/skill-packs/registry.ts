import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { DEFAULT_STATE_DIR } from '../blackboard/workspace.js';
import type { AgentBossConfig } from '../config/config.js';
import {
  PlannerSkillPackHintSchema,
  type PlannerSkillPackHint,
} from '../planner/planner.js';
import {
  IsolationModeSchema,
  ScriptCheckRuleSchema,
  TaskBudgetOverrideSchema,
  WorkerEngineSchema,
  WorkerTierSchema,
} from '../types/protocol.js';
import {
  MAX_SKILL_INSTRUCTIONS_CHARS,
  SkillPackBlindQaPolicySchema,
  SkillPackSpecSchema,
  type SkillPackSpec,
  type SkillPackSpecInput,
} from '../workers/adapter.js';
import { McpServerConfigSchema } from '../workers/mcp-client.js';
import { BuiltInToolNameSchema } from '../workers/tools.js';

export const PACK_YAML_FILENAME = 'pack.yaml';
export const SKILL_MARKDOWN_FILENAME = 'SKILL.md';
export const BUILTIN_SKILL_PACKS_DIRNAME = 'skill-packs';

export const SKILL_PACK_SOURCE_TIERS = ['builtin', 'project', 'config', 'manual'] as const;
export const SkillPackSourceTierSchema = z.enum(SKILL_PACK_SOURCE_TIERS);
export type SkillPackSourceTier = z.infer<typeof SkillPackSourceTierSchema>;

export const DISALLOWED_SKILL_PACK_SCRIPT_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.exe',
  '.py',
  '.rb',
  '.pl',
] as const;

const DISALLOWED_EXTENSION_SET = new Set<string>(DISALLOWED_SKILL_PACK_SCRIPT_EXTENSIONS);

export const SKILL_PACK_REGISTRY_ERROR_CODES = [
  'INVALID_SOURCE_DIR',
  'MISSING_PACK_YAML',
  'INVALID_PACK_YAML',
  'INVALID_PACK_SCHEMA',
  'MISSING_SKILL_MARKDOWN',
  'EMPTY_SKILL_MARKDOWN',
  'INSTRUCTIONS_TOO_LONG',
  'DISALLOWED_EXECUTABLE_FILE',
  'DUPLICATE_PACK_ID_IN_SOURCE',
  'DUPLICATE_PACK_ID',
  'SKILL_PACK_NOT_FOUND',
] as const;

export const SkillPackRegistryErrorCodeSchema = z.enum(SKILL_PACK_REGISTRY_ERROR_CODES);
export type SkillPackRegistryErrorCode = z.infer<typeof SkillPackRegistryErrorCodeSchema>;

export interface SkillPackRegistryErrorOptions {
  readonly code: SkillPackRegistryErrorCode;
  readonly packId?: string;
  readonly dirPath?: string;
  readonly sourceTier?: SkillPackSourceTier;
  readonly cause?: unknown;
}

export class SkillPackRegistryError extends Error {
  public readonly code: SkillPackRegistryErrorCode;
  public readonly packId?: string;
  public readonly dirPath?: string;
  public readonly sourceTier?: SkillPackSourceTier;

  public constructor(message: string, options: SkillPackRegistryErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SkillPackRegistryError';
    this.code = options.code;
    if (options.packId !== undefined) {
      this.packId = options.packId;
    }
    if (options.dirPath !== undefined) {
      this.dirPath = options.dirPath;
    }
    if (options.sourceTier !== undefined) {
      this.sourceTier = options.sourceTier;
    }
  }
}

const SAFE_SKILL_PACK_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

/**
 * Declarative pack.yaml schema (SPEC §10.1).
 * Intentionally excludes `instructions` (loaded strictly from SKILL.md) and `sourceDir` (assigned by loader).
 */
export const SkillPackYamlSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(
      SAFE_SKILL_PACK_ID_REGEX,
      'SkillPack ID must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/',
    ),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(360),
  version: z.string().trim().min(1).max(32).default('1.0.0'),
  defaultTier: WorkerTierSchema.default('tier-1'),
  defaultEngine: WorkerEngineSchema.default('api'),
  defaultCliPreset: z.string().trim().min(1).max(64).optional(),
  isolation: IsolationModeSchema.default('task-sandbox'),
  allowedTools: z.array(BuiltInToolNameSchema).readonly().default([]),
  mcpServers: z.array(McpServerConfigSchema).readonly().default([]),
  scriptChecks: z.array(ScriptCheckRuleSchema).max(16).readonly().default([]),
  blindQaChecklist: z.array(z.string().trim().min(1).max(200)).max(12).readonly().default([]),
  blindQa: SkillPackBlindQaPolicySchema.optional(),
  maxRetries: z.number().int().min(0).max(5).default(2),
  maxTurns: z.number().int().min(1).max(100).optional(),
  budgetOverride: TaskBudgetOverrideSchema.optional(),
  blindQaEnabled: z.boolean().default(true),
});

export type SkillPackYaml = z.infer<typeof SkillPackYamlSchema>;
export type SkillPackYamlInput = z.input<typeof SkillPackYamlSchema>;

export const SkillPackOverrideRecordSchema = z.strictObject({
  sourceTier: SkillPackSourceTierSchema,
  sourceDir: z.string().min(1),
  version: z.string().min(1).max(32),
});

export type SkillPackOverrideRecord = z.infer<typeof SkillPackOverrideRecordSchema>;

export const RegisteredSkillPackSchema = z.strictObject({
  spec: SkillPackSpecSchema,
  sourceTier: SkillPackSourceTierSchema,
  sourceDir: z.string().min(1),
  packYamlPath: z.string().min(1).optional(),
  skillMdPath: z.string().min(1).optional(),
  overriddenFrom: z.array(SkillPackOverrideRecordSchema).readonly().default([]),
});

export type RegisteredSkillPack = z.infer<typeof RegisteredSkillPackSchema>;

export const ScannedSkillPackDirSchema = z.strictObject({
  tier: SkillPackSourceTierSchema,
  dirPath: z.string().min(1),
  exists: z.boolean(),
  packIds: z.array(z.string().min(1)).readonly(),
});

export type ScannedSkillPackDir = z.infer<typeof ScannedSkillPackDirSchema>;

export const SkillPackDiscoveryReportSchema = z.strictObject({
  scannedDirs: z.array(ScannedSkillPackDirSchema).readonly(),
  loadedCount: z.number().int().min(0),
  overriddenCount: z.number().int().min(0),
  packIds: z.array(z.string().min(1)).readonly(),
});

export type SkillPackDiscoveryReport = z.infer<typeof SkillPackDiscoveryReportSchema>;

export interface LoadSkillPackOptions {
  readonly sourceTier?: SkillPackSourceTier;
}

export interface DiscoverSkillPacksOptions {
  readonly projectRoot?: string;
  readonly config?: AgentBossConfig;
  readonly stateDir?: string;
  readonly builtinDir?: string | null;
  readonly projectDir?: string | null;
  readonly extraDirs?: readonly string[];
}

export interface SkillPackDiscoveryResult {
  readonly packs: Map<string, RegisteredSkillPack>;
  readonly report: SkillPackDiscoveryReport;
}

export interface SkillPackRegistryOptions extends DiscoverSkillPacksOptions {
  readonly autoLoad?: boolean;
  readonly initialPacks?: readonly SkillPackSpecInput[];
}

export interface RegisterSkillPackOptions {
  readonly overwrite?: boolean;
  readonly sourceTier?: SkillPackSourceTier;
  readonly sourceDir?: string;
}

export interface ReloadSkillPacksOptions {
  readonly preserveManual?: boolean;
}

function tryReadPackageName(packageJsonPath: string): string | undefined {
  if (!existsSync(packageJsonPath)) {
    return undefined;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    if (typeof raw === 'object' && raw !== null && 'name' in raw) {
      const nameVal = (raw as { readonly name?: unknown }).name;
      if (typeof nameVal === 'string') {
        return nameVal;
      }
    }
  } catch {
    // Ignore unreadable or malformed package.json while walking ancestor directories.
  }
  return undefined;
}

/**
 * Resolves `<packageRoot>/skill-packs` reliably across `src/`, `dist/`, and `.test-dist/src/`.
 */
export function resolveBuiltinSkillPacksDir(fromUrl: string = import.meta.url): string {
  const startDir = path.dirname(fileURLToPath(fromUrl));
  let current = path.resolve(startDir);
  let fallbackWithPackageJson: string | undefined;

  for (let depth = 0; depth < 10; depth += 1) {
    const pkgPath = path.join(current, 'package.json');
    const candidatePacksDir = path.join(current, BUILTIN_SKILL_PACKS_DIRNAME);

    if (existsSync(pkgPath)) {
      const pkgName = tryReadPackageName(pkgPath);
      if (pkgName === 'agentboss' && existsSync(candidatePacksDir)) {
        return candidatePacksDir;
      }
      if (pkgName === 'agentboss' && fallbackWithPackageJson === undefined) {
        fallbackWithPackageJson = candidatePacksDir;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return fallbackWithPackageJson ?? path.resolve(startDir, '..', '..', BUILTIN_SKILL_PACKS_DIRNAME);
}

function assertNoDisallowedExecutableFiles(
  packDir: string,
  sourceTier: SkillPackSourceTier,
): void {
  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (DISALLOWED_EXTENSION_SET.has(ext)) {
          throw new SkillPackRegistryError(
            `Skill pack directory "${packDir}" contains disallowed executable script "${path.relative(packDir, fullPath)}" (SPEC §2 requires strictly declarative skill packs)`,
            {
              code: 'DISALLOWED_EXECUTABLE_FILE',
              dirPath: packDir,
              sourceTier,
            },
          );
        }
      }
    }
  };

  visit(packDir);
}

export function loadSkillPackFromDir(
  packDir: string,
  options: LoadSkillPackOptions = {},
): RegisteredSkillPack {
  const resolvedDir = path.resolve(packDir);
  const sourceTier: SkillPackSourceTier = options.sourceTier ?? 'manual';

  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    throw new SkillPackRegistryError(
      `Skill pack directory does not exist or is not a directory: ${resolvedDir}`,
      {
        code: 'INVALID_SOURCE_DIR',
        dirPath: resolvedDir,
        sourceTier,
      },
    );
  }

  // Security boundary (SPEC §2): reject any executable script inside a skill pack folder.
  assertNoDisallowedExecutableFiles(resolvedDir, sourceTier);

  const packYamlPath = path.join(resolvedDir, PACK_YAML_FILENAME);
  if (!existsSync(packYamlPath) || !statSync(packYamlPath).isFile()) {
    throw new SkillPackRegistryError(
      `Skill pack directory "${resolvedDir}" is missing required "${PACK_YAML_FILENAME}"`,
      {
        code: 'MISSING_PACK_YAML',
        dirPath: resolvedDir,
        sourceTier,
      },
    );
  }

  const skillMdPath = path.join(resolvedDir, SKILL_MARKDOWN_FILENAME);
  if (!existsSync(skillMdPath) || !statSync(skillMdPath).isFile()) {
    throw new SkillPackRegistryError(
      `Skill pack directory "${resolvedDir}" is missing required "${SKILL_MARKDOWN_FILENAME}"`,
      {
        code: 'MISSING_SKILL_MARKDOWN',
        dirPath: resolvedDir,
        sourceTier,
      },
    );
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(readFileSync(packYamlPath, 'utf8'));
  } catch (error: unknown) {
    throw new SkillPackRegistryError(
      `Failed to parse YAML in "${packYamlPath}": ${error instanceof Error ? error.message : String(error)}`,
      {
        code: 'INVALID_PACK_YAML',
        dirPath: resolvedDir,
        sourceTier,
        cause: error,
      },
    );
  }

  if (typeof parsedYaml !== 'object' || parsedYaml === null || Array.isArray(parsedYaml)) {
    throw new SkillPackRegistryError(
      `Skill pack YAML root must be a mapping object in "${packYamlPath}"`,
      {
        code: 'INVALID_PACK_YAML',
        dirPath: resolvedDir,
        sourceTier,
      },
    );
  }

  const yamlResult = SkillPackYamlSchema.safeParse(parsedYaml);
  if (!yamlResult.success) {
    throw new SkillPackRegistryError(
      `Invalid skill pack schema in "${packYamlPath}": ${yamlResult.error.message}`,
      {
        code: 'INVALID_PACK_SCHEMA',
        dirPath: resolvedDir,
        sourceTier,
        cause: yamlResult.error,
      },
    );
  }

  const rawInstructions = readFileSync(skillMdPath, 'utf8');
  const normalizedInstructions = rawInstructions.replace(/\r\n/gu, '\n').trim();

  if (normalizedInstructions.length === 0) {
    throw new SkillPackRegistryError(
      `Skill pack "${yamlResult.data.id}" has empty "${SKILL_MARKDOWN_FILENAME}" at "${skillMdPath}"`,
      {
        code: 'EMPTY_SKILL_MARKDOWN',
        packId: yamlResult.data.id,
        dirPath: resolvedDir,
        sourceTier,
      },
    );
  }

  if (normalizedInstructions.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
    throw new SkillPackRegistryError(
      `Skill pack "${yamlResult.data.id}" instructions exceed hard limit of ${MAX_SKILL_INSTRUCTIONS_CHARS} chars (got ${normalizedInstructions.length} chars) in "${skillMdPath}"`,
      {
        code: 'INSTRUCTIONS_TOO_LONG',
        packId: yamlResult.data.id,
        dirPath: resolvedDir,
        sourceTier,
      },
    );
  }

  const spec: SkillPackSpec = SkillPackSpecSchema.parse({
    ...yamlResult.data,
    instructions: normalizedInstructions,
    sourceDir: resolvedDir,
  });

  return RegisteredSkillPackSchema.parse({
    spec,
    sourceTier,
    sourceDir: resolvedDir,
    packYamlPath,
    skillMdPath,
    overriddenFrom: [],
  });
}

interface DiscoverySourceSpec {
  readonly tier: SkillPackSourceTier;
  readonly dirPath: string;
}

function buildDiscoverySources(options: DiscoverSkillPacksOptions): DiscoverySourceSpec[] {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const stateDir = options.stateDir ?? options.config?.runtime.stateDir ?? DEFAULT_STATE_DIR;

  const sources: DiscoverySourceSpec[] = [];

  // Tier 1 (lowest precedence): built-in <packageRoot>/skill-packs/
  if (options.builtinDir !== null) {
    const builtinPath =
      options.builtinDir !== undefined
        ? path.resolve(options.builtinDir)
        : resolveBuiltinSkillPacksDir();
    sources.push({ tier: 'builtin', dirPath: builtinPath });
  }

  // Tier 2: project-level <projectRoot>/.agentboss/skill-packs/
  if (options.projectDir !== null) {
    const projectPath =
      options.projectDir !== undefined
        ? path.resolve(options.projectDir)
        : path.resolve(projectRoot, stateDir, BUILTIN_SKILL_PACKS_DIRNAME);
    sources.push({ tier: 'project', dirPath: projectPath });
  }

  // Tier 3 (highest disk precedence): agentboss.config.yaml skillPackDirs + explicit extraDirs
  const configDirs = options.config?.skillPackDirs ?? [];
  for (const dir of configDirs) {
    sources.push({
      tier: 'config',
      dirPath: path.resolve(projectRoot, dir),
    });
  }

  const extraDirs = options.extraDirs ?? [];
  for (const dir of extraDirs) {
    sources.push({
      tier: 'config',
      dirPath: path.resolve(projectRoot, dir),
    });
  }

  return sources;
}

export function discoverSkillPacks(
  options: DiscoverSkillPacksOptions = {},
): SkillPackDiscoveryResult {
  const sources = buildDiscoverySources(options);
  const merged = new Map<string, RegisteredSkillPack>();
  const scannedDirs: ScannedSkillPackDir[] = [];
  let overriddenCount = 0;

  for (const source of sources) {
    if (!existsSync(source.dirPath)) {
      scannedDirs.push({
        tier: source.tier,
        dirPath: source.dirPath,
        exists: false,
        packIds: [],
      });
      continue;
    }

    if (!statSync(source.dirPath).isDirectory()) {
      throw new SkillPackRegistryError(
        `Configured skill pack source path is not a directory: ${source.dirPath}`,
        {
          code: 'INVALID_SOURCE_DIR',
          dirPath: source.dirPath,
          sourceTier: source.tier,
        },
      );
    }

    const subdirs = readdirSync(source.dirPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    const seenInThisSource = new Map<string, string>();
    const loadedPackIds: string[] = [];

    for (const folderName of subdirs) {
      const packDir = path.join(source.dirPath, folderName);
      const loaded = loadSkillPackFromDir(packDir, { sourceTier: source.tier });
      const packId = loaded.spec.id;

      const existingDirInSource = seenInThisSource.get(packId);
      if (existingDirInSource !== undefined) {
        throw new SkillPackRegistryError(
          `Duplicate skill pack ID "${packId}" found inside the same source directory "${source.dirPath}" ("${existingDirInSource}" and "${packDir}")`,
          {
            code: 'DUPLICATE_PACK_ID_IN_SOURCE',
            packId,
            dirPath: packDir,
            sourceTier: source.tier,
          },
        );
      }
      seenInThisSource.set(packId, packDir);
      loadedPackIds.push(packId);

      const previous = merged.get(packId);
      if (previous !== undefined) {
        overriddenCount += 1;
        const overrideHistory: SkillPackOverrideRecord[] = [
          ...previous.overriddenFrom,
          {
            sourceTier: previous.sourceTier,
            sourceDir: previous.sourceDir,
            version: previous.spec.version,
          },
        ];
        merged.set(
          packId,
          RegisteredSkillPackSchema.parse({
            ...loaded,
            overriddenFrom: overrideHistory,
          }),
        );
      } else {
        merged.set(packId, loaded);
      }
    }

    scannedDirs.push({
      tier: source.tier,
      dirPath: source.dirPath,
      exists: true,
      packIds: loadedPackIds,
    });
  }

  const sortedPackIds = Array.from(merged.keys()).sort((a, b) => a.localeCompare(b));
  const report = SkillPackDiscoveryReportSchema.parse({
    scannedDirs,
    loadedCount: merged.size,
    overriddenCount,
    packIds: sortedPackIds,
  });

  return {
    packs: merged,
    report,
  };
}

export class SkillPackRegistry {
  private readonly discoveryOptions: DiscoverSkillPacksOptions;
  private readonly diskPacks = new Map<string, RegisteredSkillPack>();
  private readonly manualPacks = new Map<string, RegisteredSkillPack>();
  private lastReport: SkillPackDiscoveryReport = {
    scannedDirs: [],
    loadedCount: 0,
    overriddenCount: 0,
    packIds: [],
  };

  public constructor(options: SkillPackRegistryOptions = {}) {
    this.discoveryOptions = {
      ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
      ...(options.config !== undefined ? { config: options.config } : {}),
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      ...(options.builtinDir !== undefined ? { builtinDir: options.builtinDir } : {}),
      ...(options.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
      ...(options.extraDirs !== undefined ? { extraDirs: [...options.extraDirs] } : {}),
    };

    if (options.autoLoad !== false) {
      this.reload({ preserveManual: true });
    }

    if (options.initialPacks !== undefined) {
      for (const spec of options.initialPacks) {
        this.register(spec, { overwrite: true, sourceTier: 'manual' });
      }
    }
  }

  public reload(options: ReloadSkillPacksOptions = {}): SkillPackDiscoveryReport {
    const result = discoverSkillPacks(this.discoveryOptions);
    this.diskPacks.clear();
    for (const [id, entry] of result.packs.entries()) {
      this.diskPacks.set(id, entry);
    }

    if (options.preserveManual === false) {
      this.manualPacks.clear();
    }

    this.lastReport = result.report;
    return this.getDiscoveryReport();
  }

  public register(
    specInput: SkillPackSpecInput,
    options: RegisterSkillPackOptions = {},
  ): this {
    const spec = SkillPackSpecSchema.parse(specInput);
    const existing = this.getEntry(spec.id);
    if (existing !== undefined && options.overwrite !== true) {
      throw new SkillPackRegistryError(
        `Skill pack "${spec.id}" is already registered (sourceTier=${existing.sourceTier})`,
        {
          code: 'DUPLICATE_PACK_ID',
          packId: spec.id,
          sourceTier: options.sourceTier ?? 'manual',
        },
      );
    }

    const overriddenFrom: SkillPackOverrideRecord[] =
      existing !== undefined
        ? [
            ...existing.overriddenFrom,
            {
              sourceTier: existing.sourceTier,
              sourceDir: existing.sourceDir,
              version: existing.spec.version,
            },
          ]
        : [];

    const entry = RegisteredSkillPackSchema.parse({
      spec,
      sourceTier: options.sourceTier ?? 'manual',
      sourceDir: options.sourceDir ?? spec.sourceDir ?? '<manual>',
      overriddenFrom,
    });

    this.manualPacks.set(spec.id, entry);
    return this;
  }

  public unregister(id: string): boolean {
    const removedManual = this.manualPacks.delete(id);
    const removedDisk = this.diskPacks.delete(id);
    return removedManual || removedDisk;
  }

  public getEntry(id: string): RegisteredSkillPack | undefined {
    return this.manualPacks.get(id) ?? this.diskPacks.get(id);
  }

  public get(id: string): SkillPackSpec | undefined {
    return this.getEntry(id)?.spec;
  }

  public require(id: string): SkillPackSpec {
    const found = this.get(id);
    if (found === undefined) {
      throw new SkillPackRegistryError(`Skill pack "${id}" not found in registry`, {
        code: 'SKILL_PACK_NOT_FOUND',
        packId: id,
      });
    }
    return found;
  }

  public has(id: string): boolean {
    return this.manualPacks.has(id) || this.diskPacks.has(id);
  }

  public listEntries(): RegisteredSkillPack[] {
    const combined = new Map<string, RegisteredSkillPack>();
    for (const [id, entry] of this.diskPacks.entries()) {
      combined.set(id, entry);
    }
    for (const [id, entry] of this.manualPacks.entries()) {
      combined.set(id, entry);
    }
    return Array.from(combined.values()).sort((a, b) => a.spec.id.localeCompare(b.spec.id));
  }

  public list(): SkillPackSpec[] {
    return this.listEntries().map((entry) => entry.spec);
  }

  public listIds(): string[] {
    return this.listEntries().map((entry) => entry.spec.id);
  }

  public toMap(): Map<string, SkillPackSpec> {
    const map = new Map<string, SkillPackSpec>();
    for (const spec of this.list()) {
      map.set(spec.id, spec);
    }
    return map;
  }

  /**
   * Returns a live lookup function compatible with DeterministicOrchestrator.skillPacks,
   * automatically reflecting hot reloads.
   */
  public asSkillPackSource(): (skillPackId: string) => SkillPackSpec | undefined {
    return (skillPackId: string) => this.get(skillPackId);
  }

  public toPlannerHints(): PlannerSkillPackHint[] {
    return this.list().map((spec) =>
      PlannerSkillPackHintSchema.parse({
        id: spec.id,
        name: spec.name,
        description: spec.description,
        defaultTier: spec.defaultTier,
        defaultEngine: spec.defaultEngine,
        isolation: spec.isolation,
      }),
    );
  }

  public getDiscoveryReport(): SkillPackDiscoveryReport {
    return SkillPackDiscoveryReportSchema.parse({
      scannedDirs: this.lastReport.scannedDirs.map((dir) => ({
        tier: dir.tier,
        dirPath: dir.dirPath,
        exists: dir.exists,
        packIds: [...dir.packIds],
      })),
      loadedCount: this.listIds().length,
      overriddenCount: this.lastReport.overriddenCount,
      packIds: this.listIds(),
    });
  }
}

export function createSkillPackRegistry(
  options: SkillPackRegistryOptions = {},
): SkillPackRegistry {
  return new SkillPackRegistry(options);
}
