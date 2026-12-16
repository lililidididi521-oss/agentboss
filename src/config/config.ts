import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import {
  MAX_TASK_PACKET_TOKENS,
  TaskBudgetOverrideSchema,
  TaskBudgetSchema,
  WorkerEngineSchema,
  WorkerTierSchema,
} from '../types/protocol.js';

export const DEFAULT_CONFIG_FILENAME = 'agentboss.config.yaml';

export const MODEL_PROVIDERS = ['openai-compatible', 'anthropic', 'mock'] as const;
export const CLI_PROMPT_ARG_MODES = ['arg', 'flag', 'stdin', 'file'] as const;

const ENV_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ENV_TEMPLATE_TOKEN_REGEX = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu;
const EXACT_ENV_TEMPLATE_REGEX = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;

export const ModelProviderSchema = z.enum(MODEL_PROVIDERS);
export const CliPromptArgModeSchema = z.enum(CLI_PROMPT_ARG_MODES);

export type ModelProvider = z.infer<typeof ModelProviderSchema>;
export type CliPromptArgMode = z.infer<typeof CliPromptArgModeSchema>;

export const ModelProfileSchema = z.strictObject({
  provider: ModelProviderSchema,
  model: z.string().min(1).max(120),
  baseUrl: z.string().url(),
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().regex(ENV_VAR_NAME_REGEX, 'Invalid environment variable name').optional(),
  inputPricePer1MTokens: z.number().finite().min(0),
  outputPricePer1MTokens: z.number().finite().min(0),
  temperature: z.number().finite().min(0).max(2),
  maxOutputTokens: z.number().int().min(1).max(128_000),
  timeoutMs: z.number().int().min(1_000).max(600_000),
  minReserveUsd: z.number().finite().min(0).optional(),
});

export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const ModelProfileOverrideSchema = z.strictObject({
  provider: ModelProviderSchema.optional(),
  model: z.string().min(1).max(120).optional(),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().regex(ENV_VAR_NAME_REGEX, 'Invalid environment variable name').optional(),
  inputPricePer1MTokens: z.number().finite().min(0).optional(),
  outputPricePer1MTokens: z.number().finite().min(0).optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(128_000).optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  minReserveUsd: z.number().finite().min(0).optional(),
});

export type ModelProfileOverride = z.infer<typeof ModelProfileOverrideSchema>;

export const CliPresetSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()),
  promptArgMode: CliPromptArgModeSchema.default('arg'),
  promptFlag: z.string().min(1).optional(),
  env: z.record(z.string().min(1), z.string()).optional(),
});

export type CliPreset = z.infer<typeof CliPresetSchema>;
export type CliPresetInput = z.input<typeof CliPresetSchema>;

export const DefaultsConfigSchema = z.strictObject({
  engine: WorkerEngineSchema,
  cliPreset: z.string().min(1).max(64),
  maxConcurrency: z.number().int().min(1).max(16),
  maxRetries: z.number().int().min(0).max(5),
  maxPacketTokens: z.number().int().min(100).max(MAX_TASK_PACKET_TOKENS),
  blindQaEnabled: z.boolean(),
  arbitratorEnabled: z.boolean(),
});

export type DefaultsConfig = z.infer<typeof DefaultsConfigSchema>;

export const DefaultsConfigOverrideSchema = z.strictObject({
  engine: WorkerEngineSchema.optional(),
  cliPreset: z.string().min(1).max(64).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  maxPacketTokens: z.number().int().min(100).max(MAX_TASK_PACKET_TOKENS).optional(),
  blindQaEnabled: z.boolean().optional(),
  arbitratorEnabled: z.boolean().optional(),
});

export const BudgetConfigSchema = z.strictObject({
  maxTotalUsd: z.number().finite().gt(0),
  defaultTaskBudget: TaskBudgetSchema,
});

export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

export const BudgetConfigOverrideSchema = z.strictObject({
  maxTotalUsd: z.number().finite().gt(0).optional(),
  defaultTaskBudget: TaskBudgetOverrideSchema.optional(),
});

