import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(currentDir, '..');
const testDistDir = path.join(projectRoot, '.test-dist');
const compiledTestsDir = path.join(testDistDir, 'tests');
const tscBinPath = path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const singleTestRunnerPath = path.join(currentDir, 'run-single-test.mjs');

const timeoutMsRaw = Number.parseInt(process.env['AGENTBOSS_TEST_TIMEOUT_MS'] ?? '60000', 10);
const perFileTimeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : 60_000;

function collectTestFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const results = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      results.push(fullPath);
    }
  }
  results.sort();
  return results;
}

function killProcessTree(pid) {
  if (typeof pid !== 'number' || pid <= 0) {
    return;
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
    });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process may have already exited before kill was delivered.
  }
}

function runSingleTestFile(filePath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [singleTestRunnerPath, filePath], {
      cwd: projectRoot,
      stdio: ['ignore', 'inherit', 'inherit'],
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(
        `[TIMEOUT] Test file exceeded ${perFileTimeoutMs}ms (possible leaked handle/process): ${path.relative(projectRoot, filePath)}\n`,
      );
      killProcessTree(child.pid);
    }, perFileTimeoutMs);

    child.once('error', (error) => {
      clearTimeout(timer);
      process.stderr.write(`Failed to launch test runner for ${filePath}: ${error.message}\n`);
      resolve({ ok: false, timedOut: false });
    });

    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({
        ok: !timedOut && code === 0 && signal === null,
        timedOut,
      });
    });
  });
}

// 1. Clean stale test build output.
rmSync(testDistDir, { recursive: true, force: true });

// 2. Compile tests under strict tsconfig.test.json.
const compileResult = spawnSync(
  process.execPath,
  [tscBinPath, '-p', 'tsconfig.test.json'],
  {
    cwd: projectRoot,
    stdio: 'inherit',
  },
);

if (compileResult.status !== 0) {
  process.exit(compileResult.status ?? 1);
}

// 3. Discover compiled test files (optionally filtered by CLI args).
const filterPatterns = process.argv.slice(2);
let testFiles = collectTestFiles(compiledTestsDir);
if (filterPatterns.length > 0) {
  testFiles = testFiles.filter((filePath) =>
    filterPatterns.some((pattern) => filePath.includes(pattern)),
  );
}

if (testFiles.length === 0) {
  process.stderr.write('No compiled test files found under .test-dist/tests.\n');
  process.exit(1);
}

// 4. Execute each test file in isolation with strict handle/resource leak verification.
let passedFiles = 0;
let failedFiles = 0;

for (const testFile of testFiles) {
  const relPath = path.relative(projectRoot, testFile);
  process.stdout.write(`\n==> Running ${relPath}\n`);
  const result = await runSingleTestFile(testFile);
  if (result.ok) {
    passedFiles += 1;
  } else {
    failedFiles += 1;
  }
}

process.stdout.write(
  `\nTest suite summary: ${passedFiles}/${testFiles.length} file(s) passed, ${failedFiles} failed (zero-leak check enabled).\n`,
);

if (failedFiles > 0) {
  process.exitCode = 1;
}
