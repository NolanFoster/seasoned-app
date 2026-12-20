import { z } from 'zod';
import type { LedgerEvent, LedgerLine, PantryBatchUpdate, PantryItem, PantryItemInput, UserApi } from '../backend';
import { guard, isRecord, ok, ToolInputError } from '../result';
import {
  convertQuantity,
  findPossibleDuplicates,
  ingredientMatchKind,
  normalizeName,
  normalizeUnit,
  PANTRY_STAPLES,
  pantryNamesMatch,
  parseIngredientLine,
  parseQuantityAndUnit,
  sha256,
} from '../text';
// One implementation of name/unit/location cleanup, shared with user-management-worker so merge
// matching here agrees with what the backend stores (and the app UI sees).
import { normalizePantryEntry, normalizePantryName, normalizePantryUnit } from '../../../user-management-worker/src/services/pantry-normalize';
import { resolvePantryExpiry } from '../../../shared/pantry-expiry.js';
import { DESTRUCTIVE, READ_ONLY, WRITE, type RegisterTools } from './context';
import { normalizeRecipe } from './recipes';

const LOCATIONS = ['fridge', 'freezer', 'pantry', 'other'] as const;
const CLEARABLE_FIELDS = ['quantity', 'unit', 'expires_on'] as const;
const MAX_BATCH_UPDATES = 50;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

