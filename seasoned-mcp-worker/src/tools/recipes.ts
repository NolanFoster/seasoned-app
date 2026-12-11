import { z } from 'zod';
import { guard, isRecord, ok, ToolInputError } from '../result';
import { decodeHtmlEntities, truncateWords } from '../text';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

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

export const registerRecipeTools: RegisterTools = (server, { user, recipes }) => {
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
