import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { BackendError, type MealPlanDocument, type RecipeApi, type UserApi } from '../backend';
import { fail, fromError, guard, type GuardOptions, isRecord, ok, ToolInputError } from '../result';
import { addDays, sha256 } from '../text';
import { WRITE, type RegisterTools, type ToolContext } from './context';
import { addGroceryOps, formatMealPlanConflict, groceryFailure, groceryOpsForRecipes, MEAL_TYPES } from './meal-plan';
import { normalizeRecipe } from './recipes';

/**
 * Recipe generation tools: generate, adapt, pair, and auto-fill a meal plan
 * through recipe-generation-worker.
 *
 * Every tool here shares three safety rules:
 * - The user's saved hard allergens (culinary profile, `profile:read`) are
 *   merged with any the agent passes. The worker lets an explicit list replace
 *   the profile's, so the merge has to happen here.
 * - Allergens are canonicalized to the set the worker's safety gate enforces;
 *   anything else is refused rather than silently left unchecked.
 * - A recipe the worker's safety gates block comes back as a `safety_blocked`
 *   error with the gate summaries, never as a generic rejection.
 */

/** Generated recipes per user per hour, shared by every generation tool. */
export const GENERATION_UNITS_PER_HOUR = 30;
/**
 * Most meals meal_plan_generate creates in one call. The worker generates four
 * at a time, so this keeps a call to one round, inside client timeouts.
 */
export const MAX_PLAN_MEALS = 4;
/** Styles supported by POST /elevate. */
export const ELEVATION_STYLES = ['chef_polish', 'faster_smarter', 'modern_precision', 'restaurant_depth'] as const;
/** user-management-worker refuses a meal plan entry over 32,000 characters. */
const MAX_ENTRY_CHARS = 31_000;
/** How long a meal plan proposal can be applied after it was previewed. */
const PROPOSAL_TTL_SECONDS = 24 * 60 * 60;

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'use the proposal_id meal_plan_generate returned');
const TRACE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** The allergens recipe-generation-worker's safety gate checks (shared/culinary-profile.js HARD_ALLERGENS). */
export const HARD_ALLERGENS = ['milk', 'eggs', 'fish', 'shellfish', 'tree_nuts', 'peanuts', 'wheat', 'soy', 'sesame'] as const;

/**
 * Common names mapped onto the canonical allergens. Ambiguous names map to
 * every allergen they could mean, because over-excluding is the safe error.
 */
const ALLERGEN_ALIASES: Record<string, readonly string[]> = {
  milk: ['milk'], dairy: ['milk'], lactose: ['milk'], 'cow milk': ['milk'],
  egg: ['eggs'], eggs: ['eggs'],
  fish: ['fish'], 'finfish': ['fish'],
  shellfish: ['shellfish'], crustacean: ['shellfish'], crustaceans: ['shellfish'], mollusk: ['shellfish'], mollusks: ['shellfish'],
  seafood: ['fish', 'shellfish'],
  'tree nut': ['tree_nuts'], 'tree nuts': ['tree_nuts'], treenuts: ['tree_nuts'],
  nut: ['tree_nuts', 'peanuts'], nuts: ['tree_nuts', 'peanuts'],
  peanut: ['peanuts'], peanuts: ['peanuts'], groundnut: ['peanuts'], groundnuts: ['peanuts'],
  wheat: ['wheat'], gluten: ['wheat'],
  soy: ['soy'], soya: ['soy'], soybean: ['soy'], soybeans: ['soy'],
  sesame: ['sesame'], 'sesame seed': ['sesame'], 'sesame seeds': ['sesame'],
};

function allergenKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

/**
 * Canonical hard allergens for the safety gate. Unknown names are refused:
 * the gate would accept them but could not check them, which is worse than an
 * error the agent can act on.
 */
export function canonicalAllergens(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const result = new Set<string>();
  const unknown: string[] = [];
  for (const value of values) {
    const mapped = ALLERGEN_ALIASES[allergenKey(value)];
    if (mapped) mapped.forEach((allergen) => result.add(allergen));
    else unknown.push(value);
  }
  if (unknown.length > 0) {
    throw new ToolInputError(
      `Unrecognized allergen(s): ${unknown.join(', ')}. Hard allergen checks cover ${HARD_ALLERGENS.join(', ')} `
        + '(common names such as dairy, gluten, nuts, and seafood are accepted). '
        + 'Put any other food to avoid in exclude_ingredients; that is a best-effort request, not a verified safety check.',
      { unrecognized: unknown, supported: HARD_ALLERGENS },
    );
  }
  return [...result];
}

/** A saved profile allergen: canonical when known, kept as-is otherwise (the user chose it). */
function profileAllergens(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const mapped = ALLERGEN_ALIASES[allergenKey(value)];
    if (mapped) mapped.forEach((allergen) => result.add(allergen));
    else result.add(value.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  }
  return [...result];
}

/** Diet tags as the worker spells them ("gluten-free" -> "gluten_free"). */
export function dietTags(values: readonly string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  return [...new Set(values.map((value) => value.trim().toLowerCase().replace(/[\s-]+/g, '_')).filter(Boolean))];
}

/** Input fields every generation tool shares, in the snake_case the other tools use. */
const CONSTRAINTS = {
  dietary: z.array(z.string().trim().min(1).max(60)).max(10).optional()
    .describe('Diet tags, e.g. ["vegetarian", "gluten_free"]. Replaces the diet saved in the user\'s profile for this request.'),
  allergens: z.array(z.string().trim().min(1).max(60)).max(15).optional()
    .describe(`Hard allergens to strictly exclude, verified by a safety check: ${HARD_ALLERGENS.join(', ')} (or common names like dairy, gluten, nuts). Added to the allergens saved in the user's profile, never replacing them.`),
  exclude_ingredients: z.array(z.string().trim().min(1).max(80)).max(20).optional()
    .describe('Other foods to leave out (best effort, not a verified safety check), e.g. ["cilantro", "mushrooms"]'),
  cuisine: z.string().trim().min(1).max(80).optional(),
  max_time_minutes: z.number().int().min(5).max(480).optional().describe('Maximum total cooking time in minutes'),
  servings: z.number().int().min(1).max(24).optional(),
  equipment: z.array(z.string().trim().min(1).max(40)).max(12).optional()
    .describe('Only use this equipment, e.g. ["stovetop", "air_fryer"]'),
  skill_level: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
  spice_level: z.number().int().min(0).max(5).optional().describe('Target heat, 0 (none) to 5 (very hot)'),
  use_profile: z.boolean().default(true)
    .describe('Apply the user\'s saved diet, equipment, exclusions and defaults (default true). Saved allergies always apply, whatever this is set to.'),
};

type ConstraintArgs = {
  dietary?: string[];
  allergens?: string[];
  exclude_ingredients?: string[];
  cuisine?: string;
  max_time_minutes?: number;
  servings?: number;
  equipment?: string[];
  skill_level?: 'beginner' | 'intermediate' | 'advanced';
  spice_level?: number;
  use_profile: boolean;
};

