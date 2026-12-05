import { env } from '../env';
import { claudeClient } from './claude';
import { HttpError } from './errors';
import { geminiClient, type AiClient } from './gemini';

/** Which AI engines have a key, in the order they are tried. */
export function aiEngines(): { name: 'Claude' | 'Gemini'; client: AiClient }[] {
  const list: { name: 'Claude' | 'Gemini'; client: AiClient }[] = [];
  if (env.ANTHROPIC_API_KEY) list.push({ name: 'Claude', client: claudeClient });
  if (env.GEMINI_API_KEY) list.push({ name: 'Gemini', client: geminiClient });
  return list;
}

/**
 * The real AI: Claude first, Gemini as the backup when Claude fails (bad key, credits, outage…).
 * A timeout is not retried on the backup — the instructor has already waited long enough.
 */
export const liveAiClient: AiClient = async (req) => {
  const engines = aiEngines();
  if (!engines.length) throw new HttpError(503, 'AI_OFF', "AI isn't set up on this server.");
  let lastError: unknown;
  for (const [i, e] of engines.entries()) {
    try {
      return await e.client(req);
    } catch (err) {
      lastError = err;
      const next = engines[i + 1];
      if (!next || (err instanceof HttpError && err.code === 'AI_TIMEOUT')) break;
      console.error(
        `[getit] AI ${e.name} failed (${err instanceof HttpError ? err.code : 'error'}); trying ${next.name}`,
      );
    }
  }
  throw lastError;
};