export const pantryItemInput = z.object({
  name: z.string().trim().min(1).max(200).describe('What it is, e.g. "whole milk". Receipt abbreviations and ALL-CAPS are tidied up.'),
  quantity: z.number().nonnegative().optional().describe('Amount on hand, in `unit`'),
  unit: z.string().trim().max(40).optional().describe('e.g. g, kg, ml, l, cup, can, piece. Spelling and case are normalized ("Cans" becomes "can").'),
  location: z.enum(LOCATIONS).optional()
    .describe('Where it is stored. If omitted it is guessed from the name (ice cream goes to the freezer), otherwise pantry'),
  expires_on: DATE.optional().describe('Best-before or use-by date (YYYY-MM-DD). If omitted, perishables get an estimated date from their category and location '
    + '(milk in the fridge: about a week; shelf-stable food like rice gets none). A date you give is always kept.'),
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

/** Normalize ledger event lines from backend camelCase into consistent snake_case. */
function normalizeLedgerEvent(raw: Record<string, unknown>) {
  const lines = Array.isArray(raw.lines)
    ? raw.lines.map((line) => {
        if (!isRecord(line)) return line;
        return {
          pantry_item_id: line.pantry_item_id ?? line.pantryItemId ?? null,
          name_norm: line.name_norm ?? line.nameNorm ?? null,
          qty: line.qty ?? null,
          unit: line.unit ?? null,
          action: line.action ?? null,
          remaining_quantity: line.remaining_quantity ?? line.remainingQuantity ?? null,
          ...(line.expected_quantity !== undefined || line.expectedQuantity !== undefined
            ? { expected_quantity: line.expected_quantity ?? line.expectedQuantity ?? null }
            : {}),
          ...(line.confidence !== undefined ? { confidence: line.confidence } : {}),
        };
      })
    : undefined;
  return {
    ...raw,
    ...(lines !== undefined ? { lines } : {}),
  };
}

/**
 * An existing pantry row that looks like a newly added item ("Duke's Mayonnaise" vs "mayonnaise").
 * `same` is the same ingredient once brand and qualifiers are ignored; `close` is a more or less
 * specific form of it (see shared/ingredient-match.js).
 */
export interface PossibleDuplicate {
  id: number;
  name: string;
  quantity: number | null;
  unit: string | null;
  location: string;
  match: 'same' | 'close';
}

export type PantryAddOutcome =
  // `expiry: 'estimated'` marks a created item whose expires_on was filled in by default (none was given).
  // `possible_duplicates` lists existing rows that look like the new item; the item is still created.
  | { action: 'created' | 'merged' | 'unchanged'; item: ReturnType<typeof view>; expiry?: 'estimated'; possible_duplicates?: PossibleDuplicate[] }
  | { action: 'failed'; name: string; error: string };

/**
 * Adds items one by one. With `continueOnError`, a failed item is reported as
 * `failed` and the rest still go through, so a caller that has already done
 * something irreversible (checked groceries off) can say exactly what is left.
 */
export async function addToPantry(
  user: UserApi,
  items: PantryAddInput[],
  merge: boolean,
  { continueOnError = false, today }: { continueOnError?: boolean; today?: string } = {},
): Promise<PantryAddOutcome[]> {
  const failed = (input: PantryAddInput, error: unknown): PantryAddOutcome =>
    ({ action: 'failed', name: input.name, error: error instanceof Error ? error.message : String(error) });
  let existing: PantryItem[];
  try {
    // merge: false means "create separate rows on purpose", so it neither reads the pantry nor warns.
    existing = merge ? await user.listPantry() : [];
  } catch (error) {
    if (!continueOnError) throw error;
    return items.map((input) => failed(input, error));
  }
  const outcomes: PantryAddOutcome[] = [];
  for (const input of items) {
    try {
      outcomes.push(await addOne(user, existing, input, merge, today));
    } catch (error) {
      if (!continueOnError) throw error;
      outcomes.push(failed(input, error));
    }
  }
  return outcomes;
}

async function addOne(user: UserApi, existing: PantryItem[], rawInput: PantryAddInput, merge: boolean, today?: string): Promise<PantryAddOutcome> {
  // Same cleanup the backend applies on write, so "EL PATO SCE CHILI" / "Cans" merges into
  // the stored "El Pato Sauce Chili" / "can" instead of becoming a near-duplicate row.
  const entry = normalizePantryEntry(rawInput);
  const input: PantryAddInput = {
    ...rawInput,
    name: entry.name || rawInput.name,
    ...(entry.quantity !== null ? { quantity: entry.quantity } : {}),
    ...(entry.unit !== null ? { unit: entry.unit } : {}),
  };
  const match = merge
    ? existing.find((item) => normalizeName(normalizePantryName(item.name)) === normalizeName(input.name)
      && normalizePantryUnit(item.unit) === normalizePantryUnit(input.unit)
      && (!input.location || item.location === input.location))
    : undefined;
  if (!match) {
    // New stock only: merging into an existing row never invents a date for it. The date is
    // computed here with the user's local calendar day; an explicit expires_on is kept as given.
    const expiry = resolvePantryExpiry({ explicit: input.expires_on, name: input.name, location: entry.location, today });
    // Looked up before the insert so the new row never reports itself.
    const possibleDuplicates = findPossibleDuplicates(input.name, existing).map(({ item, match: kind }): PossibleDuplicate => ({
      id: item.id, name: item.name, quantity: item.quantity, unit: item.unit, location: item.location, match: kind,
    }));
    const created = await user.createPantryItem({ ...input, ...(expiry.expires_on ? { expires_on: expiry.expires_on } : {}) } as PantryItemInput);
    existing.push(created);
    return {
      action: 'created',
      item: view(created),
      ...(expiry.estimated ? { expiry: 'estimated' as const } : {}),
      ...(possibleDuplicates.length ? { possible_duplicates: possibleDuplicates } : {}),
    };
  }
  if (input.quantity === undefined) return { action: 'unchanged', item: view(match) };
  const fields: Partial<PantryItemInput> = { quantity: (match.quantity ?? 0) + input.quantity };
  // Keep the soonest expiry: the older stock still has to be used first.
  if (input.expires_on && (!match.expires_on || input.expires_on < match.expires_on)) fields.expires_on = input.expires_on;
  const updated = await user.updatePantryItem(match.id, fields);
  Object.assign(match, updated);
  return { action: 'merged', item: view(updated) };
}

/**
 * The backend patch for one pantry edit: omitted fields stay as they are, "" clears a unit, and
 * `clear_fields` resets nullable fields to null. Empty when the edit asks for nothing.
 */
function buildPantryPatch(fields: Record<string, unknown>, clearFields: readonly string[] | undefined): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    patch[key] = key === 'unit' && value === '' ? null : value;
  }
  for (const field of clearFields ?? []) {
    patch[field] = null;
  }
  return patch;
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
    if (!item) throw new ToolInputError(`Pantry item ${line.pantry_item_id} does not exist. Call pantry_list for current ids.`, undefined, 'not_found');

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
  const found = (events as Array<Record<string, unknown>>).find((event) => event.cook_session_id === sessionId);
  return found ? normalizeLedgerEvent(found) : undefined;
}