export const RoutingConfigSchema = z.strictObject({
  autoEscalateOnRetry: z.boolean(),
  defaultWorkerTier: WorkerTierSchema,
  plannerTier: WorkerTierSchema,
  arbitratorTier: WorkerTierSchema,
  blindQaTier: WorkerTierSchema,
});

export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;

export const RoutingConfigOverrideSchema = z.strictObject({
  autoEscalateOnRetry: z.boolean().optional(),
  defaultWorkerTier: WorkerTierSchema.optional(),
  plannerTier: WorkerTierSchema.optional(),
  arbitratorTier: WorkerTierSchema.optional(),
  blindQaTier: WorkerTierSchema.optional(),
});

export const ModelsConfigSchema = z.strictObject({
  'tier-1': ModelProfileSchema,
  'tier-2': ModelProfileSchema,
});

export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

export const ModelsConfigOverrideSchema = z.strictObject({
  'tier-1': ModelProfileOverrideSchema.optional(),
  'tier-2': ModelProfileOverrideSchema.optional(),
});

export const CliConfigSchema = z.strictObject({
  presets: z.record(z.string().min(1), CliPresetSchema),
});

export type CliConfig = z.infer<typeof CliConfigSchema>;

export const CliConfigOverrideSchema = z.strictObject({
  presets: z.record(z.string().min(1), CliPresetSchema).optional(),
});

export const RuntimeConfigSchema = z.strictObject({
  stateDir: z.string().min(1),
  serverHost: z.string().min(1),
  serverPort: z.number().int().min(0).max(65_535),
});

export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

export const RuntimeConfigOverrideSchema = z.strictObject({
  stateDir: z.string().min(1).optional(),
  serverHost: z.string().min(1).optional(),
  serverPort: z.number().int().min(0).max(65_535).optional(),
});

export const AgentBossConfigSchema = z.strictObject({
  version: z.string().min(1).max(16),
  defaults: DefaultsConfigSchema,
  budget: BudgetConfigSchema,
  routing: RoutingConfigSchema,
  models: ModelsConfigSchema,
  cli: CliConfigSchema,
  skillPackDirs: z.array(z.string().min(1)),
  runtime: RuntimeConfigSchema,
});

export type AgentBossConfig = z.infer<typeof AgentBossConfigSchema>;

export const AgentBossConfigOverrideSchema = z.strictObject({
  version: z.string().min(1).max(16).optional(),
  defaults: DefaultsConfigOverrideSchema.optional(),
  budget: BudgetConfigOverrideSchema.optional(),
  routing: RoutingConfigOverrideSchema.optional(),
  models: ModelsConfigOverrideSchema.optional(),
  cli: CliConfigOverrideSchema.optional(),
  skillPackDirs: z.array(z.string().min(1)).optional(),
  runtime: RuntimeConfigOverrideSchema.optional(),
});

export type AgentBossConfigOverride = z.input<typeof AgentBossConfigOverrideSchema>;

export type EnvMap = Readonly<Record<string, string | undefined>>;

export interface LoadConfigOptions {
  readonly projectRoot?: string;
  readonly configPath?: string;
  readonly env?: EnvMap;
  readonly loadDotEnv?: boolean;
}

export interface LoadedConfig {
  readonly config: AgentBossConfig;
  readonly configPath: string;
  readonly source: 'file' | 'defaults';
  readonly resolvedEnv: EnvMap;
}

export interface ResolvedEnvTemplate {
  readonly value: string;
  readonly missingVars: readonly string[];
}

export interface ResolvedApiKey {
  readonly apiKey: string | undefined;
  readonly source: 'literal' | 'env-template' | 'apiKeyEnv' | 'none';
  readonly envVar?: string;
  readonly missingEnvVar?: string;
}

export interface WriteConfigTemplateOptions {
  readonly overwrite?: boolean;
  readonly overrides?: AgentBossConfigOverride;
}

