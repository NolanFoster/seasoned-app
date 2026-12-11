import { z } from 'zod';
import { BackendError } from '../backend';
import { fail, guard, isRecord, ok, ToolInputError } from '../result';
import {
  decodeHtmlEntities,
  isoDate,
  normalizeName,
  PANTRY_STAPLES,
  pantryNamesMatch,
  parseIngredientLine,
  sha256,
  truncateWords,
} from '../text';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

const MAX_GENERATIONS_PER_HOUR = 10;

function slugify(value: string): string {
  return normalizeName(value).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'recipe';
}

/** Fixed-window per-user hourly rate limit in OAUTH_KV (when bound). */
async function checkGenerateRateLimit(kv: KVNamespace | undefined, userId: string, now: Date): Promise<{ allowed: boolean; remaining: number }> {
  if (!kv) return { allowed: true, remaining: MAX_GENERATIONS_PER_HOUR };
  const hourBucket = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const userHash = (await sha256(userId)).slice(0, 24);
  const key = `rl:recipe_generate:${userHash}:${hourBucket}`;
  const raw = await kv.get(key);
  const count = raw ? Number.parseInt(raw, 10) || 0 : 0;
  if (count >= MAX_GENERATIONS_PER_HOUR) {
    return { allowed: false, remaining: 0 };
  }
  await kv.put(key, String(count + 1), { expirationTtl: 3600 });
  return { allowed: true, remaining: MAX_GENERATIONS_PER_HOUR - (count + 1) };
}

/** Ingredient lines may be strings or schema.org-style objects; reduce them to text. */
function lines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (isRecord(entry)) return String(entry.text ?? entry.name ?? '');
      return '';
    })
    .map((line) => decodeHtmlEntities(line).trim())
    .filter(Boolean);
}

/**
 * One recipe shape for agents, whatever field names the stored record uses
 * (the catalog mixes title/name, prepTime/prep_time, ...). Matches the display
 * shape the app keeps in meal plan entries, so plan entries added by an agent
 * render and build grocery lists like any other.
 */
export function normalizeRecipe(id: string, raw: Record<string, unknown>) {
  return {
    id,
    name: decodeHtmlEntities(String(raw.name ?? raw.title ?? 'Untitled')),
    description: decodeHtmlEntities(String(raw.description ?? '')),
    image: String(raw.image ?? raw.imageUrl ?? raw.image_url ?? ''),
    prep_time: (raw.prepTime ?? raw.prep_time ?? null) as string | null,
    cook_time: (raw.cookTime ?? raw.cook_time ?? null) as string | null,
    recipe_yield: (raw.servings ?? raw.recipeYield ?? raw.recipe_yield ?? null) as string | number | null,
    ingredients: lines(raw.ingredients ?? raw.recipeIngredient),
    instructions: lines(raw.instructions ?? raw.recipeInstructions),
    source_url: String(raw.url ?? raw.source_url ?? ''),
  };
}