/** A recipe the agent passes inline, e.g. one recipe_generate just produced. */
/**
 * A recipe the agent passes inline, e.g. one recipe_generate or recipe_get
 * returned. Those carry null or "" for missing fields (recipe_yield: null) and
 * extra fields (id, image, ...); both are dropped so the recipe can be passed
 * through as-is. Dropping them before validation keeps the JSON Schema plain
 * (no nullable unions) for clients.
 */
const RECIPE_INPUT = z.preprocess(
  (value) => (isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null && field !== '')) : value),
  z.object({
    name: z.string().trim().min(1).max(200),
    ingredients: z.array(z.string().trim().min(1).max(300)).min(1).max(100),
    instructions: z.array(z.string().trim().min(1).max(2000)).max(100).optional(),
    description: z.string().trim().max(2000).optional(),
    recipe_yield: z.union([z.string().trim().min(1).max(80), z.number().positive().max(200)]).optional(),
    cuisine: z.string().trim().max(80).optional(),
  }),
);

interface ProfileContext {
  /** The saved profile to send to the worker (no user id or timestamps), or null when not applied. */
  profile: Record<string, unknown> | null;
  /** Hard allergens saved on the profile, canonical. Always applied. */
  allergens: string[];
  /** Foods the profile says to leave out. */
  excludes: string[];
  /** Said back to the agent when the saved profile could not be read. */
  note?: string;
}

/**
 * Load the user's saved allergies (always) and the rest of their profile
 * (when use_profile). Saved hard allergens are safety state, so they never
 * depend on use_profile, and generation does not run without them:
 * - The grant lacks profile:read: the agent must pass `allergens` (an empty
 *   list counts) so the user has been asked.
 * - The grant has it but the read fails (including a 403, which then means
 *   auth-worker or user-management is misconfigured): fail closed.
 * - Profiles disabled on the deployment (404): nothing can have been saved.
 * Saved allergens the safety gate cannot verify are refused up front: the
 * worker withholds every recipe for them, so generating would only spend budget.
 */
async function loadProfile(
  ctx: ToolContext,
  args: { use_profile: boolean; allergens?: string[]; allowUnverifiable?: boolean },
): Promise<ProfileContext> {
  const canRead = ctx.grantedScopes === null || ctx.grantedScopes.includes('profile:read');
  if (!canRead) {
    if (args.allergens === undefined) {
      throw new ToolInputError(
        'This connection cannot read the user\'s saved allergies (the profile:read scope was not granted). '
          + 'Ask the user about food allergies, then call again with allergens (pass [] if they have none).',
        { missing: 'allergens' },
      );
    }
    return {
      profile: null,
      allergens: [],
      excludes: [],
      note: 'The saved profile was not read (profile:read not granted); only the allergens passed in were applied.',
    };
  }

  let raw: Record<string, unknown>;
  try {
    raw = await ctx.user.getCulinaryProfile();
  } catch (error) {
    if (!(error instanceof BackendError)) throw error;
    if (error.status === 401) throw error;
    if (error.status === 404) {
      return { profile: null, allergens: [], excludes: [], note: 'Culinary profiles are not enabled on this deployment; only the allergens passed in were applied.' };
    }
    if (error.status === 403) {
      // The grant (checked above) includes profile:read, so a refusal here means
      // the downstream token minted by auth-worker did not carry it: auth-worker
      // silently drops scopes it does not know, so a stale auth-worker produces
      // exactly this while every other tool keeps working. Not user-fixable.
      const scopeRefusal = error.body?.code === 'forbidden_scope';
      console.error('profile:read was granted but user-management-worker refused /me/culinary-profile', {
        code: error.body?.code ?? null,
        requiredScope: error.body?.requiredScope ?? null,
      });
      throw new ToolInputError(
        'Seasoned refused to read the user\'s saved allergies even though profile:read was granted, so no recipe can be generated safely. '
          + (scopeRefusal
            ? 'The backend token this connection received does not carry profile:read, which usually means auth-worker is older than seasoned-mcp-worker and drops the scope. '
              + 'Re-granting access will not fix it. '
            : '')
          + 'This is a server configuration problem; tell the user.',
        scopeRefusal
          ? { cause: 'downstream_token_missing_scope', required_scope: 'profile:read', operator_action: 'Deploy auth-worker (it must list profile:read in AGENT_SCOPES) before or together with seasoned-mcp-worker.' }
          : undefined,
        'unavailable',
      );
    }
    throw new ToolInputError(
      'Could not read the user\'s saved allergies, so no recipe can be generated safely right now. Retrying once is reasonable.',
      undefined,
      'unavailable',
    );
  }

  const { user_id: _userId, created_at: _created, updated_at: _updated, ...profile } = raw;
  const allergens = profileAllergens(profile.hard_allergens ?? profile.hardAllergens);
  const unverifiable = allergens.filter((allergen) => !(HARD_ALLERGENS as readonly string[]).includes(allergen));
  if (unverifiable.length > 0 && !args.allowUnverifiable) {
    // Never suggest removing or downgrading the allergy: it would then lose
    // the review flags the app shows on other recipes.
    throw new ToolInputError(
      `Seasoned can't generate recipes safely for this user: their saved allergies include ${unverifiable.join(', ')}, which the allergen safety check cannot verify, so every generated recipe would be withheld. `
        + 'Tell the user this, and do not suggest removing or changing the allergy. They can still choose catalog recipes and check the ingredients themselves.',
      { unverifiable_saved_allergens: unverifiable, verifiable: HARD_ALLERGENS },
      'rejected',
    );
  }
  const excludeRaw = profile.exclude_ingredients ?? profile.excludeIngredients;
  const excludes = Array.isArray(excludeRaw) ? excludeRaw.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [];
  return { profile: args.use_profile ? profile : null, allergens, excludes: args.use_profile ? excludes : [] };
}

/** The worker's camelCase constraint fields, with saved and explicit allergens merged. */
function constraintBody(args: ConstraintArgs, profile: ProfileContext): Record<string, unknown> {
  const hardAllergens = [...new Set([...profile.allergens, ...canonicalAllergens(args.allergens)])];
  const dietary = dietTags(args.dietary);
  // The worker lets an explicit exclusion list replace the saved one; keep both.
  const excludeIngredients = [...new Set([...profile.excludes, ...(args.exclude_ingredients ?? [])])];
  return {
    // The profile carries the canonical merged allergens: /adapt and
    // /meal-plan-fill union the profile's raw list with the explicit one, and
    // aliases only this server knows (e.g. "nuts") would fail their gate.
    ...(profile.profile ? { culinaryProfile: { ...profile.profile, hard_allergens: hardAllergens, exclude_ingredients: excludeIngredients } } : {}),
    // Always sent, even when empty, so the worker's merge rules see one list.
    hardAllergens,
    ...(dietary ? { dietary } : {}),
    ...(excludeIngredients.length ? { excludeIngredients } : {}),
    ...(args.cuisine ? { cuisine: args.cuisine } : {}),
    ...(args.max_time_minutes ? { maxCookTime: args.max_time_minutes } : {}),
    ...(args.servings ? { servings: args.servings } : {}),
    ...(args.equipment ? { equipment: args.equipment } : {}),
    ...(args.skill_level ? { skillLevel: args.skill_level } : {}),
    ...(args.spice_level !== undefined ? { spiceLevel: args.spice_level } : {}),
  };
}

