import { z } from 'zod';
import type { GroceryItem, OpResult } from '../backend';
import { fail, guard, ok, ToolInputError } from '../result';
import { plainNumber } from '../text';
import { addToPantry, type PantryAddInput } from './pantry';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ_ONLY, WRITE, type RegisterTools } from './context';

const EXPECTED_REVISION = z.number().int().min(0).optional()
  .describe('The list revision you last read. If set and the list has changed since, nothing is applied and the current list is returned.');

const groceryFields = {
  name: z.string().trim().min(1).max(200),
  quantity: z.string().trim().max(40).optional().describe('Free text, e.g. "2", "500 g", "1 bunch"'),
  unit: z.string().trim().max(40).optional(),
  category: z.string().trim().max(60).optional()
    .describe('Aisle: Produce, Dairy, Meat & Seafood, Bakery, Pantry Staples, Frozen, Beverages or Other'),
  notes: z.string().trim().max(500).optional(),
};

function view(item: GroceryItem) {
  return {
    id: item.id,
    name: item.name,
    quantity: item.quantity ?? '',
    unit: item.unit ?? '',
    category: item.category ?? 'Other',
    checked: Boolean(item.completed),
    notes: item.notes ?? '',
    ...(item.inventoryStatus ? { pantry_status: item.inventoryStatus } : {}),
    ...(item.source ? { source: item.source } : {}),
  };
}

function notFound(results: OpResult[]): string[] {
  return results.flatMap((result) => result.notFound ?? []);
}

export const registerGroceryTools: RegisterTools = (server, { user }) => {
  server.registerTool('grocery_list_get', {
    title: 'Get grocery list',
    description: 'Read the user\'s grocery list. Returns its revision and each item\'s id. pantry_status, when present, '
      + 'says whether the pantry already covers the item (buy, owned or optional_staple).',
    inputSchema: {
      include_checked: z.boolean().default(true).describe('Include items already checked off'),
    },
    annotations: READ_ONLY,
  }, ({ include_checked }) => guard(async () => {
    const list = await user.getGroceryList();
    const items = list.items.map(view).filter((item) => include_checked || !item.checked);
    const open = items.filter((item) => !item.checked).length;
    return ok(`${items.length} item(s) on the list, ${open} still to buy.`, { revision: list.revision, items });
  }));

  server.registerTool('grocery_add_items', {
    title: 'Add to grocery list',
    description: 'Add items to the grocery list. An item matching an unchecked one by name and unit merges into it '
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
  }));

  server.registerTool('grocery_update_item', {
    title: 'Edit a grocery item',
    description: 'Change a grocery item\'s name, quantity, unit, aisle or notes.',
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
    if (notFound(results).length) throw new ToolInputError(`No grocery item has id ${id}. Call grocery_list_get for current ids.`);
    return ok('Updated.', { revision: document.revision, item: view(document.items.find((item) => item.id === id)!) });
  }));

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
  }));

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
  }));

  server.registerTool('grocery_mark_purchased', {
    title: 'Mark groceries as bought',
    description: 'The user bought these grocery items: check them off and, unless restock_pantry is false, add them to the '
      + 'pantry (merging into matching pantry items). Give quantity and unit as bought when the list\'s text quantity is not '
      + 'a plain number. Not idempotent for the pantry: calling twice restocks twice.',
    inputSchema: {
      items: z.array(z.object({
        id: z.string().min(1).max(200),
        quantity: z.number().nonnegative().optional().describe('Amount bought; defaults to the list quantity when it is a plain number'),
        unit: z.string().trim().max(40).optional(),
        location: z.enum(['fridge', 'freezer', 'pantry', 'other']).optional(),
        expires_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      })).min(1).max(100),
      restock_pantry: z.boolean().default(true),
    },
    annotations: WRITE,
  }, ({ items, restock_pantry }) => guard(async () => {
    const list = await user.getGroceryList();
    const byId = new Map(list.items.map((item) => [item.id, item]));
    const missing = items.filter((item) => !byId.has(item.id)).map((item) => item.id);
    if (missing.length) throw new ToolInputError(`Not on the grocery list: ${missing.join(', ')}. Call grocery_list_get for current ids.`);

    const { document } = await user.patchGroceryList([{ op: 'set_completed', ids: items.map((item) => item.id), completed: true }]);
    if (!restock_pantry) return ok(`Checked off ${items.length} item(s).`, { revision: document.revision });

    const restock: PantryAddInput[] = items.map((bought) => {
      const listed = byId.get(bought.id)!;
      const quantity = bought.quantity ?? plainNumber(listed.quantity) ?? undefined;
      const unit = bought.unit ?? (listed.unit || undefined);
      return {
        name: listed.name,
        ...(quantity !== undefined ? { quantity } : {}),
        ...(unit ? { unit } : {}),
        ...(bought.location ? { location: bought.location } : {}),
        ...(bought.expires_on ? { expires_on: bought.expires_on } : {}),
      };
    });
    // The items are already checked off, so a failure here must not read as
    // "nothing happened": retrying this tool would restock the rest twice.
    const pantry = await addToPantry(user, restock, true, { continueOnError: true });
    const failed = pantry.filter((outcome) => outcome.action === 'failed');
    if (failed.length) {
      return fail(
        `Checked off ${items.length} item(s), but ${failed.length} could not be added to the pantry: `
        + `${failed.map((outcome) => outcome.name).join(', ')}. Do not call grocery_mark_purchased again; `
        + 'add just those with pantry_add_items.',
        { revision: document.revision, pantry },
      );
    }
    return ok(`Checked off ${items.length} item(s) and restocked the pantry.`, { revision: document.revision, pantry });
  }));
};
