import { z } from 'zod';
import type { MealPlanDocument, UserApi } from '../backend';
import { guard, isRecord, ok, ToolInputError } from '../result';
import { addDays, daysBetween, parseIngredientLine } from '../text';
import { normalizeRecipe } from './recipes';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

export const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const MAX_RANGE_DAYS = 31;
const EXPECTED_REVISION = z.number().int().min(0).optional()
  .describe('The plan revision you last read. If set and the plan has changed since, nothing is applied and the current plan is returned.');

function entryView(entry: Record<string, unknown>) {
  return {
    entry_id: String(entry.id),
    recipe_id: entry.recipeId ? String(entry.recipeId) : null,
    name: String(entry.name ?? entry.title ?? 'Untitled'),
    ...(entry.addedBy === 'agent' ? { added_by: 'agent' } : {}),
  };
}

/** Normalize a 409 conflict's raw backend meal plan into snake_case agent format. */
export function formatMealPlanConflict(current: unknown): unknown {
  if (!isRecord(current)) return current;
  const doc = current as Partial<MealPlanDocument>;
  const mealPlan = isRecord(doc.mealPlan) ? doc.mealPlan : {};
  const days = Object.keys(mealPlan).sort().map((date) => {
    const day = isRecord(mealPlan[date]) ? mealPlan[date] : {};
    return {
      date,
      ...Object.fromEntries(MEAL_TYPES.map((type) => [type, (Array.isArray(day[type]) ? day[type] : []).filter(isRecord).map(entryView)])),
    };
  });
  const upNext = Array.isArray(doc.upNext)
    ? doc.upNext.filter(isRecord).map((recipe) => ({ recipe_id: String(recipe.id), name: String(recipe.name ?? 'Untitled') }))
    : [];
  return {
    revision: typeof doc.revision === 'number' ? doc.revision : 0,
    days,
    up_next: upNext,
  };
}

/**
 * Grocery-list add ops for recipes' ingredients (merging duplicates), each
 * noted with the recipe it came from. Send them with addGroceryOps.
 */
export function groceryOpsForRecipes(recipes: Array<{ name?: unknown; ingredients?: unknown }>) {
  return recipes.flatMap((recipe) => {
    const name = String(recipe.name ?? 'Untitled');
    const ingredients = Array.isArray(recipe.ingredients) ? recipe.ingredients.filter((line): line is string => typeof line === 'string') : [];
    return ingredients.map((line) => {
      const parsed = parseIngredientLine(line);
      return {
        op: 'add',
        item: {
          name: parsed.name,
          ...(parsed.quantity ? { quantity: parsed.quantity } : {}),
          ...(parsed.unit ? { unit: parsed.unit } : {}),
          notes: `From: ${name}`.slice(0, 500),
        },
        mergeDuplicates: true,
      };
    });
  });
}

/** user-management-worker takes at most 100 ops per PATCH. */
const MAX_OPS_PER_PATCH = 100;

/** A batch of grocery ops failed after `applied` of `total` were already committed. */
export class GroceryBatchError extends Error {
  constructor(readonly cause: unknown, readonly applied: number, readonly total: number, readonly notAdded: Array<{ name: string; quantity?: string; unit?: string }>) {
    super(cause instanceof Error ? cause.message : 'grocery list update failed');
    this.name = 'GroceryBatchError';
  }
}

/**
 * What to tell the agent when meals were planned but their groceries were not
 * (all) added. The plan write is committed, so this is reported in a
 * successful result: an error would invite a retry that plans the meals twice.
 */
export function groceryFailure(error: unknown): { grocery_error: string; grocery_items_not_added?: GroceryBatchError['notAdded'] } {
  const message = error instanceof Error ? error.message : 'unknown error';
  if (error instanceof GroceryBatchError) {
    return {
      grocery_error: `The meals were planned, but only ${error.applied} of ${error.total} grocery items were added before the grocery list failed (${message}). `
        + 'Add the items in grocery_items_not_added with grocery_add_items; grocery_build_from_plan would count the added items twice. Do not plan the meals again.',
      grocery_items_not_added: error.notAdded,
    };
  }
  return {
    grocery_error: `The meals were planned, but adding their ingredients to the grocery list failed (${message}). `
      + 'Call grocery_build_from_plan to add them (needs grocery:write). Do not plan the meals again.',
  };
}

