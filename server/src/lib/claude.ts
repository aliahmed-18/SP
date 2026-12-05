import Anthropic from '@anthropic-ai/sdk';
import { env } from '../env';
import { HttpError } from './errors';
import { aiFailed, aiTimeout, parseJsonLoose, type AiClient } from './gemini';

/**
 * Claude client (official Anthropic SDK): one prompt in, one JSON value out, server-side only — the key
 * never reaches a browser. Same contract as the Gemini client: every failure becomes an HttpError the
 * instructor can read, and the manual flow always stays available.
 */

/** Same budget as Gemini: a full lecture can take a while; the instructor sees a running timer. */
const TIMEOUT_MS = 150_000;

/**
 * The AI prompts describe their output in Gemini's OpenAPI style (type: 'OBJECT', nullable: true).
 * Claude's structured outputs take JSON Schema: lower-case types, null as a type, and
 * additionalProperties: false on every object.
 */
export function toJsonSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== 'object') return s;
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'nullable') continue;
    if (k === 'type' && typeof v === 'string') out.type = v.toLowerCase();
    else if (k === 'properties' && v && typeof v === 'object')
      out.properties = Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, toJsonSchema(ps)]));
    else out[k] = toJsonSchema(v);
  }
  if (src.nullable === true && typeof out.type === 'string') out.type = [out.type, 'null'];
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

const keyError = (msg: string) => new HttpError(502, 'AI_KEY', `${msg} You can carry on by hand.`);

let sdk: { key: string; client: Anthropic } | null = null;
function clientFor(key: string): Anthropic {
  if (sdk?.key !== key)
    sdk = {
      key,
      client: new Anthropic({
        apiKey: key,
        // Always Anthropic's own endpoint: a stray ANTHROPIC_BASE_URL on a laptop must never receive the key.
        baseURL: 'https://api.anthropic.com',
        timeout: TIMEOUT_MS,
        maxRetries: 2,
      }),
    };
  return sdk.client;
}

export const claudeClient: AiClient = async ({ system, prompt, schema }) => {
  const key = env.ANTHROPIC_API_KEY;
  if (!key) throw new HttpError(503, 'AI_OFF', "AI isn't set up on this server.");
  const model = env.CLAUDE_MODEL;
  const started = Date.now();
  let message: Anthropic.Beta.BetaMessage;
  try {
    // Streaming keeps long answers clear of HTTP timeouts; finalMessage() collects the whole reply.
    // Server-side fallbacks: if a safety classifier declines, the API retries on Anthropic's recommended model.
    const stream = clientFor(key).beta.messages.stream({
      model,
      max_tokens: 32_000,
      // Haiku has no server-side fallback; the other current models do.
      ...(model.startsWith('claude-haiku')
        ? {}
        : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }),
      system,
      messages: [{ role: 'user', content: prompt }],
      output_config: {
        effort: 'high',
        format: { type: 'json_schema', schema: toJsonSchema(schema) as Record<string, unknown> },
      },
    });
    message = await stream.finalMessage();
  } catch (err) {
    // Log the provider's message for the team; never forward it (it can mention the key or billing).
    if (err instanceof Anthropic.APIConnectionTimeoutError) throw aiTimeout();
    if (err instanceof Anthropic.AuthenticationError)
      throw keyError(
        "The Claude key isn't valid. Copy it again from console.anthropic.com into ANTHROPIC_API_KEY (no quotes), then restart.",
      );
    if (err instanceof Anthropic.PermissionDeniedError)
      throw keyError(
        "This Claude key isn't allowed to use this model. Check the key's workspace in console.anthropic.com.",
      );
    if (err instanceof Anthropic.PaymentRequiredError)
      throw new HttpError(
        402,
        'AI_CREDITS',
        'The Claude credits have run out. Add credits in console.anthropic.com → Billing. You can carry on by hand.',
      );
    if (err instanceof Anthropic.RateLimitError)
      throw new HttpError(429, 'AI_BUSY', 'The AI is busy right now. Try again in a minute.');
    if (err instanceof Anthropic.NotFoundError)
      console.error(`[getit] Claude model "${model}" not found (CLAUDE_MODEL)`);
    if (err instanceof Anthropic.APIError && err.status === 400 && /credit balance/i.test(err.message))
      throw new HttpError(
        402,
        'AI_CREDITS',
        'The Claude credits have run out. Add credits in console.anthropic.com → Billing. You can carry on by hand.',
      );
    console.error(
      '[getit] Claude request failed',
      err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : err,
    );
    throw aiFailed();
  }
  // Token use per call, so the team can see in the logs what each AI action really costs.
  const u = message.usage;
  console.log(
    `[getit] AI ${message.model} answered in ${((Date.now() - started) / 1000).toFixed(1)} s` +
      ` · tokens in ${u.input_tokens} / out ${u.output_tokens}` +
      (u.cache_read_input_tokens ? ` / cache-read ${u.cache_read_input_tokens}` : ''),
  );
  if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
    console.error(`[getit] Claude stopped: ${message.stop_reason}`);
    throw aiFailed();
  }
  const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  const value = parseJsonLoose(text);
  if (value === undefined) {
    console.error('[getit] AI returned no usable JSON');
    throw aiFailed();
  }
  return value;
};