type BatchEntry =
  | { index: number; id: number; status: 'updated'; item: ReturnType<typeof view> }
  | { index: number; id: number | null; status: 'failed'; code: string; errors: string[] };

export const registerPantryTools: RegisterTools = (server, { user, recipes, localDate }) => {
  server.registerTool('pantry_list', {
    title: 'List pantry',
    description: 'List what the user has in their pantry, fridge and freezer, soonest-expiring first. '
      + 'Use the returned ids with the other pantry tools.',
    inputSchema: {
      location: z.enum(LOCATIONS).optional().describe('Filter by storage location: fridge, freezer, pantry, or other'),
      query: z.string().trim().min(1).max(100).optional()
        .describe('Only items whose name contains this text, or that are the same ingredient once brand and qualifiers are ignored '
          + '(query "mayonnaise" finds "Duke\'s Mayonnaise"; "dry sherry or dry white wine" finds "White wine")'),
      expiring_within_days: z.number().int().min(0).max(365).optional()
        .describe('Only items that expire within this many days (already-expired items included)'),
    },
    annotations: READ_ONLY,
  }, ({ location, query, expiring_within_days }) => guard(async () => {
    const cutoff = expiring_within_days === undefined ? null : localDate(expiring_within_days);
    const needle = query ? normalizeName(query) : null;
    const items = (await user.listPantry())
      .filter((item) => !location || item.location === location)
      .filter((item) => !needle || normalizeName(item.name).includes(needle) || ingredientMatchKind(query, item.name) !== null)
      .filter((item) => cutoff === null || (item.expires_on !== null && item.expires_on <= cutoff))
      .map(view);
    const today = localDate();
    const expired = items.filter((item) => item.expires_on && item.expires_on < today).length;
    return ok(`${items.length} pantry item(s)${expired ? `, ${expired} already past their date` : ''}.`, { today, items });
  }));

  server.registerTool('pantry_add_items', {
    title: 'Add to pantry',
    description: 'Add up to 25 items to the pantry. Names, unit spelling and the default storage location are normalized the same way as in the app '
      + '(e.g. "ORG BBY SPNCH 5OZ" becomes "Organic Baby Spinach", 5 oz; ice cream defaults to the freezer). '
      + 'New perishable items without an expires_on get an estimated one from their category and location (flagged expiry: "estimated"); explicit dates are always kept. '
      + 'With merge (the default), an item that matches an existing one by name and unit '
      + '(and location, if given) adds to that row\'s quantity instead of creating a duplicate. Not idempotent: calling twice adds twice. '
      + 'A new item that looks like something already stocked (a brand or qualifier difference such as "Duke\'s Mayonnaise" vs "mayonnaise") '
      + 'is still added but flagged in `possible_duplicates` so you can check with the user and remove or merge it (not checked when merge is false).',
    inputSchema: {
      items: z.array(pantryItemInput).min(1).max(25),
      merge: z.boolean().default(true),
    },
    annotations: WRITE,
  }, ({ items, merge }) => guard(async () => {
    const outcomes = await addToPantry(user, items, merge, { today: localDate() });
    const created = outcomes.filter((outcome) => outcome.action === 'created').length;
    const flagged = outcomes.flatMap((outcome) => (
      outcome.action === 'created' && outcome.possible_duplicates?.length
        ? [`${outcome.item.name} (already have ${outcome.possible_duplicates.map((dup) => dup.name).join(', ')})`]
        : []
    ));
    const heads = flagged.length ? ` Possible duplicates: ${flagged.join('; ')}.` : '';
    return ok(`Added ${created} new item(s); merged ${outcomes.length - created} into existing ones.${heads}`, { results: outcomes });
  }));

  server.registerTool('pantry_update_item', {
    title: 'Correct a pantry item',
    description: 'Correct a pantry item\'s details (name, quantity, unit, location, expiry, tags) or clear nullable fields with clear_fields. '
      + 'To record cooking with or throwing away food, use pantry_record_usage instead so it is kept in the pantry history.',
    inputSchema: {
      id: z.number().int().positive().describe('Pantry item id from pantry_list'),
      name: z.string().trim().min(1).max(200).optional(),
      quantity: z.number().nonnegative().optional().describe('New quantity; to clear quantity to null, include "quantity" in clear_fields'),
      unit: z.string().trim().max(40).optional().describe('New unit; pass "" or include "unit" in clear_fields to clear'),
      location: z.enum(LOCATIONS).optional(),
      expires_on: DATE.optional().describe('New expiry date (YYYY-MM-DD); include "expires_on" in clear_fields to clear'),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
      clear_fields: z.array(z.enum(CLEARABLE_FIELDS)).max(3).optional()
        .describe('Nullable fields to reset to null: any of quantity, unit, expires_on'),
    },
    annotations: { ...WRITE, idempotentHint: true },
  }, ({ id, clear_fields, ...fields }) => guard(async () => {
    const patch = buildPantryPatch(fields, clear_fields);
    if (Object.keys(patch).length === 0) throw new ToolInputError('Give at least one field to change or clear.');
    const item = await user.updatePantryItem(id, patch as Partial<PantryItemInput>);
    return ok(`Updated ${item.name}.`, { item: view(item) });
  }));

  server.registerTool('pantry_batch_update_items', {
    title: 'Correct several pantry items',
    description: `Correct up to ${MAX_BATCH_UPDATES} pantry items in one call (post-shopping audits, unit cleanups, expiry passes). `
      + 'Each update is { id, ...fields } with the same fields as pantry_update_item (name, quantity, unit, location, expires_on, tags, clear_fields), '
      + 'normalized the same way. Updates are independent, not all-or-nothing: each gets its own entry in `results` (in request order) with '
      + 'status "updated" and the new item, or "failed" with a code (invalid, duplicate_id, not_found, update_failed) and reasons, while the rest still apply. '
      + 'An id may appear only once per call. Only malformed input as a whole (e.g. an empty list) is rejected outright. '
      + 'Retrying only the failed entries is safe. To record cooking or waste use pantry_record_usage instead.',
    inputSchema: {
      updates: z.array(z.object({
        id: z.number().int().positive().describe('Pantry item id from pantry_list'),
        name: z.string().trim().min(1).max(200).optional(),
        quantity: z.number().nonnegative().optional().describe('New quantity; to clear quantity to null, include "quantity" in clear_fields'),
        unit: z.string().trim().max(40).optional().describe('New unit; pass "" or include "unit" in clear_fields to clear'),
        location: z.enum(LOCATIONS).optional(),
        expires_on: DATE.optional().describe('New expiry date (YYYY-MM-DD); include "expires_on" in clear_fields to clear'),
        tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
        clear_fields: z.array(z.enum(CLEARABLE_FIELDS)).max(3).optional()
          .describe('Nullable fields to reset to null: any of quantity, unit, expires_on'),
      })).min(1).max(MAX_BATCH_UPDATES),
    },
    annotations: { ...WRITE, idempotentHint: true },
  }, ({ updates }) => guard(async () => {
    // An update that asks for nothing is reported on its own entry instead of failing the whole call.
    const pending: Array<{ index: number; update: PantryBatchUpdate }> = [];
    const skipped = new Map<number, BatchEntry>();
    updates.forEach(({ id, clear_fields, ...fields }, index) => {
      const patch = buildPantryPatch(fields, clear_fields);
      if (Object.keys(patch).length === 0) {
        skipped.set(index, { index, id, status: 'failed', code: 'invalid', errors: ['Give at least one field to change or clear.'] });
      } else {
        pending.push({ index, update: { id, ...patch } as PantryBatchUpdate });
      }
    });
    const outcome = pending.length ? await user.batchUpdatePantryItems(pending.map(({ update }) => update)) : { results: [] };
    // The backend numbers entries within what was sent; map them back to the caller's positions.
    const results: BatchEntry[] = [...skipped.values()];
    for (const result of outcome.results) {
      const index = pending[result.index]?.index ?? result.index;
      results.push(result.status === 'updated'
        ? { index, id: result.id, status: 'updated', item: view(result.item) }
        : { index, id: result.id, status: 'failed', code: result.code, errors: result.errors });
    }
    results.sort((a, b) => a.index - b.index);
    const updated = results.filter((result) => result.status === 'updated').length;
    const failed = results.length - updated;
    const failures = results.flatMap((result) => (result.status === 'failed' ? [`#${result.index + 1} (id ${result.id ?? '?'}): ${result.errors.join('; ')}`] : []));
    const summary = `Updated ${updated} of ${results.length} pantry item(s)${failed ? `; ${failed} failed. ${failures.join(' | ')}` : '.'}`;
    return ok(summary, { summary: { requested: results.length, updated, failed }, results });
  }));

  server.registerTool('pantry_delete_item', {
    title: 'Delete a pantry item',
    description: 'Delete a pantry item that was added by mistake without recording a cooking or waste ledger event. '
      + 'When food was actually cooked or thrown away, use pantry_record_usage instead so pantry_history stays accurate.',
    inputSchema: {
      id: z.number().int().positive().describe('Pantry item id from pantry_list'),
    },
    annotations: DESTRUCTIVE,
  }, ({ id }) => guard(async () => {
    await user.deletePantryItem(id);
    return ok(`Deleted pantry item ${id}.`, { deleted_id: id });
  }));

  server.registerTool('pantry_plan_for_recipe', {
    title: 'Plan pantry depletion for a recipe',
    description: 'Match a recipe\'s ingredients against the user\'s current pantry and build ready-to-confirm lines for pantry_record_usage. '
      + 'Read-only: nothing is deducted until you pass the returned lines to pantry_record_usage.',
    inputSchema: {
      recipe_id: z.string().trim().min(1).max(200).describe('Recipe id from recipes_search, recipes_cookable, or meal_plan_get'),
      servings: z.number().positive().max(100).optional()
        .describe('Optional servings cooked; scales ingredient quantities relative to the recipe yield when numeric'),
    },
    annotations: READ_ONLY,
  }, ({ recipe_id, servings }) => guard(async () => {
    const [rawRecipe, pantry] = await Promise.all([recipes.get(recipe_id), user.listPantry()]);
    const recipe = normalizeRecipe(recipe_id, rawRecipe);
    const today = localDate();

    const yieldMatch = String(recipe.recipe_yield ?? '').match(/\d+(?:\.\d+)?/);
    const recipeServings = yieldMatch ? Number(yieldMatch[0]) : 0;
    const scale = servings && recipeServings > 0 ? Math.round((servings / recipeServings) * 1000) / 1000 : 1;

    const usable = pantry
      .filter((item) => (!item.expires_on || item.expires_on >= today) && (item.quantity === null || item.quantity > 0))
      .sort((a, b) => {
        if (!a.expires_on && !b.expires_on) return 0;
        if (!a.expires_on) return 1;
        if (!b.expires_on) return -1;
        return a.expires_on.localeCompare(b.expires_on);
      });

    const states = new Map<number, { remaining: number | null; unit: string | null; removed: boolean }>();
    const getState = (item: PantryItem) => {
      let state = states.get(item.id);
      if (!state) {
        state = { remaining: item.quantity, unit: item.unit, removed: false };
        states.set(item.id, state);
      }
      return state;
    };

    const byItem = new Map<number, {
      pantry_item_id: number;
      pantry_item_name: string;
      ingredients: string[];
      action: 'update' | 'remove';
      used_quantity: number | null;
      unit: string | null;
      remaining_quantity: number | null;
    }>();
    const unmatched: string[] = [];

    for (const rawLine of recipe.ingredients) {
      const parsed = parseIngredientLine(rawLine);
      const normName = normalizeName(parsed.name);
      if (!normName || PANTRY_STAPLES.has(normName)) continue;

      const qtyInfo = parseQuantityAndUnit(parsed.quantity, parsed.unit || null);
      const needed = qtyInfo.quantity !== null ? qtyInfo.quantity * scale : null;
      const matches = usable.filter((item) => pantryNamesMatch(parsed.name, item.name));
      if (matches.length === 0) {
        unmatched.push(rawLine);
        continue;
      }

      let remainingNeed = needed;
      let appliedMeasured = false;
      if (remainingNeed !== null && remainingNeed > 0) {
        for (const item of matches) {
          if (remainingNeed <= 0.0001) break;
          const state = getState(item);
          if (state.removed || state.remaining === null) continue;
          const neededInPantryUnit = convertQuantity(remainingNeed, qtyInfo.unit, state.unit);
          if (neededInPantryUnit === null) continue;
          const decrement = Math.min(state.remaining, neededInPantryUnit);
          if (decrement <= 0) continue;
          const consumedInRecipeUnit = convertQuantity(decrement, state.unit, qtyInfo.unit) ?? decrement;
          state.remaining = Math.max(0, state.remaining - decrement);
          if (state.remaining <= 0.0001) {
            state.remaining = 0;
            state.removed = true;
          }
          remainingNeed -= consumedInRecipeUnit;
          appliedMeasured = true;

          const prev = byItem.get(item.id);
          const roundedDec = Math.round(decrement * 1000) / 1000;
          const roundedRem = state.removed ? null : Math.round(state.remaining * 1000) / 1000;
          if (!prev) {
            byItem.set(item.id, {
              pantry_item_id: item.id,
              pantry_item_name: item.name,
              ingredients: [parsed.name],
              action: state.removed ? 'remove' : 'update',
              used_quantity: state.removed ? null : roundedDec,
              unit: state.unit,
              remaining_quantity: roundedRem,
            });
          } else {
            if (!prev.ingredients.includes(parsed.name)) prev.ingredients.push(parsed.name);
            if (state.removed || prev.action === 'remove') {
              prev.action = 'remove';
              prev.used_quantity = null;
              prev.remaining_quantity = null;
            } else {
              prev.used_quantity = Math.round(((prev.used_quantity ?? 0) + roundedDec) * 1000) / 1000;
              prev.remaining_quantity = roundedRem;
            }
          }
        }
      }

      if (!appliedMeasured) {
        const fallback = matches.find((item) => !getState(item).removed);
        if (fallback) {
          const state = getState(fallback);
          state.removed = true;
          const prev = byItem.get(fallback.id);
          if (!prev) {
            byItem.set(fallback.id, {
              pantry_item_id: fallback.id,
              pantry_item_name: fallback.name,
              ingredients: [parsed.name],
              action: 'remove',
              used_quantity: null,
              unit: state.unit,
              remaining_quantity: null,
            });
          } else {
            if (!prev.ingredients.includes(parsed.name)) prev.ingredients.push(parsed.name);
            prev.action = 'remove';
            prev.used_quantity = null;
            prev.remaining_quantity = null;
          }
        }
      }
    }

    const planned = [...byItem.values()];
    const lines = planned.map((entry) =>
      entry.action === 'remove'
        ? { pantry_item_id: entry.pantry_item_id, remove: true as const }
        : { pantry_item_id: entry.pantry_item_id, remaining_quantity: entry.remaining_quantity! },
    );

    return ok(
      planned.length
        ? `Matched ${planned.length} pantry item(s) for ${recipe.name} (${unmatched.length} recipe ingredient(s) not in pantry).`
        : `No pantry items matched ${recipe.name}.`,
      {
        recipe_id,
        recipe_name: recipe.name,
        scale,
        planned_depletions: planned,
        unmatched_ingredients: unmatched,
        ready_for_pantry_record_usage: { kind: 'cooked' as const, recipe_id, lines },
      },
    );
  }));

  server.registerTool('pantry_record_usage', {
    title: 'Record cooking or waste',
    description: 'Record that pantry food was used in cooking (kind: "cooked") or thrown away (kind: "wasted"). Two steps: call with confirm: false to get a '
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
        proposal_id ? 'conflict' : 'invalid_input',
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
    inputSchema: { limit: z.number().int().min(1).max(200).default(50).describe('Maximum events to return (1–200, default 50)') },
    annotations: READ_ONLY,
  }, ({ limit }) => guard(async () => {
    const events = (await user.ledgerHistory(limit)).map((event) => normalizeLedgerEvent(event));
    return ok(`${events.length} event(s).`, { events });
  }));
};
