import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import {
  CliLlmClient,
  LlmClientError,
  buildAgyReadOnlyArgs,
  buildClaudeReadOnlyArgs,
  createDefaultConfig,
} from '../src/index.js';

describe('CliLlmClient: Read-only zero-tool Claude CLI LLM bridge', () => {
  it('builds strictly read-only zero-tool Claude CLI arguments with safe-mode and no-session-persistence', () => {
    const args = buildClaudeReadOnlyArgs({
      systemPrompt: 'You are a strict Blind QA auditor.',
      model: 'haiku',
    });

    assert.ok(args.includes('--print'));
    assert.ok(args.includes('--output-format'));
    assert.equal(args[args.indexOf('--output-format') + 1], 'json');
    assert.ok(args.includes('--tools'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(args.includes('--no-session-persistence'));
    assert.ok(args.includes('--safe-mode'));
    assert.ok(args.includes('--system-prompt'));
    assert.equal(args[args.indexOf('--system-prompt') + 1], 'You are a strict Blind QA auditor.');
    assert.ok(args.includes('--model'));
    assert.equal(args[args.indexOf('--model') + 1], 'haiku');
  });

  it('rejects requests containing tools to guarantee Iron Curtain read-only invariant', async () => {
    const client = new CliLlmClient({ command: process.execPath });
    const profile = createDefaultConfig().models['tier-1'];

    await assert.rejects(
      () =>
        client.chat({
          profile,
          messages: [{ role: 'user', content: 'hi' }],
          tools: [
            {
              name: 'write_file',
              description: 'write',
              inputSchema: { type: 'object' },
            },
          ],
        }),
      (err: unknown) => {
        assert.ok(err instanceof LlmClientError);
        assert.equal(err.code, 'UNSUPPORTED_PROVIDER');
        return true;
      },
    );
  });

  it('executes a watchdog-guarded read-only CLI subprocess via stdin and parses structured JSON + usage', async () => {
    const fakeClaudeScript = [
      'let stdin = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { stdin += c; });',
      'process.stdin.on("end", () => {',
      '  const hasPrompt = stdin.includes("Audit this artifact");',
      '  const verdict = { verdict: hasPrompt ? "PASS" : "REJECT", score: 94, defects: [], summary: "Verified cleanly." };',
      '  process.stdout.write(JSON.stringify({',
      '    type: "result",',
      '    subtype: "success",',
      '    is_error: false,',
      '    result: JSON.stringify(verdict),',
      '    total_cost_usd: 0.0021,',
      '    usage: { input_tokens: 420, output_tokens: 85, cache_read_input_tokens: 100 },',
      '    modelUsage: { "claude-haiku-4-5-20251001": { inputTokens: 420, outputTokens: 85 } }',
      '  }) + "\\n");',
      '});',
    ].join('\n');

    const client = new CliLlmClient({
      command: process.execPath,
      customArgsBuilder: () => ['-e', fakeClaudeScript],
    });
    const profile = createDefaultConfig().models['tier-1'];

    const res = await client.chatJson({
      profile,
      messages: [
        { role: 'system', content: 'Return strict JSON.' },
        { role: 'user', content: 'Audit this artifact now.' },
      ],
      schema: z.strictObject({
        verdict: z.enum(['PASS', 'REJECT']),
        score: z.number().int(),
        defects: z.array(z.string()),
        summary: z.string(),
      }),
    });

    assert.equal(res.data.verdict, 'PASS');
    assert.equal(res.data.score, 94);
    assert.equal(res.model, 'claude-haiku-4-5-20251001');
    assert.equal(res.usage.inputTokens, 520);
    assert.equal(res.usage.outputTokens, 85);
    assert.equal(res.usage.totalTokens, 605);
    assert.equal(res.usage.costUsd, 0.0021);
    assert.equal(res.usage.reported, true);
  });

  it('surfaces CLI error envelopes and non-zero exits cleanly as LlmClientError', async () => {
    const errorScript = [
      'process.stdin.resume();',
      'process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "Authentication required" }) + "\\n");',
    ].join('\n');

    const client = new CliLlmClient({
      command: process.execPath,
      customArgsBuilder: () => ['-e', errorScript],
    });
    const profile = createDefaultConfig().models['tier-2'];

    await assert.rejects(
      () =>
        client.chat({
          profile,
          messages: [{ role: 'user', content: 'Plan tasks' }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof LlmClientError);
        assert.match(err.message, /Authentication required/u);
        return true;
      },
    );
  });

  it('supports agy CLI backend with read-only args and parses agy JSON usage envelope accurately', async () => {
    const args = buildAgyReadOnlyArgs({
      prompt: 'Return JSON verdict only.',
      model: 'gemini-4-carbon-low',
    });
    assert.ok(args.includes('--output-format'));
    assert.equal(args[args.indexOf('--output-format') + 1], 'json');
    assert.ok(args.includes('--disable-slash-commands'));
    assert.ok(args.includes('--sandbox'));
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-carbon-low');
    assert.equal(args[args.indexOf('--print') + 1], 'Return JSON verdict only.');
    assert.equal(args.includes('--dangerously-skip-permissions'), false);

    const fakeAgyScript = [
      'const verdict = { verdict: "PASS", score: 91, defects: [], summary: "Verified via agy." };',
      'process.stdout.write(JSON.stringify({',
      '  conversation_id: "c-99",',
      '  status: "SUCCESS",',
      '  response: JSON.stringify(verdict),',
      '  duration_seconds: 1.5,',
      '  num_turns: 1,',
      '  usage: { input_tokens: 1800, output_tokens: 90, thinking_tokens: 30, total_tokens: 1920 }',
      '}) + "\\n");',
    ].join('\n');

    const client = new CliLlmClient({
      backend: 'agy',
      command: process.execPath,
      customArgsBuilder: () => ['-e', fakeAgyScript],
    });
    const profile = {
      ...createDefaultConfig().models['tier-1'],
      model: 'gemini-4-carbon-low',
      inputPricePer1MTokens: 0.15,
      outputPricePer1MTokens: 0.6,
    };

    const res = await client.chatJson({
      profile,
      messages: [
        { role: 'system', content: 'Strict JSON only.' },
        { role: 'user', content: 'Verify this slice.' },
      ],
      schema: z.strictObject({
        verdict: z.enum(['PASS', 'REJECT']),
        score: z.number().int(),
        defects: z.array(z.string()),
        summary: z.string(),
      }),
    });

    assert.equal(res.data.verdict, 'PASS');
    assert.equal(res.data.score, 91);
    assert.equal(res.model, 'gemini-4-carbon-low');
    assert.equal(res.usage.inputTokens, 1_800);
    assert.equal(res.usage.outputTokens, 120);
    assert.equal(res.usage.totalTokens, 1_920);
    assert.equal(res.usage.reported, true);
    assert.ok(res.usage.costUsd > 0);
  });

  it('supports agy stream-json NDJSON mode to avoid Windows command-line length limits on large prompts', async () => {
    const streamArgs = buildAgyReadOnlyArgs({
      prompt: 'ignored-in-argv',
      model: 'gemini-4-neon-low',
      useStreamJson: true,
    });
    assert.equal(streamArgs[streamArgs.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(streamArgs[streamArgs.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(streamArgs[streamArgs.indexOf('--print') + 1], '');

    const fakeStreamScript = [
      'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "c-stream" }) + "\\n");',
      'process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "c-stream", status: "SUCCESS", response: "{\\"ok\\":true}", usage: { input_tokens: 900, output_tokens: 12, thinking_tokens: 0, total_tokens: 912 } } }) + "\\n");',
    ].join('\n');

    const client = new CliLlmClient({
      backend: 'agy',
      command: process.execPath,
      customArgsBuilder: () => ['-e', fakeStreamScript],
    });
    const profile = {
      ...createDefaultConfig().models['tier-2'],
      model: 'gemini-4-neon-low',
    };
    const res = await client.chatJson({
      profile,
      messages: [{ role: 'user', content: 'Stream check' }],
      schema: z.strictObject({ ok: z.boolean() }),
    });
    assert.equal(res.data.ok, true);
    assert.equal(res.usage.totalTokens, 912);
    assert.equal(res.usage.reported, true);
  });
});