function buildBaseDefaultConfig(): AgentBossConfig {
  return AgentBossConfigSchema.parse({
    version: '1.0',
    defaults: {
      engine: 'api',
      cliPreset: 'claude',
      maxConcurrency: 3,
      maxRetries: 2,
      maxPacketTokens: MAX_TASK_PACKET_TOKENS,
      blindQaEnabled: true,
      arbitratorEnabled: true,
    },
    budget: {
      maxTotalUsd: 2.0,
      defaultTaskBudget: {
        maxTokens: 16_000,
        maxUsd: 0.25,
        timeoutSec: 180,
        idleTimeoutSec: 45,
        maxRepeatedErrors: 3,
      },
    },
    routing: {
      autoEscalateOnRetry: true,
      defaultWorkerTier: 'tier-1',
      plannerTier: 'tier-2',
      arbitratorTier: 'tier-2',
      blindQaTier: 'tier-1',
    },
    models: {
      'tier-1': {
        provider: 'openai-compatible',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        inputPricePer1MTokens: 0.15,
        outputPricePer1MTokens: 0.6,
        temperature: 0.2,
        maxOutputTokens: 4096,
        timeoutMs: 60_000,
      },
      'tier-2': {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        baseUrl: 'https://api.anthropic.com',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        temperature: 0.1,
        maxOutputTokens: 8192,
        timeoutMs: 120_000,
      },
    },
    cli: {
      presets: {
        claude: {
          command: 'claude',
          args: ['--print', '--output-format', 'json', '--permission-mode', 'bypassPermissions'],
          promptArgMode: 'arg',
        },
        codex: {
          command: 'codex',
          args: ['exec', '--full-auto'],
          promptArgMode: 'arg',
        },
        opencode: {
          command: 'opencode',
          args: ['run'],
          promptArgMode: 'arg',
        },
        agy: {
          command: 'agy',
          args: [
            '--output-format',
            'json',
            '--mode',
            'auto',
            '--dangerously-skip-permissions',
            '--disable-slash-commands',
          ],
          promptArgMode: 'flag',
          promptFlag: '--print',
        },
      },
    },
    skillPackDirs: [],
    runtime: {
      stateDir: '.agentboss',
      serverHost: '127.0.0.1',
      serverPort: 4318,
    },
  });
}

function mergeDefinedProperties(
  base: Record<string, unknown>,
  override?: Record<string, unknown>,
): Record<string, unknown> {
  if (override === undefined) {
    return { ...base };
  }
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

export function mergeConfig(
  base: AgentBossConfig,
  overrides?: AgentBossConfigOverride,
): AgentBossConfig {
  if (overrides === undefined) {
    return AgentBossConfigSchema.parse(base);
  }
  const validated = AgentBossConfigOverrideSchema.parse(overrides);

  const mergedPresets: Record<string, CliPreset> = { ...base.cli.presets };
  if (validated.cli?.presets !== undefined) {
    for (const [presetName, presetValue] of Object.entries(validated.cli.presets)) {
      mergedPresets[presetName] = presetValue;
    }
  }

  return AgentBossConfigSchema.parse({
    version: validated.version ?? base.version,
    defaults: mergeDefinedProperties(base.defaults, validated.defaults),
    budget: {
      maxTotalUsd: validated.budget?.maxTotalUsd ?? base.budget.maxTotalUsd,
      defaultTaskBudget: mergeDefinedProperties(
        base.budget.defaultTaskBudget,
        validated.budget?.defaultTaskBudget,
      ),
    },
    routing: mergeDefinedProperties(base.routing, validated.routing),
    models: {
      'tier-1': mergeDefinedProperties(base.models['tier-1'], validated.models?.['tier-1']),
      'tier-2': mergeDefinedProperties(base.models['tier-2'], validated.models?.['tier-2']),
    },
    cli: {
      presets: mergedPresets,
    },
    skillPackDirs: validated.skillPackDirs ?? [...base.skillPackDirs],
    runtime: mergeDefinedProperties(base.runtime, validated.runtime),
  });
}

export function createDefaultConfig(overrides?: AgentBossConfigOverride): AgentBossConfig {
  return mergeConfig(buildBaseDefaultConfig(), overrides);
}

export function parseConfigYaml(rawYaml: string): AgentBossConfig {
  const parsed: unknown = parseYaml(rawYaml);
  if (parsed === null || parsed === undefined) {
    return createDefaultConfig();
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AgentBoss configuration YAML root must be a mapping object');
  }
  const validatedOverride = AgentBossConfigOverrideSchema.parse(parsed);
  return mergeConfig(buildBaseDefaultConfig(), validatedOverride);
}

function unescapeDoubleQuotedEnvValue(raw: string): string {
  let result = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') {
        result += '\n';
        i += 1;
        continue;
      }
      if (next === 'r') {
        result += '\r';
        i += 1;
        continue;
      }
      if (next === 't') {
        result += '\t';
        i += 1;
        continue;
      }
      if (next === '"' || next === '\\') {
        result += next;
        i += 1;
        continue;
      }
    }
    if (ch !== undefined) {
      result += ch;
    }
  }
  return result;
}

