import { z } from 'zod';
import { type RecipeArchiveOutcome } from '../backend';
import { guard, isRecord, ok, ToolInputError } from '../result';
import { buildRecipeShareUrl } from '../share';
import {
  decodeHtmlEntities,
  normalizeName,
  PANTRY_STAPLES,
  pantryNamesMatch,
  parseIngredientLine,
  sha256,
  truncateWords,
} from '../text';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

/** Tell agents not to treat the storage identifier as something to open. */
const SHARE_LINK_GUIDANCE = 'Give this link to the user so they can open it in a browser, review the recipe, and share it themselves. Do not open, post, email, or otherwise share it for them. Do not present seasoned.app/mcp/... identifiers as links to open; those are storage keys, not public pages.';

function slugify(value: string): string {
  return normalizeName(value).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'recipe';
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

const FIELD_LABELS: Record<string, string> = {
  title: 'name',
  description: 'description',
  prepTime: 'prep_time',
  cookTime: 'cook_time',
  servings: 'recipe_yield',
  ingredients: 'ingredients',
  instructions: 'instructions',
};

function archiveResult(id: string, name: string, outcome: RecipeArchiveOutcome) {
  return {
    recipe_id: id,
    name,
    archived: outcome.archived,
    ...(outcome.archivedAt ? { archived_at: outcome.archivedAt } : {}),
    already_in_state: outcome.alreadyInState,
    search_index_updated: outcome.searchSynced,
  };
}

export const registerRecipeTools: RegisterTools = (server, { env, user, recipes, localDate }) => {
  const requireShareUrl = (recipeId: string) => {
    const shareUrl = buildRecipeShareUrl(env.RECIPE_VIEW_BASE_URL, recipeId);
    if (!shareUrl) {
      throw new ToolInputError(
        'Recipe share links are not configured for this Seasoned MCP environment (missing RECIPE_VIEW_BASE_URL).',
        undefined,
        'unavailable',
      );
    }
    return shareUrl;
  };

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
    description: 'Read one recipe in full: ingredients, steps, times and servings. Also returns its version (pass it as expected_version to recipe_update) and whether it is archived. '
      + 'When the recipe is shareable, includes share_url (a human-openable recipe-view page). For an explicit share handoff, prefer recipe_share_link. '
      + 'Any source_url on seasoned.app is a storage identifier, not a page to open.',
    inputSchema: { id: z.string().trim().min(1).max(200) },
    annotations: READ_ONLY,
  }, ({ id }) => guard(async () => {
    const raw = await recipes.get(id);
    const recipe = normalizeRecipe(id, raw);
    const archived = typeof raw.archivedAt === 'string' && raw.archivedAt !== '';
    const shareUrl = !archived ? buildRecipeShareUrl(env.RECIPE_VIEW_BASE_URL, id) : null;
    return ok(
      `${recipe.name}: ${recipe.ingredients.length} ingredient(s), ${recipe.instructions.length} step(s)${archived ? ' (archived: hidden from search; recipe_restore brings it back)' : ''}.`,
      {
        recipe,
        ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
        ...(archived ? { archived: true, archived_at: raw.archivedAt } : {}),
        ...(shareUrl ? { share_url: shareUrl } : {}),
      },
    );
  }));

  server.registerTool('recipe_share_link', {
    title: 'Get a human-review share link for a recipe',
    description: 'Return a working browser link to the existing Seasoned recipe view page for a saved recipe. '
      + 'Human-in-the-loop: give the link to the user; they open it, review the recipe, and share it themselves. '
      + 'Do not open, post, email, or otherwise share the link for them. '
      + 'Do not present seasoned.app/mcp/... identifiers as links to open. '
      + 'Refuses unknown or archived recipes. Meal plans and grocery lists are not shareable.',
    inputSchema: {
      id: z.string().trim().min(1).max(200).describe('Catalog recipe id from recipes_search, recipe_get, or recipe_save'),
    },
    annotations: READ_ONLY,
  }, ({ id }) => guard(async () => {
    const raw = await recipes.get(id);
    const recipe = normalizeRecipe(id, raw);
    if (typeof raw.archivedAt === 'string' && raw.archivedAt !== '') {
      throw new ToolInputError(
        `${recipe.name} is archived, so it cannot be shared. Restore it with recipe_restore first if the user still wants a link.`,
        { recipe_id: id, archived_at: raw.archivedAt },
        'conflict',
      );
    }
    const shareUrl = requireShareUrl(id);
    return ok(
      `Share link for ${recipe.name}: ${shareUrl} ${SHARE_LINK_GUIDANCE}`,
      {
        recipe_id: id,
        name: recipe.name,
        share_url: shareUrl,
        human_in_the_loop: true,
        guidance: SHARE_LINK_GUIDANCE,
      },
    );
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
    const today = localDate();
    const expiringCutoff = localDate(7);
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
      source_url: z.string().url().max(500).optional()
        .describe('Optional external source URL. If omitted, a deterministic seasoned.app/mcp/... storage identifier is generated for id stability — that identifier is not a page to open; use share_url / recipe_share_link instead'),
      tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
      cuisine: z.string().trim().max(80).optional(),
      image: z.string().url().max(500).optional(),
      generation_trace_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional()
        .describe('trace_id from recipe_generate when saving a generated recipe, so Seasoned learns the user liked it'),
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ name, description, ingredients, instructions, prep_time, cook_time, recipe_yield, source_url, tags, cuisine, image, generation_trace_id }) => guard(async () => {
    // Recipe ids are SHA-256 of this URL. Keep the seasoned.app/mcp/... form so
    // existing saves stay stable; never treat it as a human-openable link.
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
    // Saving a generated recipe is the app's positive feedback signal for the
    // generation. Best effort: the save already succeeded, so a feedback
    // failure is reported, never thrown.
    let feedbackRecorded: boolean | undefined;
    if (generation_trace_id && !saved.alreadySaved) {
      try {
        const feedback = await recipes.feedback({
          traceId: generation_trace_id,
          event: 'recipe_saved',
          surface: 'mcp',
          recipeId: saved.id,
        });
        feedbackRecorded = feedback.recorded === true;
      } catch {
        feedbackRecorded = false;
      }
    }
    // An existing recipe may have been archived since, and its page would not open.
    // The save itself is settled, so a failed check only leaves the link out.
    let shareable = true;
    if (saved.alreadySaved) {
      try {
        shareable = !(await recipes.get(saved.id)).archivedAt;
      } catch {
        shareable = false;
      }
    }
    const shareUrl = shareable ? buildRecipeShareUrl(env.RECIPE_VIEW_BASE_URL, saved.id) : null;
    return ok(
      `${saved.alreadySaved ? `${name} is already saved in Seasoned.` : `Saved ${name} to Seasoned.`}${shareUrl ? ` Share link: ${shareUrl} ${SHARE_LINK_GUIDANCE}` : ''}`,
      {
        recipe_id: saved.id,
        already_saved: saved.alreadySaved,
        url,
        name,
        ...(shareUrl ? { share_url: shareUrl } : {}),
        ...(feedbackRecorded !== undefined ? { feedback_recorded: feedbackRecorded } : {}),
      },
    );
  }));

  server.registerTool('recipe_update', {
    title: 'Edit a recipe',
    description: 'Fix fields of a catalog recipe (title, description, times, servings, ingredients, steps) you saved, e.g. a typo or a wrong quantity. '
      + 'Only the fields you pass change; ingredients and instructions are replaced as whole lists, so send the complete list. '
      + 'This edits the shared recipe itself, so everywhere it is shown changes, but meals already on the meal plan keep the ingredients they were planned with. '
      + 'For a personal tweak that should not change the recipe, use recipe_note_add instead. '
      + 'Only the person who saved a recipe can edit it (older recipes with no recorded owner can be edited by anyone signed in). '
      + 'Archived recipes must be restored first. Pass expected_version (from recipe_get) to fail instead of overwriting a newer edit.',
    inputSchema: {
      id: z.string().trim().min(1).max(200),
      expected_version: z.number().int().min(1).optional()
        .describe('The version from recipe_get; the edit is refused if the recipe has changed since'),
      name: z.string().trim().min(1).max(200).optional(),
      description: z.string().trim().max(2000).optional().describe('Pass an empty string to clear it'),
      prep_time: z.string().trim().max(80).optional().describe('Pass an empty string to clear it'),
      cook_time: z.string().trim().max(80).optional().describe('Pass an empty string to clear it'),
      recipe_yield: z.union([z.string().trim().min(1).max(80), z.number().positive().max(200)]).optional(),
      ingredients: z.array(z.string().trim().min(1).max(300)).min(1).max(100).optional().describe('The complete new ingredient list'),
      instructions: z.array(z.string().trim().min(1).max(2000)).min(1).max(100).optional().describe('The complete new list of steps'),
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ id, expected_version, name, description, prep_time, cook_time, recipe_yield, ingredients, instructions }) => guard(async () => {
    const updates: Record<string, unknown> = {};
    if (name !== undefined) updates.title = name;
    if (description !== undefined) updates.description = description;
    if (prep_time !== undefined) updates.prepTime = prep_time === '' ? null : prep_time;
    if (cook_time !== undefined) updates.cookTime = cook_time === '' ? null : cook_time;
    if (recipe_yield !== undefined) updates.servings = String(recipe_yield);
    if (ingredients !== undefined) updates.ingredients = ingredients;
    if (instructions !== undefined) updates.instructions = instructions;
    const fields = Object.keys(updates);
    if (fields.length === 0) {
      throw new ToolInputError('Pass at least one field to change: name, description, prep_time, cook_time, recipe_yield, ingredients or instructions.');
    }

    // Read first so a missing id is a clear not_found and an archived recipe is
    // refused up front; the backend re-checks both when it writes.
    const current = await recipes.get(id);
    if (typeof current.archivedAt === 'string' && current.archivedAt !== '') {
      throw new ToolInputError(
        `${normalizeRecipe(id, current).name} is archived. Restore it with recipe_restore before editing.`,
        undefined,
        'conflict',
      );
    }
    const stored = await recipes.update(id, updates, expected_version);
    const recipe = normalizeRecipe(id, Object.keys(stored).length > 0 ? stored : { ...current, ...updates });
    return ok(
      `Updated ${recipe.name} (${fields.map((field) => FIELD_LABELS[field] ?? field).join(', ')}).`,
      {
        recipe,
        updated_fields: fields.map((field) => FIELD_LABELS[field] ?? field),
        ...(typeof stored.version === 'number' ? { version: stored.version } : {}),
      },
    );
  }));

  server.registerTool('recipe_archive', {
    title: 'Archive a recipe',
    description: 'Archive a recipe you saved, such as a duplicate or a test recipe: it disappears from search, browsing and recipes_cookable, but nothing is deleted. '
      + 'Meals already on the plan keep working, recipe_get still reads it, and recipe_restore brings it back. Safe to repeat. '
      + 'Only the person who saved a recipe can archive it (older recipes with no recorded owner can be archived by anyone signed in). '
      + 'There is deliberately no permanent delete here.',
    inputSchema: { id: z.string().trim().min(1).max(200) },
    annotations: IDEMPOTENT_WRITE,
  }, ({ id }) => guard(async () => {
    const name = normalizeRecipe(id, await recipes.get(id)).name;
    const outcome = await recipes.setArchived(id, true);
    return ok(
      `${outcome.alreadyInState ? `${name} was already archived.` : `Archived ${name}.`}${outcome.searchSynced ? '' : ' It may still show in search for a while; call recipe_archive again to retry the search update.'}`,
      archiveResult(id, name, outcome),
    );
  }));

  server.registerTool('recipe_restore', {
    title: 'Restore an archived recipe',
    description: 'Bring an archived recipe back into search, browsing and recipes_cookable. Safe to repeat; restoring a recipe that is not archived changes nothing. '
      + 'Only the person who saved a recipe can restore it (older recipes with no recorded owner can be restored by anyone signed in).',
    inputSchema: { id: z.string().trim().min(1).max(200) },
    annotations: IDEMPOTENT_WRITE,
  }, ({ id }) => guard(async () => {
    const name = normalizeRecipe(id, await recipes.get(id)).name;
    const outcome = await recipes.setArchived(id, false);
    return ok(
      `${outcome.alreadyInState ? `${name} was not archived.` : `Restored ${name}.`}${outcome.searchSynced ? '' : ' It may take a while to show in search; call recipe_restore again to retry the search update.'}`,
      archiveResult(id, name, outcome),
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
