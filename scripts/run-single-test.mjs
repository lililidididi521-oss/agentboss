import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import path from 'node:path';

const testFileArg = process.argv[2];

if (typeof testFileArg !== 'string' || testFileArg.length === 0) {
  process.stderr.write('Usage: node scripts/run-single-test.mjs <compiled-test-file>\n');
  process.exit(1);
}

const resolvedTestFile = path.resolve(testFileArg);
const graceMsRaw = Number.parseInt(process.env['AGENTBOSS_LEAK_GRACE_MS'] ?? '250', 10);
const leakGraceMs = Number.isFinite(graceMsRaw) && graceMsRaw > 0 ? graceMsRaw : 250;

function diffActiveResources(baseline, current) {
  const counts = new Map();
  for (const resource of baseline) {
    counts.set(resource, (counts.get(resource) ?? 0) + 1);
  }
  const leaked = [];
  for (const resource of current) {
    const remaining = counts.get(resource) ?? 0;
    if (remaining > 0) {
      counts.set(resource, remaining - 1);
    } else {
      leaked.push(resource);
    }
  }
  leaked.sort();
  return leaked;
}

const baselineResources = [...process.getActiveResourcesInfo()];
let hasFailure = false;
let seenAnyTest = false;
let pendingTests = 0;
let streamEnded = false;
let leakGraceTimer = null;

function clearLeakGraceTimer() {
  if (leakGraceTimer !== null) {
    clearTimeout(leakGraceTimer);
    leakGraceTimer = null;
  }
}

function schedulePostTestLeakCheck() {
  clearLeakGraceTimer();
  if (!seenAnyTest || pendingTests > 0 || streamEnded) {
    return;
  }

  // An unref'd timer does not keep the event loop alive on clean runs:
  // if zero handles were leaked, node:test emits 'end' immediately via beforeExit.
  // If handles WERE leaked, the leaked handles keep the event loop alive until
  // this timer fires, letting us catch and fail fast instead of hanging.
  leakGraceTimer = setTimeout(() => {
    leakGraceTimer = null;
    if (streamEnded || pendingTests > 0) {
      return;
    }
    const leaked = diffActiveResources(
      baselineResources,
      process.getActiveResourcesInfo(),
    );
    if (leaked.length > 0) {
      process.stderr.write(
        `\n[LEAK CHECK FAILED] Resource leak detected in ${path.basename(resolvedTestFile)}: ${JSON.stringify(leaked)}\n`,
      );
      process.exit(1);
    }
  }, leakGraceMs);
  leakGraceTimer.unref();
}

const testStream = run({
  files: [resolvedTestFile],
  isolation: 'none',
});

testStream.on('test:enqueue', () => {
  seenAnyTest = true;
  pendingTests += 1;
  clearLeakGraceTimer();
});

testStream.on('test:pass', () => {
  pendingTests = Math.max(0, pendingTests - 1);
  if (pendingTests === 0) {
    schedulePostTestLeakCheck();
  }
});

testStream.on('test:fail', () => {
  hasFailure = true;
  pendingTests = Math.max(0, pendingTests - 1);
  if (pendingTests === 0) {
    schedulePostTestLeakCheck();
  }
});

const reporterStream = testStream.compose(spec);
reporterStream.pipe(process.stdout);

await new Promise((resolve, reject) => {
  reporterStream.once('end', resolve);
  reporterStream.once('error', reject);
  testStream.once('error', reject);
});

streamEnded = true;
clearLeakGraceTimer();

// Allow stdout reporter flush and libuv handle-close phase to settle (up to 200ms).
await new Promise((resolve) => {
  process.stdout.write('', () => {
    setImmediate(resolve);
  });
});

let leakedResources = diffActiveResources(
  baselineResources,
  process.getActiveResourcesInfo(),
);

const settleDeadline = Date.now() + 200;
while (leakedResources.length > 0 && Date.now() < settleDeadline) {
  await new Promise((resolve) => {
    setTimeout(resolve, 15);
  });
  leakedResources = diffActiveResources(
    baselineResources,
    process.getActiveResourcesInfo(),
  );
}

if (leakedResources.length > 0) {
  process.stderr.write(
    `\n[LEAK CHECK FAILED] Resource leak detected in ${path.basename(resolvedTestFile)}: ${JSON.stringify(leakedResources)}\n`,
  );
  process.exit(1);
}

if (hasFailure) {
  process.exitCode = 1;
}