/** Whether the saved profile gives an adaptation anything to do. */
function profileHasConstraints(profile: ProfileContext): boolean {
  const saved = profile.profile ?? {};
  const listed = (value: unknown) => Array.isArray(value) && value.length > 0;
  return profile.allergens.length > 0 || profile.excludes.length > 0
    || listed(saved.diet_tags ?? saved.dietTags) || listed(saved.equipment);
}

function hasExplicitConstraint(args: ConstraintArgs): boolean {
  return Boolean(
    args.dietary?.length || args.allergens?.length || args.exclude_ingredients?.length || args.cuisine
      || args.max_time_minutes || args.servings || args.equipment?.length || args.skill_level || args.spice_level !== undefined,
  );
}

/**
 * Charge `units` generated recipes against the user's hourly budget in
 * OAUTH_KV (when bound). A fixed window per UTC hour; KV is eventually
 * consistent, so this caps cost rather than guaranteeing an exact count.
 */
async function chargeGenerationBudget(ctx: ToolContext, units: number): Promise<{ allowed: true; remaining: number } | { allowed: false; result: CallToolResult }> {
  const kv = ctx.env.OAUTH_KV;
  if (!kv) return { allowed: true, remaining: GENERATION_UNITS_PER_HOUR };
  const now = ctx.now();
  const hourBucket = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const userHash = (await sha256(ctx.userId)).slice(0, 24);
  const key = `rl:generation:${userHash}:${hourBucket}`;
  const used = Number.parseInt((await kv.get(key)) ?? '0', 10) || 0;
  if (used + units > GENERATION_UNITS_PER_HOUR) {
    const remaining = Math.max(0, GENERATION_UNITS_PER_HOUR - used);
    const retryAfterMinutes = 60 - now.getUTCMinutes();
    return {
      allowed: false,
      result: fail(
        `Recipe generation limit reached: ${GENERATION_UNITS_PER_HOUR} recipes per hour, ${remaining} left this hour and this request needs ${units}. `
          + `Try again in about ${retryAfterMinutes} minute(s)${remaining > 0 ? ' or ask for fewer recipes' : ''}.`,
        { limit: GENERATION_UNITS_PER_HOUR, window: '1h', remaining, requested: units, retry_after_minutes: retryAfterMinutes },
        'rate_limited',
      ),
    };
  }
  try {
    await kv.put(key, String(used + units), { expirationTtl: 3600 });
  } catch (error) {
    // KV allows about one write per second per key, so parallel calls can
    // collide. The budget caps cost; losing one increment is not worth failing for.
    console.warn('generation budget write failed', error instanceof Error ? error.message : error);
  }
  return { allowed: true, remaining: GENERATION_UNITS_PER_HOUR - used - units };
}

const SAFETY_CODES: Record<string, string> = {
  ALLERGEN_SAFETY_BLOCK: 'allergen safety',
  PROCESS_SAFETY_BLOCK: 'food-process safety',
  RECIPE_QUALITY_BLOCK: 'recipe quality',
  RECIPE_REMEDIATION_ABSTAIN: 'safety',
  allergen_safety_violation: 'allergen safety',
  process_safety_violation: 'food-process safety',
};

/** A 422 from the worker's safety gates, as an error the agent can explain and act on. */
function safetyBlocked(
  error: BackendError,
  advice = 'Try different ingredients or constraints; retrying unchanged may be blocked again.',
): CallToolResult | null {
  const code = typeof error.body?.code === 'string' ? error.body.code : '';
  if (error.status !== 422 || !SAFETY_CODES[code]) return null;
  const body = error.body ?? {};
  const allergenSummary = body.allergenSummary ?? (code === 'allergen_safety_violation' ? body.summary : undefined);
  const processSafetySummary = body.processSafetySummary ?? (code === 'process_safety_violation' ? body.summary : undefined);
  return fail(
    `The generated recipe was withheld because it failed ${SAFETY_CODES[code]} checks (${code}). Nothing unsafe was returned. `
      + advice,
    {
      safety_code: code,
      ...(allergenSummary !== undefined && allergenSummary !== null ? { allergen_summary: allergenSummary } : {}),
      ...(processSafetySummary !== undefined && processSafetySummary !== null ? { process_safety_summary: processSafetySummary } : {}),
      ...(body.qualityBar !== undefined ? { quality_bar: body.qualityBar } : {}),
      ...(body.violations !== undefined ? { violations: body.violations } : {}),
    },
    'safety_blocked',
  );
}

/** guard(), plus the worker's safety blocks mapped to `safety_blocked`. */
function generationGuard(run: () => Promise<CallToolResult>, options?: GuardOptions): Promise<CallToolResult> {
  return guard(async () => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof BackendError) {
        const blocked = safetyBlocked(error);
        if (blocked) return blocked;
        if (error.service === 'recipe-generation' && error.status === 504) {
          return fail(
            `${error.message}. Retrying generates (and charges) again; for meal_plan_generate, retry with a smaller max_meals.`,
            undefined,
            'unavailable',
          );
        }
      }
      throw error;
    }
  }, options);
}

/** Safety and provenance metadata the worker attaches, passed through verbatim. */
function safetyFields(recipe: Record<string, unknown>, response: Record<string, unknown> = {}) {
  const pick = (...values: unknown[]) => values.find((value) => value !== undefined && value !== null);
  const allergen = pick(recipe.allergenSummary, response.allergenSummary);
  const process = pick(response.processSafetySummary, recipe.processSafetySummary);
  const uncertainty = pick(response.uncertaintySummary, recipe.uncertaintySummary);
  const constraints = pick(response.appliedConstraints, recipe.appliedConstraints);
  const review = pick(response.reviewRequired, recipe.reviewRequired);
  return {
    ...(allergen !== undefined ? { allergen_summary: allergen } : {}),
    ...(process !== undefined ? { process_safety_summary: process } : {}),
    ...(uncertainty !== undefined ? { uncertainty_summary: uncertainty } : {}),
    ...(constraints !== undefined ? { applied_constraints: constraints } : {}),
    ...(review === true ? { review_required: true } : {}),
  };
}

interface PantryContext {
  items: Array<{ name: string; quantity: number | null; unit: string | null; expiresOn: string | null }>;
  note?: string;
}

const NO_PANTRY: PantryContext = { items: [] };

/** Non-expired, in-stock pantry items for the worker, expiring first. */
async function loadPantry(ctx: ToolContext): Promise<PantryContext> {
  try {
    const today = ctx.localDate();
    const pantry = await ctx.user.listPantry();
    const items = pantry
      .filter((item) => (!item.expires_on || item.expires_on >= today) && (item.quantity === null || item.quantity > 0))
      .sort((a, b) => (a.expires_on ?? '9999-12-31').localeCompare(b.expires_on ?? '9999-12-31'))
      .slice(0, 50)
      .map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit, expiresOn: item.expires_on }));
    return { items };
  } catch (error) {
    if (error instanceof BackendError && error.status === 403) {
      return { items: [], note: 'pantry:read scope not granted; generated without pantry context.' };
    }
    throw error;
  }
}

/**
 * Best-effort pantry names for elevation flavor pairings; skips silently when
 * pantry:read was not granted or the pantry read fails.
 */
