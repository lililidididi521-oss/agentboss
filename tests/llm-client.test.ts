import assert from 'node:assert/strict';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { z } from 'zod';
import {
  BlindQaVerdictSchema,
  BudgetLedger,
  DEFAULT_ANTHROPIC_VERSION,
  LlmClientError,
  ModelProfileSchema,
  UnifiedLlmClient,
  extractJsonFromText,
  parseJsonFromLlmText,
  resolveAnthropicMessagesUrl,
  resolveOpenAiChatCompletionsUrl,
  type LlmChatResponse,
  type ModelProfile,
} from '../src/index.js';

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly jsonBody: unknown;
}

interface MockServerHandle {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

type MockRouteHandler = (
  req: RecordedRequest,
  res: ServerResponse,
  rawReq: IncomingMessage,
) => void | Promise<void>;

async function startMockHttpServer(handler: MockRouteHandler): Promise<MockServerHandle> {
  const requests: RecordedRequest[] = [];

  const server: Server = http.createServer((req, res) => {
    // Always disable HTTP keep-alive in tests so Undici does not hold idle sockets after close.
    res.setHeader('Connection', 'close');

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let jsonBody: unknown = undefined;
      if (rawBody.trim().length > 0) {
        try {
          jsonBody = JSON.parse(rawBody) as unknown;
        } catch {
          // Non-JSON payload is preserved in rawBody for inspection.
        }
      }

      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        rawBody,
        jsonBody,
      };
      requests.push(recorded);

      Promise.resolve(handler(recorded, res, req)).catch((error: unknown) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              error: { message: error instanceof Error ? error.message : String(error) },
            }),
          );
        }
      });
    });
  });

  server.keepAliveTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (address === null) {
    throw new Error('Failed to bind mock HTTP server');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error !== undefined) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Connection', 'close');
  res.end(JSON.stringify(body));
}

function buildOpenAiProfile(
  baseUrl: string,
  overrides: Partial<ModelProfile> = {},
): ModelProfile {
  return ModelProfileSchema.parse({
    provider: 'openai-compatible',
    model: 'gpt-4o-mini',
    baseUrl,
    apiKeyEnv: 'TEST_OPENAI_API_KEY',
    inputPricePer1MTokens: 0.15,
    outputPricePer1MTokens: 0.6,
    temperature: 0.2,
    maxOutputTokens: 1024,
    timeoutMs: 5_000,
    ...overrides,
  });
}

function buildAnthropicProfile(
  baseUrl: string,
  overrides: Partial<ModelProfile> = {},
): ModelProfile {
  return ModelProfileSchema.parse({
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    baseUrl,
    apiKeyEnv: 'TEST_ANTHROPIC_API_KEY',
    inputPricePer1MTokens: 3.0,
    outputPricePer1MTokens: 15.0,
    temperature: 0.1,
    maxOutputTokens: 2048,
    timeoutMs: 5_000,
    ...overrides,
  });
}

