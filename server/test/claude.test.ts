// The Claude client against a fake Anthropic endpoint (fetch stubbed), the schema conversion, the key
// clean-up, and the order Claude → Gemini.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanKey, env } from '../src/env';
import { liveAiClient } from '../src/lib/ai-client';
import { claudeClient, toJsonSchema } from '../src/lib/claude';
import type { HttpError } from '../src/lib/errors';
import { geminiKeyProblem } from '../src/lib/gemini';

const REQ = {
  system: 'sys',
  prompt: 'prompt',
  schema: {
    type: 'OBJECT',
    properties: {
      n: { type: 'INTEGER', nullable: true },
      tags: { type: 'ARRAY', items: { type: 'STRING', enum: ['A', 'B'] } },
    },
    required: ['tags'],
  },
};
type Call = { url: string; body: Record<string, unknown>; headers: Headers };
let calls: Call[] = [];
let replies: (() => Response)[] = [];

/** A streamed Claude reply (server-sent events) whose text is `text`. */
function claudeOk(text: string, stop = 'end_turn') {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const body =
    ev('message_start', {
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }) +
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }) +
    ev('content_block_stop', { index: 0 }) +
    ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }) +
    ev('message_stop', {});
  return () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const claudeFail = (status: number, type: string, message: string) => () =>
  new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const geminiOk = (text: string) => () =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });

let saved: Pick<typeof env, 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY' | 'CLAUDE_MODEL'>;
beforeEach(() => {
  calls = [];
  replies = [];
  saved = {
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    CLAUDE_MODEL: env.CLAUDE_MODEL,
  };
  env.ANTHROPIC_API_KEY = 'sk-ant-test';
  env.GEMINI_API_KEY = undefined;
  env.CLAUDE_MODEL = 'claude-opus-5-5';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body, headers: new Headers(init?.headers) });
      const r = replies.shift();
      if (!r) throw new Error('unexpected extra call');
      return r();
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(env, saved);
});

async function error(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    return err as HttpError;
  }
  throw new Error('expected an error');
}

describe('cleanKey', () => {
  it('keeps only the key from common copy-paste mistakes', () => {
    expect(cleanKey('  AIzaXYZ  ')).toBe('AIzaXYZ');
    expect(cleanKey('"AIzaXYZ"')).toBe('AIzaXYZ');
    expect(cleanKey("'sk-ant-1'\n")).toBe('sk-ant-1');
    expect(cleanKey('GEMINI_API_KEY=AIzaXYZ')).toBe('AIzaXYZ');
    expect(cleanKey('ANTHROPIC_API_KEY = "sk-ant-1"')).toBe('sk-ant-1');
    expect(cleanKey('')).toBeUndefined();
    expect(cleanKey('  ')).toBeUndefined();
    expect(cleanKey(undefined)).toBeUndefined();
  });
});

describe('toJsonSchema', () => {
  it('turns the Gemini-style schema into JSON Schema for structured outputs', () => {
    expect(toJsonSchema(REQ.schema)).toEqual({
      type: 'object',
      properties: {
        n: { type: ['integer', 'null'] },
        tags: { type: 'array', items: { type: 'string', enum: ['A', 'B'] } },
      },
      required: ['tags'],
      additionalProperties: false,
    });
  });
});

describe('Gemini key problems', () => {
  it('names the real reason behind "invalid key"', () => {
    expect(geminiKeyProblem('API key not valid. Please pass a valid API key.')).toMatch(/isn't valid/);
    expect(geminiKeyProblem('Your API key was reported as leaked.')).toMatch(/leaked/);
    expect(geminiKeyProblem('Requests from referer <empty> are blocked.')).toMatch(/restricted/);
    expect(geminiKeyProblem('SERVICE_DISABLED')).toMatch(/not enabled/);
    expect(geminiKeyProblem('API key expired. Please renew the API key.')).toMatch(/expired/);
  });
});

describe('Claude client', () => {
  it('sends the key in a header, the JSON schema, fallbacks, and parses the answer', async () => {
    replies.push(claudeOk('{"tags":["A"]}'));
    expect(await claudeClient(REQ)).toEqual({ tags: ['A'] });
    const c = calls[0]!;
    expect(c.url).toBe('https://api.anthropic.com/v1/messages');
    expect(c.url).not.toContain('sk-ant');
    expect(c.headers.get('authorization')).toBe('Bearer sk-ant-test');
    expect(c.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(c.body).toMatchObject({
      model: 'claude-opus-5-5',
      system: 'sys',
      stream: true,
      fallbacks: 'default',
      messages: [{ role: 'user', content: 'prompt' }],
      output_config: { format: { type: 'json_schema', schema: toJsonSchema(REQ.schema) } },
    });
  });

  it('Haiku (no server-side fallback) is called without the fallbacks parameter', async () => {
    env.CLAUDE_MODEL = 'claude-haiku-5-5';
    replies.push(claudeOk('{"tags":[]}'));
    expect(await claudeClient(REQ)).toEqual({ tags: [] });
    expect(calls[0]!.body.model).toBe('claude-haiku-5-5');
    expect(calls[0]!.body).not.toHaveProperty('fallbacks');
    expect(calls[0]!.headers.get('anthropic-beta') ?? '').not.toContain('server-side-fallback');
  });

  it('a bad key, used-up credits and a refusal become clear errors', async () => {
    replies.push(claudeFail(401, 'authentication_error', 'invalid x-api-key'));
    expect(await error(claudeClient(REQ))).toMatchObject({ status: 502, code: 'AI_KEY' });
    replies.push(
      claudeFail(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'),
    );
    expect(await error(claudeClient(REQ))).toMatchObject({ status: 402, code: 'AI_CREDITS' });
    replies.push(claudeOk('', 'refusal'));
    expect(await error(claudeClient(REQ))).toMatchObject({ code: 'AI_FAILED' });
  });

  it('without a key the AI is off', async () => {
    env.ANTHROPIC_API_KEY = undefined;
    expect(await error(claudeClient(REQ))).toMatchObject({ status: 503, code: 'AI_OFF' });
  });
});

describe('Claude first, Gemini as backup', () => {
  it('uses Claude when both keys are set', async () => {
    env.GEMINI_API_KEY = 'gem-key';
    replies.push(claudeOk('{"tags":["B"]}'));
    expect(await liveAiClient(REQ)).toEqual({ tags: ['B'] });
    expect(calls).toHaveLength(1);
  });

  it('falls back to Gemini when Claude fails', async () => {
    env.GEMINI_API_KEY = 'gem-key';
    replies.push(claudeFail(401, 'authentication_error', 'invalid x-api-key'), geminiOk('{"tags":["A"]}'));
    expect(await liveAiClient(REQ)).toEqual({ tags: ['A'] });
    expect(calls[1]!.url).toContain('generativelanguage.googleapis.com');
  });

  it('Gemini only when there is no Claude key; off without any key', async () => {
    env.ANTHROPIC_API_KEY = undefined;
    env.GEMINI_API_KEY = 'gem-key';
    replies.push(geminiOk('{"tags":[]}'));
    expect(await liveAiClient(REQ)).toEqual({ tags: [] });
    env.GEMINI_API_KEY = undefined;
    expect(await error(liveAiClient(REQ))).toMatchObject({ status: 503, code: 'AI_OFF' });
  });
});
