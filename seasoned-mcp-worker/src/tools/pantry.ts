import { z } from 'zod';
import type { LedgerEvent, LedgerLine, PantryItem, PantryItemInput, UserApi } from '../backend';
import { guard, ok, ToolInputError } from '../result';
import { isoDate, normalizeName, normalizeUnit, sha256 } from '../text';
import { DESTRUCTIVE, READ_ONLY, WRITE, type RegisterTools } from './context';

const LOCATIONS = ['fridge', 'freezer', 'pantry', 'other'] as const;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

export const pantryItemInput = z.object({
  name: z.string().trim().min(1).max(200).describe('What it is, e.g. "whole milk"'),
  quantity: z.number().nonnegative().optional().describe('Amount on hand, in `unit`'),
  unit: z.string().trim().max(40).optional().describe('e.g. g, kg, ml, l, cup, can, piece'),
  location: z.enum(LOCATIONS).optional().describe('Where it is stored; defaults to pantry'),
  expires_on: DATE.optional().describe('Best-before or use-by date'),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

export type PantryAddInput = z.infer<typeof pantryItemInput>;

/** The pantry view tools return: only what an agent needs, under stable names. */
function view(item: PantryItem) {
  return {
    id: item.id,
    name: item.name,
    quantity: item.quantity,
    unit: item.unit,
    location: item.location,
    expires_on: item.expires_on,
    tags: item.tags,
  };
}

export type PantryAddOutcome =
  | { action: 'created' | 'merged' | 'unchanged'; item: ReturnType<typeof view> }
  | { action: 'failed'; name: string; error: string };

/**
 * Adds items, merging into an existing row with the same name and unit (and
 * location, when one is given) instead of creating duplicates. A merge adds
 * the quantities. Shared with grocery_mark_purchased.
 */
/**
 * Adds items one by one. With `continueOnError`, a failed item is reported as
 * `failed` and the rest still go through, so a caller that has already done
 * something irreversible (checked groceries off) can say exactly what is left.
 */
export async function addToPantry(
  user: UserApi,
  items: PantryAddInput[],
  merge: boolean,
  { continueOnError = false } = {},
): Promise<PantryAddOutcome[]> {
  const failed = (input: PantryAddInput, error: unknown): PantryAddOutcome =>
    ({ action: 'failed', name: input.name, error: error instanceof Error ? error.message : String(error) });
  let existing: PantryItem[];
  try {
    existing = merge ? await user.listPantry() : [];
  } catch (error) {
    if (!continueOnError) throw error;
    return items.map((input) => failed(input, error));
  }
  const outcomes: PantryAddOutcome[] = [];
  for (const input of items) {
    try {
      outcomes.push(await addOne(user, existing, input, merge));
    } catch (error) {
      if (!continueOnError) throw error;
      outcomes.push(failed(input, error));
    }
  }
  return outcomes;
}

async function addOne(user: UserApi, existing: PantryItem[], input: PantryAddInput, merge: boolean): Promise<PantryAddOutcome> {
  {
    const match = merge
      ? existing.find((item) => normalizeName(item.name) === normalizeName(input.name)
        && normalizeUnit(item.unit) === normalizeUnit(input.unit)
        && (!input.location || item.location === input.location))
      : undefined;
    if (!match) {
      const created = await user.createPantryItem(input as PantryItemInput);
      existing.push(created);
      return { action: 'created', item: view(created) };
    }
    if (input.quantity === undefined) return { action: 'unchanged', item: view(match) };
    const fields: Partial<PantryItemInput> = { quantity: (match.quantity ?? 0) + input.quantity };
    // Keep the soonest expiry: the older stock still has to be used first.
    if (input.expires_on && (!match.expires_on || input.expires_on < match.expires_on)) fields.expires_on = input.expires_on;
    const updated = await user.updatePantryItem(match.id, fields);
    Object.assign(match, updated);
    return { action: 'merged', item: view(updated) };
  }
}

const usageLine = z.object({
  pantry_item_id: z.number().int().positive(),
  used_quantity: z.number().positive().optional().describe('How much was used, in the item\'s unit'),
  remaining_quantity: z.number().nonnegative().optional().describe('How much is left, in the item\'s unit'),
  remove: z.boolean().optional().describe('The item is used up or thrown away entirely'),
});

type UsageLine = z.infer<typeof usageLine>;

/** Builds ledger lines from what the agent said happened and the current pantry. */
function buildLedgerLines(lines: UsageLine[], pantry: PantryItem[]): { lines: LedgerLine[]; preview: unknown[] } {
  const ledger: LedgerLine[] = [];
  const preview: unknown[] = [];
  const seen = new Set<number>();
  for (const line of lines) {
    const given = [line.used_quantity !== undefined, line.remaining_quantity !== undefined, line.remove === true].filter(Boolean).length;
    if (given !== 1) throw new ToolInputError(`Item ${line.pantry_item_id}: give exactly one of used_quantity, remaining_quantity or remove: true.`);
    if (seen.has(line.pantry_item_id)) throw new ToolInputError(`Item ${line.pantry_item_id} appears twice; combine it into one line.`);
    seen.add(line.pantry_item_id);
    const item = pantry.find((candidate) => candidate.id === line.pantry_item_id);
    if (!item) throw new ToolInputError(`Pantry item ${line.pantry_item_id} does not exist. Call pantry_list for current ids.`);

    const base = { pantryItemId: item.id, nameNorm: normalizeName(item.name), unit: item.unit ? normalizeUnit(item.unit) : null, expectedQuantity: item.quantity };
    let remaining: number | null = null;
    if (line.remove) {
      remaining = null;
    } else {
      if (item.quantity === null) {
        throw new ToolInputError(`${item.name} has no recorded quantity, so only remove: true applies to it.`);
      }
      remaining = line.used_quantity !== undefined ? item.quantity - line.used_quantity : line.remaining_quantity!;
      if (line.remaining_quantity !== undefined && remaining > item.quantity) {
        throw new ToolInputError(`${item.name}: remaining_quantity ${remaining} is more than the ${item.quantity} on hand. Use pantry_update_item to correct stock upward.`);
      }
    }
    const removeItem = line.remove === true || (remaining !== null && remaining <= 0);
    ledger.push(removeItem
      ? { ...base, qty: item.quantity, action: 'remove' }
      : { ...base, qty: item.quantity! - remaining!, action: 'update', remainingQuantity: Math.round(remaining! * 1000) / 1000 });
    preview.push({
      pantry_item_id: item.id,
      name: item.name,
      unit: item.unit,
      before: item.quantity,
      after: removeItem ? 'removed' : Math.round(remaining! * 1000) / 1000,
    });
  }
  return { lines: ledger, preview };
}

const NONCE_LENGTH = 12;

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH / 2));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The ledger event a proposal was recorded as, if it has been confirmed already. */
async function findAppliedProposal(user: UserApi, proposalId: string): Promise<Record<string, unknown> | undefined> {
  const sessionId = `mcp-${proposalId}`;
  // Retries arrive within moments of the original, so the newest events are enough.
  const events = await user.ledgerHistory(200);
  return (events as Array<Record<string, unknown>>).find((event) => event.cook_session_id === sessionId);
}

