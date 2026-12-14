import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AGENTBOSS_SPEC_VERSION,
  captureResourceBaseline,
  detectResourceLeaks,
  getRuntimeHealth,
  parseYamlWithSchema,
  waitForResourceCleanup,
} from '../src/index.js';

const execFileAsync = promisify(execFile);
const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(
  currentFileDir,
  path.basename(path.resolve(currentFileDir, '..')) === '.test-dist' ? '../..' : '..',
);

const TsconfigSchema = z.object({
  compilerOptions: z.object({
    strict: z.boolean(),
    noUncheckedIndexedAccess: z.boolean(),
    noUnusedLocals: z.boolean(),
    noUnusedParameters: z.boolean(),
    noImplicitReturns: z.boolean(),
    noFallthroughCasesInSwitch: z.boolean(),
  }),
});

const ExecErrorSchema = z.object({
  code: z.union([z.number(), z.string(), z.null()]).optional(),
  stderr: z.string().optional(),
});

describe('Milestone 1: Strict TypeScript baseline and runtime health', () => {
  it('enforces all mandatory strict compiler flags in tsconfig.json', async () => {
    const rawTsconfig = await readFile(path.join(projectRoot, 'tsconfig.json'), 'utf8');
    const parsed = TsconfigSchema.parse(JSON.parse(rawTsconfig));

    assert.equal(parsed.compilerOptions.strict, true);
    assert.equal(parsed.compilerOptions.noUncheckedIndexedAccess, true);
    assert.equal(parsed.compilerOptions.noUnusedLocals, true);
    assert.equal(parsed.compilerOptions.noUnusedParameters, true);
    assert.equal(parsed.compilerOptions.noImplicitReturns, true);
    assert.equal(parsed.compilerOptions.noFallthroughCasesInSwitch, true);
  });

  it('ignores runtime and test output directories in .gitignore', async () => {
    const gitignore = await readFile(path.join(projectRoot, '.gitignore'), 'utf8');
    const lines = gitignore
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

    assert.ok(lines.includes('.agentboss/'), '.gitignore must exclude .agentboss/');
    assert.ok(lines.includes('.test-dist/'), '.gitignore must exclude .test-dist/');
    assert.ok(lines.includes('dist/'), '.gitignore must exclude dist/');
  });

  it('reports valid runtime health with Node >= 22, yaml, and zod', () => {
    const health = getRuntimeHealth();

    assert.equal(health.specVersion, AGENTBOSS_SPEC_VERSION);
    assert.ok(health.nodeMajor >= 22, `Expected Node >= 22, got ${health.nodeVersion}`);
    assert.equal(health.isSupportedNode, true);
    assert.equal(health.dependencies.yaml, true);
    assert.equal(health.dependencies.zod, true);
  });

  it('parses YAML strictly through Zod and rejects invalid payloads', () => {
    const sampleSchema = z.object({
      name: z.string().min(1),
      maxRetries: z.number().int().min(0).max(5),
    });

    const valid = parseYamlWithSchema('name: agentboss\nmaxRetries: 2\n', sampleSchema);
    assert.deepEqual(valid, { name: 'agentboss', maxRetries: 2 });

    assert.throws(
      () => parseYamlWithSchema('name: ""\nmaxRetries: 99\n', sampleSchema),
      z.ZodError,
    );
  });
});

describe('Milestone 1: Resource and handle leak detector', () => {
  it('reports zero leaks when no new active resources remain', () => {
    const baseline = captureResourceBaseline();
    const report = detectResourceLeaks(baseline);

    assert.equal(report.hasLeaks, false);
    assert.deepEqual(report.leakedResources, []);
  });

  it('detects an unclosed interval timer and clears after cleanup', () => {
    const baseline = captureResourceBaseline();
    const timer = setInterval(() => {
      // Intentional active timer for leak detection verification.
    }, 60_000);

    try {
      const duringLeak = detectResourceLeaks(baseline);
      assert.equal(duringLeak.hasLeaks, true);
      assert.ok(
        duringLeak.leakedResources.includes('Timeout'),
        `Expected Timeout in leakedResources, got: ${JSON.stringify(duringLeak.leakedResources)}`,
      );
    } finally {
      clearInterval(timer);
    }

    const afterCleanup = detectResourceLeaks(baseline);
    assert.equal(afterCleanup.hasLeaks, false);
  });

  it('detects an unclosed TCP server handle and clears after close', async () => {
    const baseline = captureResourceBaseline();
    const server = net.createServer();

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });

    try {
      const duringLeak = detectResourceLeaks(baseline);
      assert.equal(duringLeak.hasLeaks, true);
      assert.ok(
        duringLeak.leakedResources.includes('TCPServerWrap'),
        `Expected TCPServerWrap in leakedResources, got: ${JSON.stringify(duringLeak.leakedResources)}`,
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    }

    const afterCleanup = await waitForResourceCleanup(baseline);
    assert.equal(afterCleanup.hasLeaks, false);
  });

  it('fails the isolated single-file test runner fast when a test leaks a timer handle', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agentboss-leak-test-'));
    const leakingFixturePath = path.join(tempDir, 'leaking.test.mjs');
    const runnerPath = path.join(projectRoot, 'scripts', 'run-single-test.mjs');

    await writeFile(
      leakingFixturePath,
      [
        "import { test } from 'node:test';",
        "test('intentional unclosed timer leak', () => {",
        '  setInterval(() => {}, 60_000);',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    try {
      const startedAt = Date.now();
      let exitCode = 0;
      let stderrOutput = '';
      try {
        await execFileAsync(process.execPath, [runnerPath, leakingFixturePath], {
          cwd: projectRoot,
          timeout: 10_000,
        });
      } catch (err: unknown) {
        const parsedErr = ExecErrorSchema.parse(err);
        exitCode = typeof parsedErr.code === 'number' ? parsedErr.code : 1;
        stderrOutput = parsedErr.stderr ?? '';
      }

      const elapsedMs = Date.now() - startedAt;
      assert.equal(exitCode, 1, 'Runner must exit with code 1 on leaked timer');
      assert.ok(elapsedMs < 5_000, `Expected fast leak detection (<5000ms), took ${elapsedMs}ms`);
      assert.match(stderrOutput, /Resource leak detected/i);
      assert.match(stderrOutput, /Timeout/);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
