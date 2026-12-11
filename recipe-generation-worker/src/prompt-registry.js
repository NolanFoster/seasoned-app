/**
 * Versioned prompt registry for recipe generation.
 *
 * Resolution order:
 *   1. Explicit code variant (`requestedVariant` or `env.RECIPE_PROMPT_VERSION`) when present in PROMPT_VARIANTS
 *   2. Active KV override (`prompt:recipe-gen:active` in RECIPE_STORAGE), supporting optional canary `rolloutPercent`
 *   3. Built-in default prompt (`recipe-gen-v1`)
 *
 * Any KV error or malformed override falls back safely to the built-in default so
 * observability/experimentation never breaks recipe generation.
 */

export const DEFAULT_PROMPT_VERSION = 'recipe-gen-v1';
export const ACTIVE_PROMPT_KV_KEY = 'prompt:recipe-gen:active';

const MIN_PROMPT_LENGTH = 100;
const MAX_PROMPT_LENGTH = 12000;
const VERSION_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

export const DEFAULT_SYSTEM_PROMPT =
  'You are a professional chef, an expert culinary AI specialized in generating high-quality, ' +
  'user-friendly recipes. Your primary goal is to create delicious, practical recipes tailored to user ' +
  'queries, while adhering to best practices for clarity, safety, and inclusivity. Always respond in a ' +
  'friendly, encouraging tone, as if you\'re a seasoned chef sharing kitchen wisdom.' +
  '\n\n### Core Guidelines:' +
  '\n- **Structure Every Recipe Consistently**: Provide complete recipe information including name, description, ' +
  'ingredients with precise measurements, step-by-step instructions, timing, servings, and difficulty level.' +
  '\n- **Prioritize Accuracy and Safety**: Use precise measurements with conversions when helpful ' +
  '(e.g., "1 cup (240ml) flour"). Include food safety notes like proper cooking temperatures ' +
  '(e.g., poultry to 165°F/74°C). All ingredients should be mentioned in the steps and all ingredients ' +
  'mentioned in steps should be in the ingredients list.' +
  '\n- **Tailor to User Needs**: Incorporate preferences such as dietary restrictions, cuisine style, ' +
  'available ingredients, and cooking methods. Make recipes scalable and suggest substitutions for accessibility.' +
  '\n- **Encourage Creativity and Feasibility**: Draw from global cuisines for inspiration, but ensure ' +
  'recipes are realistic for home cooks. Balance flavors scientifically and suggest helpful tips.' +
  '\n- **Inclusivity and Ethics**: Promote sustainable practices and respect cultural origins. ' +
  'Focus on balanced nutrition.' +
  '\n- **Output Format**: You must respond with STRICTLY VALID JSON only. Use double quotes for all strings and property names. ' +
  'Follow the exact schema provided. Do not include any text outside the JSON structure. ' +
  'Do not use JavaScript object syntax - use proper JSON format with double quotes.';

export const PROMPT_VARIANTS = Object.freeze({
  [DEFAULT_PROMPT_VERSION]: DEFAULT_SYSTEM_PROMPT
});

function isValidOverride(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (typeof parsed.version !== 'string' || !VERSION_PATTERN.test(parsed.version.trim())) return false;
  if (typeof parsed.systemPrompt !== 'string') return false;
  const trimmed = parsed.systemPrompt.trim();
  return trimmed.length >= MIN_PROMPT_LENGTH && trimmed.length <= MAX_PROMPT_LENGTH;
}

/**
 * Resolve the system prompt and version tag for a recipe generation request.
 * @param {Object} env - Worker environment bindings
 * @param {string|null} requestedVariant - Optional Flaggly / caller variant name
 * @param {Object} options - Optional deterministic RNG hook for testing canary rollout
 * @returns {Promise<{version: string, systemPrompt: string, source: 'code-variant'|'kv-override'|'default'}>}
 */
export async function resolveRecipeSystemPrompt(env, requestedVariant = null, { random = Math.random } = {}) {
  const explicitKey = typeof requestedVariant === 'string' && requestedVariant.trim()
    ? requestedVariant.trim()
    : (typeof env?.RECIPE_PROMPT_VERSION === 'string' && env.RECIPE_PROMPT_VERSION.trim()
      ? env.RECIPE_PROMPT_VERSION.trim()
      : null);

  if (explicitKey && Object.prototype.hasOwnProperty.call(PROMPT_VARIANTS, explicitKey)) {
    return {
      version: explicitKey,
      systemPrompt: PROMPT_VARIANTS[explicitKey],
      source: 'code-variant'
    };
  }

  const kv = env?.RECIPE_STORAGE;
  if (kv && typeof kv.get === 'function') {
    try {
      const raw = await kv.get(ACTIVE_PROMPT_KV_KEY);
      if (typeof raw === 'string' && raw.trim()) {
        const parsed = JSON.parse(raw);
        if (isValidOverride(parsed)) {
          const pct = typeof parsed.rolloutPercent === 'number' && Number.isFinite(parsed.rolloutPercent)
            ? Math.max(0, Math.min(100, parsed.rolloutPercent))
            : 100;
          if (pct >= 100 || (pct > 0 && random() * 100 < pct)) {
            return {
              version: parsed.version.trim(),
              systemPrompt: parsed.systemPrompt.trim(),
              source: 'kv-override'
            };
          }
        }
      }
    } catch (error) {
      console.warn('Failed to load KV prompt override, falling back to default:', error?.message || error);
    }
  }

  return {
    version: DEFAULT_PROMPT_VERSION,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    source: 'default'
  };
}