export function parseDotEnv(rawContent: string): Record<string, string> {
  const result: Record<string, string> = {};
  const text = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const lines = text.split(/\r?\n/u);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!ENV_VAR_NAME_REGEX.test(key)) {
      continue;
    }

    const rawValue = withoutExport.slice(eqIdx + 1).trim();
    if (rawValue.length === 0) {
      result[key] = '';
      continue;
    }

    if (rawValue.startsWith('"')) {
      let closingIdx = -1;
      for (let i = 1; i < rawValue.length; i += 1) {
        if (rawValue[i] === '"' && rawValue[i - 1] !== '\\') {
          closingIdx = i;
          break;
        }
      }
      const inner = closingIdx >= 1 ? rawValue.slice(1, closingIdx) : rawValue.slice(1);
      result[key] = unescapeDoubleQuotedEnvValue(inner);
      continue;
    }

    if (rawValue.startsWith("'")) {
      const closingIdx = rawValue.indexOf("'", 1);
      result[key] = closingIdx >= 1 ? rawValue.slice(1, closingIdx) : rawValue.slice(1);
      continue;
    }

    // Unquoted value: strip trailing `# comment` only when preceded by whitespace.
    const commentMatch = /\s+#/u.exec(rawValue);
    const cleaned =
      commentMatch !== null ? rawValue.slice(0, commentMatch.index).trim() : rawValue.trim();
    result[key] = cleaned;
  }

  return result;
}

export function loadDotEnvFiles(
  projectRoot: string,
  baseEnv: EnvMap = process.env,
): Record<string, string | undefined> {
  const resolvedRoot = path.resolve(projectRoot);
  const merged: Record<string, string | undefined> = {};

  for (const filename of ['.env', '.env.local']) {
    const candidate = path.join(resolvedRoot, filename);
    if (!existsSync(candidate)) {
      continue;
    }
    const content = readFileSync(candidate, 'utf8');
    const parsed = parseDotEnv(content);
    for (const [key, value] of Object.entries(parsed)) {
      if (value.trim().length > 0) {
        merged[key] = value;
      }
    }
  }

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && value.trim().length > 0) {
      merged[key] = value;
    } else if (!(key in merged)) {
      merged[key] = value;
    }
  }

  return merged;
}

function readNonEmptyEnv(env: EnvMap, key: string): string | undefined {
  const val = env[key]?.trim();
  return val !== undefined && val.length > 0 ? val : undefined;
}

function readPositiveNumberEnv(env: EnvMap, key: string): number | undefined {
  const raw = readNonEmptyEnv(env, key);
  if (raw === undefined) {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Environment variable "${key}" must be a positive number, received "${raw}"`);
  }
  return num;
}

function readNonNegativeNumberEnv(env: EnvMap, key: string): number | undefined {
  const raw = readNonEmptyEnv(env, key);
  if (raw === undefined) {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Environment variable "${key}" must be a non-negative number, received "${raw}"`);
  }
  return num;
}

function readBooleanEnv(env: EnvMap, key: string): boolean | undefined {
  const raw = readNonEmptyEnv(env, key)?.toLowerCase();
  if (raw === undefined) {
    return undefined;
  }
  if (raw === 'true' || raw === '1' || raw === 'yes') {
    return true;
  }
  if (raw === 'false' || raw === '0' || raw === 'no') {
    return false;
  }
  throw new Error(`Environment variable "${key}" must be a boolean, received "${raw}"`);
}

