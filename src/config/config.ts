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
export const CLI_PROMPT_ARG_MODES = ['arg', 'flag'] as const;

const ENV_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ENV_TEMPLATE_TOKEN_REGEX = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;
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
}

export interface LoadedConfig {
  readonly config: AgentBossConfig;
  readonly configPath: string;
  readonly source: 'file' | 'defaults';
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
          args: ['--print', '--output-format', 'text', '--permission-mode', 'bypassPermissions'],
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

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const env = options.env ?? process.env;
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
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
      config: createDefaultConfig(),
      configPath: resolvedPath,
      source: 'defaults',
    };
  }

  const rawYaml = readFileSync(resolvedPath, 'utf8');
  const config = parseConfigYaml(rawYaml);
  return {
    config,
    configPath: resolvedPath,
    source: 'file',
  };
}

export function resolveEnvTemplate(
  input: string,
  env: EnvMap = process.env,
): ResolvedEnvTemplate {
  const missingVars: string[] = [];
  const value = input.replace(ENV_TEMPLATE_TOKEN_REGEX, (_match, varName: string) => {
    const resolved = env[varName]?.trim();
    if (resolved === undefined || resolved.length === 0) {
      if (!missingVars.includes(varName)) {
        missingVars.push(varName);
      }
      return '';
    }
    return resolved;
  });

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
