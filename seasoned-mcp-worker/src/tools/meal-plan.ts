import { z } from 'zod';
import { guard, isRecord, ok, ToolInputError } from '../result';
import { addDays, daysBetween, isoDate } from '../text';
import { normalizeRecipe } from './recipes';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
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

export const registerMealPlanTools: RegisterTools = (server, { user, recipes, now }) => {
  server.registerTool('meal_plan_get', {
    title: 'Get meal plan',
    description: `Read the user's meal plan for a date range (default: the next 7 days, at most ${MAX_RANGE_DAYS}). `
      + 'Each planned meal has an entry_id for meal_plan_move and meal_plan_remove.',
    inputSchema: {
      from: DATE.optional().describe('First day, default today'),
      to: DATE.optional().describe('Last day, default six days after from'),
    },
    annotations: READ_ONLY,
  }, ({ from, to }) => guard(async () => {
    const start = from ?? isoDate(0, now());
    const end = to ?? addDays(start, 6);
    const span = daysBetween(start, end);
    if (span < 0 || span >= MAX_RANGE_DAYS) throw new ToolInputError(`to must be on or after from, and the range at most ${MAX_RANGE_DAYS} days.`);

    const plan = await user.getMealPlan();
    const days = [];
    let meals = 0;
    for (let offset = 0; offset <= span; offset++) {
      const date = addDays(start, offset);
      const day = plan.mealPlan[date] ?? {};
      const slots = Object.fromEntries(MEAL_TYPES.map((type) => [type, (day[type] ?? []).filter(isRecord).map(entryView)]));
      meals += Object.values(slots).reduce((sum, slot) => sum + slot.length, 0);
      days.push({ date, ...slots });
    }
    const upNext = plan.upNext.filter(isRecord).map((recipe) => ({ recipe_id: String(recipe.id), name: String(recipe.name ?? 'Untitled') }));
    return ok(`${meals} meal(s) planned from ${start} to ${end}.`, { revision: plan.revision, days, up_next: upNext });
  }));

  server.registerTool('meal_plan_add', {
    title: 'Plan meals',
    description: 'Put recipes on the meal plan. Each entry is a date, a meal type and a recipe_id from recipes_search. '
      + 'The recipe\'s ingredients are copied into the plan so grocery lists include them.',
    inputSchema: {
      entries: z.array(z.object({
        date: DATE,
        meal_type: z.enum(MEAL_TYPES),
        recipe_id: z.string().trim().min(1).max(200),
      })).min(1).max(28),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: WRITE,
  }, ({ entries, expected_revision }) => guard(async () => {
    const ids = [...new Set(entries.map((entry) => entry.recipe_id))];
    const snapshots = new Map(await Promise.all(ids.map(async (id) => [id, normalizeRecipe(id, await recipes.get(id))] as const)));
    const ops = entries.map((entry) => ({
      op: 'add',
      date: entry.date,
      mealType: entry.meal_type,
      recipe: snapshots.get(entry.recipe_id)!,
    }));
    const { document, results } = await user.patchMealPlan(ops, expected_revision);
    return ok(`Planned ${entries.length} meal(s).`, {
      revision: document.revision,
      added: entries.map((entry, index) => ({
        entry_id: results[index]?.ids?.[0],
        date: entry.date,
        meal_type: entry.meal_type,
        name: snapshots.get(entry.recipe_id)!.name,
      })),
    });
  }));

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
    if (results[0]?.notFound?.length) throw new ToolInputError(`No planned meal has entry_id ${entry_id}. Call meal_plan_get for current ids.`);
    return ok(`Moved to ${to_meal_type} on ${to_date}.`, { revision: document.revision });
  }));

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
  }));
};
