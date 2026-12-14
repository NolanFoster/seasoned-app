/**
 * Single source of truth for the Workers AI model that writes recipes:
 * generation, elevation, adaptation and remediation.
 *
 * Override it per environment with the RECIPE_MODEL var (wrangler.toml
 * [vars] or the dashboard) to trial a candidate in staging without a code
 * change. The candidate must support `response_format: json_schema` on
 * Workers AI; the generation and adapt calls depend on it.
 *
 * Pairings and grocery lists keep their own, cheaper models on purpose.
 */
export const DEFAULT_RECIPE_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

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
    return value;
  }
}
