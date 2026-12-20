import { z } from 'zod';
import { classifyGroceryItems } from '../../../shared/pantry-planning.js';
import type { GroceryItem, GroceryListDocument, OpResult, PantryItem } from '../backend';
import { fail, guard, isRecord, ok, ToolInputError } from '../result';
import {
  addDays,
  daysBetween,
  normalizeName,
  PANTRY_STAPLES,
  pantryNamesMatch,
  parseIngredientLine,
  parseQuantityAndUnit,
} from '../text';
import { addToPantry, type PantryAddInput } from './pantry';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const MAX_PLAN_DAYS = 31;
const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
export const GROCERY_CATEGORIES = [
  'Produce',
  'Dairy',
  'Meat & Seafood',
  'Bakery',
  'Pantry Staples',
  'Frozen',
  'Beverages',
  'Other',
] as const;

const EXPECTED_REVISION = z.number().int().min(0).optional()
  .describe('The list revision you last read. If set and the list has changed since, nothing is applied and the current list is returned.');

const groceryFields = {
  name: z.string().trim().min(1).max(200),
  quantity: z.string().trim().max(40).optional().describe('Free text, e.g. "2", "500 g", "1 dozen"'),
  unit: z.string().trim().max(40).optional(),
  category: z.enum(GROCERY_CATEGORIES).optional()
    .describe('Canonical grocery aisle matching the Seasoned app'),
  notes: z.string().trim().max(500).optional(),
};

function usablePantry(items: PantryItem[], today: string): PantryItem[] {
  return items.filter((item) => !item.expires_on || item.expires_on >= today);
}

/** Classify a grocery item against active (non-expired) pantry inventory. */
function classifyAgainstPantry(
  name: string,
  activePantry: PantryItem[],
): { pantry_status: 'owned' | 'optional_staple' | 'buy'; pantry_item_ids?: number[] } {
  const matchedIds = activePantry
    .filter((pantryItem) => pantryNamesMatch(name, pantryItem.name))
    .map((pantryItem) => pantryItem.id);
  if (matchedIds.length) return { pantry_status: 'owned', pantry_item_ids: matchedIds };
  if (PANTRY_STAPLES.has(normalizeName(name))) return { pantry_status: 'optional_staple' };
  return { pantry_status: 'buy' };
}

/**
 * A stored 'buy' is stale when the list was built with a pantry snapshot that matched nothing
 * (`pantryItemIds: []`, as the app stores it) and the pantry now covers the item: stocked since,
 * or only recognised by the improved name matching. A 'buy' that did match (partial or other-unit
 * stock) came from the quantity check and stays, as does one with no match metadata at all.
 */
function isRefreshableBuy(item: GroceryItem): boolean {
  return item.inventoryStatus === 'buy'
    && Array.isArray(item.pantryItemIds)
    && item.pantryItemIds.length === 0
    && item.missingQuantity == null;
}

/**
 * Re-evaluate a stale stored 'buy' against the live pantry with the same quantity-aware classifier
 * the app uses, so a match only flips it to 'owned' when the stock covers the requested amount
 * (5 kg requested stays 'buy' with 0.1 kg on hand). Returns null when the item should stay 'buy'.
 */
function refreshStoredBuy(
  item: GroceryItem,
  activePantry: PantryItem[],
): { pantry_status: 'owned'; pantry_item_ids: number[] } | null {
  const [fresh] = classifyGroceryItems(
    [{ name: item.name, quantity: item.quantity ?? '', unit: item.unit ?? '' }],
    activePantry,
  );
  if (fresh?.inventoryStatus !== 'owned' || !fresh.pantryItemIds.length) return null;
  return { pantry_status: 'owned', pantry_item_ids: fresh.pantryItemIds };
}

function view(item: GroceryItem, activePantry?: PantryItem[]) {
  let computed = !item.inventoryStatus && activePantry ? classifyAgainstPantry(item.name, activePantry) : null;
  if (!computed && activePantry && isRefreshableBuy(item)) {
    const fresh = refreshStoredBuy(item, activePantry);
    if (fresh) computed = fresh;
  }
  const pantryStatus = computed?.pantry_status ?? item.inventoryStatus;
  return {
    id: item.id,
    name: item.name,
    quantity: item.quantity ?? '',
    unit: item.unit ?? '',
    category: item.category ?? 'Other',
    checked: Boolean(item.completed),
    notes: item.notes ?? '',
    ...(pantryStatus ? { pantry_status: pantryStatus } : {}),
    ...(computed?.pantry_item_ids ? { pantry_item_ids: computed.pantry_item_ids } : {}),
    ...(item.source ? { source: item.source } : {}),
  };
}

