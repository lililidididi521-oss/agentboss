import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const AGENTBOSS_SPEC_VERSION = '1.0.0';
export const MINIMUM_NODE_MAJOR = 22;

export const RuntimeHealthSchema = z.object({
  specVersion: z.string().min(1),
  nodeVersion: z.string().min(1),
  nodeMajor: z.number().int().min(0),
  isSupportedNode: z.boolean(),
  platform: z.string().min(1),
  dependencies: z.object({
    yaml: z.boolean(),
    zod: z.boolean(),
  }),
});

export type RuntimeHealth = z.infer<typeof RuntimeHealthSchema>;

export const ResourceLeakReportSchema = z.object({
  hasLeaks: z.boolean(),
  leakedResources: z.array(z.string()),
  baselineCount: z.number().int().min(0),
  currentCount: z.number().int().min(0),
});

export type ResourceLeakReport = z.infer<typeof ResourceLeakReportSchema>;

export function captureResourceBaseline(): readonly string[] {
  return [...process.getActiveResourcesInfo()];
}

export function detectResourceLeaks(
  baseline: readonly string[],
  current: readonly string[] = process.getActiveResourcesInfo(),
): ResourceLeakReport {
  const baselineCounts = new Map<string, number>();
  for (const resource of baseline) {
    baselineCounts.set(resource, (baselineCounts.get(resource) ?? 0) + 1);
  }

  const leaked: string[] = [];
  for (const resource of current) {
    const remaining = baselineCounts.get(resource) ?? 0;
    if (remaining > 0) {
      baselineCounts.set(resource, remaining - 1);
    } else {
      leaked.push(resource);
    }
  }

  leaked.sort();

  return ResourceLeakReportSchema.parse({
    hasLeaks: leaked.length > 0,
    leakedResources: leaked,
    baselineCount: baseline.length,
    currentCount: current.length,
  });
}

export async function waitForResourceCleanup(
  baseline: readonly string[],
  maxWaitMs = 200,
  pollIntervalMs = 15,
): Promise<ResourceLeakReport> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  let report = detectResourceLeaks(baseline);

  while (report.hasLeaks && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
    report = detectResourceLeaks(baseline);
  }

  return report;
}

export function parseYamlWithSchema<T>(rawYaml: string, schema: z.ZodType<T>): T {
  const parsed: unknown = parseYaml(rawYaml);
  return schema.parse(parsed);
}

export function getRuntimeHealth(): RuntimeHealth {
  const rawMajor = process.versions.node.split('.')[0] ?? '0';
  const nodeMajor = Number.parseInt(rawMajor, 10);
  const safeMajor = Number.isNaN(nodeMajor) ? 0 : nodeMajor;

  const probeSchema = z.object({ ok: z.literal(true) });
  const yamlProbe = parseYamlWithSchema('ok: true\n', probeSchema);

  return RuntimeHealthSchema.parse({
    specVersion: AGENTBOSS_SPEC_VERSION,
    nodeVersion: process.versions.node,
    nodeMajor: safeMajor,
    isSupportedNode: safeMajor >= MINIMUM_NODE_MAJOR,
    platform: process.platform,
    dependencies: {
      yaml: yamlProbe.ok === true,
      zod: probeSchema.safeParse({ ok: true }).success,
    },
  });
}
