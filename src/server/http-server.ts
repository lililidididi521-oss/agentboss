import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_STATE_DIR,
  RunBlackboard,
  SafeRunIdSchema,
  type PersistedAttemptEntry,
  type RunStateSnapshot,
  type RunStatus,
} from '../blackboard/workspace.js';
import {
  AgentBossConfigSchema,
  loadConfig,
  type AgentBossConfig,
} from '../config/config.js';
import type {
  DeterministicOrchestrator,
  OrchestratorEvent,
} from '../engine/orchestrator.js';
import { getRuntimeHealth, type RuntimeHealth } from '../runtime/health.js';
import {
  SkillPackRegistry,
  createSkillPackRegistry,
  type SkillPackDiscoveryReport,
} from '../skill-packs/registry.js';

export const DEFAULT_SERVER_HOST = '127.0.0.1';
export const DEFAULT_SERVER_PORT = 4318;
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
export const DEFAULT_SSE_HISTORY_LIMIT = 200;

export const HttpServerOptionsSchema = z.strictObject({
  projectRoot: z.string().trim().min(1),
  host: z.string().trim().min(1).optional(),
  port: z.number().int().min(0).max(65_535).optional(),
  stateDir: z.string().trim().min(1).optional(),
  heartbeatIntervalMs: z.number().int().min(0).max(300_000).default(DEFAULT_SSE_HEARTBEAT_MS),
  maxEventHistory: z.number().int().min(1).max(2_000).default(DEFAULT_SSE_HISTORY_LIMIT),
  corsOrigin: z.string().trim().min(1).default('*'),
});

export type HttpServerConfig = z.infer<typeof HttpServerOptionsSchema>;
export type HttpServerConfigInput = z.input<typeof HttpServerOptionsSchema>;

export interface AgentBossHttpServerOptions extends HttpServerConfigInput {
  readonly config?: AgentBossConfig;
  readonly skillPackRegistry?: SkillPackRegistry;
}

