import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_CONFIG_FILENAME,
  AgentBossConfigSchema,
  applyEnvConfigOverrides,
  createDefaultConfig,
  generateConfigTemplate,
  loadConfig,
  loadDotEnvFiles,
  parseConfigYaml,
  parseDotEnv,
  requireModelApiKey,
  resolveEnvTemplate,
  resolveModelApiKey,
  writeConfigTemplate,
  ModelRouter,
  type AgentBossConfig,
  type RouteBudgetChecker,
} from '../src/index.js';

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentboss-m3-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Milestone 3: Configuration loader and env secret resolution', () => {
  it('falls back to complete validated default config when agentboss.config.yaml is absent', () => {
    withTempDir((tempDir) => {
      const loaded = loadConfig({ projectRoot: tempDir, env: {} });

      assert.equal(loaded.source, 'defaults');
      assert.equal(loaded.configPath, path.join(tempDir, DEFAULT_CONFIG_FILENAME));
      assert.equal(loaded.config.budget.maxTotalUsd, 2.0);
      assert.equal(loaded.config.budget.defaultTaskBudget.maxTokens, 16_000);
      assert.equal(loaded.config.budget.defaultTaskBudget.maxUsd, 0.25);
      assert.equal(loaded.config.budget.defaultTaskBudget.timeoutSec, 180);
      assert.equal(loaded.config.budget.defaultTaskBudget.idleTimeoutSec, 45);
      assert.equal(loaded.config.budget.defaultTaskBudget.maxRepeatedErrors, 3);
      assert.equal(loaded.config.defaults.maxRetries, 2);
      assert.equal(loaded.config.defaults.maxPacketTokens, 500);
      assert.equal(loaded.config.routing.defaultWorkerTier, 'tier-1');
      assert.equal(loaded.config.routing.plannerTier, 'tier-2');
      assert.equal(loaded.config.routing.arbitratorTier, 'tier-2');
      assert.equal(loaded.config.routing.autoEscalateOnRetry, true);
      assert.ok(loaded.config.cli.presets['claude'] !== undefined);
      assert.ok(loaded.config.cli.presets['codex'] !== undefined);
      assert.ok(loaded.config.cli.presets['opencode'] !== undefined);
      assert.deepEqual(AgentBossConfigSchema.parse(loaded.config), loaded.config);
    });
  });

  it('deep-merges partial YAML overrides while preserving unspecified defaults', () => {
    withTempDir((tempDir) => {
      const configPath = path.join(tempDir, DEFAULT_CONFIG_FILENAME);
      writeFileSync(
        configPath,
        [
          'budget:',
          '  maxTotalUsd: 5.5',
          '  defaultTaskBudget:',
          '    timeoutSec: 240',
          'routing:',
          '  autoEscalateOnRetry: false',
          'models:',
          '  tier-1:',
          '    model: qwen2.5-coder:14b',
          '    baseUrl: http://127.0.0.1:11434/v1',
          '    inputPricePer1MTokens: 0',
          '    outputPricePer1MTokens: 0',
          'cli:',
          '  presets:',
          '    my-agent:',
          '      command: my-agent-cli',
          '      args:',
          '        - --headless',
          'skillPackDirs:',
          '  - ./custom-packs',
        ].join('\n'),
        'utf8',
      );

      const loaded = loadConfig({ projectRoot: tempDir, env: {} });
      assert.equal(loaded.source, 'file');
      assert.equal(loaded.configPath, configPath);

      // Overridden fields
      assert.equal(loaded.config.budget.maxTotalUsd, 5.5);
      assert.equal(loaded.config.budget.defaultTaskBudget.timeoutSec, 240);
      assert.equal(loaded.config.routing.autoEscalateOnRetry, false);
      assert.equal(loaded.config.models['tier-1'].model, 'qwen2.5-coder:14b');
      assert.equal(loaded.config.models['tier-1'].baseUrl, 'http://127.0.0.1:11434/v1');
      assert.equal(loaded.config.models['tier-1'].inputPricePer1MTokens, 0);
      assert.deepEqual(loaded.config.skillPackDirs, ['./custom-packs']);
      assert.deepEqual(loaded.config.cli.presets['my-agent']?.args, ['--headless']);

      // Preserved defaults
      assert.equal(loaded.config.budget.defaultTaskBudget.maxTokens, 16_000);
      assert.equal(loaded.config.budget.defaultTaskBudget.idleTimeoutSec, 45);
      assert.equal(loaded.config.models['tier-1'].provider, 'openai-compatible');
      assert.equal(loaded.config.models['tier-2'].provider, createDefaultConfig().models['tier-2'].provider);
      assert.ok(loaded.config.cli.presets['claude'] !== undefined);
      assert.ok(loaded.config.cli.presets['codex'] !== undefined);
    });
  });

  it('treats empty YAML file as defaults and rejects invalid YAML or unknown keys', () => {
    const emptyParsed = parseConfigYaml('   \n# comment only\n');
    assert.deepEqual(emptyParsed, createDefaultConfig());

    assert.throws(() => parseConfigYaml('- just\n- an\n- array\n'), /object|mapping/i);

    assert.throws(
      () =>
        parseConfigYaml(
          [
            'routing:',
            '  unknownFlag: true',
          ].join('\n'),
        ),
      /Unrecognized key|unknown/i,
    );

    assert.throws(
      () =>
        parseConfigYaml(
          [
            'budget:',
            '  maxTotalUsd: -1',
          ].join('\n'),
        ),
    );
  });

  it('throws when an explicitly specified configPath or AGENTBOSS_CONFIG env path does not exist, and honors valid AGENTBOSS_CONFIG', () => {
    withTempDir((tempDir) => {
      const missingPath = path.join(tempDir, 'nonexistent.yaml');
      assert.throws(
        () => loadConfig({ projectRoot: tempDir, configPath: missingPath, env: {} }),
        /not found|ENOENT|does not exist/i,
      );

      assert.throws(
        () => loadConfig({ projectRoot: tempDir, env: { AGENTBOSS_CONFIG: missingPath } }),
        /not found|ENOENT|does not exist/i,
      );

      const altPath = path.join(tempDir, 'custom.yaml');
      writeFileSync(altPath, 'budget:\n  maxTotalUsd: 4.25\n', 'utf8');
      const loadedViaEnv = loadConfig({
        projectRoot: tempDir,
        env: { AGENTBOSS_CONFIG: 'custom.yaml' },
      });
      assert.equal(loadedViaEnv.source, 'file');
      assert.equal(loadedViaEnv.configPath, altPath);
      assert.equal(loadedViaEnv.config.budget.maxTotalUsd, 4.25);
    });
  });

  it('resolves environment variable API keys via apiKeyEnv and ${VAR} template without leaking secrets', () => {
    const env: Readonly<Record<string, string | undefined>> = {
      DEEPSEEK_API_KEY: 'sk-deepseek-test-123',
      ANTHROPIC_API_KEY: 'sk-ant-test-456',
      CUSTOM_BASE: 'https://llm.internal.local',
    };

    const config = parseConfigYaml(
      [
        'models:',
        '  tier-1:',
        '    apiKeyEnv: DEEPSEEK_API_KEY',
        '  tier-2:',
        '    apiKey: ${ANTHROPIC_API_KEY}',
      ].join('\n'),
    );

    const tier1Resolved = resolveModelApiKey(config.models['tier-1'], env);
    assert.equal(tier1Resolved.apiKey, 'sk-deepseek-test-123');
    assert.equal(tier1Resolved.source, 'apiKeyEnv');
    assert.equal(tier1Resolved.envVar, 'DEEPSEEK_API_KEY');
    assert.equal(requireModelApiKey(config.models['tier-1'], env), 'sk-deepseek-test-123');

    const tier2Resolved = resolveModelApiKey(config.models['tier-2'], env);
    assert.equal(tier2Resolved.apiKey, 'sk-ant-test-456');
    assert.equal(tier2Resolved.source, 'env-template');
    assert.equal(tier2Resolved.envVar, 'ANTHROPIC_API_KEY');
    assert.equal(requireModelApiKey(config.models['tier-2'], env), 'sk-ant-test-456');

    const interpolated = resolveEnvTemplate('${CUSTOM_BASE}/v1', env);
    assert.equal(interpolated.value, 'https://llm.internal.local/v1');
    assert.deepEqual(interpolated.missingVars, []);

    const missing = resolveModelApiKey(config.models['tier-1'], {});
    assert.equal(missing.apiKey, undefined);
    assert.equal(missing.missingEnvVar, 'DEEPSEEK_API_KEY');

    assert.throws(
      () => requireModelApiKey(config.models['tier-1'], {}),
      /DEEPSEEK_API_KEY/,
    );
  });

  it('generates a valid init YAML template and writes it safely without accidental overwrite', () => {
    const template = generateConfigTemplate();
    assert.ok(template.includes('agentboss'));
    assert.ok(template.includes('tier-1'));
    assert.ok(template.includes('tier-2'));
    assert.ok(template.includes('autoEscalateOnRetry'));

    // Template itself must pass strict schema parsing
    const parsedFromTemplate = parseConfigYaml(template);
    assert.equal(parsedFromTemplate.budget.maxTotalUsd, 2.0);
    assert.equal(parsedFromTemplate.routing.autoEscalateOnRetry, true);

    withTempDir((tempDir) => {
      const targetPath = path.join(tempDir, 'nested', DEFAULT_CONFIG_FILENAME);
      const writtenPath = writeConfigTemplate(targetPath);
      assert.equal(writtenPath, targetPath);
      assert.equal(existsSync(targetPath), true);
      assert.equal(readFileSync(targetPath, 'utf8'), template);

      // Refuses overwrite by default
      assert.throws(() => writeConfigTemplate(targetPath), /already exists/i);

      // Allows explicit overwrite
      const customTemplate = generateConfigTemplate({
        budget: { maxTotalUsd: 3.5 },
      });
      writeConfigTemplate(targetPath, { overwrite: true, overrides: { budget: { maxTotalUsd: 3.5 } } });
      assert.equal(readFileSync(targetPath, 'utf8'), customTemplate);
      const reloaded = loadConfig({ projectRoot: path.join(tempDir, 'nested'), env: {} });
      assert.equal(reloaded.config.budget.maxTotalUsd, 3.5);
    });
  });
});

