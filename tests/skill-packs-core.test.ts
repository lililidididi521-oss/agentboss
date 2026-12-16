import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BlindQaVerifier,
  DeterministicOrchestrator,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MockWorkerAdapter,
  ScriptGateVerifier,
  SkillPackRegistry,
  SkillPackRegistryError,
  UnifiedLlmClient,
  createDefaultConfig,
  createSkillPackRegistry,
  discoverSkillPacks,
  loadSkillPackFromDir,
  mergeConfig,
  resolveBuiltinSkillPacksDir,
  type AgentBossConfig,
  type DagPlanInput,
  type LlmChatRequest,
  type LlmChatResponse,
  type MockWorkerOutcome,
  type OrchestratorEvent,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkillPackFiles(
  rootDir: string,
  folderName: string,
  packYaml: string | null,
  skillMd: string | null,
): string {
  const packDir = path.join(rootDir, folderName);
  mkdirSync(packDir, { recursive: true });
  if (packYaml !== null) {
    writeFileSync(path.join(packDir, 'pack.yaml'), packYaml, 'utf8');
  }
  if (skillMd !== null) {
    writeFileSync(path.join(packDir, 'SKILL.md'), skillMd, 'utf8');
  }
  return packDir;
}

function runGit(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (code=${String(result.status)}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

function createTempGitRepo(prefix: string): string {
  const repoDir = createTempDir(prefix);
  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.name', 'AgentBoss Test']);
  runGit(repoDir, ['config', 'user.email', 'test@agentboss.local']);
  runGit(repoDir, ['config', 'commit.gpgsign', 'false']);

  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  mkdirSync(path.join(repoDir, 'test'), { recursive: true });

  writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'temp-sw-repo', version: '1.0.0', type: 'module' }, null, 2),
    'utf8',
  );
  writeFileSync(
    path.join(repoDir, 'src', 'calculator.mjs'),
    'export function add(a, b) {\n  return a + b;\n}\n',
    'utf8',
  );
  writeFileSync(
    path.join(repoDir, 'test', 'calculator.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { add, safeDivide } from '../src/calculator.mjs';",
      '',
      "test('add sums two finite numbers', () => {",
      '  assert.equal(add(2, 3), 5);',
      '});',
      '',
      "test('safeDivide computes quotient and rejects division by zero', () => {",
      '  assert.equal(safeDivide(10, 2), 5);',
      '  assert.throws(() => safeDivide(10, 0), /zero/i);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'chore: initial fixture repo']);
  return repoDir;
}

function createTestConfig(overrides?: {
  readonly maxTotalUsd?: number;
  readonly maxRetries?: number;
  readonly blindQaEnabled?: boolean;
  readonly arbitratorEnabled?: boolean;
  readonly skillPackDirs?: readonly string[];
}): AgentBossConfig {
  const base = createDefaultConfig();
  return mergeConfig(base, {
    defaults: {
      engine: 'mock',
      maxConcurrency: 2,
      maxRetries: overrides?.maxRetries ?? 2,
      blindQaEnabled: overrides?.blindQaEnabled ?? true,
      arbitratorEnabled: overrides?.arbitratorEnabled ?? false,
    },
    budget: {
      maxTotalUsd: overrides?.maxTotalUsd ?? 2.0,
      defaultTaskBudget: {
        maxTokens: 16_000,
        maxUsd: 0.5,
        timeoutSec: 60,
        idleTimeoutSec: 30,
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
        provider: 'mock',
        model: 'mock-tier1-fast',
        inputPricePer1MTokens: 0.15,
        outputPricePer1MTokens: 0.6,
        minReserveUsd: 0.001,
      },
      'tier-2': {
        provider: 'mock',
        model: 'mock-tier2-pro',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        minReserveUsd: 0.005,
      },
    },
    ...(overrides?.skillPackDirs !== undefined
      ? { skillPackDirs: [...overrides.skillPackDirs] }
      : {}),
  });
}

function makeMockLlmResponse(
  content: string,
  model = 'mock-tier1-fast',
  costUsd = 0.001,
): LlmChatResponse {
  return {
    provider: 'mock',
    model,
    content,
    toolCalls: [],
    stopReason: 'stop',
    usage: {
      inputTokens: 120,
      outputTokens: 60,
      totalTokens: 180,
      costUsd,
      reported: true,
    },
    durationMs: 4,
  };
}

async function startLocalFixtureHttpServer(): Promise<{
  readonly server: Server;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (reqUrl === '/source-valid' || reqUrl === '/source-benchmark') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Verified primary source document.');
      return;
    }
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close((err) => {
        if (err !== undefined) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  };

  return { server, baseUrl, close };
}

describe('Milestone 16: Skill Pack Registry & Core Built-in Packs', () => {
  describe('Three-tier discovery, override precedence, and hot reload', () => {
    it('discovers built-in software-engineering and deep-research packs matching SPEC §10.2', () => {
      const builtinDir = resolveBuiltinSkillPacksDir();
      assert.equal(existsSync(builtinDir), true, `Expected built-in skill-packs dir at ${builtinDir}`);

      const registry = createSkillPackRegistry({
        projectRoot: createTempDir('agentboss-m16-empty-proj-'),
      });

      try {
        const ids = registry.listIds();
        assert.equal(ids.includes('software-engineering'), true);
        assert.equal(ids.includes('deep-research'), true);

        const sw = registry.require('software-engineering');
        assert.equal(sw.defaultTier, 'tier-1');
        assert.equal(sw.isolation, 'git-worktree');
        assert.equal(sw.blindQaEnabled, true);
        assert.ok(sw.scriptChecks.length >= 2, 'software-engineering must ship real Gate 1 scriptChecks');
        assert.deepEqual(
          [...sw.allowedTools],
          ['read_file', 'write_file', 'edit_file', 'list_dir', 'run_command'],
        );
        assert.ok(sw.blindQaChecklist.length >= 3);
        assert.ok(sw.instructions.length > 20);
        assert.ok(sw.instructions.length <= MAX_SKILL_INSTRUCTIONS_CHARS);
        assert.equal(registry.getEntry('software-engineering')?.sourceTier, 'builtin');

        const dr = registry.require('deep-research');
        assert.equal(dr.defaultTier, 'tier-1');
        assert.equal(dr.isolation, 'task-sandbox');
        assert.equal(dr.blindQaEnabled, true);
        assert.ok(dr.scriptChecks.length >= 2, 'deep-research must ship real Gate 1 scriptChecks');
        assert.deepEqual(
          [...dr.allowedTools],
          ['read_file', 'write_file', 'list_dir', 'web_search', 'web_fetch'],
        );
        assert.ok(dr.blindQaChecklist.length >= 3);
        assert.ok(dr.instructions.length > 20);
        assert.ok(dr.instructions.length <= MAX_SKILL_INSTRUCTIONS_CHARS);
        assert.equal(registry.getEntry('deep-research')?.sourceTier, 'builtin');

        const plannerHints = registry.toPlannerHints();
        assert.ok(plannerHints.some((hint) => hint.id === 'software-engineering'));
        assert.ok(plannerHints.some((hint) => hint.id === 'deep-research'));
      } finally {
        const scannedProject = registry
          .getDiscoveryReport()
          .scannedDirs.find((dir) => dir.tier === 'project');
        if (scannedProject !== undefined) {
          const tempProjectRoot = path.resolve(scannedProject.dirPath, '..', '..');
          rmSync(tempProjectRoot, { recursive: true, force: true });
        }
      }
    });

    it('enforces 3-tier override precedence: config (last wins) > project > builtin', () => {
      const workspaceDir = createTempDir('agentboss-m16-precedence-');
      try {
        const builtinDir = path.join(workspaceDir, 'builtin-packs');
        const projectRoot = path.join(workspaceDir, 'project');
        const projectPacksDir = path.join(projectRoot, '.agentboss', 'skill-packs');
        const configDirA = path.join(workspaceDir, 'config-packs-a');
        const configDirB = path.join(workspaceDir, 'config-packs-b');

        writeSkillPackFiles(
          builtinDir,
          'shared-pack',
          [
            'id: shared-pack',
            'name: Builtin Shared',
            'description: From builtin tier',
            'defaultTier: tier-1',
            'isolation: task-sandbox',
            'allowedTools: [read_file, write_file]',
          ].join('\n'),
          'Builtin instructions.',
        );
        writeSkillPackFiles(
          builtinDir,
          'builtin-only',
          [
            'id: builtin-only',
            'name: Builtin Only',
            'description: Stays at builtin tier',
            'defaultTier: tier-1',
            'isolation: task-sandbox',
            'allowedTools: [read_file]',
          ].join('\n'),
          'Builtin only instructions.',
        );

        // Project overrides shared-pack.
        writeSkillPackFiles(
          projectPacksDir,
          'shared-pack',
          [
            'id: shared-pack',
            'name: Project Shared',
            'description: Overridden by project tier',
            'defaultTier: tier-2',
            'isolation: write-scope-lock',
            'allowedTools: [read_file, write_file, edit_file]',
          ].join('\n'),
          'Project instructions.',
        );

        // Config dir A overrides shared-pack again and adds config-pack.
        writeSkillPackFiles(
          configDirA,
          'shared-pack',
          [
            'id: shared-pack',
            'name: Config A Shared',
            'description: Overridden by config dir A',
            'defaultTier: tier-1',
            'isolation: git-worktree',
            'allowedTools: [read_file, write_file, edit_file, run_command]',
          ].join('\n'),
          'Config A instructions.',
        );
        writeSkillPackFiles(
          configDirA,
          'custom-a',
          [
            'id: custom-a',
            'name: Custom A',
            'description: Added by config dir A',
            'defaultTier: tier-1',
            'isolation: task-sandbox',
            'allowedTools: [read_file, write_file]',
          ].join('\n'),
          'Custom A instructions.',
        );

        // Config dir B has highest priority and overrides shared-pack last.
        writeSkillPackFiles(
          configDirB,
          'shared-pack',
          [
            'id: shared-pack',
            'name: Config B Shared',
            'description: Final winner from config dir B',
            'defaultTier: tier-2',
            'isolation: git-worktree',
            'allowedTools: [read_file, write_file, edit_file, list_dir, run_command]',
            'maxRetries: 3',
          ].join('\n'),
          'Config B final instructions.',
        );

        const config = createTestConfig({
          skillPackDirs: [
            path.relative(projectRoot, configDirA),
            path.relative(projectRoot, configDirB),
          ],
        });

        const registry = new SkillPackRegistry({
          projectRoot,
          config,
          builtinDir,
        });

        const winner = registry.require('shared-pack');
        assert.equal(winner.name, 'Config B Shared');
        assert.equal(winner.defaultTier, 'tier-2');
        assert.equal(winner.maxRetries, 3);
        assert.equal(winner.instructions, 'Config B final instructions.');

        const entry = registry.getEntry('shared-pack');
        assert.ok(entry !== undefined);
        assert.equal(entry.sourceTier, 'config');
        assert.equal(entry.overriddenFrom.length, 3);
        assert.deepEqual(
          entry.overriddenFrom.map((rec) => rec.sourceTier),
          ['builtin', 'project', 'config'],
        );

        assert.equal(registry.require('builtin-only').name, 'Builtin Only');
        assert.equal(registry.require('custom-a').name, 'Custom A');

        const report = registry.getDiscoveryReport();
        assert.equal(report.loadedCount, 3);
        assert.equal(report.overriddenCount, 3);
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('supports hot discovery via reload() and dynamic lookup through asSkillPackSource()', () => {
      const workspaceDir = createTempDir('agentboss-m16-hotreload-');
      try {
        const projectRoot = path.join(workspaceDir, 'proj');
        const projectPacksDir = path.join(projectRoot, '.agentboss', 'skill-packs');
        mkdirSync(projectRoot, { recursive: true });

        const registry = new SkillPackRegistry({ projectRoot });
        const dynamicLookup = registry.asSkillPackSource();

        assert.equal(dynamicLookup('hot-added-pack'), undefined);
        assert.equal(dynamicLookup('software-engineering')?.sourceDir !== undefined, true);
        assert.equal(registry.getEntry('software-engineering')?.sourceTier, 'builtin');

        // Hot-add a brand new project pack + override built-in software-engineering.
        writeSkillPackFiles(
          projectPacksDir,
          'hot-added-pack',
          [
            'id: hot-added-pack',
            'name: Hot Added Pack',
            'description: Added dynamically at runtime',
            'defaultTier: tier-1',
            'isolation: task-sandbox',
            'allowedTools: [read_file, write_file]',
          ].join('\n'),
          'Follow hot-added instructions.',
        );
        const overrideDir = writeSkillPackFiles(
          projectPacksDir,
          'software-engineering',
          [
            'id: software-engineering',
            'name: Custom Project SW Pack',
            'description: Project customized software engineering pack',
            'defaultTier: tier-2',
            'isolation: git-worktree',
            'allowedTools: [read_file, write_file, edit_file, list_dir, run_command]',
          ].join('\n'),
          'Use strict project conventions.',
        );

        const reportAfterAdd = registry.reload();
        assert.ok(reportAfterAdd.overriddenCount >= 1);
        assert.equal(dynamicLookup('hot-added-pack')?.name, 'Hot Added Pack');
        assert.equal(dynamicLookup('software-engineering')?.name, 'Custom Project SW Pack');
        assert.equal(registry.getEntry('software-engineering')?.sourceTier, 'project');

        // Remove project override and reload -> falls back cleanly to built-in pack.
        rmSync(overrideDir, { recursive: true, force: true });
        registry.reload();
        assert.equal(registry.getEntry('software-engineering')?.sourceTier, 'builtin');
        assert.notEqual(dynamicLookup('software-engineering')?.name, 'Custom Project SW Pack');
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe('Strict schema validation, SKILL.md length cap, and security boundaries', () => {
    it('enforces SKILL.md hard cap at exactly 800 characters and rejects 801 characters', () => {
      const workspaceDir = createTempDir('agentboss-m16-length-');
      try {
        const packYaml = [
          'id: boundary-pack',
          'name: Boundary Pack',
          'description: Tests exact SKILL.md character limit',
          'defaultTier: tier-1',
          'isolation: task-sandbox',
          'allowedTools: [read_file, write_file]',
        ].join('\n');

        const exactDir = writeSkillPackFiles(
          workspaceDir,
          'exact-800',
          packYaml,
          'x'.repeat(MAX_SKILL_INSTRUCTIONS_CHARS),
        );
        const loaded = loadSkillPackFromDir(exactDir);
        assert.equal(loaded.spec.instructions.length, MAX_SKILL_INSTRUCTIONS_CHARS);

        const tooLongDir = writeSkillPackFiles(
          workspaceDir,
          'too-long-801',
          packYaml,
          'x'.repeat(MAX_SKILL_INSTRUCTIONS_CHARS + 1),
        );
        assert.throws(
          () => loadSkillPackFromDir(tooLongDir),
          (error: unknown) => {
            assert.ok(error instanceof SkillPackRegistryError);
            assert.equal(error.code, 'INSTRUCTIONS_TOO_LONG');
            return true;
          },
        );
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('rejects missing files, empty SKILL.md, invalid pack.yaml, duplicate IDs, and executable scripts', () => {
      const workspaceDir = createTempDir('agentboss-m16-security-');
      try {
        const validYaml = [
          'id: safe-pack',
          'name: Safe Pack',
          'description: Valid declarative pack',
          'defaultTier: tier-1',
          'isolation: task-sandbox',
          'allowedTools: [read_file]',
        ].join('\n');

        // 1. Missing pack.yaml
        const noYamlDir = writeSkillPackFiles(workspaceDir, 'no-yaml', null, 'Valid instructions.');
        assert.throws(
          () => loadSkillPackFromDir(noYamlDir),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'MISSING_PACK_YAML',
        );

        // 2. Missing SKILL.md
        const noMdDir = writeSkillPackFiles(workspaceDir, 'no-md', validYaml, null);
        assert.throws(
          () => loadSkillPackFromDir(noMdDir),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'MISSING_SKILL_MARKDOWN',
        );

        // 3. Empty SKILL.md
        const emptyMdDir = writeSkillPackFiles(workspaceDir, 'empty-md', validYaml, '   \n\t  ');
        assert.throws(
          () => loadSkillPackFromDir(emptyMdDir),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'EMPTY_SKILL_MARKDOWN',
        );

        // 4. Unknown field or disallowed inline instructions in pack.yaml
        const badSchemaDir = writeSkillPackFiles(
          workspaceDir,
          'bad-schema',
          `${validYaml}\nunknownField: forbidden\n`,
          'Valid instructions.',
        );
        assert.throws(
          () => loadSkillPackFromDir(badSchemaDir),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'INVALID_PACK_SCHEMA',
        );

        // 5. Executable script inside pack directory (SPEC §2 security invariant)
        const execDir = writeSkillPackFiles(
          workspaceDir,
          'with-exec',
          validYaml,
          'Valid instructions.',
        );
        writeFileSync(path.join(execDir, 'bypass.mjs'), 'console.log("pwn");\n', 'utf8');
        assert.throws(
          () => loadSkillPackFromDir(execDir),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'DISALLOWED_EXECUTABLE_FILE',
        );

        // 6. Duplicate pack ID within the same source directory
        const dupSourceDir = path.join(workspaceDir, 'dup-source');
        writeSkillPackFiles(dupSourceDir, 'copy-1', validYaml, 'Copy 1.');
        writeSkillPackFiles(dupSourceDir, 'copy-2', validYaml, 'Copy 2.');
        assert.throws(
          () =>
            discoverSkillPacks({
              builtinDir: null,
              projectDir: null,
              extraDirs: [dupSourceDir],
            }),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'DUPLICATE_PACK_ID_IN_SOURCE',
        );

        // 7. Unknown ID lookup throws SKILL_PACK_NOT_FOUND
        const emptyRegistry = new SkillPackRegistry({
          builtinDir: null,
          projectDir: null,
        });
        assert.throws(
          () => emptyRegistry.require('does-not-exist'),
          (err: unknown) =>
            err instanceof SkillPackRegistryError && err.code === 'SKILL_PACK_NOT_FOUND',
        );
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe('Built-in software-engineering pack E2E (Git Worktree + Gate 1 unit test + Gate 2 Blind QA)', () => {
    it('fails Gate 1 on failing unit test (skips QA), fails Gate 2 on TODO stub, escalates to tier-2, then merges cleanly with zero worktree leaks', async () => {
      const repoDir = createTempGitRepo('agentboss-m16-sw-e2e-');
      try {
        const config = createTestConfig({ maxRetries: 2, blindQaEnabled: true });
        const registry = new SkillPackRegistry({ projectRoot: repoDir, config });
        const swPack = registry.require('software-engineering');
        assert.equal(swPack.isolation, 'git-worktree');

        const observedWorkerTiers: string[] = [];
        const observedWorkdirs: string[] = [];
        const workerSecretExcuse =
          'WORKER_SECRET_EXCUSE_DO_NOT_LEAK: trust me the code is totally fine!';

        const mockWorker = new MockWorkerAdapter({
          handler: async (ctx) => {
            observedWorkerTiers.push(ctx.packet.tier);
            observedWorkdirs.push(ctx.workingDir);
            assert.equal(ctx.skillPack.id, 'software-engineering');
            assert.notEqual(
              path.resolve(ctx.workingDir),
              path.resolve(repoDir),
              'software-engineering pack must execute inside an isolated Git worktree',
            );

            if (ctx.packet.attempt === 1) {
              // Attempt 1 (tier-1): Broken safeDivide -> Gate 1 unit test MUST fail & skip Blind QA.
              return {
                status: 'SUBMITTED',
                files: {
                  'src/calculator.mjs': [
                    'export function add(a, b) {',
                    '  return a + b;',
                    '}',
                    'export function safeDivide(a, b) {',
                    '  return a / b;',
                    '}',
                    '',
                  ].join('\n'),
                },
                summary: workerSecretExcuse,
                logContent: workerSecretExcuse,
                metrics: { inputTokens: 150, outputTokens: 80, costUsd: 0.002 },
              };
            }

            if (ctx.packet.attempt === 2) {
              // Attempt 2 (tier-2 escalated): Passes unit tests, but leaves forbidden TODO stub -> Gate 2 MUST reject.
              assert.equal(ctx.packet.tier, 'tier-2');
              assert.ok(ctx.packet.lastRejection !== undefined);
              return {
                status: 'SUBMITTED',
                files: {
                  'src/calculator.mjs': [
                    'export function add(a, b) {',
                    '  return a + b;',
                    '}',
                    'export function safeDivide(a, b) {',
                    '  // Omitted finite number validation for brevity',
                    '  if (b === 0) {',
                    "    throw new RangeError('Division by zero is not allowed');",
                    '  }',
                    '  return a / b;',
                    '}',
                    '',
                  ].join('\n'),
                },
                summary: workerSecretExcuse,
                logContent: workerSecretExcuse,
                metrics: { inputTokens: 180, outputTokens: 90, costUsd: 0.004 },
              };
            }

            // Attempt 3 (tier-2): Clean implementation with finite checks and zero TODOs.
            assert.equal(ctx.packet.tier, 'tier-2');
            assert.ok(ctx.packet.lastRejection?.includes('finite'));
            return {
              status: 'SUBMITTED',
              files: {
                'src/calculator.mjs': [
                  'export function add(a, b) {',
                  '  if (!Number.isFinite(a) || !Number.isFinite(b)) {',
                  "    throw new TypeError('Operands must be finite numbers');",
                  '  }',
                  '  return a + b;',
                  '}',
                  'export function safeDivide(a, b) {',
                  '  if (!Number.isFinite(a) || !Number.isFinite(b)) {',
                  "    throw new TypeError('Operands must be finite numbers');",
                  '  }',
                  '  if (b === 0) {',
                  "    throw new RangeError('Division by zero is not allowed');",
                  '  }',
                  '  return a / b;',
                  '}',
                  '',
                ].join('\n'),
              },
              summary: 'Implemented add and safeDivide with strict finite/zero guards.',
              metrics: { inputTokens: 170, outputTokens: 100, costUsd: 0.004 },
            };
          },
        });

        const qaCapturedPrompts: string[] = [];
        const llmClient = new UnifiedLlmClient({
          mockResponder: (request: LlmChatRequest): LlmChatResponse => {
            const fullPrompt = request.messages.map((m) => m.content).join('\n');
            qaCapturedPrompts.push(fullPrompt);

            // Iron Curtain check: Blind QA must NEVER receive worker excuse/log.
            assert.equal(
              fullPrompt.includes(workerSecretExcuse),
              false,
              'Blind QA Iron Curtain violated: worker excuse/log leaked into prompt',
            );
            // Must include software-engineering checklist and git diff slice.
            assert.ok(fullPrompt.includes('TODO'));
            assert.ok(fullPrompt.includes('safeDivide'));

            if (fullPrompt.includes('Omitted finite number validation')) {
              return makeMockLlmResponse(
                JSON.stringify({
                  verdict: 'REJECT',
                  score: 48,
                  defects: ['src/calculator.mjs omits required finite number input validation'],
                  summary: 'Rejected due to missing finite number boundary guards.',
                }),
              );
            }

            return makeMockLlmResponse(
              JSON.stringify({
                verdict: 'PASS',
                score: 96,
                defects: [],
                summary: 'Diff is clean, zero TODOs, handles zero and non-finite boundaries.',
              }),
            );
          },
        });

        const events: OrchestratorEvent[] = [];
        const orchestrator = new DeterministicOrchestrator({
          projectRoot: repoDir,
          config,
          adapters: [mockWorker],
          skillPacks: registry.asSkillPackSource(),
          scriptGate: new ScriptGateVerifier(),
          blindQa: new BlindQaVerifier({ llmClient }),
          onEvent: (event) => {
            events.push(event);
          },
        });

        const plan: DagPlanInput = {
          goal: 'Add safeDivide with zero/finite validation to calculator module',
          tasks: [
            {
              id: 'impl-safe-divide',
              title: 'Implement safeDivide in src/calculator.mjs',
              goal: 'Add safeDivide(a, b) with zero-division and finite number guards',
              skillPack: 'software-engineering',
              engine: 'mock',
              expectedOutputs: [{ path: 'src/calculator.mjs', format: 'code' }],
              writeScope: ['src/calculator.mjs'],
              acceptanceCriteria: [
                'safeDivide throws on division by zero',
                'node --test passes with exit code 0',
                'Zero TODO or placeholder comments in diff',
              ],
              scriptChecks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: ['--test', 'test/calculator.test.mjs'],
                  timeoutSec: 30,
                },
              ],
            },
          ],
        };

        const result = await orchestrator.runPlan(plan);

        assert.equal(result.status, 'COMPLETED');
        assert.equal(result.budget.orchestratorLlmTokens, 0);
        assert.deepEqual(observedWorkerTiers, ['tier-1', 'tier-2', 'tier-2']);
        assert.equal(
          qaCapturedPrompts.length,
          2,
          'Blind QA must be skipped on attempt 1 (Gate 1 failed) and invoked on attempts 2 and 3',
        );

        // Verify merge occurred and main branch now passes unit tests.
        const mergeEvents = events.filter((e) => e.type === 'task_merged');
        assert.equal(mergeEvents.length, 1);
        assert.equal(mergeEvents[0]?.status, 'MERGED');

        const mergedContent = readFileSync(path.join(repoDir, 'src', 'calculator.mjs'), 'utf8');
        assert.equal(mergedContent.includes('safeDivide'), true);
        assert.equal(mergedContent.includes('TODO'), false);

        const verifyTest = spawnSync(process.execPath, ['--test', 'test/calculator.test.mjs'], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        assert.equal(verifyTest.status, 0, `Main branch unit test failed: ${verifyTest.stderr}`);

        // Verify zero worktree / temporary branch leaks.
        for (const workdir of observedWorkdirs) {
          assert.equal(existsSync(workdir), false, `Worktree dir leaked: ${workdir}`);
        }
        const branches = runGit(repoDir, ['branch', '--list', 'agentboss/*']);
        assert.equal(branches, '', `Temporary agentboss branches leaked: ${branches}`);
        const gitStatus = runGit(repoDir, ['status', '--porcelain', '--untracked-files=no']);
        assert.equal(gitStatus, '', `Main repo has dirty tracked state: ${gitStatus}`);
      } finally {
        rmSync(repoDir, { recursive: true, force: true });
      }
    });
  });

  describe('Built-in deep-research pack E2E (Task Sandbox + urls_alive + anti-hallucination Blind QA + budget breaker)', () => {
    it('rejects dead citation URLs at Gate 1 (0 QA tokens), rejects ungrounded claim at Gate 2, and completes multi-node research DAG', async () => {
      const workspaceDir = createTempDir('agentboss-m16-research-e2e-');
      const fixtureServer = await startLocalFixtureHttpServer();

      try {
        const config = createTestConfig({ maxRetries: 2, blindQaEnabled: true });
        const registry = new SkillPackRegistry({ projectRoot: workspaceDir, config });
        const researchPack = registry.require('deep-research');
        assert.equal(researchPack.isolation, 'task-sandbox');

        const validUrlA = `${fixtureServer.baseUrl}/source-valid`;
        const validUrlB = `${fixtureServer.baseUrl}/source-benchmark`;
        const deadUrl = `${fixtureServer.baseUrl}/source-dead`;

        const workerTiers: Record<string, string[]> = {};
        const hiddenResearchLog = 'WORKER_RAW_LOG_SHOULD_NEVER_APPEAR_IN_QA';

        const mockWorker = new MockWorkerAdapter({
          handler: async (ctx): Promise<MockWorkerOutcome> => {
            assert.equal(ctx.skillPack.id, 'deep-research');
            const list = workerTiers[ctx.packet.taskId] ?? [];
            list.push(ctx.packet.tier);
            workerTiers[ctx.packet.taskId] = list;

            if (ctx.packet.taskId === 'gather-sources') {
              if (ctx.packet.attempt === 1) {
                // Attempt 1: includes dead URL -> Gate 1 urls_alive MUST fail and short-circuit Blind QA.
                return {
                  status: 'SUBMITTED',
                  files: {
                    'artifacts/gather/notes.md': [
                      '# Edge Runtime Research Notes',
                      '',
                      `- Claim A: Verified benchmark baseline (${validUrlA}).`,
                      `- Claim B: Fabricated or broken source (${deadUrl}).`,
                      '',
                      'Methodology: Initial literature sweep with two candidate links for verification.',
                    ].join('\n'),
                  },
                  summary: hiddenResearchLog,
                  logContent: hiddenResearchLog,
                  metrics: { inputTokens: 140, outputTokens: 70, costUsd: 0.0015 },
                };
              }

              if (ctx.packet.attempt === 2) {
                // Attempt 2: live URLs only, passes Gate 1, but contains ungrounded claim -> Gate 2 MUST reject.
                assert.equal(ctx.packet.tier, 'tier-2');
                assert.ok(ctx.packet.lastRejection?.includes('unreachable'));
                return {
                  status: 'SUBMITTED',
                  files: {
                    'artifacts/gather/notes.md': [
                      '# Edge Runtime Research Notes',
                      '',
                      `- Verified baseline report: ${validUrlA}`,
                      `- Secondary benchmark data: ${validUrlB}`,
                      '- UNSUPPORTED_SPECULATION: Throughput increases by 999% in all environments without citation.',
                      '',
                      'Summary: Sources collected from verified local endpoints with preliminary metrics.',
                    ].join('\n'),
                  },
                  summary: hiddenResearchLog,
                  logContent: hiddenResearchLog,
                  metrics: { inputTokens: 160, outputTokens: 85, costUsd: 0.003 },
                };
              }

              // Attempt 3: clean, traceable claims + explicit limitations.
              assert.equal(ctx.packet.tier, 'tier-2');
              assert.ok(ctx.packet.lastRejection !== undefined);
              return {
                status: 'SUBMITTED',
                files: {
                  'artifacts/gather/notes.md': [
                    '# Edge Runtime Research Notes',
                    '',
                    '## Verified Findings',
                    `- Baseline architecture documented at primary source: ${validUrlA}`,
                    `- Comparative throughput benchmark recorded at: ${validUrlB}`,
                    '',
                    '## Limitations & Scope',
                    '- Results apply strictly to the tested 2026 workload profile; cross-region variance remains unmeasured.',
                  ].join('\n'),
                },
                summary: 'Produced verified research notes with live citations and limitations.',
                metrics: { inputTokens: 160, outputTokens: 90, costUsd: 0.003 },
              };
            }

            // Downstream synthesis task receives upstream artifact pointer automatically.
            assert.equal(ctx.packet.taskId, 'synthesize-brief');
            assert.ok(
              ctx.packet.inputs.some((input) => input.path === 'artifacts/gather/notes.md'),
              'Downstream deep-research task should receive upstream artifact pointer',
            );
            return {
              status: 'SUBMITTED',
              files: {
                'artifacts/brief/final-brief.md': [
                  '# Executive Research Brief',
                  '',
                  '## Key Conclusions',
                  `- Primary architecture evidence verified via ${validUrlA}.`,
                  `- Benchmark observations cross-checked via ${validUrlB}.`,
                  '',
                  '## Caveats',
                  '- Evidence is bounded to cited benchmark scope; no unsupported projections included.',
                ].join('\n'),
              },
              summary: 'Synthesized final research brief from verified notes.',
              metrics: { inputTokens: 130, outputTokens: 80, costUsd: 0.0015 },
            };
          },
        });

        let qaCallCount = 0;
        const llmClient = new UnifiedLlmClient({
          mockResponder: (request: LlmChatRequest): LlmChatResponse => {
            qaCallCount += 1;
            const promptText = request.messages.map((m) => m.content).join('\n');

            // Iron Curtain verification
            assert.equal(promptText.includes(hiddenResearchLog), false);
            // deep-research Blind QA checklist must be injected
            assert.ok(promptText.includes('fabricated citations') || promptText.includes('HTTP(S)'));

            if (promptText.includes('UNSUPPORTED_SPECULATION')) {
              return makeMockLlmResponse(
                JSON.stringify({
                  verdict: 'REJECT',
                  score: 35,
                  defects: ['Contains unsupported 999% throughput claim without verifiable citation'],
                  summary: 'Rejected due to ungrounded speculative claim.',
                }),
              );
            }

            return makeMockLlmResponse(
              JSON.stringify({
                verdict: 'PASS',
                score: 94,
                defects: [],
                summary: 'All claims are grounded in live citations with explicit caveats.',
              }),
            );
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: workspaceDir,
          config,
          adapters: [mockWorker],
          skillPacks: registry.asSkillPackSource(),
          scriptGate: new ScriptGateVerifier(),
          blindQa: new BlindQaVerifier({ llmClient }),
        });

        const plan: DagPlanInput = {
          goal: 'Research edge runtime benchmarks and produce an evidence-backed brief',
          tasks: [
            {
              id: 'gather-sources',
              title: 'Gather and verify primary sources',
              goal: 'Collect live primary references and document verified findings with caveats',
              skillPack: 'deep-research',
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/gather/notes.md', format: 'markdown' }],
              writeScope: ['artifacts/gather/**'],
              acceptanceCriteria: [
                'At least 2 live HTTP(S) source URLs',
                'Every claim traceable to cited sources',
              ],
              scriptChecks: [
                { type: 'min_bytes', path: 'artifacts/gather/notes.md', minBytes: 120 },
                {
                  type: 'urls_alive',
                  path: 'artifacts/gather/notes.md',
                  minUrls: 2,
                  timeoutSec: 5,
                },
              ],
            },
            {
              id: 'synthesize-brief',
              title: 'Synthesize executive research brief',
              goal: 'Produce final verified brief referencing upstream research notes',
              skillPack: 'deep-research',
              dependsOn: ['gather-sources'],
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/brief/final-brief.md', format: 'markdown' }],
              writeScope: ['artifacts/brief/**'],
              acceptanceCriteria: [
                'Executive brief preserves verified source URLs',
                'No fabricated citations or unsupported projections',
              ],
              scriptChecks: [
                { type: 'min_bytes', path: 'artifacts/brief/final-brief.md', minBytes: 120 },
                {
                  type: 'urls_alive',
                  path: 'artifacts/brief/final-brief.md',
                  minUrls: 2,
                  timeoutSec: 5,
                },
              ],
            },
          ],
        };

        const result = await orchestrator.runPlan(plan);

        assert.equal(result.status, 'COMPLETED');
        assert.equal(result.budget.orchestratorLlmTokens, 0);
        assert.deepEqual(workerTiers['gather-sources'], ['tier-1', 'tier-2', 'tier-2']);
        assert.deepEqual(workerTiers['synthesize-brief'], ['tier-1']);
        // 2 QA calls for gather-sources (attempts 2 & 3; attempt 1 skipped!) + 1 QA call for synthesize-brief
        assert.equal(qaCallCount, 3);
        assert.equal(
          existsSync(path.join(workspaceDir, 'artifacts', 'brief', 'final-brief.md')),
          true,
        );
      } finally {
        await fixtureServer.close();
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('trips budget circuit breaker cleanly when deep-research task overspends maxTotalUsd', async () => {
      const workspaceDir = createTempDir('agentboss-m16-budget-breaker-');
      try {
        const config = createTestConfig({
          maxTotalUsd: 0.01,
          maxRetries: 2,
          blindQaEnabled: false,
        });
        const registry = new SkillPackRegistry({ projectRoot: workspaceDir, config });

        const mockWorker = new MockWorkerAdapter({
          handler: async (): Promise<MockWorkerOutcome> => {
            return {
              status: 'SUBMITTED',
              files: {
                'artifacts/notes.md': '# Brief\nOverspending worker run.\n',
              },
              summary: 'Overspent budget.',
              metrics: { inputTokens: 500, outputTokens: 500, costUsd: 0.02 },
            };
          },
        });

        const orchestrator = new DeterministicOrchestrator({
          projectRoot: workspaceDir,
          config,
          adapters: [mockWorker],
          skillPacks: registry.toMap(),
        });

        const plan: DagPlanInput = {
          goal: 'Verify budget breaker trips on deep-research overspend',
          tasks: [
            {
              id: 't1',
              title: 'Overspending research step',
              goal: 'Trigger budget breaker',
              skillPack: 'deep-research',
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/notes.md', format: 'markdown' }],
              writeScope: ['artifacts/**'],
              acceptanceCriteria: ['Output exists'],
            },
            {
              id: 't2',
              title: 'Downstream step that must never run',
              goal: 'Should be circuit broken without dispatching',
              skillPack: 'deep-research',
              dependsOn: ['t1'],
              engine: 'mock',
              expectedOutputs: [{ path: 'artifacts/final.md', format: 'markdown' }],
              writeScope: ['artifacts/**'],
              acceptanceCriteria: ['Output exists'],
            },
          ],
        };

        const result = await orchestrator.runPlan(plan);
        assert.equal(result.status, 'CIRCUIT_BROKEN');
        assert.equal(result.tasks['t1']?.state, 'CIRCUIT_BROKEN');
        assert.equal(result.tasks['t2']?.state, 'CIRCUIT_BROKEN');
        assert.equal(mockWorker.getCalls().length, 1);
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });
});