async function loadOptionalPantryNames(ctx: ToolContext): Promise<string[]> {
  if (ctx.grantedScopes !== null && !ctx.grantedScopes.includes('pantry:read')) {
    return [];
  }
  try {
    const pantry = await loadPantry(ctx);
    return pantry.items.map((item) => item.name);
  } catch {
    return [];
  }
}

interface BaseRecipe {
  id?: string;
  name: string;
  description: string;
  ingredients: string[];
  instructions: string[];
  servings?: string;
  prepTime?: string;
  cookTime?: string;
  cuisine?: string;
}

/** The base recipe for adapt and pairings: a catalog id or an inline recipe. */
async function resolveBaseRecipe(recipes: RecipeApi, recipeId: string | undefined, inline: z.infer<typeof RECIPE_INPUT> | undefined): Promise<BaseRecipe> {
  if (Boolean(recipeId) === Boolean(inline)) {
    throw new ToolInputError('Give exactly one of recipe_id (a catalog recipe) or recipe (an inline recipe, e.g. from recipe_generate).');
  }
  if (recipeId) {
    const recipe = normalizeRecipe(recipeId, await recipes.get(recipeId));
    if (recipe.ingredients.length === 0) {
      throw new ToolInputError(`Recipe ${recipeId} has no ingredients to work from; pass the recipe inline instead.`);
    }
    return {
      id: recipe.id,
      name: recipe.name,
      description: recipe.description,
      ingredients: recipe.ingredients,
      instructions: recipe.instructions,
      ...(recipe.recipe_yield !== null ? { servings: String(recipe.recipe_yield) } : {}),
      ...(recipe.prep_time ? { prepTime: recipe.prep_time } : {}),
      ...(recipe.cook_time ? { cookTime: recipe.cook_time } : {}),
    };
  }
  const recipe = inline!;
  return {
    name: recipe.name,
    description: recipe.description ?? '',
    ingredients: recipe.ingredients,
    instructions: recipe.instructions ?? [],
    ...(recipe.recipe_yield !== undefined ? { servings: String(recipe.recipe_yield) } : {}),
    ...(recipe.cuisine ? { cuisine: recipe.cuisine } : {}),
  };
}

function minutes(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

function textLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'string' ? entry : isRecord(entry) ? String(entry.text ?? entry.name ?? '') : ''))
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalizeElevationChanges(value: unknown) {
  if (!Array.isArray(value)) return [];
  const changes: Array<Record<string, unknown>> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!title) continue;
    changes.push({
      category: typeof entry.category === 'string' && entry.category.trim() ? entry.category.trim() : 'technique',
      title,
      what_changed: typeof entry.whatChanged === 'string'
        ? entry.whatChanged.trim()
        : (typeof entry.what_changed === 'string' ? entry.what_changed.trim() : ''),
      why_it_works: typeof entry.whyItWorks === 'string'
        ? entry.whyItWorks.trim()
        : (typeof entry.why_it_works === 'string' ? entry.why_it_works.trim() : ''),
      ...(entry.pantryMatch === true || entry.pantry_match === true ? { pantry_match: true } : {}),
      ...(typeof entry.techniqueId === 'string' && entry.techniqueId.trim() ? { technique_id: entry.techniqueId.trim() } : {}),
    });
  }
  return changes;
}

/**
 * The copy of a generated recipe stored on a meal plan entry. Same shape the
 * app stores for auto-filled meals (useFillMealPlan), so it renders and builds
 * grocery lists like any other entry.
 */
function planSnapshot(raw: Record<string, unknown>): Record<string, unknown> | null {
  const recipe = normalizeRecipe(`ai-${crypto.randomUUID()}`, raw);
  const snapshot: Record<string, unknown> = {
    id: recipe.id,
    source: 'ai_generated',
    // The plan refuses an entry without a name.
    name: recipe.name.trim() || 'Generated recipe',
    description: recipe.description,
    image: recipe.image,
    prep_time: recipe.prep_time,
    cook_time: recipe.cook_time,
    total_time: (raw.totalTime ?? raw.total_time ?? null) as string | null,
    recipe_yield: recipe.recipe_yield,
    cuisine: typeof raw.cuisine === 'string' ? raw.cuisine : '',
    dietary: Array.isArray(raw.dietary) ? raw.dietary.filter((tag) => typeof tag === 'string') : [],
    ingredients: recipe.ingredients,
    instructions: recipe.instructions,
    appliedConstraints: raw.appliedConstraints ?? null,
    allergenSummary: raw.allergenSummary ?? null,
    processSafetySummary: raw.processSafetySummary ?? null,
  };
  // user-management-worker caps an entry at 32,000 characters; the recipe
  // itself matters more than its metadata if it is close to the cap.
  if (JSON.stringify(snapshot).length > MAX_ENTRY_CHARS) {
    snapshot.appliedConstraints = null;
    snapshot.processSafetySummary = null;
  }
  // Still too big: one entry would make the plan refuse the whole batch.
  return JSON.stringify(snapshot).length > MAX_ENTRY_CHARS ? null : snapshot;
}

/** What agents see of a generated plan recipe (no image or internal metadata). */
function planRecipeView(snapshot: Record<string, unknown>) {
  return {
    name: snapshot.name,
    description: snapshot.description,
    prep_time: snapshot.prep_time,
    cook_time: snapshot.cook_time,
    recipe_yield: snapshot.recipe_yield,
    ingredients: snapshot.ingredients,
    instructions: snapshot.instructions,
    ...(snapshot.allergenSummary ? { allergen_summary: snapshot.allergenSummary } : {}),
  };
}

interface StoredMeal {
  date: string;
  meal_type: (typeof MEAL_TYPES)[number];
  recipe: Record<string, unknown>;
}

interface StoredProposal {
  created_at: string;
  meals: StoredMeal[];
  /** Slot keys ("YYYY-MM-DD::mealType") already placed on the plan. */
  applied_slots: string[];
}

const slotKey = (meal: { date: string; meal_type: string }) => `${meal.date}::${meal.meal_type}`;

async function proposalKey(userId: string, proposalId: string): Promise<string> {
  return `mpgen:${(await sha256(userId)).slice(0, 24)}:${proposalId.toLowerCase()}`;
}

async function saveProposal(kv: KVNamespace, key: string, proposal: StoredProposal): Promise<void> {
  await kv.put(key, JSON.stringify(proposal), { expirationTtl: PROPOSAL_TTL_SECONDS });
}

/** Saves a proposal, reporting failure instead of throwing (KV refuses rapid writes to one key). */
async function trySaveProposal(store: { kv: KVNamespace; key: string } | null, proposal: StoredProposal): Promise<boolean> {
  if (!store) return false;
  try {
    await saveProposal(store.kv, store.key, proposal);
    return true;
  } catch (error) {
    console.warn('meal plan proposal write failed', error instanceof Error ? error.message : error);
    return false;
  }
}

interface PlacedMeal {
  date: string;
  meal_type: string;
  name: unknown;
}