export function applyEnvConfigOverrides(
  baseConfig: AgentBossConfig,
  env: EnvMap = process.env,
): AgentBossConfig {
  const defaultsOverride: Record<string, unknown> = {};
  const budgetOverride: Record<string, unknown> = {};
  const tier1Override: Record<string, unknown> = {};
  const tier2Override: Record<string, unknown> = {};
  const cliPresetsOverride: Record<string, CliPreset> = {};

  const envEngine = readNonEmptyEnv(env, 'AGENTBOSS_ENGINE');
  if (envEngine !== undefined) {
    defaultsOverride['engine'] = WorkerEngineSchema.parse(envEngine);
  }
  const envCliPreset = readNonEmptyEnv(env, 'AGENTBOSS_CLI_PRESET');
  if (envCliPreset !== undefined) {
    defaultsOverride['cliPreset'] = envCliPreset;
  }
  const envMaxConc = readPositiveNumberEnv(env, 'AGENTBOSS_MAX_CONCURRENCY');
  if (envMaxConc !== undefined) {
    defaultsOverride['maxConcurrency'] = Math.trunc(envMaxConc);
  }
  const envBlindQa = readBooleanEnv(env, 'AGENTBOSS_BLIND_QA_ENABLED');
  if (envBlindQa !== undefined) {
    defaultsOverride['blindQaEnabled'] = envBlindQa;
  }
  const envMaxUsd = readPositiveNumberEnv(env, 'AGENTBOSS_MAX_TOTAL_USD');
  if (envMaxUsd !== undefined) {
    budgetOverride['maxTotalUsd'] = envMaxUsd;
  }

  const cliPathMappings: ReadonlyArray<readonly [string, string]> = [
    ['CLAUDE_CLI_PATH', 'claude'],
    ['OPENCODE_CLI_PATH', 'opencode'],
    ['CODEX_CLI_PATH', 'codex'],
    ['AGY_CLI_PATH', 'agy'],
  ];
  for (const [envVar, presetName] of cliPathMappings) {
    const cliPath = readNonEmptyEnv(env, envVar);
    const existingPreset = baseConfig.cli.presets[presetName];
    if (cliPath !== undefined && existingPreset !== undefined) {
      cliPresetsOverride[presetName] = CliPresetSchema.parse({
        ...existingPreset,
        command: cliPath,
      });
    }
  }

  // Smart single-key defaults so users can paste a single provider key in `.env` and run immediately.
  const openAiKey = readNonEmptyEnv(env, 'OPENAI_API_KEY');
  const openAiBaseUrl = readNonEmptyEnv(env, 'OPENAI_BASE_URL');
  const anthropicKey = readNonEmptyEnv(env, 'ANTHROPIC_API_KEY');
  const anthropicBaseUrl = readNonEmptyEnv(env, 'ANTHROPIC_BASE_URL');
  const deepSeekKey = readNonEmptyEnv(env, 'DEEPSEEK_API_KEY');
  const deepSeekBaseUrl = readNonEmptyEnv(env, 'DEEPSEEK_BASE_URL') ?? 'https://api.deepseek.com/v1';
  const openRouterKey = readNonEmptyEnv(env, 'OPENROUTER_API_KEY');
  const geminiKey = readNonEmptyEnv(env, 'GEMINI_API_KEY');

  if (deepSeekKey !== undefined && openAiKey === undefined) {
    tier1Override['provider'] = 'openai-compatible';
    tier1Override['model'] = 'deepseek-chat';
    tier1Override['baseUrl'] = deepSeekBaseUrl;
    tier1Override['apiKeyEnv'] = 'DEEPSEEK_API_KEY';
    tier1Override['inputPricePer1MTokens'] = 0.27;
    tier1Override['outputPricePer1MTokens'] = 1.1;

    if (anthropicKey === undefined) {
      tier2Override['provider'] = 'openai-compatible';
      tier2Override['model'] = 'deepseek-reasoner';
      tier2Override['baseUrl'] = deepSeekBaseUrl;
      tier2Override['apiKeyEnv'] = 'DEEPSEEK_API_KEY';
      tier2Override['inputPricePer1MTokens'] = 0.55;
      tier2Override['outputPricePer1MTokens'] = 2.19;
    }
  } else if (openAiKey !== undefined) {
    if (openAiBaseUrl !== undefined) {
      tier1Override['baseUrl'] = openAiBaseUrl;
    }
    if (anthropicKey === undefined) {
      tier2Override['provider'] = 'openai-compatible';
      tier2Override['model'] = 'gpt-4.1';
      tier2Override['baseUrl'] = openAiBaseUrl ?? 'https://api.openai.com/v1';
      tier2Override['apiKeyEnv'] = 'OPENAI_API_KEY';
      tier2Override['inputPricePer1MTokens'] = 2.0;
      tier2Override['outputPricePer1MTokens'] = 8.0;
    }
  } else if (anthropicKey !== undefined) {
    if (anthropicBaseUrl !== undefined) {
      tier2Override['baseUrl'] = anthropicBaseUrl;
    }
    tier1Override['provider'] = 'anthropic';
    tier1Override['model'] = 'claude-3-5-haiku-latest';
    tier1Override['baseUrl'] = anthropicBaseUrl ?? 'https://api.anthropic.com';
    tier1Override['apiKeyEnv'] = 'ANTHROPIC_API_KEY';
    tier1Override['inputPricePer1MTokens'] = 0.8;
    tier1Override['outputPricePer1MTokens'] = 4.0;
  } else if (openRouterKey !== undefined) {
    const orUrl = readNonEmptyEnv(env, 'OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1';
    tier1Override['provider'] = 'openai-compatible';
    tier1Override['model'] = 'openai/gpt-4o-mini';
    tier1Override['baseUrl'] = orUrl;
    tier1Override['apiKeyEnv'] = 'OPENROUTER_API_KEY';
    tier1Override['inputPricePer1MTokens'] = 0.15;
    tier1Override['outputPricePer1MTokens'] = 0.6;

    tier2Override['provider'] = 'openai-compatible';
    tier2Override['model'] = 'anthropic/claude-sonnet-4';
    tier2Override['baseUrl'] = orUrl;
    tier2Override['apiKeyEnv'] = 'OPENROUTER_API_KEY';
    tier2Override['inputPricePer1MTokens'] = 3.0;
    tier2Override['outputPricePer1MTokens'] = 15.0;
  } else if (geminiKey !== undefined) {
    const geminiUrl =
      readNonEmptyEnv(env, 'GEMINI_BASE_URL') ??
      'https://generativelanguage.googleapis.com/v1beta/openai';
    tier1Override['provider'] = 'openai-compatible';
    tier1Override['model'] = 'gemini-2.5-flash';
    tier1Override['baseUrl'] = geminiUrl;
    tier1Override['apiKeyEnv'] = 'GEMINI_API_KEY';
    tier1Override['inputPricePer1MTokens'] = 0.15;
    tier1Override['outputPricePer1MTokens'] = 0.6;

    tier2Override['provider'] = 'openai-compatible';
    tier2Override['model'] = 'gemini-2.5-pro';
    tier2Override['baseUrl'] = geminiUrl;
    tier2Override['apiKeyEnv'] = 'GEMINI_API_KEY';
    tier2Override['inputPricePer1MTokens'] = 1.25;
    tier2Override['outputPricePer1MTokens'] = 10.0;
  }

  if (anthropicKey !== undefined && anthropicBaseUrl !== undefined && tier2Override['baseUrl'] === undefined) {
    tier2Override['baseUrl'] = anthropicBaseUrl;
  }

  // Explicit per-tier overrides always take highest priority.
  const applyExplicitTierEnv = (prefix: 'TIER1' | 'TIER2', target: Record<string, unknown>): void => {
    const provider = readNonEmptyEnv(env, `${prefix}_PROVIDER`);
    if (provider !== undefined) {
      target['provider'] = ModelProviderSchema.parse(provider);
    }
    const model = readNonEmptyEnv(env, `${prefix}_MODEL`);
    if (model !== undefined) {
      target['model'] = model;
    }
    const baseUrl = readNonEmptyEnv(env, `${prefix}_BASE_URL`);
    if (baseUrl !== undefined) {
      target['baseUrl'] = baseUrl;
    }
    const apiKeyEnv = readNonEmptyEnv(env, `${prefix}_API_KEY_ENV`);
    if (apiKeyEnv !== undefined) {
      target['apiKeyEnv'] = apiKeyEnv;
    } else if (readNonEmptyEnv(env, `${prefix}_API_KEY`) !== undefined) {
      target['apiKeyEnv'] = `${prefix}_API_KEY`;
    }
    const inPrice = readNonNegativeNumberEnv(env, `${prefix}_INPUT_PRICE_PER_1M`);
    if (inPrice !== undefined) {
      target['inputPricePer1MTokens'] = inPrice;
    }
    const outPrice = readNonNegativeNumberEnv(env, `${prefix}_OUTPUT_PRICE_PER_1M`);
    if (outPrice !== undefined) {
      target['outputPricePer1MTokens'] = outPrice;
    }
  };

  applyExplicitTierEnv('TIER1', tier1Override);
  applyExplicitTierEnv('TIER2', tier2Override);

  const hasOverrides =
    Object.keys(defaultsOverride).length > 0 ||
    Object.keys(budgetOverride).length > 0 ||
    Object.keys(tier1Override).length > 0 ||
    Object.keys(tier2Override).length > 0 ||
    Object.keys(cliPresetsOverride).length > 0;

  if (!hasOverrides) {
    return baseConfig;
  }

  return mergeConfig(baseConfig, {
    ...(Object.keys(defaultsOverride).length > 0
      ? { defaults: defaultsOverride as AgentBossConfigOverride['defaults'] }
      : {}),
    ...(Object.keys(budgetOverride).length > 0
      ? { budget: budgetOverride as AgentBossConfigOverride['budget'] }
      : {}),
    ...(Object.keys(tier1Override).length > 0 || Object.keys(tier2Override).length > 0
      ? {
          models: {
            ...(Object.keys(tier1Override).length > 0
              ? { 'tier-1': tier1Override as ModelProfileOverride }
              : {}),
            ...(Object.keys(tier2Override).length > 0
              ? { 'tier-2': tier2Override as ModelProfileOverride }
              : {}),
          },
        }
      : {}),
    ...(Object.keys(cliPresetsOverride).length > 0
      ? { cli: { presets: cliPresetsOverride } }
      : {}),
  });
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const shouldLoadDotEnv = options.loadDotEnv ?? options.env === undefined;
  const baseEnv = options.env ?? process.env;
  const env = shouldLoadDotEnv ? loadDotEnvFiles(projectRoot, baseEnv) : baseEnv;

  const envConfigPath = env['AGENTBOSS_CONFIG']?.trim();
  const configuredPath =
    options.configPath ??
    (envConfigPath !== undefined && envConfigPath.length > 0 ? envConfigPath : undefined);
  const explicitPath =
    configuredPath !== undefined
      ? path.resolve(projectRoot, configuredPath)
      : undefined;
  const resolvedPath = explicitPath ?? path.join(projectRoot, DEFAULT_CONFIG_FILENAME);

  if (!existsSync(resolvedPath)) {
    if (explicitPath !== undefined) {
      throw new Error(`AgentBoss config file not found: ${resolvedPath}`);
    }
    return {
      config: applyEnvConfigOverrides(createDefaultConfig(), env),
      configPath: resolvedPath,
      source: 'defaults',
      resolvedEnv: env,
    };
  }

  const rawYaml = readFileSync(resolvedPath, 'utf8');
  const config = applyEnvConfigOverrides(parseConfigYaml(rawYaml), env);
  return {
    config,
    configPath: resolvedPath,
    source: 'file',
    resolvedEnv: env,
  };
}

export function resolveEnvTemplate(
  input: string,
  env: EnvMap = process.env,
): ResolvedEnvTemplate {
  const missingVars: string[] = [];
  const value = input.replace(
    ENV_TEMPLATE_TOKEN_REGEX,
    (_match, varName: string, fallback: string | undefined) => {
      const resolved = env[varName]?.trim();
      if (resolved === undefined || resolved.length === 0) {
        if (fallback !== undefined) {
          return fallback;
        }
        if (!missingVars.includes(varName)) {
          missingVars.push(varName);
        }
        return '';
      }
      return resolved;
    },
  );

  return {
    value,
    missingVars,
  };
}

export function resolveModelApiKey(
  profile: ModelProfile,
  env: EnvMap = process.env,
): ResolvedApiKey {
  if (profile.apiKey !== undefined) {
    const exactMatch = EXACT_ENV_TEMPLATE_REGEX.exec(profile.apiKey);
    if (exactMatch !== null && exactMatch[1] !== undefined) {
      const envVar = exactMatch[1];
      const resolved = env[envVar]?.trim();
      if (resolved !== undefined && resolved.length > 0) {
        return {
          apiKey: resolved,
          source: 'env-template',
          envVar,
        };
      }
      return {
        apiKey: undefined,
        source: 'env-template',
        envVar,
        missingEnvVar: envVar,
      };
    }

    if (profile.apiKey.includes('${')) {
      const interpolated = resolveEnvTemplate(profile.apiKey, env);
      const firstMissing = interpolated.missingVars[0];
      if (firstMissing !== undefined) {
        return {
          apiKey: undefined,
          source: 'env-template',
          envVar: firstMissing,
          missingEnvVar: firstMissing,
        };
      }
      return {
        apiKey: interpolated.value,
        source: 'env-template',
      };
    }

    return {
      apiKey: profile.apiKey,
      source: 'literal',
    };
  }

  if (profile.apiKeyEnv !== undefined) {
    const resolved = env[profile.apiKeyEnv]?.trim();
    if (resolved !== undefined && resolved.length > 0) {
      return {
        apiKey: resolved,
        source: 'apiKeyEnv',
        envVar: profile.apiKeyEnv,
      };
    }
    return {
      apiKey: undefined,
      source: 'apiKeyEnv',
      envVar: profile.apiKeyEnv,
      missingEnvVar: profile.apiKeyEnv,
    };
  }

  return {
    apiKey: undefined,
    source: 'none',
  };
}

export function requireModelApiKey(
  profile: ModelProfile,
  env: EnvMap = process.env,
): string {
  const resolved = resolveModelApiKey(profile, env);
  if (resolved.apiKey !== undefined && resolved.apiKey.length > 0) {
    return resolved.apiKey;
  }
  if (resolved.missingEnvVar !== undefined) {
    throw new Error(
      `Missing required API key environment variable "${resolved.missingEnvVar}" for model "${profile.model}"`,
    );
  }
  throw new Error(`No API key or apiKeyEnv configured for model "${profile.model}"`);
}

export function generateConfigTemplate(overrides?: AgentBossConfigOverride): string {
  const config = createDefaultConfig(overrides);
  const header = [
    '# AgentBoss configuration (agentboss.config.yaml)',
    '# Tier-0 runs purely in deterministic TypeScript (0 Tokens / $0).',
    '# Tier-1 handles routine tasks by default; Tier-2 handles planning, escalation, and arbitration.',
    '# Set secrets via environment variables (apiKeyEnv) rather than committing literal keys.',
    '',
  ].join('\n');
  return `${header}${stringifyYaml(config, { lineWidth: 100 })}`;
}

export function writeConfigTemplate(
  targetPath: string,
  options: WriteConfigTemplateOptions = {},
): string {
  const resolvedPath = path.resolve(targetPath);
  if (existsSync(resolvedPath) && options.overwrite !== true) {
    throw new Error(`Config file already exists at ${resolvedPath}`);
  }
  mkdirSync(path.dirname(resolvedPath), { recursive: true });
  const content = generateConfigTemplate(options.overrides);
  writeFileSync(resolvedPath, content, 'utf8');
  return resolvedPath;
}