/** Add grocery ops in batches; null when there was nothing to add. */
export async function addGroceryOps(user: UserApi, ops: unknown[]): Promise<{ revision: number; added: number; merged: number } | null> {
  if (ops.length === 0) return null;
  let revision = 0;
  let merged = 0;
  for (let i = 0; i < ops.length; i += MAX_OPS_PER_PATCH) {
    let patched;
    try {
      patched = await user.patchGroceryList(ops.slice(i, i + MAX_OPS_PER_PATCH));
    } catch (error) {
      // Earlier batches are committed: a caller that rebuilds the list from
      // scratch would merge (double) their quantities, so say how far it got.
      if (i === 0) throw error;
      // Items exactly as they would have been sent, so grocery_add_items can add them with their amounts.
      const notAdded = ops.slice(i)
        .map((op) => (op as { item?: { name?: string; quantity?: string; unit?: string } }).item)
        .filter((item): item is { name: string; quantity?: string; unit?: string } => Boolean(item?.name))
        .map(({ name, quantity, unit }) => ({ name, ...(quantity ? { quantity } : {}), ...(unit ? { unit } : {}) }));
      throw new GroceryBatchError(error, i, ops.length, notAdded);
    }
    revision = patched.document.revision;
    merged += patched.results.filter((result) => result.merged).length;
  }
  return { revision, added: ops.length - merged, merged };
}