describe('Milestone 9: URL resolution & strict JSON extraction helpers', () => {
  it('resolves OpenAI-compatible and Anthropic endpoint URLs across common baseUrl formats', () => {
    assert.equal(
      resolveOpenAiChatCompletionsUrl('https://api.openai.com/v1'),
      'https://api.openai.com/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('https://api.deepseek.com/v1/'),
      'https://api.deepseek.com/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:11434/v1/chat/completions'),
      'http://127.0.0.1:11434/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('https://openrouter.ai/api/v1///'),
      'https://openrouter.ai/api/v1/chat/completions',
    );

    assert.equal(
      resolveAnthropicMessagesUrl('https://api.anthropic.com'),
      'https://api.anthropic.com/v1/messages',
    );
    assert.equal(
      resolveAnthropicMessagesUrl('https://api.anthropic.com/v1/'),
      'https://api.anthropic.com/v1/messages',
    );
    assert.equal(
      resolveAnthropicMessagesUrl('https://api.anthropic.com/v1/messages'),
      'https://api.anthropic.com/v1/messages',
    );
    assert.equal(DEFAULT_ANTHROPIC_VERSION, '2023-06-01');
  });

  it('extracts JSON from raw text, markdown json fences, generic fences, and prose with escaped braces', () => {
    const raw = extractJsonFromText('  {"ok": true, "items": [1, 2]}  ');
    assert.deepEqual(raw.value, { ok: true, items: [1, 2] });

    const fenced = extractJsonFromText(
      [
        'Here is the audit result (ignore {not-json} in prose):',
        '',
        '```JSON',
        '{',
        '  "verdict": "PASS",',
        '  "score": 96,',
        '  "defects": [],',
        '  "summary": "Matches criteria with string \\"} still valid\\"."',
        '}',
        '```',
        'End of response.',
      ].join('\n'),
    );
    assert.deepEqual(fenced.value, {
      verdict: 'PASS',
      score: 96,
      defects: [],
      summary: 'Matches criteria with string "} still valid".',
    });

    const genericFence = extractJsonFromText('Result:\n```\n[{"id":"t1"},{"id":"t2"}]\n```');
    assert.deepEqual(genericFence.value, [{ id: 't1' }, { id: 't2' }]);

    const embeddedInProse = extractJsonFromText(
      'Analysis complete! Final payload: {"status":"ok","note":"contains {braces} and \\"quotes\\""} thanks.',
    );
    assert.deepEqual(embeddedInProse.value, {
      status: 'ok',
      note: 'contains {braces} and "quotes"',
    });
  });

  it('throws typed LlmClientError on missing JSON or Zod schema mismatch', () => {
    assert.throws(
      () => extractJsonFromText('No structured payload here at all.'),
      (error: unknown) => {
        assert.ok(error instanceof LlmClientError);
        assert.equal(error.code, 'JSON_EXTRACTION_FAILED');
        assert.equal(error.retryable, false);
        return true;
      },
    );

    const parsed = parseJsonFromLlmText(
      [
        'Note: ignore helper snippet {"unrelated": true}',
        '```json',
        '{"notMatching": 1}',
        '```',
        'Final verdict:',
        '```json',
        '{"verdict":"REJECT","score":42,"defects":["Missing tests"],"summary":"Tests absent"}',
        '```',
      ].join('\n'),
      BlindQaVerdictSchema,
    );
    assert.equal(parsed.data.verdict, 'REJECT');
    assert.equal(parsed.data.score, 42);

    assert.throws(
      () =>
        parseJsonFromLlmText(
          '```json\n{"verdict":"MAYBE","score":150,"defects":[],"summary":"Invalid"}\n```',
          BlindQaVerdictSchema,
        ),
      (error: unknown) => {
        assert.ok(error instanceof LlmClientError);
        assert.equal(error.code, 'SCHEMA_VALIDATION_FAILED');
        return true;
      },
    );
  });
});

