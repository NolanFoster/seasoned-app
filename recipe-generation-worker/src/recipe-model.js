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