export const registerPantryTools: RegisterTools = (server, { user, now }) => {
  server.registerTool('pantry_list', {
    title: 'List pantry',
    description: 'List what the user has in their pantry, fridge and freezer, soonest-expiring first. '
      + 'Use the returned ids with the other pantry tools.',
    inputSchema: {
      location: z.enum(LOCATIONS).optional(),
      query: z.string().trim().min(1).max(100).optional().describe('Only items whose name contains this text'),
      expiring_within_days: z.number().int().min(0).max(365).optional()
        .describe('Only items that expire within this many days (already-expired items included)'),
    },
    annotations: READ_ONLY,
  }, ({ location, query, expiring_within_days }) => guard(async () => {
    const cutoff = expiring_within_days === undefined ? null : isoDate(expiring_within_days, now());
    const needle = query ? normalizeName(query) : null;
    const items = (await user.listPantry())
      .filter((item) => !location || item.location === location)
      .filter((item) => !needle || normalizeName(item.name).includes(needle))
      .filter((item) => cutoff === null || (item.expires_on !== null && item.expires_on <= cutoff))
      .map(view);
    const today = isoDate(0, now());
    const expired = items.filter((item) => item.expires_on && item.expires_on < today).length;
    return ok(`${items.length} pantry item(s)${expired ? `, ${expired} already past their date` : ''}.`, { today, items });
  }));

  server.registerTool('pantry_add_items', {
    title: 'Add to pantry',
    description: 'Add items to the pantry. With merge (the default), an item that matches an existing one by name and unit '
      + '(and location, if given) adds to that row\'s quantity instead of creating a duplicate. Not idempotent: calling twice adds twice.',
    inputSchema: {
      items: z.array(pantryItemInput).min(1).max(25),
      merge: z.boolean().default(true),
    },
    annotations: WRITE,
  }, ({ items, merge }) => guard(async () => {
    const outcomes = await addToPantry(user, items, merge);
    const created = outcomes.filter((outcome) => outcome.action === 'created').length;
    return ok(`Added ${created} new item(s); merged ${outcomes.length - created} into existing ones.`, { results: outcomes });
  }));

  server.registerTool('pantry_update_item', {
    title: 'Correct a pantry item',
    description: 'Correct a pantry item\'s details (name, quantity, unit, location, expiry, tags). '
      + 'To record cooking with or throwing away food, use pantry_record_usage instead so it is kept in the pantry history.',
    inputSchema: {
      id: z.number().int().positive(),
      name: z.string().trim().min(1).max(200).optional(),
      quantity: z.number().nonnegative().nullable().optional(),
      unit: z.string().trim().max(40).nullable().optional(),
      location: z.enum(LOCATIONS).optional(),
      expires_on: DATE.nullable().optional(),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    },
    annotations: { ...WRITE, idempotentHint: true },
  }, ({ id, ...fields }) => guard(async () => {
    const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    if (Object.keys(defined).length === 0) throw new ToolInputError('Give at least one field to change.');
    const item = await user.updatePantryItem(id, defined as Partial<PantryItemInput>);
    return ok(`Updated ${item.name}.`, { item: view(item) });
  }));

  server.registerTool('pantry_record_usage', {
    title: 'Record cooking or waste',
    description: 'Record that pantry food was used in cooking or thrown away. Two steps: call with confirm: false to get a '
      + 'preview and a proposal_id, show the user what will change, then call again with the same lines, confirm: true and '
      + 'that proposal_id. Each line gives exactly one of used_quantity, remaining_quantity, or remove: true. '
      + 'Using everything removes the item. Safe to retry: a confirmed proposal is applied once.',
    inputSchema: {
      kind: z.enum(['cooked', 'wasted']),
      recipe_id: z.string().trim().min(1).max(120).optional().describe('The recipe cooked, when known'),
      lines: z.array(usageLine).min(1).max(50),
      confirm: z.boolean().default(false),
      proposal_id: z.string().optional().describe('From the preview; required with confirm: true'),
    },
    annotations: DESTRUCTIVE,
  }, ({ kind, recipe_id, lines, confirm, proposal_id }) => guard(async () => {
    // A confirm that already went through (a retry after a dropped response)
    // is answered before anything is re-validated: by now the pantry has moved,
    // so re-checking would report a conflict and offer the same change again.
    if (confirm && proposal_id) {
      const applied = await findAppliedProposal(user, proposal_id);
      if (applied) {
        return ok('This change was already recorded; nothing more was applied.', { already_applied: true, event: applied });
      }
    }
    const pantry = await user.listPantry();
    const built = buildLedgerLines(lines, pantry);
    // proposal_id = nonce + hash(nonce, change, quantities it was computed from).
    // The hash means a confirm applies only what was previewed; the nonce gives
    // each preview its own ledger session, so cooking the same dish again from
    // the same stock is a new event rather than a "retry" of the old one.
    const proposalFor = async (nonce: string) => {
      const digest = await sha256(JSON.stringify({ nonce, kind, recipe_id: recipe_id ?? null, lines: built.lines }));
      return `${nonce}${digest.slice(0, 40 - NONCE_LENGTH)}`;
    };
    const id = await proposalFor(confirm && proposal_id ? proposal_id.slice(0, NONCE_LENGTH) : randomNonce());
    const event: LedgerEvent = {
      type: kind === 'cooked' ? 'debit_cook' : 'debit_waste',
      source: kind === 'cooked' ? 'workflow' : 'pantry',
      ...(recipe_id ? { recipeId: recipe_id } : {}),
      cookSessionId: `mcp-${id}`,
      lines: built.lines,
    };

    if (!confirm) {
      await user.proposeLedger(event);
      return ok('Preview only; nothing has changed. Confirm with the user, then call again with confirm: true and this proposal_id.', {
        proposal_id: id,
        changes: built.preview,
      });
    }
    if (proposal_id !== id) {
      throw new ToolInputError(
        proposal_id
          ? 'The pantry changed since that preview, so it was not applied. Review this new preview and confirm again with its proposal_id.'
          : 'confirm: true needs the proposal_id from a preview (call with confirm: false first).',
        { proposal_id: await proposalFor(randomNonce()), changes: built.preview },
      );
    }
    const result = await user.confirmLedger(event);
    return ok(result.alreadyApplied ? 'This change was already recorded; nothing more was applied.' : 'Recorded.', {
      changes: built.preview,
      already_applied: Boolean(result.alreadyApplied),
    });
  }));

  server.registerTool('pantry_history', {
    title: 'Pantry history',
    description: 'Recent cooking and waste events recorded against the pantry, newest first.',
    inputSchema: { limit: z.number().int().min(1).max(200).default(50) },
    annotations: READ_ONLY,
  }, ({ limit }) => guard(async () => {
    const events = await user.ledgerHistory(limit);
    return ok(`${events.length} event(s).`, { events });
  }));
};