interface ApplyResult {
  revision: number;
  added: Array<PlacedMeal & { entry_id: string | undefined }>;
  skipped_occupied?: PlacedMeal[];
  already_applied?: PlacedMeal[];
  grocery_revision?: number;
  grocery_items_added?: number;
  grocery_items_merged?: number;
  grocery_error?: string;
  grocery_items_not_added?: Array<{ name: string; quantity?: string; unit?: string }>;
  /** Whether the proposal's applied slots were stored (not returned to the agent). */
  stored?: boolean;
}

/**
 * Put proposal meals on the plan. Slots that filled up since the preview are
 * skipped, not doubled up; slots this proposal already placed are reported,
 * so a retried apply never adds a meal twice.
 */
async function applyProposal(
  ctx: ToolContext,
  proposal: StoredProposal,
  store: { kv: KVNamespace; key: string } | null,
  options: { slots?: Array<{ date: string; meal_type: string }>; expected_revision?: number; add_to_grocery_list: boolean },
): Promise<ApplyResult> {
  let meals = proposal.meals;
  if (options.slots) {
    const wanted = new Set(options.slots.map(slotKey));
    const unknown = [...wanted].filter((key) => !meals.some((meal) => slotKey(meal) === key));
    if (unknown.length > 0) {
      throw new ToolInputError(`These slots are not in the proposal: ${unknown.join(', ')}.`, { proposal_slots: meals.map(slotKey) });
    }
    meals = meals.filter((meal) => wanted.has(slotKey(meal)));
  }

  const alreadyApplied = meals.filter((meal) => proposal.applied_slots.includes(slotKey(meal)));
  const pending = meals.filter((meal) => !proposal.applied_slots.includes(slotKey(meal)));

  const plan: MealPlanDocument = await ctx.user.getMealPlan();
  const occupied = pending.filter((meal) => (plan.mealPlan[meal.date]?.[meal.meal_type] ?? []).length > 0);
  const toAdd = pending.filter((meal) => !occupied.includes(meal));

  let revision = plan.revision;
  let stored = false;
  const added: ApplyResult['added'] = [];
  let grocery: Pick<ApplyResult, 'grocery_revision' | 'grocery_items_added' | 'grocery_items_merged' | 'grocery_error' | 'grocery_items_not_added'> = {};
  if (toAdd.length > 0) {
    // The revision read above guards the occupancy check: if the plan moves
    // before this write, nothing is applied and the agent retries.
    const { document, results } = await ctx.user.patchMealPlan(
      toAdd.map((meal) => ({ op: 'add', date: meal.date, mealType: meal.meal_type, recipe: meal.recipe })),
      options.expected_revision ?? plan.revision,
    );
    revision = document.revision;
    toAdd.forEach((meal, index) => added.push({ entry_id: results[index]?.ids?.[0], date: meal.date, meal_type: meal.meal_type, name: meal.recipe.name }));

    // The meals are on the plan now. Nothing after this point may throw, or a
    // retry would look like the plan write failed. Even if this record of what
    // was applied is lost, the occupancy check stops a retry adding meals twice.
    proposal.applied_slots = [...new Set([...proposal.applied_slots, ...toAdd.map(slotKey)])];
    stored = await trySaveProposal(store, proposal);

    if (options.add_to_grocery_list) {
      try {
        const patched = await addGroceryOps(ctx.user, groceryOpsForRecipes(toAdd.map((meal) => meal.recipe)));
        if (patched) grocery = { grocery_revision: patched.revision, grocery_items_added: patched.added, grocery_items_merged: patched.merged };
      } catch (error) {
        grocery = groceryFailure(error);
      }
    }
  }

  return {
    revision,
    added,
    ...(occupied.length ? { skipped_occupied: occupied.map((meal) => ({ date: meal.date, meal_type: meal.meal_type, name: meal.recipe.name })) } : {}),
    ...(alreadyApplied.length ? { already_applied: alreadyApplied.map((meal) => ({ date: meal.date, meal_type: meal.meal_type, name: meal.recipe.name })) } : {}),
    ...grocery,
    stored,
  };
}

function applySummary(result: ApplyResult): string {
  const parts = [`Planned ${result.added.length} generated meal(s).`];
  if (result.skipped_occupied?.length) parts.push(`Skipped ${result.skipped_occupied.length} slot(s) that already have a meal.`);
  if (result.already_applied?.length) parts.push(`${result.already_applied.length} meal(s) were already on the plan from this proposal.`);
  if (typeof result.grocery_items_added === 'number') parts.push(`Added ${result.grocery_items_added} and merged ${result.grocery_items_merged} grocery item(s).`);
  if (result.grocery_error) parts.push(result.grocery_error);
  return parts.join(' ');
}

/** Adds a proposal id to an error so the agent can retry applying without generating again. */
function withProposalId(result: CallToolResult, proposalId: string): CallToolResult {
  const structured = { ...(result.structuredContent ?? {}), proposal_id: proposalId };
  const note = `The generated meals are kept: retry with proposal_id ${proposalId} instead of generating again.`;
  const [first, ...rest] = result.content;
  const text = first && first.type === 'text' ? `${first.text.split('\n\n')[0]} ${note}\n\n${JSON.stringify(structured)}` : note;
  return { ...result, content: [{ type: 'text', text }, ...rest], structuredContent: structured };
}