describe('Milestone 3: Three-tier ModelRouter (Tier-0 / Tier-1 / Tier-2)', () => {
  function createRouter(overrides?: Parameters<typeof createDefaultConfig>[0]): ModelRouter {
    const config: AgentBossConfig = createDefaultConfig(overrides);
    return new ModelRouter(config);
  }

  it('routes deterministic control-plane operations strictly to Tier-0 with 0 tokens and $0 cost', () => {
    const router = createRouter();
    const decision = router.routeDeterministic('fsm.transition');

    assert.equal(decision.tier, 'tier-0');
    assert.equal(decision.usesLlm, false);
    assert.equal(decision.allowed, true);
    assert.equal(decision.estimatedMinReserveUsd, 0);
    assert.equal(decision.modelProfile, null);
    assert.equal(decision.operation, 'fsm.transition');
  });

  it('defaults regular worker tasks to Tier-1 and respects explicit Tier-2 requests', () => {
    const router = createRouter();

    const defaultDecision = router.routeWorker({
      taskId: 'task-clean-01',
      attempt: 1,
    });
    assert.equal(defaultDecision.allowed, true);
    assert.equal(defaultDecision.tier, 'tier-1');
    assert.equal(defaultDecision.escalated, false);
    assert.equal(defaultDecision.modelProfile.model, router.getModelProfile('tier-1').model);

    const skillPackTier2 = router.routeWorker({
      taskId: 'task-arch-01',
      attempt: 1,
      skillPackDefaultTier: 'tier-2',
    });
    assert.equal(skillPackTier2.allowed, true);
    assert.equal(skillPackTier2.tier, 'tier-2');
    assert.equal(skillPackTier2.escalated, false);

    // Explicit task tier takes precedence over skill pack default tier
    const explicitTaskTier1 = router.routeWorker({
      taskId: 'task-simple-02',
      attempt: 1,
      skillPackDefaultTier: 'tier-2',
      requestedTier: 'tier-1',
    });
    assert.equal(explicitTaskTier1.tier, 'tier-1');
  });

  it('auto-escalates Tier-1 tasks to Tier-2 on retry when autoEscalateOnRetry is enabled', () => {
    const router = createRouter({
      routing: { autoEscalateOnRetry: true },
    });

    const retryDecision = router.routeWorker({
      taskId: 'task-fix-01',
      attempt: 2,
      previousTier: 'tier-1',
      retryReason: 'gate2_rejected',
    });

    assert.equal(retryDecision.allowed, true);
    assert.equal(retryDecision.tier, 'tier-2');
    assert.equal(retryDecision.escalated, true);
    assert.equal(retryDecision.previousTier, 'tier-1');
    assert.match(retryDecision.reason, /escalat/i);

    // If task was already on Tier-2, retry remains on Tier-2 without duplicate escalation flag
    const alreadyTier2 = router.routeWorker({
      taskId: 'task-arch-02',
      attempt: 2,
      previousTier: 'tier-2',
      retryReason: 'gate1_rejected',
    });
    assert.equal(alreadyTier2.allowed, true);
    assert.equal(alreadyTier2.tier, 'tier-2');
    assert.equal(alreadyTier2.escalated, false);
  });

  it('keeps original Tier-1 on retry when autoEscalateOnRetry is disabled, unless explicitly forced by arbitrator', () => {
    const router = createRouter({
      routing: { autoEscalateOnRetry: false },
    });

    const retryStayTier1 = router.routeWorker({
      taskId: 'task-retry-01',
      attempt: 2,
      previousTier: 'tier-1',
      retryReason: 'gate1_rejected',
    });

    assert.equal(retryStayTier1.allowed, true);
    assert.equal(retryStayTier1.tier, 'tier-1');
    assert.equal(retryStayTier1.escalated, false);

    // Arbitrator explicit forceTier still elevates when approved
    const arbitratorForced = router.routeWorker({
      taskId: 'task-retry-01',
      attempt: 3,
      previousTier: 'tier-1',
      retryReason: 'arbitrator_escalated',
      forceTier: 'tier-2',
    });
    assert.equal(arbitratorForced.allowed, true);
    assert.equal(arbitratorForced.tier, 'tier-2');
    assert.equal(arbitratorForced.escalated, true);
  });

  it('routes Planner, Arbitrator, and Blind QA according to SPEC §5 policies', () => {
    const router = createRouter();

    const planner = router.routePlanner();
    assert.equal(planner.allowed, true);
    assert.equal(planner.tier, 'tier-2');
    assert.equal(planner.role, 'planner');

    const arbitrator = router.routeArbitrator();
    assert.equal(arbitrator.allowed, true);
    assert.equal(arbitrator.tier, 'tier-2');
    assert.equal(arbitrator.role, 'arbitrator');

    const standardQa = router.routeBlindQa({ attempt: 1 });
    assert.equal(standardQa.allowed, true);
    assert.equal(standardQa.tier, 'tier-1');
    assert.equal(standardQa.role, 'blind-qa');

    const highRiskQa = router.routeBlindQa({ attempt: 1, highRisk: true });
    assert.equal(highRiskQa.allowed, true);
    assert.equal(highRiskQa.tier, 'tier-2');
    assert.equal(highRiskQa.escalated, false);

    const retryQa = router.routeBlindQa({ attempt: 2 });
    assert.equal(retryQa.allowed, true);
    assert.equal(retryQa.tier, 'tier-2');
    assert.equal(retryQa.escalated, true);
  });

  it('enforces cost hard-lock before routing or escalating via BudgetChecker (SPEC §5)', () => {
    const router = createRouter();
    const tier2Reserve = router.estimateMinReserveUsd('tier-2');
    assert.ok(tier2Reserve > 0);

    const checkedAmounts: number[] = [];
    const strictPoorBudget: RouteBudgetChecker = {
      canAfford(estimatedMinReserveUsd: number): boolean {
        checkedAmounts.push(estimatedMinReserveUsd);
        return estimatedMinReserveUsd <= 0.0001;
      },
    };

    const blockedEscalation = router.routeWorker({
      taskId: 'task-expensive-01',
      attempt: 2,
      previousTier: 'tier-1',
      retryReason: 'gate2_rejected',
      budgetChecker: strictPoorBudget,
    });

    assert.equal(blockedEscalation.allowed, false);
    assert.equal(blockedEscalation.tier, 'tier-2');
    assert.equal(blockedEscalation.circuitBreakReason, 'BUDGET_INSUFFICIENT_FOR_ROUTE');
    assert.equal(blockedEscalation.estimatedMinReserveUsd, tier2Reserve);
    assert.deepEqual(checkedAmounts, [tier2Reserve]);

    const blockedPlanner = router.routePlanner({ budgetChecker: strictPoorBudget });
    assert.equal(blockedPlanner.allowed, false);
    assert.equal(blockedPlanner.circuitBreakReason, 'BUDGET_INSUFFICIENT_FOR_ROUTE');
  });

  it('calculates deterministic call costs and supports $0 local models without budget blockage', () => {
    const router = createRouter({
      models: {
        'tier-1': {
          model: 'qwen2.5-coder:14b',
          baseUrl: 'http://127.0.0.1:11434/v1',
          inputPricePer1MTokens: 0,
          outputPricePer1MTokens: 0,
        },
        'tier-2': {
          inputPricePer1MTokens: 3.0,
          outputPricePer1MTokens: 15.0,
        },
      },
    });

    assert.equal(router.estimateCostUsd('tier-1', 10_000, 5_000), 0);
    assert.equal(router.estimateMinReserveUsd('tier-1'), 0);

    // 100k input @ $3/1M = $0.30; 50k output @ $15/1M = $0.75 => $1.05
    assert.equal(router.estimateCostUsd('tier-2', 100_000, 50_000), 1.05);

    const zeroBudget: RouteBudgetChecker = {
      canAfford(estimatedMinReserveUsd: number): boolean {
        return estimatedMinReserveUsd === 0;
      },
    };
    const localRoute = router.routeWorker({
      taskId: 'local-task',
      attempt: 1,
      budgetChecker: zeroBudget,
    });
    assert.equal(localRoute.allowed, true);
    assert.equal(localRoute.estimatedMinReserveUsd, 0);
  });

  it('rejects invalid worker routing inputs at runtime via Zod', () => {
    const router = createRouter();

    assert.throws(() =>
      router.routeWorker({
        taskId: 'bad-attempt',
        attempt: 0,
      }),
    );

    assert.throws(() =>
      router.routeWorker({
        taskId: '',
        attempt: 1,
      }),
    );

    assert.throws(() =>
      router.routeWorker({
        taskId: 'invalid-tier',
        attempt: 1,
        // @ts-expect-error Intentionally verify runtime rejection of tier-0 for LLM worker routing.
        requestedTier: 'tier-0',
      }),
    );
  });

  it('parses .env files cleanly (including Windows paths, quotes, comments) and applies env overrides', () => {
    const parsed = parseDotEnv(
      [
        '# Comment line',
        'OPENAI_API_KEY=sk-test-123  # inline comment',
        'export TIER1_MODEL="gpt-4o-mini"',
        "CLAUDE_CLI_PATH='C:\\Users\\admin\\AppData\\Roaming\\npm\\claude.cmd'",
        'OPENCODE_CLI_PATH=C:\\Users\\admin\\AppData\\Roaming\\npm\\opencode.cmd',
        'EMPTY_VAR=',
      ].join('\r\n'),
    );

    assert.equal(parsed['OPENAI_API_KEY'], 'sk-test-123');
    assert.equal(parsed['TIER1_MODEL'], 'gpt-4o-mini');
    assert.equal(parsed['CLAUDE_CLI_PATH'], 'C:\\Users\\admin\\AppData\\Roaming\\npm\\claude.cmd');
    assert.equal(parsed['OPENCODE_CLI_PATH'], 'C:\\Users\\admin\\AppData\\Roaming\\npm\\opencode.cmd');
    assert.equal(parsed['EMPTY_VAR'], '');

    withTempDir((tempDir) => {
      writeFileSync(
        path.join(tempDir, '.env'),
        [
          'DEEPSEEK_API_KEY=ds-from-dotenv',
          'CLAUDE_CLI_PATH=C:\\Tools\\claude.cmd',
          'AGY_CLI_PATH=C:\\Tools\\agy.exe',
          'AGENTBOSS_MAX_TOTAL_USD=3.5',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(tempDir, '.env.local'),
        'OPENCODE_CLI_PATH=C:\\Tools\\opencode.cmd\n',
        'utf8',
      );

      const mergedEnv = loadDotEnvFiles(tempDir, {
        CLAUDE_CLI_PATH: 'C:\\Override\\claude.cmd',
      });
      assert.equal(mergedEnv['DEEPSEEK_API_KEY'], 'ds-from-dotenv');
      assert.equal(mergedEnv['CLAUDE_CLI_PATH'], 'C:\\Override\\claude.cmd');
      assert.equal(mergedEnv['OPENCODE_CLI_PATH'], 'C:\\Tools\\opencode.cmd');

      const loaded = loadConfig({
        projectRoot: tempDir,
        env: {},
        loadDotEnv: true,
      });
      assert.equal(loaded.config.models['tier-1'].provider, 'openai-compatible');
      assert.equal(loaded.config.models['tier-1'].model, 'deepseek-chat');
      assert.equal(loaded.config.models['tier-1'].apiKeyEnv, 'DEEPSEEK_API_KEY');
      assert.equal(loaded.config.models['tier-2'].model, 'deepseek-reasoner');
      assert.equal(loaded.config.models['tier-2'].apiKeyEnv, 'DEEPSEEK_API_KEY');
      assert.equal(loaded.config.cli.presets['claude']?.command, 'C:\\Tools\\claude.cmd');
      assert.equal(loaded.config.cli.presets['agy']?.command, 'C:\\Tools\\agy.exe');
      assert.equal(loaded.config.cli.presets['opencode']?.command, 'C:\\Tools\\opencode.cmd');
      assert.equal(loaded.config.budget.maxTotalUsd, 3.5);
      assert.equal(loaded.resolvedEnv['DEEPSEEK_API_KEY'], 'ds-from-dotenv');

      // Explicit TIER1_*/TIER2_* overrides always beat smart single-key defaults.
      const custom = applyEnvConfigOverrides(createDefaultConfig(), {
        DEEPSEEK_API_KEY: 'ds-key',
        TIER1_PROVIDER: 'openai-compatible',
        TIER1_MODEL: 'qwen-plus',
        TIER1_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        TIER1_API_KEY: 'sk-custom-t1',
        TIER2_PROVIDER: 'anthropic',
        TIER2_MODEL: 'claude-sonnet-4-20250514',
        TIER2_API_KEY: 'sk-ant-t2',
        AGENTBOSS_ENGINE: 'cli',
        AGENTBOSS_CLI_PRESET: 'claude',
      });
      assert.equal(custom.defaults.engine, 'cli');
      assert.equal(custom.defaults.cliPreset, 'claude');
      assert.equal(custom.models['tier-1'].model, 'qwen-plus');
      assert.equal(custom.models['tier-1'].apiKeyEnv, 'TIER1_API_KEY');
      assert.equal(custom.models['tier-2'].provider, 'anthropic');
      assert.equal(custom.models['tier-2'].apiKeyEnv, 'TIER2_API_KEY');
    });
  });
});