describe('Milestone 9: OpenAI-compatible protocol over local mock HTTP server', () => {
  it('sends OpenAI-compatible chat request, parses response, and computes exact Token/USD cost', async () => {
    const server = await startMockHttpServer((_req, res) => {
      sendJson(res, 200, {
        id: 'chatcmpl-test-001',
        model: 'gpt-4o-mini-2024-07-18',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: 'Patch applied cleanly.',
            },
          },
        ],
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 500,
          total_tokens: 1_500,
        },
      });
    });

    try {
      const client = new UnifiedLlmClient({
        env: { TEST_OPENAI_API_KEY: 'sk-test-openai-secret' },
        defaultHeaders: { 'X-Title': 'AgentBoss' },
      });
      const profile = buildOpenAiProfile(`${server.baseUrl}/v1`);

      const response = await client.chat({
        profile,
        messages: [
          { role: 'system', content: 'You are a concise worker.' },
          { role: 'user', content: 'Confirm readiness.' },
        ],
        headers: { 'HTTP-Referer': 'https://agentboss.local' },
      });

      assert.equal(server.requests.length, 1);
      const recorded = server.requests[0];
      assert.ok(recorded !== undefined);
      assert.equal(recorded.method, 'POST');
      assert.equal(recorded.url, '/v1/chat/completions');
      assert.equal(recorded.headers['authorization'], 'Bearer sk-test-openai-secret');
      assert.equal(recorded.headers['x-title'], 'AgentBoss');
      assert.equal(recorded.headers['http-referer'], 'https://agentboss.local');
      assert.deepEqual(recorded.jsonBody, {
        model: 'gpt-4o-mini',
        temperature: 0.2,
        max_tokens: 1024,
        messages: [
          { role: 'system', content: 'You are a concise worker.' },
          { role: 'user', content: 'Confirm readiness.' },
        ],
      });

      assert.equal(response.provider, 'openai-compatible');
      assert.equal(response.model, 'gpt-4o-mini-2024-07-18');
      assert.equal(response.content, 'Patch applied cleanly.');
      assert.deepEqual(response.toolCalls, []);
      assert.equal(response.stopReason, 'stop');
      assert.equal(response.rawId, 'chatcmpl-test-001');
      assert.equal(response.usage.inputTokens, 1_000);
      assert.equal(response.usage.outputTokens, 500);
      assert.equal(response.usage.totalTokens, 1_500);
      // 1000 * 0.15 / 1e6 + 500 * 0.60 / 1e6 = 0.00015 + 0.0003 = 0.00045
      assert.equal(response.usage.costUsd, 0.00045);
      assert.equal(response.usage.reported, true);
      assert.ok(response.durationMs >= 0);
    } finally {
      await server.close();
    }
  });

  it('supports keyless local Ollama endpoints while rejecting missing configured apiKeyEnv before network calls', async () => {
    const server = await startMockHttpServer((_req, res) => {
      sendJson(res, 200, {
        id: 'ollama-1',
        model: 'qwen2.5-coder:7b',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Local model ready.' }],
            },
          },
        ],
      });
    });

    try {
      const client = new UnifiedLlmClient({ env: {} });
      const ollamaProfile = ModelProfileSchema.parse({
        provider: 'openai-compatible',
        model: 'qwen2.5-coder:7b',
        baseUrl: `${server.baseUrl}/v1`,
        inputPricePer1MTokens: 0,
        outputPricePer1MTokens: 0,
        temperature: 0.1,
        maxOutputTokens: 512,
        timeoutMs: 5_000,
      });

      const localResponse = await client.chat({
        profile: ollamaProfile,
        messages: [{ role: 'user', content: 'Ping' }],
      });
      assert.equal(localResponse.content, 'Local model ready.');
      assert.equal(localResponse.usage.reported, false);
      assert.equal(localResponse.usage.costUsd, 0);
      assert.equal(server.requests[0]?.headers['authorization'], undefined);

      // Profile with explicit apiKeyEnv that is unset must fail immediately without touching the server.
      const missingKeyProfile = buildOpenAiProfile(`${server.baseUrl}/v1`, {
        apiKeyEnv: 'UNSET_OPENAI_SECRET',
      });
      await assert.rejects(
        () =>
          client.chat({
            profile: missingKeyProfile,
            messages: [{ role: 'user', content: 'Should fail locally' }],
          }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'MISSING_API_KEY');
          assert.equal(error.provider, 'openai-compatible');
          assert.equal(error.retryable, false);
          return true;
        },
      );
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  });

  it('maps OpenAI tool definitions, tool_calls responses, and follow-up tool result turns', async () => {
    let callCount = 0;
    const server = await startMockHttpServer((_req, res) => {
      callCount += 1;
      if (callCount === 1) {
        sendJson(res, 200, {
          id: 'chatcmpl-tool-1',
          model: 'gpt-4o-mini',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_read_1',
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: '{"path":"src/app.ts"}',
                    },
                  },
                  {
                    id: 'call_list_2',
                    type: 'function',
                    function: {
                      name: 'list_dir',
                      arguments: '',
                    },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 400,
            completion_tokens: 100,
            total_tokens: 500,
          },
        });
        return;
      }

      sendJson(res, 200, {
        id: 'chatcmpl-tool-2',
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: 'Read file successfully.',
            },
          },
        ],
        usage: {
          prompt_tokens: 600,
          completion_tokens: 50,
          total_tokens: 650,
        },
      });
    });

    try {
      const client = new UnifiedLlmClient({ env: { TEST_OPENAI_API_KEY: 'sk-tools' } });
      const profile = buildOpenAiProfile(`${server.baseUrl}/v1`);

      const tools = [
        {
          name: 'read_file',
          description: 'Read a workspace file.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
        {
          name: 'list_dir',
          description: 'List current directory.',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
      ];

      const turn1 = await client.chat({
        profile,
        messages: [{ role: 'user', content: 'Inspect src/app.ts' }],
        tools,
        toolChoice: 'required',
      });

      assert.equal(turn1.stopReason, 'tool_calls');
      assert.equal(turn1.content, '');
      assert.equal(turn1.toolCalls.length, 2);
      assert.deepEqual(turn1.toolCalls[0], {
        id: 'call_read_1',
        name: 'read_file',
        arguments: { path: 'src/app.ts' },
        rawArguments: '{"path":"src/app.ts"}',
      });
      assert.deepEqual(turn1.toolCalls[1], {
        id: 'call_list_2',
        name: 'list_dir',
        arguments: {},
        rawArguments: '',
      });

      const firstWire = server.requests[0]?.jsonBody as Record<string, unknown>;
      assert.equal(firstWire['tool_choice'], 'required');
      assert.deepEqual(firstWire['tools'], [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a workspace file.',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'list_dir',
            description: 'List current directory.',
            parameters: {
              type: 'object',
              properties: {},
            },
          },
        },
      ]);

      const turn2 = await client.chat({
        profile,
        messages: [
          { role: 'user', content: 'Inspect src/app.ts' },
          { role: 'assistant', content: '', toolCalls: [...turn1.toolCalls] },
          { role: 'tool', toolCallId: 'call_read_1', name: 'read_file', content: 'export const x = 1;' },
          { role: 'tool', toolCallId: 'call_list_2', name: 'list_dir', content: '["src/app.ts"]' },
        ],
        tools,
        toolChoice: { type: 'tool', name: 'read_file' },
      });

      assert.equal(turn2.stopReason, 'stop');
      assert.equal(turn2.content, 'Read file successfully.');

      const secondWire = server.requests[1]?.jsonBody as Record<string, unknown>;
      assert.deepEqual(secondWire['tool_choice'], {
        type: 'function',
        function: { name: 'read_file' },
      });
      assert.deepEqual(secondWire['messages'], [
        { role: 'user', content: 'Inspect src/app.ts' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_read_1',
              type: 'function',
              function: {
                name: 'read_file',
                arguments: '{"path":"src/app.ts"}',
              },
            },
            {
              id: 'call_list_2',
              type: 'function',
              function: {
                name: 'list_dir',
                arguments: '{}',
              },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_read_1',
          name: 'read_file',
          content: 'export const x = 1;',
        },
        {
          role: 'tool',
          tool_call_id: 'call_list_2',
          name: 'list_dir',
          content: '["src/app.ts"]',
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('extracts and validates strict JSON from markdown code blocks via chatJson with jsonMode', async () => {
    const server = await startMockHttpServer((_req, res) => {
      sendJson(res, 200, {
        id: 'chatcmpl-json-1',
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content:
                'Audit verdict below:\n```json\n{"verdict":"PASS","score":94,"defects":[],"summary":"All checks satisfied."}\n```',
            },
          },
        ],
        usage: {
          prompt_tokens: 800,
          completion_tokens: 120,
          total_tokens: 920,
        },
      });
    });

    try {
      const client = new UnifiedLlmClient({ env: { TEST_OPENAI_API_KEY: 'sk-json' } });
      const profile = buildOpenAiProfile(`${server.baseUrl}/v1`);

      const verdictRes = await client.chatJson({
        profile,
        messages: [{ role: 'user', content: 'Evaluate artifact.' }],
        jsonMode: true,
        schema: BlindQaVerdictSchema,
      });

      const wireBody = server.requests[0]?.jsonBody as Record<string, unknown>;
      assert.deepEqual(wireBody['response_format'], { type: 'json_object' });
      assert.equal(verdictRes.data.verdict, 'PASS');
      assert.equal(verdictRes.data.score, 94);
      assert.deepEqual(verdictRes.data.defects, []);
      assert.ok(verdictRes.rawJson.includes('"verdict":"PASS"'));
    } finally {
      await server.close();
    }
  });
});

