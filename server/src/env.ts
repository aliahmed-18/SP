import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Load the repo-root .env in development. Real environment variables (hosting, CI) always win.
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

/**
 * API keys get pasted in many shapes ("key", 'key', GEMINI_API_KEY=key, with spaces or a new line).
 * Keep only the key itself, so a copy-paste mistake in the hosting dashboard doesn't look like a bad key.
 */
export function cleanKey(v: string | undefined): string | undefined {
  const k = (v ?? '')
    .trim()
    .replace(/^[A-Z_]+_API_KEY\s*=\s*/, '')
    .replace(/^(['"`])(.*)\1$/, '$2')
    .trim();
  return k || undefined;
}
const apiKey = z.string().optional().transform(cleanKey);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  DEVICE_SALT: z.string().min(16, 'DEVICE_SALT must be at least 16 characters'),
  CLIENT_ORIGIN: z.string().url().default('http://localhost:5173'),
  /**
   * Optional (stretch): the AI helpers. Claude is used first when ANTHROPIC_API_KEY is set; Gemini is the
   * backup (or the only engine). No key at all = AI buttons hidden, everything else works.
   */
  ANTHROPIC_API_KEY: apiKey,
  /** Empty = claude-opus-5-5. */
  CLAUDE_MODEL: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || 'claude-opus-5-5'),
  GEMINI_API_KEY: apiKey,
  /** End-to-end tests only: a fake AI instead of Gemini. Refused in production. */
  AI_FAKE: z
    .string()
    .optional()
    .transform((v) => v === '1' || v === 'true'),
  /** Default: Google's alias for its newest Flash model (quality first; versions get retired). Empty = default. */
  GEMINI_MODEL: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || 'gemini-flash-latest'),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    console.error(
      `\n[getit] Invalid or missing environment variables:\n${lines.join('\n')}\n` +
        'Copy .env.example to .env and fill it in.\n',
    );
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();

// The example secrets from .env.example are public: refuse them in production (anyone could forge an
// instructor login). `npm run secrets` generates strong ones.
if (env.NODE_ENV === 'production' && [env.JWT_SECRET, env.DEVICE_SALT].some((v) => v.includes('change-me'))) {
  console.error(
    '\n[getit] JWT_SECRET / DEVICE_SALT still use the example values. Run `npm run secrets`, then start again.\n',
  );
  process.exit(1);
}
export const isProd = env.NODE_ENV === 'production';
