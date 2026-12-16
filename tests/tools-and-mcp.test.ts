import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http, { type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BUILTIN_TOOL_NAMES,
  MCP_PROTOCOL_VERSION,
  McpClientError,
  McpClientManager,
  McpConnectionPool,
  McpStdioClient,
  WorkerToolbox,
  buildMcpProcessEnv,
  computeBufferSha256,
  formatMcpToolName,
  getBuiltInToolDefinitions,
  isPrivateOrLoopbackHost,
  isProcessAlive,
  parseDuckDuckGoHtmlResults,
  stripHtmlToText,
  type BuiltInToolName,
  type McpServerConfigInput,
} from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `agentboss-m10-${prefix}-`));
}

interface MockHttpServerHandle {
  readonly baseUrl: string;
  readonly requests: Array<{ readonly method: string; readonly url: string }>;
  close(): Promise<void>;
}

async function startMockHttpServer(
  handler: (req: http.IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<MockHttpServerHandle> {
  const requests: Array<{ readonly method: string; readonly url: string }> = [];

  const server: Server = http.createServer((req, res) => {
    // Disable keep-alive so Undici releases sockets promptly and zero handles leak.
    res.setHeader('Connection', 'close');
    requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
    });
    Promise.resolve(handler(req, res)).catch((error: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined && err !== null) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}

async function waitForFileText(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`Timed out waiting for file at ${filePath}`);
}

let mockServerScriptCounter = 0;

/**
 * Writes a real standalone Node.js mock MCP server script implementing JSON-RPC 2.0 over stdio.
 * Supports NDJSON or Content-Length framing, pagination, tool calls, RPC errors, slow calls,
 * notifications, stderr chatter, and optional grandchild spawning for leak verification.
 */
function writeMockMcpServerScript(
  dir: string,
  options?: {
    readonly framing?: 'ndjson' | 'content-length';
    readonly paginate?: boolean;
    readonly ignoreStdinClose?: boolean;
    readonly grandchildPidFile?: string;
    readonly crashOnMethod?: string;
  },
): string {
  const framing = options?.framing ?? 'ndjson';
  const paginate = options?.paginate ?? false;
  const ignoreStdinClose = options?.ignoreStdinClose ?? false;
  const grandchildPidFile = options?.grandchildPidFile ?? '';
  const crashOnMethod = options?.crashOnMethod ?? '';

  mockServerScriptCounter += 1;
  const scriptPath = path.join(dir, `mock-mcp-server-${framing}-${mockServerScriptCounter}.mjs`);
  const script = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const FRAMING = ${JSON.stringify(framing)};
const PAGINATE = ${JSON.stringify(paginate)};
const IGNORE_STDIN_CLOSE = ${JSON.stringify(ignoreStdinClose)};
const GRANDCHILD_PID_FILE = ${JSON.stringify(grandchildPidFile)};
const CRASH_ON_METHOD = ${JSON.stringify(crashOnMethod)};

let initializedNotificationSeen = false;

if (GRANDCHILD_PID_FILE) {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (typeof sleeper.pid === 'number') {
    writeFileSync(GRANDCHILD_PID_FILE, String(sleeper.pid), 'utf8');
  }
}

function send(msg) {
  const json = JSON.stringify(msg);
  if (FRAMING === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(\`Content-Length: \${bytes}\\r\\n\\r\\n\${json}\`);
  } else {
    process.stdout.write(json + '\\n');
  }
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') {
    return;
  }
  const { id, method, params } = msg;

  if (CRASH_ON_METHOD && method === CRASH_ON_METHOD) {
    process.stderr.write('Simulated fatal server crash on ' + method + '\\n');
    process.exit(42);
  }

  if (method === 'notifications/initialized') {
    initializedNotificationSeen = true;
    process.stderr.write('Mock MCP server initialized\\n');
    return;
  }

  if (method === 'initialize') {
    // Emit a server notification prior to responding to verify client ignores/handles notifications.
    send({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: 'booting' },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: ${JSON.stringify(MCP_PROTOCOL_VERSION)},
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mock-mcp-server', version: '1.2.3' },
      },
    });
    return;
  }

  if (method === 'tools/list') {
    if (PAGINATE) {
      const cursor = params && typeof params.cursor === 'string' ? params.cursor : undefined;
      if (!cursor) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'echo',
                description: 'Echoes text back',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text'],
                },
              },
            ],
            nextCursor: 'page-2',
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'sum',
              description: 'Adds two numbers',
              inputSchema: {
                type: 'object',
                properties: { a: { type: 'number' }, b: { type: 'number' } },
                required: ['a', 'b'],
              },
            },
          ],
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'echo',
            description: 'Echoes text back with initialized flag',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
          },
          {
            name: 'sum',
            description: 'Adds two numbers',
            inputSchema: {
              type: 'object',
              properties: { a: { type: 'number' }, b: { type: 'number' } },
              required: ['a', 'b'],
            },
          },
          {
            name: 'slow',
            description: 'Sleeps before replying',
            inputSchema: {
              type: 'object',
              properties: { delayMs: { type: 'number' } },
              required: ['delayMs'],
            },
          },
          {
            name: 'fail_tool',
            description: 'Returns a tool-level error',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'rpc_error',
            description: 'Returns a JSON-RPC error object',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments ?? {};
    if (toolName === 'echo') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                echoed: String(args.text ?? ''),
                initializedNotificationSeen,
              }),
            },
          ],
          isError: false,
        },
      });
      return;
    }
    if (toolName === 'sum') {
      const total = Number(args.a ?? 0) + Number(args.b ?? 0);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: String(total) }],
          structuredContent: { total },
        },
      });
      return;
    }
    if (toolName === 'slow') {
      const delayMs = Number(args.delayMs ?? 2000);
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'finished' }] },
        });
      }, delayMs);
      return;
    }
    if (toolName === 'fail_tool') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: 'Tool business error: invalid state' }],
          isError: true,
        },
      });
      return;
    }
    if (toolName === 'rpc_error') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid tool invocation params', data: { field: 'x' } },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Unknown tool: ' + String(toolName) },
    });
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found: ' + String(method) },
    });
  }
}

if (FRAMING === 'content-length') {
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const sep = buffer.indexOf('\\r\\n\\r\\n');
      if (sep === -1) break;
      const header = buffer.subarray(0, sep).toString('utf8');
      const match = /content-length\\s*:\\s*(\\d+)/i.exec(header);
      if (!match) {
        buffer = buffer.subarray(sep + 4);
        continue;
      }
      const len = Number.parseInt(match[1], 10);
      const bodyStart = sep + 4;
      if (buffer.length < bodyStart + len) break;
      const body = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      buffer = buffer.subarray(bodyStart + len);
      handleMessage(JSON.parse(body));
    }
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    handleMessage(JSON.parse(trimmed));
  });
}

if (IGNORE_STDIN_CLOSE) {
  // Intentionally keep process alive even after stdin closes to test forced tree kill.
  setInterval(() => {}, 1000);
} else {
  process.stdin.on('end', () => {
    process.exit(0);
  });
}
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('Milestone 10: Built-in tool definitions & whitelist filtering', () => {
  it('exposes all 7 SPEC built-in tools and strictly filters by allowedTools whitelist', async () => {
    assert.deepEqual([...BUILTIN_TOOL_NAMES], [
      'read_file',
      'write_file',
      'edit_file',
      'list_dir',
      'run_command',
      'web_search',
      'web_fetch',
    ]);

    const allDefs = getBuiltInToolDefinitions();
    assert.equal(allDefs.length, 7);

    const tempDir = createTempDir('whitelist');
    try {
      const allowed: readonly BuiltInToolName[] = ['read_file', 'list_dir'];
      const toolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: allowed,
        writeScope: ['src/**'],
      });

      const exposedNames = toolbox.getToolDefinitions().map((tool) => tool.name);
      assert.deepEqual(exposedNames, ['read_file', 'list_dir']);
      assert.equal(toolbox.isToolAllowed('read_file'), true);
      assert.equal(toolbox.isToolAllowed('write_file'), false);
      assert.equal(toolbox.isToolAllowed('run_command'), false);

      // Attempting to execute a disallowed tool must be blocked cleanly without touching disk.
      const blockedWrite = await toolbox.execute('write_file', {
        path: 'src/hack.ts',
        content: 'blocked',
      });
      assert.equal(blockedWrite.ok, false);
      assert.equal(blockedWrite.isError, true);
      assert.equal(blockedWrite.errorCode, 'TOOL_NOT_ALLOWED');
      assert.equal(existsSync(path.join(tempDir, 'src', 'hack.ts')), false);

      const blockedCmd = await toolbox.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'console.log("should not run")'],
      });
      assert.equal(blockedCmd.ok, false);
      assert.equal(blockedCmd.errorCode, 'TOOL_NOT_ALLOWED');

      const unknownTool = await toolbox.execute('delete_everything', {});
      assert.equal(unknownTool.ok, false);
      assert.equal(unknownTool.errorCode, 'TOOL_NOT_ALLOWED');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 10: File tools (read_file, write_file, edit_file, list_dir) & writeScope guards', () => {
  it('supports write_file, read_file with line ranges, edit_file, and list_dir within allowed writeScope', async () => {
    const tempDir = createTempDir('file-ops');
    const modifiedEvents: string[] = [];
    try {
      const toolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['read_file', 'write_file', 'edit_file', 'list_dir'],
        writeScope: ['src/**'],
        onFileModified: (rel) => modifiedEvents.push(rel),
      });

      const initialContent = ['line1: alpha', 'line2: beta', 'line3: gamma', 'line4: delta'].join(
        '\n',
      );
      const writeRes = await toolbox.execute('write_file', {
        path: 'src/demo/hello.txt',
        content: initialContent,
      });
      assert.equal(writeRes.ok, true);
      assert.equal(writeRes.isError, false);
      assert.deepEqual(writeRes.modifiedFiles, ['src/demo/hello.txt']);

      const writeData = writeRes.data as { path: string; bytes: number; sha256: string };
      assert.equal(writeData.path, 'src/demo/hello.txt');
      assert.equal(writeData.bytes, Buffer.byteLength(initialContent, 'utf8'));
      assert.equal(writeData.sha256, computeBufferSha256(initialContent));

      // Read partial line range
      const readRes = await toolbox.execute('read_file', {
        path: 'src/demo/hello.txt',
        startLine: 2,
        endLine: 3,
      });
      assert.equal(readRes.ok, true);
      const readData = readRes.data as { content: string; totalLines: number; truncated: boolean };
      assert.equal(readData.content, 'line2: beta\nline3: gamma');
      assert.equal(readData.totalLines, 4);
      assert.equal(readData.truncated, false);

      // Edit unique target
      const editRes = await toolbox.execute('edit_file', {
        path: 'src/demo/hello.txt',
        target: 'line2: beta',
        replacement: 'line2: BETA_UPDATED',
      });
      assert.equal(editRes.ok, true);
      assert.equal(
        readFileSync(path.join(tempDir, 'src', 'demo', 'hello.txt'), 'utf8'),
        ['line1: alpha', 'line2: BETA_UPDATED', 'line3: gamma', 'line4: delta'].join('\n'),
      );

      // Edit missing target fails cleanly
      const missingEdit = await toolbox.execute('edit_file', {
        path: 'src/demo/hello.txt',
        target: 'does-not-exist',
        replacement: 'x',
      });
      assert.equal(missingEdit.ok, false);
      assert.equal(missingEdit.errorCode, 'EDIT_TARGET_NOT_FOUND');

      // Edit ambiguous target without replaceAll fails cleanly
      await toolbox.execute('write_file', {
        path: 'src/dup.txt',
        content: 'foo\nfoo\nbar',
      });
      const ambiguousEdit = await toolbox.execute('edit_file', {
        path: 'src/dup.txt',
        target: 'foo',
        replacement: 'baz',
      });
      assert.equal(ambiguousEdit.ok, false);
      assert.equal(ambiguousEdit.errorCode, 'EDIT_TARGET_AMBIGUOUS');

      // Edit ambiguous target with replaceAll succeeds
      const replaceAllEdit = await toolbox.execute('edit_file', {
        path: 'src/dup.txt',
        target: 'foo',
        replacement: 'baz',
        replaceAll: true,
      });
      assert.equal(replaceAllEdit.ok, true);
      assert.equal(readFileSync(path.join(tempDir, 'src', 'dup.txt'), 'utf8'), 'baz\nbaz\nbar');

      // list_dir recursive
      const listRes = await toolbox.execute('list_dir', {
        path: '.',
        recursive: true,
        maxDepth: 3,
      });
      assert.equal(listRes.ok, true);
      const listData = listRes.data as {
        entries: Array<{ path: string; kind: string }>;
      };
      const listedPaths = listData.entries.map((entry) => entry.path);
      assert.ok(listedPaths.includes('src'));
      assert.ok(listedPaths.includes('src/demo/hello.txt'));
      assert.ok(listedPaths.includes('src/dup.txt'));
      assert.deepEqual(toolbox.modifiedFiles, ['src/demo/hello.txt', 'src/dup.txt']);
      assert.ok(modifiedEvents.includes('src/demo/hello.txt'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('blocks write_file and edit_file outside writeScope, path traversal (..), absolute paths, and symlink escapes', async () => {
    const tempDir = createTempDir('scope-guard');
    const outsideDir = createTempDir('outside');
    try {
      mkdirSync(path.join(tempDir, 'src'), { recursive: true });
      mkdirSync(path.join(tempDir, 'secrets'), { recursive: true });
      writeFileSync(path.join(tempDir, 'secrets', 'token.txt'), 'TOP_SECRET', 'utf8');
      writeFileSync(path.join(outsideDir, 'external.txt'), 'OUTSIDE_DATA', 'utf8');

      const toolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['read_file', 'write_file', 'edit_file', 'list_dir'],
        writeScope: ['src/**'],
      });

      // 1. Write outside writeScope
      const outsideScopeWrite = await toolbox.execute('write_file', {
        path: 'secrets/token.txt',
        content: 'OVERWRITTEN',
      });
      assert.equal(outsideScopeWrite.ok, false);
      assert.equal(outsideScopeWrite.errorCode, 'WRITE_SCOPE_VIOLATION');
      assert.equal(readFileSync(path.join(tempDir, 'secrets', 'token.txt'), 'utf8'), 'TOP_SECRET');

      // 2. Edit outside writeScope
      const outsideScopeEdit = await toolbox.execute('edit_file', {
        path: 'secrets/token.txt',
        target: 'TOP_SECRET',
        replacement: 'PWNED',
      });
      assert.equal(outsideScopeEdit.ok, false);
      assert.equal(outsideScopeEdit.errorCode, 'WRITE_SCOPE_VIOLATION');

      // 3. Path traversal on write, read, list
      const traversalWrite = await toolbox.execute('write_file', {
        path: '../escape.txt',
        content: 'nope',
      });
      assert.equal(traversalWrite.ok, false);
      assert.equal(traversalWrite.errorCode, 'PATH_SECURITY_ERROR');

      const traversalRead = await toolbox.execute('read_file', {
        path: '../outside/external.txt',
      });
      assert.equal(traversalRead.ok, false);
      assert.equal(traversalRead.errorCode, 'PATH_SECURITY_ERROR');

      const traversalList = await toolbox.execute('list_dir', {
        path: '..',
      });
      assert.equal(traversalList.ok, false);
      assert.equal(traversalList.errorCode, 'PATH_SECURITY_ERROR');

      // 4. Absolute path rejected by default
      const absRead = await toolbox.execute('read_file', {
        path: path.join(outsideDir, 'external.txt'),
      });
      assert.equal(absRead.ok, false);
      assert.equal(absRead.errorCode, 'PATH_SECURITY_ERROR');

      // 5. Read-only mode (empty writeScope) blocks every write
      const readOnlyToolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['read_file', 'write_file'],
        writeScope: [],
      });
      const roWrite = await readOnlyToolbox.execute('write_file', {
        path: 'src/a.ts',
        content: 'blocked',
      });
      assert.equal(roWrite.ok, false);
      assert.equal(roWrite.errorCode, 'WRITE_SCOPE_VIOLATION');

      // 6. Symlink escape check (skip gracefully only if OS denies symlink creation without admin)
      const linkPath = path.join(tempDir, 'src', 'escape-link');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {
        // Unprivileged Windows environments without Developer Mode may disallow symlink creation.
      }
      if (symlinkCreated) {
        const symlinkWrite = await toolbox.execute('write_file', {
          path: 'src/escape-link/pwn.txt',
          content: 'escaped',
        });
        assert.equal(symlinkWrite.ok, false);
        assert.equal(symlinkWrite.errorCode, 'PATH_SECURITY_ERROR');
        assert.equal(existsSync(path.join(outsideDir, 'pwn.txt')), false);

        const symlinkRead = await toolbox.execute('read_file', {
          path: 'src/escape-link/external.txt',
        });
        assert.equal(symlinkRead.ok, false);
        assert.equal(symlinkRead.errorCode, 'PATH_SECURITY_ERROR');
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 10: run_command watchdog protection', () => {
  it('runs normal commands, injects non-interactive env, and kills hanging/prompting/long processes via watchdog', async () => {
    const tempDir = createTempDir('run-cmd');
    try {
      const toolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['run_command'],
        writeScope: ['**'],
        commandTimeoutMs: 1_200,
        commandIdleTimeoutMs: 400,
      });

      // 1. Normal execution & non-interactive env check
      const okRes = await toolbox.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ ci: process.env.CI, noColor: process.env.NO_COLOR }))'],
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.isError, false);
      const okData = okRes.data as { stdout: string; exitCode: number; terminationReason: string };
      assert.equal(okData.exitCode, 0);
      assert.equal(okData.terminationReason, 'EXITED');
      assert.deepEqual(JSON.parse(okData.stdout.trim()), { ci: '1', noColor: '1' });

      // 2. Interactive prompt hunting kills process immediately
      const promptRes = await toolbox.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("Overwrite file? [y/N] "); setInterval(() => {}, 1000);'],
      });
      assert.equal(promptRes.ok, false);
      assert.equal(promptRes.errorCode, 'WATCHDOG_TERMINATED');
      const promptData = promptRes.data as {
        interactivePromptDetected: boolean;
        terminationReason: string;
        killed: boolean;
      };
      assert.equal(promptData.interactivePromptDetected, true);
      assert.equal(promptData.terminationReason, 'INTERACTIVE_PROMPT');
      assert.equal(promptData.killed, true);

      // 3. Silent idle timeout kills stalled process
      const idleRes = await toolbox.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        idleTimeoutMs: 200,
      });
      assert.equal(idleRes.ok, false);
      assert.equal(idleRes.errorCode, 'WATCHDOG_TERMINATED');
      const idleData = idleRes.data as { idleTimedOut: boolean; terminationReason: string };
      assert.equal(idleData.idleTimedOut, true);
      assert.equal(idleData.terminationReason, 'IDLE_TIMEOUT');

      // 4. Hard timeout kills endlessly chattering process (capped by toolbox max timeout)
      const hardRes = await toolbox.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'setInterval(() => process.stdout.write("tick\\n"), 50);'],
        timeoutMs: 350,
        idleTimeoutMs: 300,
      });
      assert.equal(hardRes.ok, false);
      assert.equal(hardRes.errorCode, 'WATCHDOG_TERMINATED');
      const hardData = hardRes.data as { timedOut: boolean; terminationReason: string };
      assert.equal(hardData.timedOut, true);
      assert.equal(hardData.terminationReason, 'HARD_TIMEOUT');

      // 5. Rejects cwd traversal outside workingDir
      const badCwdRes = await toolbox.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'console.log("hi")'],
        cwd: '../..',
      });
      assert.equal(badCwdRes.ok, false);
      assert.equal(badCwdRes.errorCode, 'PATH_SECURITY_ERROR');

      // 6. Shell mode (no args) works cross-platform and AbortSignal cancels running command
      const shellRes = await toolbox.execute('run_command', {
        command: 'echo shell-ok',
      });
      assert.equal(shellRes.ok, true);
      assert.ok((shellRes.data as { stdout: string }).stdout.includes('shell-ok'));

      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 120);
      try {
        const abortRes = await toolbox.execute(
          'run_command',
          {
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000);'],
            timeoutMs: 1_000,
            idleTimeoutMs: 1_000,
          },
          { abortSignal: ac.signal },
        );
        assert.equal(abortRes.ok, false);
        assert.equal(abortRes.errorCode, 'WATCHDOG_TERMINATED');
        assert.equal((abortRes.data as { aborted: boolean }).aborted, true);
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 10: web_fetch & web_search tools', () => {
  it('fetches HTML/JSON from local HTTP server, strips tags cleanly, handles timeout, and enforces URL guards', async () => {
    const tempDir = createTempDir('web-tools');
    const server = await startMockHttpServer((req, res) => {
      if (req.url === '/article') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<html><head><title>AgentBoss</title><style>body{color:red}</style></head>' +
            '<body><h1>Hello&nbsp;World</h1><script>alert(1)</script><p>Deterministic &amp; Fast</p></body></html>',
        );
        return;
      }
      if (req.url === '/slow') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.statusCode = 200;
            res.end('too late');
          }
        }, 500);
        req.once('close', () => {
          clearTimeout(timer);
        });
        return;
      }
      if (req.url?.startsWith('/search-html')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`
          <div class="result">
            <a class="result__a" href="https://example.com/one">Result One</a>
            <a class="result__snippet">First snippet about AgentBoss.</a>
          </div>
          <div class="result">
            <a class="result__a" href="https://example.com/two">Result Two</a>
            <div class="result__snippet">Second snippet &amp; details.</div>
          </div>
        `);
        return;
      }
      if (req.url?.startsWith('/search-json')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            results: [
              { title: 'JSON Hit', url: 'https://example.org/hit', snippet: 'Structured hit' },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    try {
      const toolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['web_fetch', 'web_search'],
        webSearchEndpoint: `${server.baseUrl}/search-html`,
      });

      // HTML fetch + tag stripping
      const fetchRes = await toolbox.execute('web_fetch', {
        url: `${server.baseUrl}/article`,
      });
      assert.equal(fetchRes.ok, true);
      const fetchData = fetchRes.data as { status: number; content: string; contentType: string };
      assert.equal(fetchData.status, 200);
      assert.ok(fetchData.content.includes('Hello World'));
      assert.ok(fetchData.content.includes('Deterministic & Fast'));
      assert.equal(fetchData.content.includes('alert(1)'), false);
      assert.equal(fetchData.content.includes('color:red'), false);

      // Blocked non-http scheme
      const fileSchemeRes = await toolbox.execute('web_fetch', {
        url: 'file:///etc/passwd',
      });
      assert.equal(fileSchemeRes.ok, false);
      assert.equal(fileSchemeRes.errorCode, 'URL_NOT_ALLOWED');

      // Timeout handling
      const timeoutRes = await toolbox.execute('web_fetch', {
        url: `${server.baseUrl}/slow`,
        timeoutMs: 80,
      });
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.errorCode, 'TIMEOUT');

      // Private network SSRF guard when allowPrivateNetworks = false
      assert.equal(isPrivateOrLoopbackHost('127.0.0.1'), true);
      assert.equal(isPrivateOrLoopbackHost('localhost'), true);
      assert.equal(isPrivateOrLoopbackHost('169.254.169.254'), true);
      assert.equal(isPrivateOrLoopbackHost('example.com'), false);

      const strictToolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['web_fetch'],
        allowPrivateNetworks: false,
      });
      const blockedSsrf = await strictToolbox.execute('web_fetch', {
        url: `${server.baseUrl}/article`,
      });
      assert.equal(blockedSsrf.ok, false);
      assert.equal(blockedSsrf.errorCode, 'URL_NOT_ALLOWED');

      // web_search against HTML endpoint
      const htmlSearchRes = await toolbox.execute('web_search', {
        query: 'agentboss orchestrator',
        maxResults: 5,
      });
      assert.equal(htmlSearchRes.ok, true);
      const htmlSearchData = htmlSearchRes.data as {
        results: Array<{ title: string; url: string; snippet: string }>;
      };
      assert.equal(htmlSearchData.results.length, 2);
      assert.equal(htmlSearchData.results[0]?.title, 'Result One');
      assert.equal(htmlSearchData.results[0]?.url, 'https://example.com/one');
      assert.equal(htmlSearchData.results[1]?.snippet, 'Second snippet & details.');

      // web_search against JSON endpoint
      const jsonSearchToolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['web_search'],
        webSearchEndpoint: `${server.baseUrl}/search-json`,
      });
      const jsonSearchRes = await jsonSearchToolbox.execute('web_search', {
        query: 'structured query',
        maxResults: 3,
      });
      assert.equal(jsonSearchRes.ok, true);
      const jsonSearchData = jsonSearchRes.data as {
        results: Array<{ title: string; url: string; snippet: string }>;
      };
      assert.equal(jsonSearchData.results.length, 1);
      assert.equal(jsonSearchData.results[0]?.title, 'JSON Hit');

      // Custom webSearchHandler
      const customToolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['web_search'],
        webSearchHandler: async ({ query, maxResults }) => [
          {
            title: `Custom:${query}`,
            url: 'https://custom.example.com/doc',
            snippet: `Limit=${maxResults}`,
          },
        ],
      });
      const customRes = await customToolbox.execute('web_search', {
        query: 'mcp stdio',
        maxResults: 2,
      });
      assert.equal(customRes.ok, true);
      const customData = customRes.data as { results: Array<{ title: string; snippet: string }> };
      assert.equal(customData.results[0]?.title, 'Custom:mcp stdio');
      assert.equal(customData.results[0]?.snippet, 'Limit=2');

      // Pure helpers check
      assert.equal(stripHtmlToText('<p>Hi <b>there</b></p>'), 'Hi there');
      assert.equal(parseDuckDuckGoHtmlResults('<div>empty</div>', 5).length, 0);
    } finally {
      await server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 10: Lightweight JSON-RPC 2.0 MCP Stdio client & zero-leak lifecycle', () => {
  it('completes initialize, tools/list, and tools/call over NDJSON stdio and terminates cleanly with zero leaks', async () => {
    const tempDir = createTempDir('mcp-ndjson');
    const serverScript = writeMockMcpServerScript(tempDir, { framing: 'ndjson' });

    const client = new McpStdioClient({
      name: 'demo-server',
      command: process.execPath,
      args: [serverScript],
      cwd: tempDir,
      requestTimeoutMs: 5_000,
    });

    try {
      const initResult = await client.connect();
      assert.equal(client.connected, true);
      assert.equal(initResult.protocolVersion, MCP_PROTOCOL_VERSION);
      assert.equal(initResult.serverInfo?.name, 'mock-mcp-server');
      assert.equal(typeof client.pid, 'number');

      const tools = await client.listTools();
      assert.ok(tools.length >= 5);
      assert.ok(tools.some((tool) => tool.name === 'echo'));
      assert.ok(tools.some((tool) => tool.name === 'sum'));

      const echoRes = await client.callTool('echo', { text: 'hello-mcp' });
      assert.equal(echoRes.isError ?? false, false);
      const parsedEcho = JSON.parse(echoRes.content[0]?.text ?? '{}') as {
        echoed: string;
        initializedNotificationSeen: boolean;
      };
      assert.equal(parsedEcho.echoed, 'hello-mcp');
      assert.equal(parsedEcho.initializedNotificationSeen, true);

      const sumRes = await client.callTool('sum', { a: 19, b: 23 });
      assert.equal(sumRes.content[0]?.text, '42');

      // Tool-level error flag is preserved without throwing
      const failToolRes = await client.callTool('fail_tool', {});
      assert.equal(failToolRes.isError, true);
      assert.ok((failToolRes.content[0]?.text ?? '').includes('Tool business error'));

      // JSON-RPC protocol error throws typed McpClientError
      await assert.rejects(
        () => client.callTool('rpc_error', {}),
        (error: unknown) => {
          assert.ok(error instanceof McpClientError);
          assert.equal(error.code, 'RPC_ERROR');
          assert.equal(error.rpcCode, -32602);
          return true;
        },
      );

      // Per-call timeout rejects cleanly without killing healthy client prematurely or leaking timers
      await assert.rejects(
        () => client.callTool('slow', { delayMs: 2_000 }, { timeoutMs: 120 }),
        (error: unknown) => {
          assert.ok(error instanceof McpClientError);
          assert.equal(error.code, 'TIMEOUT');
          return true;
        },
      );
    } finally {
      const pidBeforeClose = client.pid;
      await client.close();
      // Idempotent second close must be a safe no-op
      await client.close();
      assert.equal(client.closed, true);
      assert.equal(client.connected, false);
      if (pidBeforeClose !== undefined) {
        assert.equal(isProcessAlive(pidBeforeClose), false);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports Content-Length framing and cursor-based tools/list pagination', async () => {
    const tempDir = createTempDir('mcp-cl');
    const serverScript = writeMockMcpServerScript(tempDir, {
      framing: 'content-length',
      paginate: true,
    });

    const client = new McpStdioClient({
      name: 'framed-server',
      command: process.execPath,
      args: [serverScript],
      framing: 'content-length',
      requestTimeoutMs: 5_000,
    });

    try {
      await client.connect();
      const tools = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ['echo', 'sum'],
      );
      const sumRes = await client.callTool('sum', { a: 7, b: 8 });
      assert.equal(sumRes.content[0]?.text, '15');
    } finally {
      await client.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('force-kills stubborn MCP server and its grandchild process tree on close with zero zombie processes', async () => {
    const tempDir = createTempDir('mcp-tree-kill');
    const grandchildPidFile = path.join(tempDir, 'grandchild.pid');
    const serverScript = writeMockMcpServerScript(tempDir, {
      ignoreStdinClose: true,
      grandchildPidFile,
    });

    const client = new McpStdioClient({
      name: 'stubborn-server',
      command: process.execPath,
      args: [serverScript],
      gracefulShutdownMs: 80,
      requestTimeoutMs: 5_000,
    });

    let serverPid: number | undefined;
    let grandchildPid: number | undefined;

    try {
      await client.connect();
      serverPid = client.pid;
      const rawPid = await waitForFileText(grandchildPidFile);
      grandchildPid = Number.parseInt(rawPid, 10);
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      assert.equal(isProcessAlive(grandchildPid), true);
    } finally {
      await client.close();
      if (serverPid !== undefined) {
        assert.equal(isProcessAlive(serverPid), false);
      }
      if (grandchildPid !== undefined) {
        assert.equal(isProcessAlive(grandchildPid), false);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects pending requests immediately when an MCP server crashes mid-call', async () => {
    const tempDir = createTempDir('mcp-crash');
    const serverScript = writeMockMcpServerScript(tempDir, {
      crashOnMethod: 'tools/call',
    });

    const client = new McpStdioClient({
      name: 'crashing-server',
      command: process.execPath,
      args: [serverScript],
      requestTimeoutMs: 5_000,
    });

    try {
      await client.connect();
      await assert.rejects(
        () => client.callTool('echo', { text: 'boom' }),
        (error: unknown) => {
          assert.ok(error instanceof McpClientError);
          assert.equal(error.code, 'PROCESS_EXITED');
          return true;
        },
      );
      assert.ok(client.stderrOutput.includes('Simulated fatal server crash'));
    } finally {
      await client.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('bridges McpClientManager tools into WorkerToolbox with namespaced IDs and shuts down cleanly', async () => {
    const tempDir = createTempDir('mcp-toolbox-bridge');
    const serverScript = writeMockMcpServerScript(tempDir, { framing: 'ndjson' });

    const serverConfig: McpServerConfigInput = {
      name: 'calc',
      command: process.execPath,
      args: [serverScript],
      requestTimeoutMs: 5_000,
    };

    const mcpManager = new McpClientManager([serverConfig]);
    const toolbox = new WorkerToolbox({
      workingDir: tempDir,
      allowedTools: ['read_file'],
      writeScope: ['src/**'],
      mcpManager,
    });

    try {
      const bindings = await mcpManager.connectAll();
      assert.ok(bindings.length >= 2);
      const sumQualified = formatMcpToolName('calc', 'sum');
      assert.equal(sumQualified, 'mcp__calc__sum');
      assert.equal(mcpManager.hasTool(sumQualified), true);

      const allExposedNames = toolbox.getToolDefinitions().map((tool) => tool.name);
      assert.ok(allExposedNames.includes('read_file'));
      assert.ok(allExposedNames.includes('mcp__calc__sum'));
      assert.equal(allExposedNames.includes('write_file'), false);

      const sumExec = await toolbox.execute(sumQualified, { a: 100, b: 23 });
      assert.equal(sumExec.ok, true);
      assert.equal(sumExec.isError, false);
      assert.equal(sumExec.output, '123');

      const failExec = await toolbox.execute(formatMcpToolName('calc', 'fail_tool'), {});
      assert.equal(failExec.ok, false);
      assert.equal(failExec.isError, true);
      assert.equal(failExec.errorCode, 'MCP_ERROR');

      // Invalid non-object MCP arguments return structured INVALID_TOOL_ARGS
      const badArgsExec = await toolbox.execute(sumQualified, 'not-an-object');
      assert.equal(badArgsExec.ok, false);
      assert.equal(badArgsExec.errorCode, 'INVALID_TOOL_ARGS');
    } finally {
      const pid = mcpManager.getClient('calc')?.pid;
      await toolbox.close();
      if (pid !== undefined) {
        assert.equal(isProcessAlive(pid), false);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rolls back already-connected MCP servers on partial connectAll failure and supports AbortSignal', async () => {
    const tempDir = createTempDir('mcp-rollback');
    const healthyScript = writeMockMcpServerScript(tempDir, { framing: 'ndjson' });
    const crashingInitScript = writeMockMcpServerScript(tempDir, {
      framing: 'ndjson',
      crashOnMethod: 'initialize',
    });

    const manager = new McpClientManager([
      {
        name: 'healthy',
        command: process.execPath,
        args: [healthyScript],
        requestTimeoutMs: 5_000,
      },
      {
        name: 'broken',
        command: process.execPath,
        args: [crashingInitScript],
        requestTimeoutMs: 5_000,
      },
    ]);

    try {
      await assert.rejects(
        () => manager.connectAll(),
        (error: unknown) => {
          assert.ok(error instanceof McpClientError);
          assert.equal(error.code, 'PROCESS_EXITED');
          return true;
        },
      );
      // Rollback must have closed healthy server and cleared registries.
      assert.deepEqual(manager.listConnectedServers(), []);
      assert.equal(manager.getToolDefinitions().length, 0);

      // Verify AbortSignal cancels an in-flight slow MCP call cleanly.
      const abortClient = new McpStdioClient({
        name: 'abort-test',
        command: process.execPath,
        args: [healthyScript],
        requestTimeoutMs: 5_000,
      });
      try {
        await abortClient.connect();
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 80);
        try {
          await assert.rejects(
            () => abortClient.callTool('slow', { delayMs: 2_000 }, { abortSignal: ac.signal }),
            (error: unknown) => {
              assert.ok(error instanceof McpClientError);
              assert.equal(error.code, 'ABORTED');
              return true;
            },
          );
        } finally {
          clearTimeout(timer);
        }
      } finally {
        await abortClient.close();
      }
    } finally {
      await manager.closeAll();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('Audit Hardening #4: enforces maxReadBufferBytes cap on MCP stdout and kills runaway server without OOM', async () => {
    const tempDir = createTempDir('mcp-buffer-cap');
    const runawayScript = path.join(tempDir, 'runaway-mcp.mjs');
    writeFileSync(
      runawayScript,
      [
        'process.stdin.resume();',
        '// Emit 12KB of newline-free garbage to trigger buffer cap.',
        'const chunk = "X".repeat(2048);',
        'setInterval(() => { process.stdout.write(chunk); }, 10);',
      ].join('\n'),
      'utf8',
    );

    const client = new McpStdioClient({
      name: 'runaway-mcp',
      command: process.execPath,
      args: [runawayScript],
      requestTimeoutMs: 4_000,
      maxReadBufferBytes: 4_096,
    });

    try {
      await assert.rejects(
        () => client.connect(),
        (error: unknown) => {
          assert.ok(error instanceof McpClientError);
          assert.equal(error.code, 'PROTOCOL_ERROR');
          assert.match(error.message, /exceeded 4096 bytes/iu);
          return true;
        },
      );
      assert.equal(client.closed, true);
    } finally {
      await client.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('Audit Hardening #3 & #5: streams large read_file ranges without full-file load and audits run_command out-of-scope writes', async () => {
    const tempDir = createTempDir('streaming-and-cmd-audit');
    try {
      // 1. Create a ~1.1MB file (> 512KB streaming threshold) and read a bounded middle range.
      const bigFile = path.join(tempDir, 'big-dataset.csv');
      const lines: string[] = ['id,name,payload'];
      const pad = 'A'.repeat(90);
      for (let i = 1; i <= 11_000; i += 1) {
        lines.push(`${i},row_${i},${pad}`);
      }
      writeFileSync(bigFile, lines.join('\n') + '\n', 'utf8');

      const toolbox = new WorkerToolbox({
        workingDir: tempDir,
        allowedTools: ['read_file', 'run_command'],
        writeScope: ['src/**'],
      });

      const readRes = await toolbox.execute('read_file', {
        path: 'big-dataset.csv',
        startLine: 100,
        endLine: 102,
      });
      assert.equal(readRes.ok, true);
      const readData = readRes.data as {
        content: string;
        startLine: number;
        endLine: number;
        partialScan?: boolean;
        totalBytes: number;
      };
      assert.equal(readData.startLine, 100);
      assert.equal(readData.endLine, 102);
      assert.equal(readData.partialScan, true);
      assert.ok(readData.totalBytes > 512 * 1024);
      assert.equal(
        readData.content,
        [`99,row_99,${pad}`, `100,row_100,${pad}`, `101,row_101,${pad}`].join('\n'),
      );

      // 2. run_command writing inside writeScope succeeds and records modifiedFiles.
      const inScopeCmd = await toolbox.execute('run_command', {
        command: process.execPath,
        args: [
          '-e',
          'const fs = require("node:fs"); fs.mkdirSync("src", { recursive: true }); fs.writeFileSync("src/generated.txt", "ok", "utf8");',
        ],
      });
      assert.equal(inScopeCmd.ok, true);
      assert.deepEqual(inScopeCmd.modifiedFiles, ['src/generated.txt']);

      // 3. run_command writing outside writeScope fails with WRITE_SCOPE_VIOLATION and removes rogue file.
      const rogueCmd = await toolbox.execute('run_command', {
        command: process.execPath,
        args: [
          '-e',
          'require("node:fs").writeFileSync("rogue-outside.txt", "escaped", "utf8");',
        ],
      });
      assert.equal(rogueCmd.ok, false);
      assert.equal(rogueCmd.errorCode, 'WRITE_SCOPE_VIOLATION');
      assert.match(rogueCmd.errorMessage ?? '', /rogue-outside\.txt/u);
      assert.equal(existsSync(path.join(tempDir, 'rogue-outside.txt')), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('Audit Hardening #5: resolves ${ENV} templates in MCP server env and reuses live MCP servers via Run-level McpConnectionPool with zero leaks', async () => {
    const tempDir = createTempDir('mcp-env-and-pool');
    const envVarKey = 'AGENTBOSS_TEST_MCP_SECRET_TOKEN';
    const prevEnvValue = process.env[envVarKey];
    process.env[envVarKey] = 'resolved-secret-42';

    const pool = new McpConnectionPool();
    try {
      // 1. Direct unit check of buildMcpProcessEnv template expansion.
      const resolvedEnv = buildMcpProcessEnv(
        {
          API_TOKEN: `\${${envVarKey}}`,
          WITH_DEFAULT: '${AGENTBOSS_NON_EXISTENT_VAR:-fallback-val}',
        },
        process.env,
      );
      assert.equal(resolvedEnv['API_TOKEN'], 'resolved-secret-42');
      assert.equal(resolvedEnv['WITH_DEFAULT'], 'fallback-val');

      // 2. Real MCP server that returns its own PID and resolved secret env var.
      const pidServerScript = path.join(tempDir, 'pid-env-mcp.mjs');
      writeFileSync(
        pidServerScript,
        `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: ${JSON.stringify(MCP_PROTOCOL_VERSION)},
        capabilities: { tools: {} },
        serverInfo: { name: 'pid-env-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'whoami', description: 'Returns pid and token', inputSchema: { type: 'object', properties: {} } }],
      },
    });
    return;
  }
  if (msg.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, token: process.env.MY_TOKEN }) }],
      },
    });
  }
});
process.stdin.on('end', () => process.exit(0));
`,
        'utf8',
      );

      const serverConfig: McpServerConfigInput = {
        name: 'pooled-svc',
        command: process.execPath,
        args: [pidServerScript],
        cwd: tempDir,
        env: {
          MY_TOKEN: `\${${envVarKey}}`,
        },
      };

      // Acquire concurrently across two simulated parallel tasks -> single spawn!
      const [mgr1, mgr2] = await Promise.all([
        pool.acquireManager([serverConfig]),
        pool.acquireManager([serverConfig]),
      ]);

      const res1 = await mgr1.callTool('mcp__pooled-svc__whoami', {});
      const res2 = await mgr2.callTool('mcp__pooled-svc__whoami', {});
      const payload1 = JSON.parse(res1.content[0]?.text ?? '{}') as { pid: number; token: string };
      const payload2 = JSON.parse(res2.content[0]?.text ?? '{}') as { pid: number; token: string };

      assert.equal(payload1.token, 'resolved-secret-42');
      assert.equal(payload2.token, 'resolved-secret-42');
      assert.equal(payload1.pid, payload2.pid, 'Expected both tasks to share the exact same pooled MCP process PID');

      // Closing task-scoped view must NOT kill the pooled server.
      await mgr1.closeAll();
      assert.equal(isProcessAlive(payload1.pid), true);

      // Third task acquires the same live server with a pool hit.
      const mgr3 = await pool.acquireManager([serverConfig]);
      const res3 = await mgr3.callTool('mcp__pooled-svc__whoami', {});
      const payload3 = JSON.parse(res3.content[0]?.text ?? '{}') as { pid: number; token: string };
      assert.equal(payload3.pid, payload1.pid);

      const stats = pool.getStats();
      assert.equal(stats.activeServers, 1);
      assert.equal(stats.misses, 1);
      assert.equal(stats.hits, 2);

      // Closing the Run-level pool terminates the MCP process cleanly.
      await pool.closeAll();
      assert.equal(pool.getStats().activeServers, 0);
      const exitDeadline = Date.now() + 3_000;
      while (Date.now() < exitDeadline && isProcessAlive(payload1.pid)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(isProcessAlive(payload1.pid), false);
    } finally {
      await pool.closeAll();
      if (prevEnvValue === undefined) {
        delete process.env[envVarKey];
      } else {
        process.env[envVarKey] = prevEnvValue;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