describe('Milestone 9: Anthropic protocol over local mock HTTP server', () => {
  it('sends Anthropic /v1/messages request with system prompt, tool definitions, and tool_use/tool_result mapping', async () => {
    let callCount = 0;
    const server = await startMockHttpServer((_req, res) => {
      callCount += 1;
      if (callCount === 1) {
        sendJson(res, 200, {
          id: 'msg_01_anthropic',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: 'Checking target file.' },
            {
              type: 'tool_use',
              id: 'toolu_01',
              name: 'read_file',
              input: { path: 'README.md' },
            },
            {
              type: 'tool_use',
              id: 'toolu_02',
              name: 'list_dir',
              input: { path: 'src' },
            },
          ],
          usage: {
            input_tokens: 2_000,
            output_tokens: 400,
          },
        });
        return;
      }

      sendJson(res, 200, {
        id: 'msg_02_anthropic',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-20250514',
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: '```json\n{"verdict":"PASS","score":98,"defects":[],"summary":"Verified clean."}\n```',
          },
        ],
        usage: {
          input_tokens: 2_500,
          output_tokens: 100,
        },
      });
    });

    try {
      const client = new UnifiedLlmClient({
        env: { TEST_ANTHROPIC_API_KEY: 'sk-ant-test-secret' },
      });
      const profile = buildAnthropicProfile(server.baseUrl);

      const tools = [
        {
          name: 'read_file',
          description: 'Read file content.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
        {
          name: 'list_dir',
          description: 'List directory entries.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      ];

      const turn1 = await client.chat({
        profile,
        messages: [
          { role: 'system', content: 'Rule 1: Read-only audit.' },
          { role: 'system', content: 'Rule 2: Return JSON verdict.' },
          { role: 'user', content: 'Inspect README.md and src.' },
        ],
        tools,
        toolChoice: 'required',
      });

      assert.equal(server.requests.length, 1);
      const req1 = server.requests[0];
      assert.ok(req1 !== undefined);
      assert.equal(req1.url, '/v1/messages');
      assert.equal(req1.headers['x-api-key'], 'sk-ant-test-secret');
      assert.equal(req1.headers['anthropic-version'], DEFAULT_ANTHROPIC_VERSION);
      assert.deepEqual(req1.jsonBody, {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 2048,
        temperature: 0.1,
        system: 'Rule 1: Read-only audit.\n\nRule 2: Return JSON verdict.',
        messages: [{ role: 'user', content: 'Inspect README.md and src.' }],
        tools: [
          {
            name: 'read_file',
            description: 'Read file content.',
            input_schema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
          {
            name: 'list_dir',
            description: 'List directory entries.',
            input_schema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
        ],
        tool_choice: { type: 'any' },
      });

      assert.equal(turn1.provider, 'anthropic');
      assert.equal(turn1.content, 'Checking target file.');
      assert.equal(turn1.stopReason, 'tool_calls');
      assert.equal(turn1.toolCalls.length, 2);
      assert.deepEqual(turn1.toolCalls[0], {
        id: 'toolu_01',
        name: 'read_file',
        arguments: { path: 'README.md' },
      });
      // 2000 * 3.0 / 1e6 + 400 * 15.0 / 1e6 = 0.006 + 0.006 = 0.012
      assert.equal(turn1.usage.costUsd, 0.012);
      assert.equal(turn1.usage.totalTokens, 2_400);

      // Follow-up turn sends assistant tool_use blocks and batches consecutive tool results into one user message.
      const turn2 = await client.chatJson({
        profile,
        messages: [
          { role: 'system', content: 'Rule 1: Read-only audit.' },
          { role: 'user', content: 'Inspect README.md and src.' },
          { role: 'assistant', content: turn1.content, toolCalls: [...turn1.toolCalls] },
          { role: 'tool', toolCallId: 'toolu_01', content: '# AgentBoss' },
          { role: 'tool', toolCallId: 'toolu_02', content: 'Directory error', isError: true },
        ],
        tools,
        toolChoice: 'auto',
        schema: BlindQaVerdictSchema,
      });

      assert.equal(turn2.data.verdict, 'PASS');
      assert.equal(turn2.data.score, 98);
      assert.equal(turn2.stopReason, 'stop');
      // 2500 * 3.0 / 1e6 + 100 * 15.0 / 1e6 = 0.0075 + 0.0015 = 0.009
      assert.equal(turn2.usage.costUsd, 0.009);

      const req2Body = server.requests[1]?.jsonBody as Record<string, unknown>;
      assert.deepEqual(req2Body['tool_choice'], { type: 'auto' });
      assert.deepEqual(req2Body['messages'], [
        { role: 'user', content: 'Inspect README.md and src.' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking target file.' },
            {
              type: 'tool_use',
              id: 'toolu_01',
              name: 'read_file',
              input: { path: 'README.md' },
            },
            {
              type: 'tool_use',
              id: 'toolu_02',
              name: 'list_dir',
              input: { path: 'src' },
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01',
              content: '# AgentBoss',
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_02',
              content: 'Directory error',
              is_error: true,
            },
          ],
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('requires an API key for Anthropic profiles even when apiKeyEnv is omitted', async () => {
    const client = new UnifiedLlmClient({ env: {} });
    const keylessAnthropic = ModelProfileSchema.parse({
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      baseUrl: 'http://127.0.0.1:9999',
      inputPricePer1MTokens: 3.0,
      outputPricePer1MTokens: 15.0,
      temperature: 0.1,
      maxOutputTokens: 1024,
      timeoutMs: 2_000,
    });

    await assert.rejects(
      () =>
        client.chat({
          profile: keylessAnthropic,
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      (error: unknown) => {
        assert.ok(error instanceof LlmClientError);
        assert.equal(error.code, 'MISSING_API_KEY');
        assert.equal(error.provider, 'anthropic');
        return true;
      },
    );
  });

  it('maps Anthropic explicit tool choice, max_tokens stop reason, and 529 overloaded errors', async () => {
    let callIndex = 0;
    const server = await startMockHttpServer((_req, res) => {
      callIndex += 1;
      if (callIndex === 1) {
        sendJson(res, 200, {
          id: 'msg_length',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          stop_reason: 'max_tokens',
          content: [{ type: 'text', text: 'Truncated output...' }],
          usage: { input_tokens: 100, output_tokens: 200 },
        });
        return;
      }
      sendJson(res, 529, {
        error: { type: 'overloaded_error', message: 'Anthropic overloaded' },
      });
    });

    try {
      const client = new UnifiedLlmClient({
        env: { TEST_ANTHROPIC_API_KEY: 'sk-ant-choice' },
      });
      const profile = buildAnthropicProfile(`${server.baseUrl}/v1`);

      const res = await client.chat({
        profile,
        messages: [{ role: 'user', content: 'Call read_file' }],
        tools: [
          {
            name: 'read_file',
            description: 'Read a file.',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        toolChoice: { type: 'tool', name: 'read_file' },
        maxOutputTokens: 200,
      });

      assert.equal(res.stopReason, 'length');
      assert.equal(res.content, 'Truncated output...');
      const wire = server.requests[0]?.jsonBody as Record<string, unknown>;
      assert.deepEqual(wire['tool_choice'], { type: 'tool', name: 'read_file' });
      assert.equal(wire['max_tokens'], 200);

      await assert.rejects(
        () => client.chat({ profile, messages: [{ role: 'user', content: 'Retry' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'HTTP_ERROR');
          assert.equal(error.provider, 'anthropic');
          assert.equal(error.statusCode, 529);
          assert.equal(error.retryable, true);
          assert.match(error.message, /Anthropic overloaded/);
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });
});

describe('Milestone 9: HTTP errors, timeout abort, external AbortSignal, mock provider & ledger integration', () => {
  it('classifies HTTP 429/500 as retryable and HTTP 400 as non-retryable LlmClientError', async () => {
    let mode: '429' | '400' | '502-html' | 'malformed' = '429';
    const server = await startMockHttpServer((_req, res) => {
      if (mode === '429') {
        sendJson(res, 429, { error: { message: 'Rate limit exceeded' } });
        return;
      }
      if (mode === '400') {
        sendJson(res, 400, { error: { message: 'Invalid parameter temperature' } });
        return;
      }
      if (mode === '502-html') {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Connection', 'close');
        res.end('<html><body>502 Bad Gateway</body></html>');
        return;
      }
      sendJson(res, 200, {
        id: 'bad-tool-args',
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_bad',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: '{not-valid-json',
                  },
                },
              ],
            },
          },
        ],
      });
    });

    try {
      const client = new UnifiedLlmClient({ env: { TEST_OPENAI_API_KEY: 'sk-err' } });
      const profile = buildOpenAiProfile(`${server.baseUrl}/v1`);

      await assert.rejects(
        () => client.chat({ profile, messages: [{ role: 'user', content: 'Hi' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'HTTP_ERROR');
          assert.equal(error.statusCode, 429);
          assert.equal(error.retryable, true);
          assert.match(error.message, /Rate limit exceeded/);
          return true;
        },
      );

      mode = '400';
      await assert.rejects(
        () => client.chat({ profile, messages: [{ role: 'user', content: 'Hi' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'HTTP_ERROR');
          assert.equal(error.statusCode, 400);
          assert.equal(error.retryable, false);
          assert.match(error.message, /Invalid parameter/);
          return true;
        },
      );

      mode = '502-html';
      await assert.rejects(
        () => client.chat({ profile, messages: [{ role: 'user', content: 'Hi' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'HTTP_ERROR');
          assert.equal(error.statusCode, 502);
          assert.equal(error.retryable, true);
          assert.match(error.message, /502 Bad Gateway/);
          return true;
        },
      );

      mode = 'malformed';
      await assert.rejects(
        () => client.chat({ profile, messages: [{ role: 'user', content: 'Hi' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'INVALID_RESPONSE');
          assert.equal(error.retryable, false);
          return true;
        },
      );

      // Network failure against an unbound local port classifies as retryable NETWORK_ERROR.
      await server.close();
      await assert.rejects(
        () => client.chat({ profile, messages: [{ role: 'user', content: 'Hi' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'NETWORK_ERROR');
          assert.equal(error.retryable, true);
          return true;
        },
      );
    } finally {
      await server.close().catch(() => {
        // Server may already be closed by the network-error sub-assertion above.
      });
    }
  });

  it('aborts hung HTTP requests on timeoutMs and external AbortSignal without leaking timers or sockets', async () => {
    const serverTimers = new Set<NodeJS.Timeout>();
    const server = await startMockHttpServer((_req, res, rawReq) => {
      const timer = setTimeout(() => {
        serverTimers.delete(timer);
        if (!res.writableEnded) {
          sendJson(res, 200, {
            id: 'too-late',
            model: 'gpt-4o-mini',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: 'Too late' },
              },
            ],
          });
        }
      }, 2_000);
      serverTimers.add(timer);
      rawReq.once('close', () => {
        clearTimeout(timer);
        serverTimers.delete(timer);
      });
    });

    try {
      const client = new UnifiedLlmClient({ env: { TEST_OPENAI_API_KEY: 'sk-timeout' } });
      const profile = buildOpenAiProfile(`${server.baseUrl}/v1`, { timeoutMs: 1_500 });

      // 1. Per-request timeoutMs override aborts promptly.
      const startedAt = Date.now();
      await assert.rejects(
        () =>
          client.chat({
            profile,
            messages: [{ role: 'user', content: 'Hang please' }],
            timeoutMs: 120,
          }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'TIMEOUT');
          assert.equal(error.retryable, true);
          return true;
        },
      );
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 1_000, `Expected timeout abort < 1000ms, took ${elapsedMs}ms`);

      // 2. External AbortSignal aborts mid-flight.
      const controller = new AbortController();
      const abortTimer = setTimeout(() => {
        controller.abort(new Error('budget circuit broken'));
      }, 80);
      try {
        await assert.rejects(
          () =>
            client.chat({
              profile,
              messages: [{ role: 'user', content: 'Abort me' }],
              timeoutMs: 5_000,
              abortSignal: controller.signal,
            }),
          (error: unknown) => {
            assert.ok(error instanceof LlmClientError);
            assert.equal(error.code, 'ABORTED');
            assert.equal(error.retryable, false);
            return true;
          },
        );
      } finally {
        clearTimeout(abortTimer);
      }

      // 3. Already-aborted signal fails immediately before hitting network.
      const preAborted = new AbortController();
      preAborted.abort();
      const requestsBefore = server.requests.length;
      await assert.rejects(
        () =>
          client.chat({
            profile,
            messages: [{ role: 'user', content: 'Never send' }],
            abortSignal: preAborted.signal,
          }),
        (error: unknown) => {
          assert.ok(error instanceof LlmClientError);
          assert.equal(error.code, 'ABORTED');
          return true;
        },
      );
      assert.equal(server.requests.length, requestsBefore);
    } finally {
      for (const timer of serverTimers) {
        clearTimeout(timer);
      }
      serverTimers.clear();
      await server.close();
    }
  });

  it('supports deterministic mockResponder and integrates usage billing cleanly with BudgetLedger circuit breaker', async () => {
    const mockProfile = ModelProfileSchema.parse({
      provider: 'mock',
      model: 'mock-tier-2',
      baseUrl: 'http://127.0.0.1:1',
      inputPricePer1MTokens: 10.0,
      outputPricePer1MTokens: 20.0,
      temperature: 0,
      maxOutputTokens: 512,
      timeoutMs: 2_000,
    });

    // Without mockResponder, provider:'mock' must throw UNSUPPORTED_PROVIDER (zero fake defaults).
    const bareClient = new UnifiedLlmClient();
    await assert.rejects(
      () =>
        bareClient.chat({
          profile: mockProfile,
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      (error: unknown) => {
        assert.ok(error instanceof LlmClientError);
        assert.equal(error.code, 'UNSUPPORTED_PROVIDER');
        return true;
      },
    );

    const mockClient = new UnifiedLlmClient({
      mockResponder: (): LlmChatResponse => ({
        provider: 'mock',
        model: 'mock-tier-2',
        content: '```json\n{"action":"abort","reason":"budget limit"}\n```',
        toolCalls: [],
        stopReason: 'stop',
        usage: {
          inputTokens: 10_000,
          outputTokens: 5_000,
          totalTokens: 15_000,
          costUsd: 0.2,
          reported: true,
        },
        durationMs: 5,
      }),
    });

    const ActionSchema = z.strictObject({
      action: z.enum(['retry', 'abort']),
      reason: z.string().min(1),
    });

    const jsonRes = await mockClient.chatJson({
      profile: mockProfile,
      messages: [{ role: 'user', content: 'Arbitrate' }],
      schema: ActionSchema,
    });
    assert.deepEqual(jsonRes.data, { action: 'abort', reason: 'budget limit' });

    const ledger = new BudgetLedger({ runId: 'run-m9', maxTotalUsd: 0.15 });
    const record = ledger.recordUsage({
      category: 'arbitrator',
      modelUsed: jsonRes.model,
      tier: 'tier-2',
      inputTokens: jsonRes.usage.inputTokens,
      outputTokens: jsonRes.usage.outputTokens,
      costUsd: jsonRes.usage.costUsd,
      durationMs: jsonRes.durationMs,
    });
    assert.equal(record.runCircuitBroken, true);
    assert.equal(record.runCircuitBreakReason, 'RUN_BUDGET_EXCEEDED');
  });
});

describe('Audit Hardening #2: Anthropic Prompt Caching & cached token billing', () => {
  it('injects cache_control breakpoints on system, last tool, and penultimate message when promptCaching=true and prices cache read/write tokens accurately', async () => {
    const server = await startMockHttpServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'msg_cache_01',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'text', text: 'Cached response ok.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 1_000,
            cache_creation_input_tokens: 2_000,
            cache_read_input_tokens: 10_000,
            output_tokens: 200,
          },
        }),
      );
    });

    try {
      const profile: ModelProfile = {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        baseUrl: server.baseUrl,
        apiKey: 'sk-ant-cache-test',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        temperature: 0.1,
        maxOutputTokens: 1024,
        timeoutMs: 10_000,
      };
      const client = new UnifiedLlmClient();
      const response = await client.chat({
        profile,
        promptCaching: true,
        messages: [
          { role: 'system', content: 'System prompt cached.' },
          { role: 'user', content: 'Turn 1 user prompt.' },
          { role: 'assistant', content: 'Turn 1 assistant reply.' },
          { role: 'user', content: 'Turn 2 follow-up.' },
        ],
        tools: [
          {
            name: 'read_file',
            description: 'Read a file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      });

      const body = server.requests[0]?.jsonBody as Record<string, unknown>;
      assert.ok(Array.isArray(body['system']), 'Expected system array with cache_control block');
      const sysBlocks = body['system'] as Array<Record<string, unknown>>;
      assert.deepEqual(sysBlocks[sysBlocks.length - 1]?.['cache_control'], { type: 'ephemeral' });

      const toolsArr = body['tools'] as Array<Record<string, unknown>>;
      assert.deepEqual(toolsArr[toolsArr.length - 1]?.['cache_control'], { type: 'ephemeral' });

      const wireMsgs = body['messages'] as Array<{ role: string; content: unknown }>;
      const penultimate = wireMsgs[wireMsgs.length - 2];
      assert.ok(Array.isArray(penultimate?.content), 'Expected penultimate message content array with cache_control');
      const penBlocks = penultimate.content as Array<Record<string, unknown>>;
      assert.deepEqual(penBlocks[penBlocks.length - 1]?.['cache_control'], { type: 'ephemeral' });

      // Pricing: 1000 * $3/1M ($0.003) + 2000 * $3.75/1M ($0.0075) + 10000 * $0.30/1M ($0.003) + 200 * $15/1M ($0.003) = $0.0165
      assert.equal(response.usage.inputTokens, 13_000);
      assert.equal(response.usage.outputTokens, 200);
      assert.equal(response.usage.costUsd, 0.0165);
    } finally {
      await server.close();
    }
  });

  it('Audit Hardening #5: serializes multimodal image attachments cleanly for both OpenAI and Anthropic', async () => {
    const server = await startMockHttpServer((req, res) => {
      if (req.url === '/v1/messages') {
        sendJson(res, 200, {
          id: 'msg_img',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Chart verified.' }],
          usage: { input_tokens: 100, output_tokens: 10 },
        });
        return;
      }
      sendJson(res, 200, {
        id: 'chatcmpl_img',
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'Chart verified.' },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      });
    });

    try {
      const client = new UnifiedLlmClient();
      const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

      const openAiProfile: ModelProfile = {
        provider: 'openai-compatible',
        model: 'gpt-4o-mini',
        baseUrl: `${server.baseUrl}/v1`,
        apiKey: 'sk-test-openai',
        inputPricePer1MTokens: 0.15,
        outputPricePer1MTokens: 0.6,
        temperature: 0,
        maxOutputTokens: 256,
        timeoutMs: 10_000,
      };
      await client.chat({
        profile: openAiProfile,
        messages: [
          {
            role: 'user',
            content: 'Inspect this chart',
            images: [{ mimeType: 'image/png', base64Data: tinyPngBase64, label: 'chart.png' }],
          },
        ],
      });

      const openAiBody = server.requests[0]?.jsonBody as {
        messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
      };
      assert.equal(openAiBody.messages[0]?.content[0]?.['type'], 'text');
      assert.deepEqual(openAiBody.messages[0]?.content[1], {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${tinyPngBase64}` },
      });

      const anthropicProfile: ModelProfile = {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        baseUrl: server.baseUrl,
        apiKey: 'sk-test-anthropic',
        inputPricePer1MTokens: 3.0,
        outputPricePer1MTokens: 15.0,
        temperature: 0,
        maxOutputTokens: 256,
        timeoutMs: 10_000,
      };
      await client.chat({
        profile: anthropicProfile,
        messages: [
          {
            role: 'user',
            content: 'Inspect this chart',
            images: [{ mimeType: 'image/png', base64Data: tinyPngBase64, label: 'chart.png' }],
          },
        ],
      });

      const anthropicBody = server.requests[1]?.jsonBody as {
        messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
      };
      assert.equal(anthropicBody.messages[0]?.content[0]?.['type'], 'text');
      assert.deepEqual(anthropicBody.messages[0]?.content[1], {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: tinyPngBase64,
        },
      });
    } finally {
      await server.close();
    }
  });
});