export const registerRecipeTools: RegisterTools = (server, { env, userId, user, recipes, now }) => {
  server.registerTool('recipes_search', {
    title: 'Search or browse recipes',
    description: 'Search the Seasoned recipe catalog by words in the title, ingredients or tags, or omit/leave query blank to browse recent recipes with limit and offset. '
      + 'Returns recipe ids for recipe_get and meal_plan_add.',
    inputSchema: {
      query: z.string().max(200).optional()
        .describe('Search terms (up to 200 chars); omit or pass blank to browse recent recipes'),
      limit: z.number().int().min(1).max(100).default(10).describe('Maximum results to return (1–100, default 10)'),
      offset: z.number().int().min(0).max(500).default(0).describe('Pagination offset when browsing without query (0–500, default 0)'),
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
  }, ({ query, limit, offset }) => guard(async () => {
    const trimmed = query?.trim() ?? '';
    const rawNodes = trimmed ? await recipes.search(trimmed, limit) : await recipes.list(limit, offset);
    const results = rawNodes.map((node) => {
      const properties = isRecord(node.properties) ? node.properties : {};
      return {
        id: String(node.id),
        name: decodeHtmlEntities(String(properties.title ?? properties.name ?? 'Untitled')),
        ...(properties.description ? { description: truncateWords(String(properties.description), 300) } : {}),
      };
    });
    return ok(`${results.length} recipe(s) found.`, { recipes: results });
  }));

  server.registerTool('recipe_get', {
    title: 'Get a recipe',
    description: 'Read one recipe in full: ingredients, steps, times and servings.',
    inputSchema: { id: z.string().trim().min(1).max(200) },
    annotations: READ_ONLY,
  }, ({ id }) => guard(async () => {
    const recipe = normalizeRecipe(id, await recipes.get(id));
    return ok(`${recipe.name}: ${recipe.ingredients.length} ingredient(s), ${recipe.instructions.length} step(s).`, { recipe });
  }));

  server.registerTool('recipes_cookable', {
    title: 'Find cookable recipes from pantry',
    description: 'Find catalog recipes that best match what is currently in the user\'s pantry, ranked by fewest missing ingredients and prioritizing items expiring within 7 days.',
    inputSchema: {
      query: z.string().max(200).optional().describe('Optional search term (e.g. "chicken", "pasta"); omit to scan recent catalog recipes'),
      max_missing: z.number().int().min(0).max(20).default(3).describe('Maximum missing non-staple ingredients allowed (0–20, default 3)'),
      prefer_expiring: z.boolean().default(true).describe('Boost recipes that use pantry items expiring within 7 days (default true)'),
      limit: z.number().int().min(1).max(25).default(8).describe('Maximum matching recipes to return (1–25, default 8)'),
    },
    annotations: READ_ONLY,
  }, ({ query, max_missing, prefer_expiring, limit }) => guard(async () => {
    const trimmed = query?.trim() ?? '';
    const [pantry, candidates] = await Promise.all([
      user.listPantry(),
      trimmed ? recipes.search(trimmed, 30) : recipes.list(30, 0),
    ]);
    const today = isoDate(0, now());
    const expiringCutoff = isoDate(7, now());
    const usablePantry = pantry.filter((item) => (!item.expires_on || item.expires_on >= today) && (item.quantity === null || item.quantity > 0));
    const expiringItems = usablePantry.filter((item) => item.expires_on !== null && item.expires_on <= expiringCutoff);

    const scored = candidates
      .map((node) => {
        const props = isRecord(node.properties) ? node.properties : {};
        const rawIngredients = lines(props.ingredients ?? props.recipeIngredient);
        if (rawIngredients.length === 0) return null;

        const missing: string[] = [];
        const expiringUsed = new Set<string>();
        let ownedCount = 0;

        for (const rawIng of rawIngredients) {
          const parsed = parseIngredientLine(rawIng);
          const norm = normalizeName(parsed.name);
          if (!norm || PANTRY_STAPLES.has(norm)) continue;
          const matches = usablePantry.filter((item) => pantryNamesMatch(parsed.name, item.name));
          if (matches.length > 0) {
            ownedCount += 1;
            for (const match of matches) {
              if (match.expires_on && match.expires_on <= expiringCutoff) expiringUsed.add(match.name);
            }
          } else {
            missing.push(parsed.name);
          }
        }

        if (ownedCount + missing.length === 0 || missing.length > max_missing) return null;
        return {
          id: String(node.id),
          name: decodeHtmlEntities(String(props.title ?? props.name ?? 'Untitled')),
          ...(props.description ? { description: truncateWords(String(props.description), 200) } : {}),
          owned_count: ownedCount,
          missing_count: missing.length,
          missing_ingredients: missing,
          expiring_used: [...expiringUsed],
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => {
        if (prefer_expiring) {
          const aExp = a.expiring_used.length > 0 ? 0 : 1;
          const bExp = b.expiring_used.length > 0 ? 0 : 1;
          if (aExp !== bExp) return aExp - bExp;
        }
        if (a.missing_count !== b.missing_count) return a.missing_count - b.missing_count;
        if (b.expiring_used.length !== a.expiring_used.length) return b.expiring_used.length - a.expiring_used.length;
        return b.owned_count - a.owned_count;
      })
      .slice(0, limit);

    return ok(
      `${scored.length} cookable recipe(s) found (max ${max_missing} missing ingredient(s)).`,
      {
        recipes: scored,
        expiring_pantry_items: expiringItems.map((item) => ({ id: item.id, name: item.name, expires_on: item.expires_on })),
      },
    );
  }));

  server.registerTool('recipe_save', {
    title: 'Save a new recipe',
    description: 'Save a new recipe to the Seasoned catalog (never overwrites an existing recipe; calling twice with the same recipe is idempotent). '
      + 'Use recipe_note_add to record personal tweaks to existing catalog recipes.',
    inputSchema: {
      name: z.string().trim().min(1).max(200),
      description: z.string().trim().max(2000).optional(),
      ingredients: z.array(z.string().trim().min(1).max(300)).min(1).max(100),
      instructions: z.array(z.string().trim().min(1).max(2000)).min(1).max(100),
      prep_time: z.string().trim().max(80).optional(),
      cook_time: z.string().trim().max(80).optional(),
      recipe_yield: z.union([z.string().trim().min(1).max(80), z.number().positive().max(200)]).optional(),
      source_url: z.string().url().max(500).optional().describe('Optional canonical URL; if omitted a deterministic Seasoned MCP URL is generated'),
      tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
      cuisine: z.string().trim().max(80).optional(),
      image: z.string().url().max(500).optional(),
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ name, description, ingredients, instructions, prep_time, cook_time, recipe_yield, source_url, tags, cuisine, image }) => guard(async () => {
    const hash = (await sha256(JSON.stringify({ name: normalizeName(name), ingredients }))).slice(0, 12);
    const url = source_url ?? `https://seasoned.app/mcp/${slugify(name)}-${hash}`;
    const saved = await recipes.save({
      url,
      title: name,
      description: description ?? '',
      ingredients,
      instructions,
      prepTime: prep_time ?? null,
      cookTime: cook_time ?? null,
      servings: recipe_yield !== undefined ? String(recipe_yield) : null,
      tags: tags ?? [],
      cuisine: cuisine ?? '',
      imageUrl: image ?? '',
      source: 'mcp_agent',
    });
    return ok(
      saved.alreadySaved ? `${name} is already saved in Seasoned.` : `Saved ${name} to Seasoned.`,
      { recipe_id: saved.id, already_saved: saved.alreadySaved, url, name },
    );
  }));

  server.registerTool('recipe_generate', {
    title: 'Generate a new recipe',
    description: 'Generate a custom recipe with Seasoned\'s recipe AI (rate-limited to 10/hour per user). '
      + 'Optionally uses non-expired pantry items (prioritizing expiring ones) and enforces dietary/allergen safety checks. '
      + 'Does not save automatically — show the user the recipe and call recipe_save if they want to keep it.',
    inputSchema: {
      recipe_name: z.string().trim().min(1).max(200).optional().describe('Dish name or idea, e.g. "spicy miso ramen"'),
      ingredients: z.array(z.string().trim().min(1).max(100)).min(1).max(30).optional().describe('Specific ingredients to build around'),
      use_pantry: z.boolean().default(true).describe('Include current non-expired pantry items and prioritize expiring items (default true)'),
      dietary: z.array(z.string().trim().min(1).max(60)).max(10).optional().describe('Dietary preferences, e.g. ["vegetarian", "gluten-free"]'),
      allergens: z.array(z.string().trim().min(1).max(60)).max(15).optional().describe('Hard allergens to strictly avoid, e.g. ["peanuts", "shellfish"]'),
      cuisine: z.string().trim().max(80).optional(),
      max_time_minutes: z.number().int().min(5).max(480).optional(),
      servings: z.number().int().min(1).max(24).optional(),
      notes: z.string().trim().max(500).optional().describe('Extra preferences, flavor profile, or equipment constraints'),
    },
    annotations: WRITE,
  }, ({ recipe_name, ingredients, use_pantry, dietary, allergens, cuisine, max_time_minutes, servings, notes }) => guard(async () => {
    if (!recipe_name && (!ingredients || ingredients.length === 0) && !use_pantry) {
      throw new ToolInputError('Give recipe_name, ingredients, or set use_pantry: true.');
    }

    const rateLimit = await checkGenerateRateLimit(env.OAUTH_KV, userId, now());
    if (!rateLimit.allowed) {
      return fail(
        `Recipe generation rate limit reached (${MAX_GENERATIONS_PER_HOUR} per hour). Try again next hour.`,
        { limit: MAX_GENERATIONS_PER_HOUR, window: '1h' },
        'rate_limited',
      );
    }

    let pantryIngredients: Array<{ name: string; quantity: number | null; unit: string | null; expiresOn: string | null }> = [];
    let pantrySkippedReason: string | undefined;
    if (use_pantry) {
      try {
        const today = isoDate(0, now());
        const pantry = await user.listPantry();
        pantryIngredients = pantry
          .filter((item) => (!item.expires_on || item.expires_on >= today) && (item.quantity === null || item.quantity > 0))
          .slice(0, 50)
          .map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit, expiresOn: item.expires_on }));
      } catch (error) {
        if (error instanceof BackendError && error.status === 403) {
          pantrySkippedReason = 'pantry:read scope not granted; generated without pantry context.';
        } else {
          throw error;
        }
      }
    }

    const effectiveIngredients = ingredients && ingredients.length > 0
      ? ingredients
      : (!recipe_name && pantryIngredients.length > 0 ? pantryIngredients.slice(0, 8).map((item) => item.name) : undefined);

    if (!recipe_name && (!effectiveIngredients || effectiveIngredients.length === 0)) {
      throw new ToolInputError('Pantry is empty; provide recipe_name or ingredients to generate a recipe.');
    }

    const generated = await recipes.generate({
      ...(recipe_name ? { recipeName: recipe_name } : {}),
      ...(effectiveIngredients ? { ingredients: effectiveIngredients } : {}),
      usePantry: pantryIngredients.length > 0,
      prioritizeExpiring: pantryIngredients.length > 0,
      ...(pantryIngredients.length > 0 ? { pantryIngredients } : {}),
      ...(dietary ? { dietary } : {}),
      ...(allergens ? { hardAllergens: allergens, allergens } : {}),
      ...(cuisine ? { cuisine } : {}),
      ...(max_time_minutes ? { maxTimeMinutes: max_time_minutes } : {}),
      ...(servings ? { servings } : {}),
      ...(notes ? { notes, additionalNotes: notes } : {}),
    });

    const rawRecipe = isRecord(generated.recipe) ? generated.recipe : generated;
    const recipe = normalizeRecipe(String(rawRecipe.id ?? 'generated'), rawRecipe);

    return ok(
      `Generated "${recipe.name}" (${recipe.ingredients.length} ingredient(s), ${recipe.instructions.length} step(s)). Call recipe_save if the user wants to keep it.`,
      {
        recipe,
        remaining_this_hour: rateLimit.remaining,
        ...(pantrySkippedReason ? { note: pantrySkippedReason } : {}),
        ...(rawRecipe.allergenSummary !== undefined ? { allergen_summary: rawRecipe.allergenSummary } : {}),
        ...(generated.processSafetySummary !== undefined ? { process_safety_summary: generated.processSafetySummary } : {}),
        ...(generated.uncertaintySummary !== undefined ? { uncertainty_summary: generated.uncertaintySummary } : {}),
        ...(generated.appliedConstraints !== undefined ? { applied_constraints: generated.appliedConstraints } : {}),
      },
    );
  }));

  server.registerTool('recipe_notes_list', {
    title: 'List recipe notes',
    description: 'The user\'s private notes on recipes (tweaks, ratings, reminders), optionally for one recipe.',
    inputSchema: { recipe_id: z.string().trim().min(1).max(200).optional() },
    annotations: READ_ONLY,
  }, ({ recipe_id }) => guard(async () => {
    const notes = await user.listRecipeNotes(recipe_id);
    return ok(`${notes.length} note(s).`, { notes });
  }));

  server.registerTool('recipe_note_add', {
    title: 'Add a recipe note',
    description: 'Save a private note on a recipe for this user, e.g. a substitution that worked. '
      + 'This is how to record changes to a recipe: the shared recipe itself is never edited.',
    inputSchema: {
      recipe_id: z.string().trim().min(1).max(200),
      body: z.string().trim().min(1).max(4000),
      recipe_title: z.string().trim().min(1).max(300).optional().describe('Optional display title of the recipe'),
      title: z.string().trim().min(1).max(300).optional().describe('Alias for recipe_title'),
    },
    annotations: WRITE,
  }, ({ recipe_id, body, recipe_title, title }) => guard(async () => {
    const resolvedTitle = recipe_title ?? title;
    const note = await user.addRecipeNote({ recipe_id, body, ...(resolvedTitle ? { recipe_title: resolvedTitle } : {}) });
    return ok('Note saved.', { note });
  }));

  server.registerTool('recipe_note_update', {
    title: 'Update a recipe note',
    description: 'Edit the body or recipe_title of one of the user\'s private recipe notes by note id.',
    inputSchema: {
      id: z.number().int().positive().describe('Note id from recipe_notes_list or recipe_note_add'),
      body: z.string().trim().min(1).max(4000).optional(),
      recipe_title: z.string().trim().min(1).max(300).optional().describe('Updated recipe title label'),
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ id, body, recipe_title }) => guard(async () => {
    const fields: { body?: string; recipe_title?: string } = {};
    if (body !== undefined) fields.body = body;
    if (recipe_title !== undefined) fields.recipe_title = recipe_title;
    if (Object.keys(fields).length === 0) throw new ToolInputError('Give body or recipe_title to update.');
    const note = await user.updateRecipeNote(id, fields);
    return ok('Note updated.', { note });
  }));

  server.registerTool('recipe_note_delete', {
    title: 'Delete a recipe note',
    description: 'Delete one of the user\'s private recipe notes by note id.',
    inputSchema: {
      id: z.number().int().positive().describe('Note id from recipe_notes_list or recipe_note_add'),
    },
    annotations: DESTRUCTIVE,
  }, ({ id }) => guard(async () => {
    await user.deleteRecipeNote(id);
    return ok(`Deleted note ${id}.`, { deleted_id: id });
  }));
};