export const registerGenerationTools: RegisterTools = (server, ctx) => {
  const { env, userId, user, recipes, now, localDate } = ctx;

  server.registerTool('recipe_generate', {
    title: 'Generate a new recipe',
    description: `Generate a custom recipe with Seasoned's recipe AI (counts 1 toward ${GENERATION_UNITS_PER_HOUR} generated recipes per hour per user). `
      + 'Applies the user\'s saved allergies and diet, optionally builds on pantry items (expiring first), and passes allergen and food-safety checks. '
      + 'Does not save: show the user the recipe, then call recipe_save with generation_trace_id set to trace_id if they want to keep it.',
    inputSchema: {
      recipe_name: z.string().trim().min(1).max(200).optional().describe('Dish name or idea, e.g. "spicy miso ramen"'),
      ingredients: z.array(z.string().trim().min(1).max(100)).min(1).max(30).optional().describe('Specific ingredients to build around'),
      use_pantry: z.boolean().optional()
        .describe('Build around current pantry items, expiring first. Default: on only when neither recipe_name nor ingredients is given, so a named dish is not bent toward the pantry.'),
      meal_type: z.enum(MEAL_TYPES).optional(),
      ...CONSTRAINTS,
    },
    annotations: { ...WRITE, openWorldHint: false },
  }, (args) => generationGuard(async () => {
    const { recipe_name, ingredients, meal_type } = args;
    const use_pantry = args.use_pantry ?? (!recipe_name && !ingredients?.length);
    if (!recipe_name && (!ingredients || ingredients.length === 0) && !use_pantry) {
      throw new ToolInputError('Give recipe_name, ingredients, or set use_pantry: true.');
    }
    canonicalAllergens(args.allergens); // refuse unknown allergens before spending budget

    const [profile, pantry] = await Promise.all([
      loadProfile(ctx, args),
      use_pantry ? loadPantry(ctx) : Promise.resolve(NO_PANTRY),
    ]);
    const effectiveIngredients = ingredients && ingredients.length > 0
      ? ingredients
      : (!recipe_name && pantry.items.length > 0 ? pantry.items.slice(0, 8).map((item) => item.name) : undefined);
    if (!recipe_name && (!effectiveIngredients || effectiveIngredients.length === 0)) {
      throw new ToolInputError('Pantry is empty; provide recipe_name or ingredients to generate a recipe.');
    }

    const budget = await chargeGenerationBudget(ctx, 1);
    if (!budget.allowed) return budget.result;

    const generated = await recipes.generate({
      surface: 'mcp',
      ...(recipe_name ? { recipeName: recipe_name } : {}),
      ...(effectiveIngredients ? { ingredients: effectiveIngredients } : {}),
      usePantry: pantry.items.length > 0,
      prioritizeExpiring: pantry.items.length > 0,
      ...(pantry.items.length > 0 ? { pantryIngredients: pantry.items } : {}),
      ...(meal_type ? { mealType: meal_type } : {}),
      ...constraintBody(args, profile),
    });

    const rawRecipe = isRecord(generated.recipe) ? generated.recipe : generated;
    const recipe = normalizeRecipe(String(rawRecipe.id ?? 'generated'), rawRecipe);
    const traceId = [generated.traceId, rawRecipe.traceId].find((value) => typeof value === 'string' && TRACE_ID.test(value)) as string | undefined;
    const notes = [profile.note, pantry.note].filter(Boolean) as string[];

    return ok(
      `Generated "${recipe.name}" (${recipe.ingredients.length} ingredient(s), ${recipe.instructions.length} step(s)). Call recipe_save if the user wants to keep it.`
        + (profile.note ? ` Note: ${profile.note}` : ''),
      {
        recipe,
        remaining_this_hour: budget.remaining,
        ...(traceId ? { trace_id: traceId } : {}),
        ...(notes.length ? { note: notes.join(' ') } : {}),
        ...safetyFields(rawRecipe, generated),
      },
    );
  }));

  server.registerTool('recipe_adapt', {
    title: 'Adapt or elevate a recipe',
    description: 'Rework an existing recipe, keeping the dish recognizable. Takes a catalog recipe_id or an inline recipe (e.g. one recipe_generate or recipe_get returned, passed as-is). '
      + 'Give constraints (dietary, allergens, servings, max_time_minutes, equipment, skill_level, ...) to adapt it, returning each substitution and why; '
      + 'set elevate: true (or elevation_style) to improve it in place like a chef (culinary technique, flavor pairings, pantry-aware upgrades, tips), optionally within the same constraints. '
      + `Counts 1 toward ${GENERATION_UNITS_PER_HOUR} generated recipes per hour. Does not save or change the original: call recipe_save to keep the result, or recipe_note_add to record the tweak on the original.`,
    inputSchema: {
      recipe_id: z.string().trim().min(1).max(200).optional().describe('Catalog recipe id from recipes_search, recipes_cookable or recipe_get'),
      recipe: RECIPE_INPUT.optional().describe('An inline recipe instead of a catalog id'),
      elevate: z.boolean().default(false)
        .describe('Upgrade the recipe in place with culinary techniques, flavor pairings (favoring pantry items when available), equipment-aware steps, and tips'),
      elevation_style: z.enum(ELEVATION_STYLES).optional()
        .describe('Elevation style (implies elevate: true): chef_polish (default), faster_smarter, modern_precision, or restaurant_depth'),
      preserve: z.array(z.string().trim().min(1).max(80)).max(10).optional()
        .describe('What must stay the same when adapting, e.g. ["crispy skin", "the sauce"] (not with elevate)'),
      ...CONSTRAINTS,
    },
    annotations: { ...WRITE, openWorldHint: false },
  }, (args) => generationGuard(async () => {
    canonicalAllergens(args.allergens);
    const shouldElevate = args.elevate || Boolean(args.elevation_style);
    if (shouldElevate && args.preserve?.length) {
      throw new ToolInputError('preserve applies to adapting only; elevate keeps the dish and its ingredients by design. Drop preserve, or adapt first and elevate the result.');
    }
    const [base, profile, pantryNames] = await Promise.all([
      resolveBaseRecipe(recipes, args.recipe_id, args.recipe),
      loadProfile(ctx, args),
      shouldElevate ? loadOptionalPantryNames(ctx) : Promise.resolve([] as string[]),
    ]);
    if (!shouldElevate && !hasExplicitConstraint(args) && !args.preserve?.length && !profileHasConstraints(profile)) {
      throw new ToolInputError('Say what to adapt for (dietary, allergens, exclude_ingredients, servings, max_time_minutes, equipment, skill_level, spice_level or cuisine), or set elevate: true to improve the recipe.');
    }

    const budget = await chargeGenerationBudget(ctx, 1);
    if (!budget.allowed) return budget.result;

    if (shouldElevate) {
      const { culinaryProfile, ...constraints } = constraintBody(args, profile);
      let response: Record<string, unknown>;
      try {
        response = await recipes.elevate({
          baseRecipe: base,
          ...(args.elevation_style ? { elevationStyle: args.elevation_style } : {}),
          ...(culinaryProfile ? { culinaryProfile } : {}),
          constraints,
          ...(pantryNames.length ? { pantryIngredients: pantryNames } : {}),
        });
      } catch (error) {
        // Elevate keeps the recipe's ingredients, so an ingredient the user
        // can't eat usually gets it blocked; the fix is to adapt first.
        const blocked = error instanceof BackendError
          ? safetyBlocked(error, 'If the recipe uses something the user must avoid, call recipe_adapt for that constraint first, then elevate the adapted recipe.')
          : null;
        if (blocked) return blocked;
        throw error;
      }
      const rawRecipe = isRecord(response.recipe) ? response.recipe : {};
      const recipe = normalizeRecipe(`elevated-${crypto.randomUUID()}`, rawRecipe);
      const elevated = rawRecipe.elevationFailed !== true;
      const meta = isRecord(response.elevationMetadata)
        ? response.elevationMetadata
        : (isRecord(rawRecipe.elevationMetadata) ? rawRecipe.elevationMetadata : null);
      const elevationStyle = typeof rawRecipe.elevationStyle === 'string' && rawRecipe.elevationStyle.trim()
        ? rawRecipe.elevationStyle.trim()
        : (typeof meta?.style === 'string' ? meta.style : undefined);
      const elevationSummary = typeof rawRecipe.elevationSummary === 'string' && rawRecipe.elevationSummary.trim()
        ? rawRecipe.elevationSummary.trim()
        : undefined;
      const elevationChanges = normalizeElevationChanges(rawRecipe.elevationChanges);
      const traceId = [response.traceId, rawRecipe.traceId, meta?.traceId].find((value) => typeof value === 'string' && TRACE_ID.test(value)) as string | undefined;
      return ok(
        (elevated ? `Elevated "${base.name}" into "${recipe.name}".` : `Could not elevate "${base.name}".`)
          + ' Call recipe_save if the user wants to keep it.'
          + (profile.note ? ` Note: ${profile.note}` : ''),
        {
          recipe,
          adapted_from: base.id ?? null,
          elevated,
          ...(elevationStyle ? { elevation_style: elevationStyle } : {}),
          ...(elevationSummary ? { elevation_summary: elevationSummary } : {}),
          ...(elevationChanges.length ? { elevation_changes: elevationChanges } : {}),
          tips: textLines(rawRecipe.tips),
          remaining_this_hour: budget.remaining,
          ...(traceId ? { trace_id: traceId } : {}),
          ...(profile.note ? { note: profile.note } : {}),
          ...safetyFields(rawRecipe, response),
        },
      );
    }

    const response = await recipes.adapt({
      baseRecipe: base,
      ...constraintBody(args, profile),
      ...(args.preserve ? { preserve: args.preserve } : {}),
    });
    const rawRecipe = isRecord(response.recipe) ? response.recipe : {};
    // The worker copies the base recipe's fields, id included. An adaptation is
    // a new, unsaved recipe: reusing the id would make meal_plan_add or
    // recipe_note_add act on the original.
    const recipe = normalizeRecipe(`adapted-${crypto.randomUUID()}`, rawRecipe);
    const substitutions = Array.isArray(rawRecipe.substitutions)
      ? rawRecipe.substitutions.filter(isRecord).map((sub) => ({ from: String(sub.from ?? ''), to: String(sub.to ?? ''), reason: String(sub.reason ?? '') }))
      : [];
    const adaptationNotes = textLines(rawRecipe.adaptationNotes);

    return ok(
      `Adapted "${base.name}" into "${recipe.name}" with ${substitutions.length} substitution(s). Call recipe_save if the user wants to keep it.`
        + (profile.note ? ` Note: ${profile.note}` : ''),
      {
        recipe,
        adapted_from: base.id ?? null,
        substitutions,
        adaptation_notes: adaptationNotes,
        remaining_this_hour: budget.remaining,
        ...(profile.note ? { note: profile.note } : {}),
        ...safetyFields(rawRecipe, response),
      },
    );
  }));

  server.registerTool('recipe_pairings', {
    title: 'Suggest sides for a dish',
    description: 'Suggest a complete meal around a dish: a vegetable side, a starch and a sauce, each a short recipe with ingredients and steps, '
      + 'chosen to suit the dish. Allergens in excluded_allergens are checked against each side\'s ingredient list (not its steps); any in unverified_allergens are only matched by exact word, so check those sides with the user. '
      + 'Takes a catalog recipe_id or an inline recipe. '
      + `Counts 1 toward ${GENERATION_UNITS_PER_HOUR} generated recipes per hour.`,
    inputSchema: {
      recipe_id: z.string().trim().min(1).max(200).optional().describe('Catalog recipe id of the main dish'),
      recipe: RECIPE_INPUT.optional().describe('An inline main dish instead of a catalog id'),
      allergens: CONSTRAINTS.allergens,
      use_profile: CONSTRAINTS.use_profile,
    },
    // Changes no user data, but spends the shared generation budget.
    annotations: { ...WRITE, openWorldHint: false },
  }, (args) => generationGuard(async () => {
    const explicit = canonicalAllergens(args.allergens);
    const [base, profile] = await Promise.all([
      resolveBaseRecipe(recipes, args.recipe_id, args.recipe),
      // Pairings screen sides by text match, so a custom saved allergy still
      // excludes sides that mention it rather than blocking every pairing.
      loadProfile(ctx, { ...args, allowUnverifiable: true }),
    ]);

    const budget = await chargeGenerationBudget(ctx, 1);
    if (!budget.allowed) return budget.result;

    const hardAllergens = [...new Set([...profile.allergens, ...explicit])];
    const response = await recipes.pairings({
      heroRecipe: base,
      hardAllergens,
      ...(profile.profile ? { culinaryProfile: { ...profile.profile, hard_allergens: hardAllergens } } : {}),
    });
    const sides = (Array.isArray(response.sides) ? response.sides : []).filter(isRecord).map((side) => ({
      type: String(side.type ?? 'side'),
      name: String(side.name ?? 'Side'),
      description: String(side.description ?? ''),
      prep_minutes: minutes(side.prepMinutes),
      cook_minutes: minutes(side.cookMinutes),
      ingredients: textLines(side.ingredients),
      instructions: textLines(side.instructions),
    }));

    // Only the allergen graph's allergens are verified. Custom saved ones are
    // screened by the ingredient text containing the exact word, which misses
    // plurals ("tomato" vs "tomatoes") and foods that contain them.
    const verified = hardAllergens.filter((allergen) => (HARD_ALLERGENS as readonly string[]).includes(allergen));
    const unverified = hardAllergens.filter((allergen) => !(HARD_ALLERGENS as readonly string[]).includes(allergen));
    const warning = unverified.length
      ? `These sides were NOT verified safe for the user's saved allerg${unverified.length > 1 ? 'ies' : 'y'} ${unverified.join(', ')}: `
        + 'they were only screened for that exact word in the ingredients. Go through every ingredient with the user before suggesting them.'
      : undefined;
    return ok(
      `${sides.length} pairing(s) for "${base.name}": ${sides.map((side) => side.name).join(', ') || 'none'}.`
        + (warning ? ` WARNING: ${warning}` : '')
        + (profile.note ? ` Note: ${profile.note}` : ''),
      {
        main_dish: base.name,
        sides,
        method: response.method === 'curated' ? 'curated' : 'generated',
        excluded_allergens: verified,
        ...(unverified.length ? { unverified_allergens: unverified, warning } : {}),
        remaining_this_hour: budget.remaining,
        ...(profile.note ? { note: profile.note } : {}),
      },
    );
  }));

  server.registerTool('meal_plan_generate', {
    title: 'Auto-fill the meal plan',
    description: `Fill empty meal plan slots with newly generated recipes (at most ${MAX_PLAN_MEALS} per call; each counts toward ${GENERATION_UNITS_PER_HOUR} generated recipes per hour). `
      + 'Two-step: by default it only previews, returning the recipes and a proposal_id; show the user, then call again with proposal_id (and optionally a subset of slots) to put them on the plan without generating again. '
      + 'Set apply: true to generate and plan in one call. Slots that already have a meal are never overwritten. '
      + 'Generated recipes live on the plan only (recipe_get cannot read them); call recipe_save for any the user wants in their catalog.',
    inputSchema: {
      proposal_id: UUID.optional().describe('Apply a previewed proposal; generation inputs are ignored'),
      slots: z.array(z.object({ date: DATE, meal_type: z.enum(MEAL_TYPES) })).min(1).max(MAX_PLAN_MEALS).optional()
        .describe('With proposal_id: apply only these slots of the proposal'),
      from: DATE.optional().describe('First day to fill (YYYY-MM-DD), default today'),
      days: z.number().int().min(1).max(7).default(7).describe('How many days from `from` to consider (1–7, default 7)'),
      meal_types: z.array(z.enum(MEAL_TYPES)).min(1).max(4).default(['dinner']).describe('Which meals to fill (default ["dinner"])'),
      max_meals: z.number().int().min(1).max(MAX_PLAN_MEALS).default(MAX_PLAN_MEALS)
        .describe(`Generate at most this many meals, earliest empty slots first (1–${MAX_PLAN_MEALS})`),
      use_pantry: z.boolean().default(false).describe('Build meals around pantry items, expiring first (default false)'),
      apply: z.boolean().default(false).describe('Put the generated meals on the plan in this call instead of previewing'),
      add_to_grocery_list: z.boolean().default(false).describe('When meals are placed on the plan, also add their ingredients to the grocery list'),
      expected_revision: z.number().int().min(0).optional()
        .describe('The plan revision you last read; if the plan has changed since, nothing is placed and the current plan is returned'),
      ...CONSTRAINTS,
    },
    annotations: { ...WRITE, openWorldHint: false },
  }, (args) => generationGuard(async () => {
    const kv = env.OAUTH_KV;

    if (args.proposal_id) {
      if (!kv) throw new ToolInputError('Meal plan proposals are not available on this deployment; call with apply: true instead.', undefined, 'unavailable');
      const key = await proposalKey(userId, args.proposal_id);
      const stored = await kv.get(key);
      if (!stored) {
        throw new ToolInputError('That proposal has expired or does not exist. Generate a new one (call without proposal_id).', undefined, 'not_found');
      }
      const proposal = JSON.parse(stored) as StoredProposal;
      const { stored: _stored, ...result } = await applyProposal(ctx, proposal, { kv, key }, args);
      return ok(applySummary(result), { proposal_id: args.proposal_id, ...result });
    }
    if (args.slots) throw new ToolInputError('slots only applies with proposal_id.');

    canonicalAllergens(args.allergens);
    const start = args.from ?? localDate();
    const [plan, profile, pantry] = await Promise.all([
      user.getMealPlan(),
      loadProfile(ctx, args),
      args.use_pantry ? loadPantry(ctx) : Promise.resolve(NO_PANTRY),
    ]);

    const targets: Array<{ date: string; meal_type: (typeof MEAL_TYPES)[number] }> = [];
    const mealTypes = MEAL_TYPES.filter((type) => args.meal_types.includes(type));
    for (let offset = 0; offset < args.days; offset++) {
      const date = addDays(start, offset);
      for (const mealType of mealTypes) {
        if ((plan.mealPlan[date]?.[mealType] ?? []).length === 0) targets.push({ date, meal_type: mealType });
      }
    }
    const chosen = targets.slice(0, args.max_meals);
    if (chosen.length === 0) {
      return ok(`Every ${mealTypes.join('/')} slot from ${start} to ${addDays(start, args.days - 1)} already has a meal; nothing to generate.`, { revision: plan.revision, meals: [] });
    }

    const budget = await chargeGenerationBudget(ctx, chosen.length);
    if (!budget.allowed) return budget.result;

    const { culinaryProfile, ...overrides } = constraintBody(args, profile);
    let response: Record<string, unknown>;
    try {
      response = await recipes.fillMealPlan({
        slots: chosen.map(slotKey),
        ...(culinaryProfile ? { culinaryProfile } : {}),
        overrides,
        usePantry: pantry.items.length > 0,
        prioritizeExpiring: pantry.items.length > 0,
        pantryIngredients: pantry.items,
        generateImage: false,
      });
    } catch (error) {
      // Every slot failed: say why per slot rather than one opaque rejection.
      if (error instanceof BackendError && error.body?.code === 'FILL_FAILED') {
        const warnings = (Array.isArray(error.body.warnings) ? error.body.warnings : []).filter(isRecord)
          .map((warning) => ({ slot: String(warning.slot ?? ''), code: String(warning.code ?? ''), message: String(warning.message ?? '') }));
        // Classify by each slot's reason: the worker answers 502 when safety
        // blocks and remediation abstentions are mixed with other failures.
        const blocked = warnings.length > 0 && warnings.every((warning) => Boolean(SAFETY_CODES[warning.code]));
        return fail(
          blocked
            ? 'No meals could be generated: every recipe was withheld by the safety checks. Try different constraints.'
            : 'No meals could be generated because the recipe service failed. This may be temporary; retrying once is reasonable.',
          { warnings },
          blocked ? 'safety_blocked' : 'unavailable',
        );
      }
      throw error;
    }

    const warnings = (Array.isArray(response.warnings) ? response.warnings : []).filter(isRecord)
      .map((warning) => ({ slot: String(warning.slot ?? ''), code: String(warning.code ?? ''), message: String(warning.message ?? '') }));
    const meals: StoredMeal[] = [];
    for (const meal of (Array.isArray(response.meals) ? response.meals : []).filter(isRecord)) {
      if (!isRecord(meal.recipe) || !chosen.some((slot) => slot.date === meal.date && slot.meal_type === meal.mealType)) continue;
      const recipe = planSnapshot(meal.recipe);
      if (!recipe) {
        warnings.push({ slot: `${meal.date}::${meal.mealType}`, code: 'RECIPE_TOO_LARGE', message: 'The generated recipe is too long to store on the meal plan.' });
        continue;
      }
      meals.push({ date: String(meal.date), meal_type: meal.mealType as StoredMeal['meal_type'], recipe });
    }
    const notes = [profile.note, pantry.note].filter(Boolean) as string[];
    const common = {
      remaining_this_hour: budget.remaining,
      ...(warnings.length ? { warnings } : {}),
      ...(targets.length > chosen.length ? { more_empty_slots: targets.length - chosen.length } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
    const noteSuffix = profile.note ? ` Note: ${profile.note}` : '';
    if (meals.length === 0) {
      return fail(`No meals could be generated.${noteSuffix}`, common, 'unavailable');
    }

    const proposalId = kv ? crypto.randomUUID() : null;
    const proposal: StoredProposal = { created_at: now().toISOString(), meals, applied_slots: [] };
    const store = kv && proposalId ? { kv, key: await proposalKey(userId, proposalId) } : null;

    if (args.apply) {
      // Applying writes the proposal once, afterwards: KV refuses a second
      // write to the same key within about a second.
      try {
        const { stored: kept, ...result } = await applyProposal(ctx, proposal, store, args);
        return ok(applySummary(result) + noteSuffix, {
          ...(kept ? { proposal_id: proposalId } : {}),
          ...result,
          meals: meals.map((meal) => ({ date: meal.date, meal_type: meal.meal_type, recipe: planRecipeView(meal.recipe) })),
          ...common,
        });
      } catch (error) {
        const result = fromError(error, { formatConflict: formatMealPlanConflict });
        // Offer a retry by proposal_id only when retrying can succeed.
        const retryable = error instanceof BackendError && (error.status === 409 || error.status >= 500);
        return retryable && proposalId && await trySaveProposal(store, proposal) ? withProposalId(result, proposalId) : result;
      }
    }

    if (store) {
      try {
        await saveProposal(store.kv, store.key, proposal);
      } catch {
        throw new ToolInputError('The meals were generated but could not be stored for review. Call again with apply: true to generate and plan in one step.', undefined, 'unavailable');
      }
    }

    return ok(
      `Generated ${meals.length} meal(s) for review; nothing is on the plan yet.`
        + (proposalId ? ` Call meal_plan_generate with proposal_id ${proposalId} to plan them.` : ' Call again with apply: true to plan them.')
        + noteSuffix,
      {
        ...(proposalId ? { proposal_id: proposalId, expires_in_hours: PROPOSAL_TTL_SECONDS / 3600 } : {}),
        meals: meals.map((meal) => ({ date: meal.date, meal_type: meal.meal_type, recipe: planRecipeView(meal.recipe) })),
        ...common,
      },
    );
  }, { formatConflict: formatMealPlanConflict }));
};
