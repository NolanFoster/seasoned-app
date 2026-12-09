import { z } from 'zod';
import { guard, isRecord, ok } from '../result';
import { READ_ONLY, WRITE, type RegisterTools } from './context';

/** Ingredient lines may be strings or schema.org-style objects; reduce them to text. */
function lines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (isRecord(entry)) return String(entry.text ?? entry.name ?? '');
      return '';
    })
    .map((line) => line.trim())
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
    name: String(raw.name ?? raw.title ?? 'Untitled'),
    description: String(raw.description ?? ''),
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
    title: 'Search recipes',
    description: 'Search the Seasoned recipe catalog by words in the title, ingredients or tags. Returns recipe ids for recipe_get and meal_plan_add.',
    inputSchema: {
      query: z.string().trim().min(1).max(200),
      limit: z.number().int().min(1).max(25).default(10),
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
  }, ({ query, limit }) => guard(async () => {
    const results = (await recipes.search(query, limit)).map((node) => {
      const properties = isRecord(node.properties) ? node.properties : {};
      return {
        id: String(node.id),
        name: String(properties.title ?? properties.name ?? 'Untitled'),
        ...(properties.description ? { description: String(properties.description).slice(0, 300) } : {}),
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
      title: z.string().trim().min(1).max(300).optional(),
    },
    annotations: WRITE,
  }, ({ recipe_id, body, title }) => guard(async () => {
    const note = await user.addRecipeNote({ recipe_id, body, ...(title ? { title } : {}) });
    return ok('Note saved.', { note });
  }));
};