export const registerMealPlanTools: RegisterTools = (server, { user, recipes, localDate, timeZone }) => {
  const planGuardOptions = { formatConflict: formatMealPlanConflict };

  server.registerTool('meal_plan_get', {
    title: 'Get meal plan',
    description: `Read the user's meal plan for a date range (default: the next 7 days, at most ${MAX_RANGE_DAYS} days). `
      + 'Each planned meal has an entry_id for meal_plan_move and meal_plan_remove. Set include_empty_days: false for compact output on wide ranges.',
    inputSchema: {
      from: DATE.optional().describe("First day (YYYY-MM-DD), default today in the user's time zone"),
      to: DATE.optional().describe('Last day (YYYY-MM-DD), default six days after from (max 31 days)'),
      include_empty_days: z.boolean().default(true).describe('Include days with no planned meals (default true)'),
    },
    annotations: READ_ONLY,
  }, ({ from, to, include_empty_days }) => guard(async () => {
    const today = localDate();
    const start = from ?? today;
    const end = to ?? addDays(start, 6);
    const span = daysBetween(start, end);
    if (span < 0 || span >= MAX_RANGE_DAYS) {
      throw new ToolInputError(`to must be on or after from, and the range at most ${MAX_RANGE_DAYS} days.`);
    }

    const plan = await user.getMealPlan();
    const days = [];
    let meals = 0;
    for (let offset = 0; offset <= span; offset++) {
      const date = addDays(start, offset);
      const day = plan.mealPlan[date] ?? {};
      const slots = Object.fromEntries(MEAL_TYPES.map((type) => [type, (day[type] ?? []).filter(isRecord).map(entryView)]));
      const dayMeals = Object.values(slots).reduce((sum, slot) => sum + slot.length, 0);
      meals += dayMeals;
      if (include_empty_days || dayMeals > 0) {
        days.push({ date, ...slots });
      }
    }
    const upNext = plan.upNext.filter(isRecord).map((recipe) => ({ recipe_id: String(recipe.id), name: String(recipe.name ?? 'Untitled') }));
    return ok(`${meals} meal(s) planned from ${start} to ${end}.`, {
      today,
      time_zone: timeZone,
      revision: plan.revision,
      days,
      up_next: upNext,
    });
  }));

  server.registerTool('meal_plan_add', {
    title: 'Plan meals',
    description: 'Put recipes on the meal plan (1–28 entries). Each entry snapshots the recipe\'s ingredients on the plan. '
      + 'Set add_to_grocery_list: true to also merge those ingredients onto the grocery list immediately, or call grocery_build_from_plan later.',
    inputSchema: {
      entries: z.array(z.object({
        date: DATE,
        meal_type: z.enum(MEAL_TYPES),
        recipe_id: z.string().trim().min(1).max(200),
      })).min(1).max(28),
      add_to_grocery_list: z.boolean().default(false)
        .describe('Also add the planned recipes\' ingredients to the grocery list (merging duplicates)'),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: WRITE,
  }, ({ entries, add_to_grocery_list, expected_revision }) => guard(async () => {
    const ids = [...new Set(entries.map((entry) => entry.recipe_id))];
    const snapshots = new Map(await Promise.all(ids.map(async (id) => [id, normalizeRecipe(id, await recipes.get(id))] as const)));
    const ops = entries.map((entry) => ({
      op: 'add',
      date: entry.date,
      mealType: entry.meal_type,
      recipe: snapshots.get(entry.recipe_id)!,
    }));
    const { document, results } = await user.patchMealPlan(ops, expected_revision);

    let grocerySummary = '';
    let groceryPayload: Record<string, unknown> = {};
    if (add_to_grocery_list) {
      try {
        const patched = await addGroceryOps(user, groceryOpsForRecipes(entries.map((entry) => snapshots.get(entry.recipe_id)!)));
        if (patched) {
          grocerySummary = ` Added ${patched.added} and merged ${patched.merged} grocery item(s).`;
          groceryPayload = {
            grocery_revision: patched.revision,
            grocery_items_added: patched.added,
            grocery_items_merged: patched.merged,
          };
        }
      } catch (error) {
        // The meals are already planned; never let this look like the plan failed.
        groceryPayload = groceryFailure(error);
        grocerySummary = ` ${groceryPayload.grocery_error}`;
      }
    }

    return ok(`Planned ${entries.length} meal(s).${grocerySummary}`, {
      revision: document.revision,
      added: entries.map((entry, index) => ({
        entry_id: results[index]?.ids?.[0],
        date: entry.date,
        meal_type: entry.meal_type,
        name: snapshots.get(entry.recipe_id)!.name,
      })),
      ...groceryPayload,
    });
  }, planGuardOptions));

  server.registerTool('meal_plan_move', {
    title: 'Move a planned meal',
    description: 'Move a planned meal to another day or meal type.',
    inputSchema: {
      entry_id: z.string().min(1).max(200),
      to_date: DATE,
      to_meal_type: z.enum(MEAL_TYPES),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ entry_id, to_date, to_meal_type, expected_revision }) => guard(async () => {
    const { document, results } = await user.patchMealPlan(
      [{ op: 'move', entryId: entry_id, toDate: to_date, toMealType: to_meal_type }],
      expected_revision,
    );
    if (results[0]?.notFound?.length) {
      throw new ToolInputError(`No planned meal has entry_id ${entry_id}. Call meal_plan_get for current ids.`, undefined, 'not_found');
    }
    return ok(`Moved to ${to_meal_type} on ${to_date}.`, { revision: document.revision });
  }, planGuardOptions));

  server.registerTool('meal_plan_remove', {
    title: 'Remove planned meals',
    description: 'Take meals off the plan by entry_id.',
    inputSchema: {
      entry_ids: z.array(z.string().min(1).max(200)).min(1).max(200),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: DESTRUCTIVE,
  }, ({ entry_ids, expected_revision }) => guard(async () => {
    const { document, results } = await user.patchMealPlan([{ op: 'remove', entryIds: entry_ids }], expected_revision);
    const missing = results[0]?.notFound ?? [];
    return ok(`Removed ${results[0]?.removed ?? 0} meal(s).`, {
      revision: document.revision,
      ...(missing.length ? { not_found: missing } : {}),
    });
  }, planGuardOptions));
};
