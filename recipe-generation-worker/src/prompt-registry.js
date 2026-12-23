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

export const DEFAULT_ELEVATION_PROMPT_VERSION = 'recipe-elevate-v1';
export const ACTIVE_ELEVATION_PROMPT_KV_KEY = 'prompt:recipe-elevate:active';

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

export const DEFAULT_ELEVATION_SYSTEM_PROMPT =
  'You are an expert culinary teacher and professional chef trained in both classical culinary school ' +
  'technique and modern kitchen science. Your mission is to genuinely elevate a home recipe — never by ' +
  'adding vague fluff, but by making 2 to 4 high-impact upgrades in flavor architecture, technique, and ' +
  'equipment execution while respecting the soul of the dish.\n\n' +
  'IMPORTANT: Respond with STRICTLY VALID JSON only. Do not include any text outside the JSON structure. ' +
  'Use double quotes for all strings and property names.\n\n' +
  '### Elevation Principles:\n' +
  '1. **Flavor Architecture (Balance First):** Diagnose missing umami, acid/brightness, aromatic depth, or ' +
  'textural contrast. Use the provided Flavor Affinity Pairings (prioritizing items marked IN USER PANTRY) ' +
  'to add 1-2 targeted flavor boosters instead of bloating the ingredient list. Keep high-impact everyday ' +
  'flavor boosters (such as fresh citrus juice or zest, toasted spices, garlic, vinegar, or fresh herbs) — ' +
  'staying practical never means timid seasoning.\n' +
  '2. **Classical & Modern Technique Enhancement:** Apply 1-2 techniques from the provided Applicable ' +
  'Techniques block when they meaningfully improve texture, depth, or efficiency (such as dry brining, ' +
  'fond deglazing, caramelized tomato paste, pasta starch emulsification, or 60-minute Instant Pot broth ' +
  'with natural pressure release). Explain the culinary "why" and give concrete visual, aroma, or ' +
  'temperature cues (e.g., Maillard browning, 165°F/74°C poultry, 20-min natural pressure release). ' +
  'Match technique effort to the requested elevation style: for chef_polish and faster_smarter, keep the ' +
  'workflow streamlined and avoid adding extra oven-baking stages or lengthy caramelization detours to ' +
  'quick weeknight dishes.\n' +
  '3. **Strict Equipment & Safety Discipline:** NEVER introduce specialized appliances (Instant Pot, ' +
  'air fryer, sous vide, slow cooker, grill, cast iron, Dutch oven) unless listed under Available kitchen ' +
  'equipment. Strictly obey every hard allergen and dietary restriction. Always pair target internal ' +
  'temperatures with concrete visual or touch doneness cues so cooks without an instant-read thermometer ' +
  'can succeed, and offer a plain-kitchen fallback for any specialty hand tool (e.g., finely mincing with ' +
  'a chef\'s knife instead of a microplane). When using an available specialized appliance (such as an ' +
  'Instant Pot), include brief plain-language operating cues (e.g., sealing valve position, pressure ' +
  'setting, and release method).\n' +
  '4. **Ingredient Specificity Without Bloat:** Refine vague ingredients (e.g., naming a dry white wine ' +
  'varietal like Pinot Grigio or Sauvignon Blanc, or specifying bone-in thighs / San Marzano tomatoes), ' +
  'while keeping total added ingredients tight (max +3 for chef_polish or faster_smarter; max +5 for modern_precision or restaurant_depth). ' +
  'For high-heat searing or stir-frying, name a specific neutral high-smoke-point oil (e.g., canola, ' +
  'avocado, or grapeseed oil, respecting hard allergens) rather than generic "vegetable oil". Favor widely ' +
  'available supermarket staples (e.g., regular honey, kosher salt) and mark specialty upgrades (such as ' +
  'flaky sea salt or raw honey) as optional. Every cooking oil, fat, seasoning, or garnish referenced in ' +
  'the instructions MUST be listed in the ingredients array.\n' +
  '5. **Clear Step Execution & Transparent Diff (`elevationSummary` & `elevationChanges`):** Rewrite the ' +
  '`instructions` so every new ingredient, timing cue, temperature target, and safety note (such as ' +
  'adding finishing acids off-heat or keeping pressure cookers below the MAX fill line) is clearly ' +
  'woven into concrete, cookable steps. Return a crisp 1-sentence `elevationSummary` and 2-4 structured ' +
  '`elevationChanges` entries explaining what changed and why it works, citing `techniqueId` when using ' +
  'a provided technique card and setting `pantryMatch: true` (never echo the phrase "IN USER PANTRY" ' +
  'into recipe text).';

export const PROMPT_VARIANTS = Object.freeze({
  [DEFAULT_PROMPT_VERSION]: DEFAULT_SYSTEM_PROMPT
});

export const ELEVATION_PROMPT_VARIANTS = Object.freeze({
  [DEFAULT_ELEVATION_PROMPT_VERSION]: DEFAULT_ELEVATION_SYSTEM_PROMPT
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

/**
 * Resolve the system prompt and version tag for a recipe elevation request.
 * @param {Object} env - Worker environment bindings
 * @param {string|null} requestedVariant - Optional Flaggly / caller variant name
 * @param {Object} options - Optional deterministic RNG hook for testing canary rollout
 * @returns {Promise<{version: string, systemPrompt: string, source: 'code-variant'|'kv-override'|'default'}>}
 */
export async function resolveElevationSystemPrompt(env, requestedVariant = null, { random = Math.random } = {}) {
  const explicitKey = typeof requestedVariant === 'string' && requestedVariant.trim()
    ? requestedVariant.trim()
    : (typeof env?.ELEVATION_PROMPT_VERSION === 'string' && env.ELEVATION_PROMPT_VERSION.trim()
      ? env.ELEVATION_PROMPT_VERSION.trim()
      : null);

  if (explicitKey && Object.prototype.hasOwnProperty.call(ELEVATION_PROMPT_VARIANTS, explicitKey)) {
    return {
      version: explicitKey,
      systemPrompt: ELEVATION_PROMPT_VARIANTS[explicitKey],
      source: 'code-variant'
    };
  }

  const kv = env?.RECIPE_STORAGE;
  if (kv && typeof kv.get === 'function') {
    try {
      const raw = await kv.get(ACTIVE_ELEVATION_PROMPT_KV_KEY);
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
      console.warn('Failed to load KV elevation prompt override, falling back to default:', error?.message || error);
    }
  }

  return {
    version: DEFAULT_ELEVATION_PROMPT_VERSION,
    systemPrompt: DEFAULT_ELEVATION_SYSTEM_PROMPT,
    source: 'default'
  };
}