/** Normalize a 409 conflict's raw backend grocery document into snake_case agent format. */
function formatGroceryConflict(current: unknown): unknown {
  if (!isRecord(current)) return current;
  const doc = current as Partial<GroceryListDocument>;
  const items = Array.isArray(doc.items) ? doc.items.map((item) => view(item)) : [];
  return {
    revision: typeof doc.revision === 'number' ? doc.revision : 0,
    items,
  };
}

function notFound(results: OpResult[]): string[] {
  return results.flatMap((result) => result.notFound ?? []);
}

export const registerGroceryTools: RegisterTools = (server, { user, localDate }) => {
  const groceryGuardOptions = { formatConflict: formatGroceryConflict };

  server.registerTool('grocery_list_get', {
    title: 'Get grocery list',
    description: 'Read the user\'s grocery list. Returns its revision, each item\'s id, and pantry_status '
      + '(buy, owned, or optional_staple, evaluated against non-expired pantry stock).',
    inputSchema: {
      include_checked: z.boolean().default(true).describe('Include items already checked off'),
    },
    annotations: READ_ONLY,
  }, ({ include_checked }) => guard(async () => {
    const [list, pantry] = await Promise.all([
      user.getGroceryList(),
      user.listPantry().catch(() => null),
    ]);
    const activePantry = pantry ? usablePantry(pantry, localDate()) : undefined;
    const items = list.items.map((item) => view(item, activePantry)).filter((item) => include_checked || !item.checked);
    const open = items.filter((item) => !item.checked).length;
    return ok(`${items.length} item(s) on the list, ${open} still to buy.`, { revision: list.revision, items });
  }));

  server.registerTool('grocery_add_items', {
    title: 'Add to grocery list',
    description: 'Add up to 100 items to the grocery list. An item matching an unchecked one by name and unit merges into it '
      + '(numeric quantities add up) unless merge_duplicates is false.',
    inputSchema: {
      items: z.array(z.object(groceryFields)).min(1).max(100),
      merge_duplicates: z.boolean().default(true),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: WRITE,
  }, ({ items, merge_duplicates, expected_revision }) => guard(async () => {
    const ops = items.map((item) => ({ op: 'add', item, mergeDuplicates: merge_duplicates }));
    const { document, results } = await user.patchGroceryList(ops, expected_revision);
    const merged = results.filter((result) => result.merged).length;
    return ok(`Added ${items.length - merged} item(s); merged ${merged} into items already on the list.`, {
      revision: document.revision,
      item_ids: results.map((result) => result.ids?.[0]),
    });
  }, groceryGuardOptions));

  server.registerTool('grocery_build_from_plan', {
    title: 'Build grocery list from meal plan',
    description: 'Extract ingredients from planned meals in a date range and add them to the grocery list (merging duplicates and '
      + 'preserving custom and checked items). Call with confirm: false (the default) to preview ingredients and pantry coverage, '
      + 'then confirm: true to add them to the grocery list.',
    inputSchema: {
      from: DATE.optional().describe('First day (YYYY-MM-DD), default today'),
      to: DATE.optional().describe('Last day (YYYY-MM-DD), default six days after from (max 31 days)'),
      skip_owned: z.boolean().default(false)
        .describe('Skip ingredients already covered by non-expired pantry stock or basic staples (salt, water, pepper)'),
      confirm: z.boolean().default(false).describe('false = preview only; true = add these items to the grocery list'),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: WRITE,
  }, ({ from, to, skip_owned, confirm, expected_revision }) => guard(async () => {
    const start = from ?? localDate();
    const end = to ?? addDays(start, 6);
    const span = daysBetween(start, end);
    if (span < 0 || span >= MAX_PLAN_DAYS) {
      throw new ToolInputError(`to must be on or after from, and the range at most ${MAX_PLAN_DAYS} days.`);
    }

    const [plan, pantry] = await Promise.all([
      user.getMealPlan(),
      user.listPantry().catch(() => [] as PantryItem[]),
    ]);
    const activePantry = usablePantry(pantry, localDate());

    const extracted: Array<{
      name: string;
      quantity: string;
      unit: string;
      pantry_status: 'owned' | 'optional_staple' | 'buy';
      pantry_item_ids?: number[];
      from_meals: string[];
    }> = [];
    const byKey = new Map<string, (typeof extracted)[number]>();
    let mealCount = 0;

    for (let offset = 0; offset <= span; offset++) {
      const date = addDays(start, offset);
      const day = plan.mealPlan[date] ?? {};
      for (const mealType of MEAL_TYPES) {
        const entries = Array.isArray(day[mealType]) ? day[mealType] : [];
        for (const entry of entries) {
          if (!isRecord(entry)) continue;
          mealCount++;
          const mealName = String(entry.name ?? entry.title ?? 'Planned meal');
          const ingredients = Array.isArray(entry.ingredients) ? entry.ingredients : [];
          for (const rawIngredient of ingredients) {
            const line = typeof rawIngredient === 'string'
              ? rawIngredient
              : isRecord(rawIngredient)
                ? String(rawIngredient.text ?? rawIngredient.name ?? '')
                : '';
            if (!line.trim()) continue;
            const parsed = parseIngredientLine(line);
            const status = classifyAgainstPantry(parsed.name, activePantry);
            if (skip_owned && status.pantry_status !== 'buy') continue;

            const key = `${normalizeName(parsed.name)}|${parsed.unit.toLowerCase()}`;
            const existing = byKey.get(key);
            if (existing) {
              if (!existing.from_meals.includes(mealName)) existing.from_meals.push(mealName);
              const left = parseQuantityAndUnit(existing.quantity, existing.unit);
              const right = parseQuantityAndUnit(parsed.quantity, parsed.unit);
              if (left.quantity !== null && right.quantity !== null) {
                existing.quantity = String(Math.round((left.quantity + right.quantity) * 1000) / 1000);
              } else if (parsed.quantity && !existing.quantity) {
                existing.quantity = parsed.quantity;
              }
            } else {
              const row = {
                name: parsed.name,
                quantity: parsed.quantity,
                unit: parsed.unit,
                ...status,
                from_meals: [mealName],
              };
              byKey.set(key, row);
              extracted.push(row);
            }
          }
        }
      }
    }

    if (extracted.length === 0) {
      return ok(`No grocery items to add from ${mealCount} meal(s) between ${start} and ${end}.`, {
        from: start,
        to: end,
        meal_count: mealCount,
        items: [],
      });
    }

    const capped = extracted.slice(0, 100);
    if (!confirm) {
      return ok(
        `Preview: ${capped.length} ingredient(s) from ${mealCount} meal(s) between ${start} and ${end}. Call again with confirm: true to add them.`,
        { from: start, to: end, meal_count: mealCount, items: capped, ...(extracted.length > 100 ? { truncated: extracted.length - 100 } : {}) },
      );
    }

    const ops = capped.map((item) => ({
      op: 'add',
      item: {
        name: item.name,
        ...(item.quantity ? { quantity: item.quantity } : {}),
        ...(item.unit ? { unit: item.unit } : {}),
        notes: `From: ${item.from_meals.join(', ')}`.slice(0, 500),
      },
      mergeDuplicates: true,
    }));
    const { document, results } = await user.patchGroceryList(ops, expected_revision);
    const merged = results.filter((result) => result.merged).length;
    return ok(
      `Added ${capped.length - merged} item(s) and merged ${merged} from ${mealCount} planned meal(s).`,
      {
        revision: document.revision,
        from: start,
        to: end,
        meal_count: mealCount,
        item_ids: results.map((result) => result.ids?.[0]),
        ...(extracted.length > 100 ? { truncated: extracted.length - 100 } : {}),
      },
    );
  }, groceryGuardOptions));

  server.registerTool('grocery_update_item', {
    title: 'Edit a grocery item',
    description: 'Change a grocery item\'s name, quantity, unit, aisle/category or notes.',
    inputSchema: {
      id: z.string().min(1).max(200),
      name: groceryFields.name.optional(),
      quantity: groceryFields.quantity,
      unit: groceryFields.unit,
      category: groceryFields.category,
      notes: groceryFields.notes,
      expected_revision: EXPECTED_REVISION,
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ id, expected_revision, ...fields }) => guard(async () => {
    const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    if (Object.keys(defined).length === 0) throw new ToolInputError('Give at least one field to change.');
    const { document, results } = await user.patchGroceryList([{ op: 'update', id, fields: defined }], expected_revision);
    if (notFound(results).length) throw new ToolInputError(`No grocery item has id ${id}. Call grocery_list_get for current ids.`, undefined, 'not_found');
    return ok('Updated.', { revision: document.revision, item: view(document.items.find((item) => item.id === id)!) });
  }, groceryGuardOptions));

  server.registerTool('grocery_set_checked', {
    title: 'Check off grocery items',
    description: 'Check items off the grocery list (checked: true) or put them back (checked: false). '
      + 'When the user has bought items, prefer grocery_mark_purchased, which also restocks the pantry.',
    inputSchema: {
      ids: z.array(z.string().min(1).max(200)).min(1).max(200),
      checked: z.boolean(),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: IDEMPOTENT_WRITE,
  }, ({ ids, checked, expected_revision }) => guard(async () => {
    const { document, results } = await user.patchGroceryList([{ op: 'set_completed', ids, completed: checked }], expected_revision);
    const missing = notFound(results);
    return ok(`${checked ? 'Checked off' : 'Unchecked'} ${ids.length - missing.length} item(s).`, {
      revision: document.revision,
      ...(missing.length ? { not_found: missing } : {}),
    });
  }, groceryGuardOptions));

  server.registerTool('grocery_remove_items', {
    title: 'Remove grocery items',
    description: 'Delete items from the grocery list: either the given ids, or every checked item (checked_only: true).',
    inputSchema: {
      ids: z.array(z.string().min(1).max(200)).min(1).max(200).optional(),
      checked_only: z.boolean().optional(),
      expected_revision: EXPECTED_REVISION,
    },
    annotations: DESTRUCTIVE,
  }, ({ ids, checked_only, expected_revision }) => guard(async () => {
    if (Boolean(ids) === Boolean(checked_only)) throw new ToolInputError('Give either ids or checked_only: true, not both.');
    const op = ids ? { op: 'remove', ids } : { op: 'remove_completed' };
    const { document, results } = await user.patchGroceryList([op], expected_revision);
    return ok(`Removed ${results[0]?.removed ?? 0} item(s).`, {
      revision: document.revision,
      ...(notFound(results).length ? { not_found: notFound(results) } : {}),
    });
  }, groceryGuardOptions));

  server.registerTool('grocery_mark_purchased', {
    title: 'Mark groceries as bought',
    description: 'The user bought these grocery items: check them off and, unless restock_pantry is false, add them to the '
      + 'pantry (merging into matching pantry items; newly created perishables without an expires_on get an estimated one, an explicit date is kept). Parses numeric quantities and "<number> <unit>" strings (e.g. "1 dozen", "500 g"); '
      + 'emits a warning if a list quantity cannot be parsed. Not idempotent for the pantry: calling twice restocks twice.',
    inputSchema: {
      items: z.array(z.object({
        id: z.string().min(1).max(200),
        quantity: z.number().nonnegative().optional().describe('Amount bought; defaults to parsing the list quantity when numeric'),
        unit: z.string().trim().max(40).optional(),
        location: z.enum(['fridge', 'freezer', 'pantry', 'other']).optional(),
        expires_on: DATE.optional(),
      })).min(1).max(100),
      restock_pantry: z.boolean().default(true),
    },
    annotations: WRITE,
  }, ({ items, restock_pantry }) => guard(async () => {
    const list = await user.getGroceryList();
    const byId = new Map(list.items.map((item) => [item.id, item]));
    const missing = items.filter((item) => !byId.has(item.id)).map((item) => item.id);
    if (missing.length) throw new ToolInputError(`Not on the grocery list: ${missing.join(', ')}. Call grocery_list_get for current ids.`, undefined, 'not_found');

    const { document } = await user.patchGroceryList([{ op: 'set_completed', ids: items.map((item) => item.id), completed: true }]);
    if (!restock_pantry) return ok(`Checked off ${items.length} item(s).`, { revision: document.revision });

    const warnings: string[] = [];
    const restock: PantryAddInput[] = items.map((bought) => {
      const listed = byId.get(bought.id)!;
      const parsed = bought.quantity === undefined
        ? parseQuantityAndUnit(listed.quantity, bought.unit ?? listed.unit)
        : { quantity: bought.quantity, unit: bought.unit ?? (listed.unit || null) };
      if (bought.quantity === undefined && listed.quantity?.trim() && parsed.quantity === null) {
        warnings.push(
          `Could not parse quantity "${listed.quantity}" for ${listed.name}; restocked without a numeric quantity. Update it with pantry_update_item if needed.`,
        );
      }
      return {
        name: listed.name,
        ...(parsed.quantity !== null ? { quantity: parsed.quantity } : {}),
        ...(parsed.unit ? { unit: parsed.unit } : {}),
        ...(bought.location ? { location: bought.location } : {}),
        ...(bought.expires_on ? { expires_on: bought.expires_on } : {}),
      };
    });
    // The items are already checked off, so a failure here must not read as
    // "nothing happened": retrying this tool would restock the rest twice.
    const pantry = await addToPantry(user, restock, true, { continueOnError: true, today: localDate() });
    const failed = pantry.filter((outcome) => outcome.action === 'failed');
    if (failed.length) {
      return fail(
        `Checked off ${items.length} item(s), but ${failed.length} could not be added to the pantry: `
        + `${failed.map((outcome) => outcome.name).join(', ')}. Do not call grocery_mark_purchased again; `
        + 'add just those with pantry_add_items.',
        { revision: document.revision, pantry, ...(warnings.length ? { warnings } : {}) },
        'unavailable',
      );
    }
    const warningSuffix = warnings.length ? ` (${warnings.length} quantity warning(s); see warnings.)` : '';
    return ok(`Checked off ${items.length} item(s) and restocked the pantry.${warningSuffix}`, {
      revision: document.revision,
      pantry,
      ...(warnings.length ? { warnings } : {}),
    });
  }, groceryGuardOptions));
};
