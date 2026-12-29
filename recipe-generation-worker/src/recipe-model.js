/**
 * Single source of truth for the Workers AI model that writes recipes:
 * generation, elevation, adaptation and remediation.
 *
 * Llama 4 Scout hit 51-90+s latencies on Workers AI (exceeding the 50s MCP
 * timeout and client/proxy budgets). Llama 3.3 70B FP8 Fast serves structured
 * `json_schema` recipes in ~7-21s on attempt 1.
 *
 * Override it per environment with the RECIPE_MODEL var (wrangler.toml
 * [vars] or the dashboard) to trial a candidate in staging without a code
 * change. The candidate must support `response_format: json_schema` on
 * Workers AI; the generation and adapt calls depend on it.
 *
 * Grocery lists keep their own, cheaper model on purpose.
 */
export const DEFAULT_RECIPE_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

export function getRecipeModel(env) {
  const override = env?.RECIPE_MODEL;
  if (typeof override === 'string' && override.trim().startsWith('@cf/')) {
    return override.trim();
  }
  return DEFAULT_RECIPE_MODEL;
}

/**
 * Workers AI returns schema-constrained output as an object for some models
 * and as a JSON string (sometimes fenced) for others. Return an object when
 * the value is JSON text; otherwise return the value unchanged so callers'
 * own type checks still apply.
 */
export function parseModelJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return value;
      }
    }
    return value;
  }
}

/**
 * Output budget for a full recipe. 2048 cut some Mistral recipes off
 * mid-JSON (about 34s of output, then an unparseable string).
 */
export const RECIPE_MAX_TOKENS = 3072;

/** One retry: a malformed reply is usually not repeated on the next sample. */
export const RECIPE_MODEL_ATTEMPTS = 2;

const RAW_SAMPLE_CHARS = 400;

/** The model replied, but never with a JSON object; carries a sample for tracing. */
export class RecipeModelOutputError extends Error {
  constructor({ model, attempts, raw }) {
    super(`AI returned invalid response type: ${typeof raw}. Expected object.`);
    this.name = 'RecipeModelOutputError';
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
    this.model = model;
    this.attempts = attempts;
    this.rawLength = text.length;
    this.rawSample = {
      head: text.slice(0, RAW_SAMPLE_CHARS),
      tail: text.length > RAW_SAMPLE_CHARS ? text.slice(-RAW_SAMPLE_CHARS) : ''
    };
  }
}

/**
 * Run a recipe model call that must return a JSON object.
 *
 * Returns `{ response, raw, attempts }`; `response` is the parsed object, or
 * null when the model returned nothing (callers keep their own error for that).
 * A reply that is not a JSON object is retried once, then raises
 * RecipeModelOutputError with the reply's length and head/tail for tracing.
 */
export async function runRecipeModelJson(ai, model, params, { attempts = RECIPE_MODEL_ATTEMPTS, isUsable = null } = {}) {
  let raw;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const attemptStart = Date.now();
    const result = await ai.run(model, params);
    const attemptMs = Date.now() - attemptStart;
    raw = result?.response;
    if (raw === undefined || raw === null || raw === '') {
      return { response: null, raw, attempts: attempt };
    }
    const parsed = parseModelJson(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (!isUsable || isUsable(parsed)) {
        return { response: parsed, raw, attempts: attempt };
      }
      console.warn('Recipe model returned incomplete JSON', JSON.stringify({
        model,
        attempt,
        durationMs: attemptMs,
        rawLength: typeof raw === 'string' ? raw.length : null
      }));
      if (attempt === attempts) {
        return { response: parsed, raw, attempts: attempt };
      }
      continue;
    }
    console.warn('Recipe model returned unusable JSON', JSON.stringify({
      model,
      attempt,
      durationMs: attemptMs,
      rawLength: typeof raw === 'string' ? raw.length : null
    }));
  }
  throw new RecipeModelOutputError({ model, attempts, raw });
}