export interface ServerAddressInfo {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface HealthResponsePayload {
  readonly ok: true;
  readonly service: 'agentboss';
  readonly uptimeMs: number;
  readonly activeSseClients: number;
  readonly runsCount: number;
  readonly skillPacksCount: number;
  readonly runtime: RuntimeHealth;
  readonly timestamp: string;
}

export interface RunSummaryItem {
  readonly runId: string;
  readonly goal: string;
  readonly status: RunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly taskCounts: {
    readonly total: number;
    readonly done: number;
    readonly running: number;
    readonly failed: number;
    readonly circuitBroken: number;
  };
  readonly budget?: {
    readonly maxTotalUsd: number;
    readonly spentUsd: number;
    readonly remainingUsd: number;
    readonly totalTokens: number;
    readonly orchestratorLlmTokens: number;
    readonly circuitBroken: boolean;
  };
}

export interface RunDetailPayload {
  readonly runId: string;
  readonly snapshot: RunStateSnapshot;
  readonly packets: readonly PersistedAttemptEntry[];
  readonly receipts: readonly PersistedAttemptEntry[];
}

interface BufferedSseEvent {
  readonly seq: number;
  readonly event: OrchestratorEvent;
}

interface SseClientSubscription {
  readonly id: number;
  readonly res: ServerResponse;
  readonly runIdFilter?: string;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  corsOrigin: string,
  method?: string,
): void {
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Last-Event-ID');
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function summarizeRunSnapshot(snapshot: RunStateSnapshot): RunSummaryItem {
  const tasks = Object.values(snapshot.tasks);
  let done = 0;
  let running = 0;
  let failed = 0;
  let circuitBroken = 0;

  for (const task of tasks) {
    if (task.state === 'DONE') {
      done += 1;
    } else if (task.state === 'FAILED') {
      failed += 1;
    } else if (task.state === 'CIRCUIT_BROKEN') {
      circuitBroken += 1;
    } else if (
      task.state === 'RUNNING' ||
      task.state === 'VERIFYING_SCRIPT' ||
      task.state === 'VERIFYING_BLIND_QA' ||
      task.state === 'MERGING' ||
      task.state === 'ARBITRATING'
    ) {
      running += 1;
    }
  }

  return {
    runId: snapshot.runId,
    goal: snapshot.goal,
    status: snapshot.status,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    taskCounts: {
      total: tasks.length,
      done,
      running,
      failed,
      circuitBroken,
    },
    ...(snapshot.budget !== undefined
      ? {
          budget: {
            maxTotalUsd: snapshot.budget.maxTotalUsd,
            spentUsd: snapshot.budget.spentUsd,
            remainingUsd: snapshot.budget.remainingUsd,
            totalTokens: snapshot.budget.totalTokens,
            orchestratorLlmTokens: snapshot.budget.orchestratorLlmTokens,
            circuitBroken: snapshot.budget.circuitBroken,
          },
        }
      : {}),
  };
}

function formatSseFrame(eventName: string, data: unknown, id?: number): string {
  const lines: string[] = [];
  if (id !== undefined) {
    lines.push(`id: ${String(id)}`);
  }
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

export class AgentBossHttpServer {
  public readonly projectRoot: string;
  public readonly host: string;
  public readonly configuredPort: number;
  public readonly stateDir: string;

  private readonly config: AgentBossConfig;
  private readonly skillPackRegistry: SkillPackRegistry;
  private readonly heartbeatIntervalMs: number;
  private readonly maxEventHistory: number;
  private readonly corsOrigin: string;

  private server: Server | null = null;
  private addressInfo: ServerAddressInfo | null = null;
  private startedAtMs = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private readonly sockets = new Set<Socket>();
  private readonly sseClients = new Map<number, SseClientSubscription>();
  private readonly detachOrchestrators = new Set<() => void>();
  private readonly eventHistory: BufferedSseEvent[] = [];
  private nextClientId = 1;
  private nextEventSeq = 1;

  public constructor(options: AgentBossHttpServerOptions) {
    const { config: rawConfig, skillPackRegistry, ...rawOptions } = options;
    const validated = HttpServerOptionsSchema.parse(rawOptions);
    this.projectRoot = path.resolve(validated.projectRoot);
    this.config =
      rawConfig !== undefined
        ? AgentBossConfigSchema.parse(rawConfig)
        : loadConfig({ projectRoot: this.projectRoot }).config;
    this.host = validated.host ?? this.config.runtime.serverHost ?? DEFAULT_SERVER_HOST;
    this.configuredPort = validated.port ?? this.config.runtime.serverPort ?? DEFAULT_SERVER_PORT;
    this.stateDir = validated.stateDir ?? this.config.runtime.stateDir ?? DEFAULT_STATE_DIR;
    this.heartbeatIntervalMs = validated.heartbeatIntervalMs;
    this.maxEventHistory = validated.maxEventHistory;
    this.corsOrigin = validated.corsOrigin;
    this.skillPackRegistry =
      skillPackRegistry ??
      createSkillPackRegistry({
        projectRoot: this.projectRoot,
        config: this.config,
        stateDir: this.stateDir,
      });
  }

  public isRunning(): boolean {
    return this.server !== null && this.addressInfo !== null;
  }

  public getAddress(): ServerAddressInfo | null {
    return this.addressInfo;
  }

  public getActiveSseClientCount(): number {
    return this.sseClients.size;
  }

  public attachOrchestrator(orchestrator: DeterministicOrchestrator): () => void {
    const unsubscribe = orchestrator.onEvent((event) => {
      this.publishEvent(event);
    });
    const detach = (): void => {
      unsubscribe();
      this.detachOrchestrators.delete(detach);
    };
    this.detachOrchestrators.add(detach);
    return detach;
  }

  public publishEvent(event: OrchestratorEvent): number {
    const seq = this.nextEventSeq;
    this.nextEventSeq += 1;

    this.eventHistory.push({ seq, event });
    while (this.eventHistory.length > this.maxEventHistory) {
      this.eventHistory.shift();
    }

    const frame = formatSseFrame(event.type, event, seq);
    for (const [clientId, client] of [...this.sseClients.entries()]) {
      if (client.runIdFilter !== undefined && event.runId !== client.runIdFilter) {
        continue;
      }
      if (client.res.writableEnded || client.res.destroyed) {
        this.sseClients.delete(clientId);
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        // Drop broken SSE stream if peer closed socket abruptly.
        this.sseClients.delete(clientId);
      }
    }

    return seq;
  }

  public async start(): Promise<ServerAddressInfo> {
    if (this.addressInfo !== null) {
      return this.addressInfo;
    }

    const httpServer = createServer((req, res) => {
      this.handleRequest(req, res);
    });

    httpServer.on('connection', (socket: Socket) => {
      this.sockets.add(socket);
      socket.once('close', () => {
        this.sockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        httpServer.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(this.configuredPort, this.host);
    });

    const bound = httpServer.address();
    if (bound === null || typeof bound === 'string') {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      throw new Error('Failed to resolve bound TCP address for AgentBoss HTTP server');
    }

    const addressObj: AddressInfo = bound;
    const hostDisplay =
      addressObj.address === '::' || addressObj.address === '0.0.0.0'
        ? '127.0.0.1'
        : addressObj.address.includes(':')
          ? `[${addressObj.address}]`
          : addressObj.address;

    this.server = httpServer;
    this.startedAtMs = Date.now();
    this.addressInfo = {
      host: addressObj.address,
      port: addressObj.port,
      url: `http://${hostDisplay}:${String(addressObj.port)}`,
    };

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        for (const [clientId, client] of [...this.sseClients.entries()]) {
          if (client.res.writableEnded || client.res.destroyed) {
            this.sseClients.delete(clientId);
            continue;
          }
          try {
            client.res.write(`: keep-alive ${new Date().toISOString()}\n\n`);
          } catch {
            // Drop SSE client whose underlying socket closed before heartbeat.
            this.sseClients.delete(clientId);
          }
        }
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    }

    return this.addressInfo;
  }

  public async stop(): Promise<void> {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const detach of [...this.detachOrchestrators]) {
      detach();
    }
    this.detachOrchestrators.clear();

    for (const [, client] of [...this.sseClients.entries()]) {
      if (!client.res.writableEnded && !client.res.destroyed) {
        try {
          client.res.end();
        } catch {
          // Ignore write errors while closing active SSE responses during shutdown.
        }
      }
    }
    this.sseClients.clear();

    const activeServer = this.server;
    this.server = null;
    this.addressInfo = null;

    if (activeServer === null) {
      return;
    }

    for (const socket of [...this.sockets]) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
    this.sockets.clear();

    await new Promise<void>((resolve) => {
      activeServer.close(() => {
        resolve();
      });
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Origin', this.corsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Last-Event-ID');
      res.end();
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(
        res,
        405,
        { error: 'Method Not Allowed', allowed: ['GET', 'HEAD', 'OPTIONS'] },
        this.corsOrigin,
        method,
      );
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', `http://${this.host}`);
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL' }, this.corsOrigin, method);
      return;
    }

    const pathname = parsedUrl.pathname.replace(/\/+$/u, '') || '/';

    try {
      if (pathname === '/health') {
        this.handleHealth(res, method);
        return;
      }

      if (pathname === '/skill-packs') {
        this.handleSkillPacks(res, method);
        return;
      }

      if (pathname === '/runs') {
        this.handleListRuns(res, method);
        return;
      }

      if (pathname.startsWith('/runs/')) {
        const rawSegment = pathname.slice('/runs/'.length);
        if (rawSegment.includes('/')) {
          sendJson(res, 404, { error: 'Not Found', path: pathname }, this.corsOrigin, method);
          return;
        }
        let decodedRunId: string;
        try {
          decodedRunId = decodeURIComponent(rawSegment);
        } catch {
          sendJson(res, 400, { error: 'Invalid URI encoding for runId' }, this.corsOrigin, method);
          return;
        }
        this.handleGetRun(decodedRunId, res, method);
        return;
      }

      if (pathname === '/events') {
        if (method === 'HEAD') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Access-Control-Allow-Origin', this.corsOrigin);
          res.end();
          return;
        }
        this.handleEventsStream(req, parsedUrl, res);
        return;
      }

      sendJson(
        res,
        404,
        {
          error: 'Not Found',
          path: pathname,
          endpoints: ['/health', '/skill-packs', '/runs', '/runs/:runId', '/events'],
        },
        this.corsOrigin,
        method,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: 'Internal Server Error', detail: message }, this.corsOrigin, method);
    }
  }

  private handleHealth(res: ServerResponse, method: string): void {
    const runsCount = RunBlackboard.listRuns(this.projectRoot, this.stateDir).length;
    const payload: HealthResponsePayload = {
      ok: true,
      service: 'agentboss',
      uptimeMs: this.startedAtMs > 0 ? Math.max(0, Date.now() - this.startedAtMs) : 0,
      activeSseClients: this.sseClients.size,
      runsCount,
      skillPacksCount: this.skillPackRegistry.listIds().length,
      runtime: getRuntimeHealth(),
      timestamp: new Date().toISOString(),
    };
    sendJson(res, 200, payload, this.corsOrigin, method);
  }

  private handleSkillPacks(res: ServerResponse, method: string): void {
    const report: SkillPackDiscoveryReport = this.skillPackRegistry.getDiscoveryReport();
    const packs = this.skillPackRegistry.listEntries().map((entry) => ({
      id: entry.spec.id,
      name: entry.spec.name,
      description: entry.spec.description,
      version: entry.spec.version,
      defaultTier: entry.spec.defaultTier,
      defaultEngine: entry.spec.defaultEngine,
      isolation: entry.spec.isolation,
      allowedTools: [...entry.spec.allowedTools],
      blindQaEnabled: entry.spec.blindQaEnabled,
      maxRetries: entry.spec.maxRetries,
      sourceTier: entry.sourceTier,
      overriddenFrom: entry.overriddenFrom,
    }));

    sendJson(
      res,
      200,
      {
        count: packs.length,
        scannedDirs: report.scannedDirs,
        packs,
      },
      this.corsOrigin,
      method,
    );
  }

  private handleListRuns(res: ServerResponse, method: string): void {
    const runIds = RunBlackboard.listRuns(this.projectRoot, this.stateDir);
    const summaries: RunSummaryItem[] = [];

    for (const runId of runIds) {
      try {
        const bb = RunBlackboard.open({
          projectRoot: this.projectRoot,
          runId,
          stateDir: this.stateDir,
        });
        const snapshot = bb.loadState();
        if (snapshot !== undefined) {
          summaries.push(summarizeRunSnapshot(snapshot));
        }
      } catch {
        // Skip unreadable or partially written run directories rather than crashing /runs listing.
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    sendJson(
      res,
      200,
      {
        count: summaries.length,
        runs: summaries,
      },
      this.corsOrigin,
      method,
    );
  }

  private handleGetRun(rawRunId: string, res: ServerResponse, method: string): void {
    const parsedRunId = SafeRunIdSchema.safeParse(rawRunId);
    if (!parsedRunId.success) {
      sendJson(
        res,
        400,
        { error: 'Invalid runId', detail: parsedRunId.error.issues[0]?.message ?? 'Invalid runId' },
        this.corsOrigin,
        method,
      );
      return;
    }

    const runId = parsedRunId.data;
    const bb = RunBlackboard.open({
      projectRoot: this.projectRoot,
      runId,
      stateDir: this.stateDir,
    });
    const snapshot = bb.loadState();
    if (snapshot === undefined) {
      sendJson(res, 404, { error: 'Run not found', runId }, this.corsOrigin, method);
      return;
    }

    const detail: RunDetailPayload = {
      runId,
      snapshot,
      packets: bb.listTaskPackets(),
      receipts: bb.listReceipts(),
    };
    sendJson(res, 200, detail, this.corsOrigin, method);
  }

  private handleEventsStream(
    req: IncomingMessage,
    parsedUrl: URL,
    res: ServerResponse,
  ): void {
    const rawRunIdFilter = parsedUrl.searchParams.get('runId');
    let runIdFilter: string | undefined;
    if (rawRunIdFilter !== null && rawRunIdFilter.trim().length > 0) {
      const checked = SafeRunIdSchema.safeParse(rawRunIdFilter.trim());
      if (!checked.success) {
        sendJson(
          res,
          400,
          {
            error: 'Invalid runId query parameter',
            detail: checked.error.issues[0]?.message ?? 'Invalid runId',
          },
          this.corsOrigin,
          'GET',
        );
        return;
      }
      runIdFilter = checked.data;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': this.corsOrigin,
    });
    res.flushHeaders?.();

    const clientId = this.nextClientId;
    this.nextClientId += 1;

    const subscription: SseClientSubscription = {
      id: clientId,
      res,
      ...(runIdFilter !== undefined ? { runIdFilter } : {}),
    };
    this.sseClients.set(clientId, subscription);

    const cleanup = (): void => {
      this.sseClients.delete(clientId);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);

    res.write(
      formatSseFrame('connected', {
        type: 'connected',
        clientId,
        ...(runIdFilter !== undefined ? { runId: runIdFilter } : {}),
        timestamp: new Date().toISOString(),
      }),
    );

    // Support event replay via `?replay=1` or standard `Last-Event-ID` header.
    const replayParam = parsedUrl.searchParams.get('replay');
    const lastEventIdHeader = req.headers['last-event-id'];
    const lastEventIdRaw =
      typeof lastEventIdHeader === 'string'
        ? Number.parseInt(lastEventIdHeader.trim(), 10)
        : Number.NaN;
    const shouldReplayAll = replayParam === '1' || replayParam === 'true';
    const hasLastEventId = Number.isInteger(lastEventIdRaw) && lastEventIdRaw >= 0;

    if (shouldReplayAll || hasLastEventId) {
      const minSeq = hasLastEventId ? lastEventIdRaw + 1 : 1;
      for (const item of this.eventHistory) {
        if (item.seq < minSeq) {
          continue;
        }
        if (runIdFilter !== undefined && item.event.runId !== runIdFilter) {
          continue;
        }
        res.write(formatSseFrame(item.event.type, item.event, item.seq));
      }
    }
  }
}

export function createHttpServer(options: AgentBossHttpServerOptions): AgentBossHttpServer {
  return new AgentBossHttpServer(options);
}
