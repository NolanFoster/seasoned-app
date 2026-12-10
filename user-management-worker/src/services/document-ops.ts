/**
 * Item-level edits to the grocery list and meal plan documents.
 *
 * Clients used to edit these documents only by replacing them whole, so a
 * second writer (another tab, or an agent) could overwrite fields it never
 * meant to touch. These ops name exactly what changes; the worker applies them
 * to the current stored document. Every op is safe to retry: removing a
 * missing id or re-checking a checked item reports `not_found` or no change
 * rather than failing the whole patch.
 *
 * The functions here are pure. MealPlanService handles storage and
 * compare-and-swap.
 */
import { MEAL_TYPES } from './meal-plan';

export const MAX_OPS = 100;
const MAX_NAME = 200;
const MAX_QUANTITY = 40;
const MAX_UNIT = 40;
const MAX_CATEGORY = 60;
const MAX_NOTES = 500;
const MAX_IDS_PER_OP = 200;
const MAX_ENTRY_BYTES = 32_000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
export const ITEM_SOURCES = ['user-added', 'agent'] as const;
export type ItemSource = (typeof ITEM_SOURCES)[number];

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value: unknown, max: number, { required = false } = {}): string | null | undefined {
  if (value === undefined || value === null) return required ? undefined : null;
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (required && !trimmed) return undefined;
  return trimmed.length > max ? undefined : trimmed;
}

function idList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IDS_PER_OP) return undefined;
  if (value.some((id) => typeof id !== 'string' || !id || id.length > 200)) return undefined;
  return value as string[];
}

/** Lower-case, accent-free, single-spaced: how two grocery lines are recognised as the same thing. */
export function normalizeItemName(name: string): string {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/* ─────────────────────────────── Grocery list ─────────────────────────────── */

export type GroceryFields = { name?: string; quantity?: string; unit?: string; category?: string; notes?: string };

export type GroceryOp =
  | { op: 'add'; item: GroceryFields & { name: string }; mergeDuplicates: boolean }
  | { op: 'update'; id: string; fields: GroceryFields }
  | { op: 'set_completed'; ids: string[]; completed: boolean }
  | { op: 'remove'; ids: string[] }
  | { op: 'remove_completed' };

export type OpResult = { op: string; index: number; ids?: string[]; merged?: boolean; notFound?: string[]; removed?: number };

function parseGroceryFields(raw: unknown, { requireName }: { requireName: boolean }): GroceryFields | string {
  if (!isRecord(raw)) return 'must be an object';
  const fields: GroceryFields = {};
  const limits: Array<[keyof GroceryFields, number]> = [
    ['name', MAX_NAME], ['quantity', MAX_QUANTITY], ['unit', MAX_UNIT], ['category', MAX_CATEGORY], ['notes', MAX_NOTES],
  ];
  for (const [key, max] of limits) {
    if (raw[key] === undefined) continue;
    const value = boundedString(raw[key], max, { required: key === 'name' });
    if (value === undefined) return `${key} must be a string of at most ${max} characters${key === 'name' ? ' and not empty' : ''}`;
    fields[key] = value ?? '';
  }
  if (requireName && !fields.name) return 'name is required';
  if (!requireName && Object.keys(fields).length === 0) return 'provide at least one field';
  return fields;
}

export function parseGroceryOps(input: unknown): { ops?: GroceryOp[]; errors: string[] } {
  if (!Array.isArray(input) || input.length === 0) return { errors: ['ops must be a non-empty array'] };
  if (input.length > MAX_OPS) return { errors: [`ops may hold at most ${MAX_OPS} operations`] };
  const ops: GroceryOp[] = [];
  const errors: string[] = [];
  input.forEach((raw, index) => {
    const at = `ops[${index}]`;
    if (!isRecord(raw)) { errors.push(`${at} must be an object`); return; }
    switch (raw.op) {
      case 'add': {
        const item = parseGroceryFields(raw.item, { requireName: true });
        if (typeof item === 'string') { errors.push(`${at}.item ${item}`); return; }
        if (raw.mergeDuplicates !== undefined && typeof raw.mergeDuplicates !== 'boolean') {
          errors.push(`${at}.mergeDuplicates must be a boolean`); return;
        }
        ops.push({ op: 'add', item: item as GroceryFields & { name: string }, mergeDuplicates: raw.mergeDuplicates !== false });
        return;
      }
      case 'update': {
        if (typeof raw.id !== 'string' || !raw.id) { errors.push(`${at}.id is required`); return; }
        const fields = parseGroceryFields(raw.fields, { requireName: false });
        if (typeof fields === 'string') { errors.push(`${at}.fields ${fields}`); return; }
        ops.push({ op: 'update', id: raw.id, fields });
        return;
      }
      case 'set_completed': {
        const ids = idList(raw.ids);
        if (!ids) { errors.push(`${at}.ids must be 1-${MAX_IDS_PER_OP} item ids`); return; }
        if (typeof raw.completed !== 'boolean') { errors.push(`${at}.completed must be a boolean`); return; }
        ops.push({ op: 'set_completed', ids, completed: raw.completed });
        return;
      }
      case 'remove': {
        const ids = idList(raw.ids);
        if (!ids) { errors.push(`${at}.ids must be 1-${MAX_IDS_PER_OP} item ids`); return; }
        ops.push({ op: 'remove', ids });
        return;
      }
      case 'remove_completed':
        ops.push({ op: 'remove_completed' });
        return;
      default:
        errors.push(`${at}.op must be one of add, update, set_completed, remove, remove_completed`);
    }
  });
  return errors.length ? { errors } : { ops, errors: [] };
}

const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/;

/** Combines two quantities for one merged line: sums plain numbers, otherwise joins them. */
function combineQuantities(existing: string, added: string): string {
  if (!added) return existing;
  if (!existing) return added;
  if (PLAIN_NUMBER.test(existing) && PLAIN_NUMBER.test(added)) {
    return String(Math.round((Number(existing) + Number(added)) * 1000) / 1000);
  }
  return `${existing} + ${added}`;
}

export interface OpContext {
  now: number;
  newId: () => string;
  source: ItemSource;
}

export function applyGroceryOps(items: unknown[], ops: GroceryOp[], ctx: OpContext): { items: Json[]; results: OpResult[] } {
  let list: Json[] = items.filter(isRecord).map((item) => ({ ...item }));
  const results: OpResult[] = [];

  ops.forEach((op, index) => {
    switch (op.op) {
      case 'add': {
        const key = normalizeItemName(op.item.name);
        const unit = (op.item.unit ?? '').toLowerCase();
        const match = op.mergeDuplicates
          ? list.find((item) => !item.completed
            && typeof item.name === 'string' && normalizeItemName(item.name) === key
            && String(item.unit ?? '').toLowerCase() === unit)
          : undefined;
        if (match) {
          match.quantity = combineQuantities(String(match.quantity ?? ''), op.item.quantity ?? '');
          if (op.item.notes) match.notes = match.notes ? `${match.notes}; ${op.item.notes}` : op.item.notes;
          results.push({ op: 'add', index, ids: [String(match.id)], merged: true });
          return;
        }
        // Same shape the app's own "add item" form produces, so the item
        // renders and behaves like any other custom item.
        const item: Json = {
          id: ctx.newId(),
          name: op.item.name,
          quantity: op.item.quantity ?? '',
          unit: op.item.unit ?? '',
          category: op.item.category || 'Other',
          completed: false,
          notes: op.item.notes ?? '',
          createdAt: ctx.now,
          isCustom: true,
          source: ctx.source,
        };
        list.push(item);
        results.push({ op: 'add', index, ids: [String(item.id)], merged: false });
        return;
      }
      case 'update': {
        const item = list.find((candidate) => candidate.id === op.id);
        if (!item) { results.push({ op: 'update', index, notFound: [op.id] }); return; }
        Object.assign(item, op.fields);
        results.push({ op: 'update', index, ids: [op.id] });
        return;
      }
      case 'set_completed': {
        const found: string[] = [];
        for (const item of list) {
          if (op.ids.includes(String(item.id))) { item.completed = op.completed; found.push(String(item.id)); }
        }
        results.push({ op: 'set_completed', index, ids: found, notFound: op.ids.filter((id) => !found.includes(id)) });
        return;
      }
      case 'remove': {
        const before = list.length;
        const found = list.filter((item) => op.ids.includes(String(item.id))).map((item) => String(item.id));
        list = list.filter((item) => !op.ids.includes(String(item.id)));
        results.push({ op: 'remove', index, ids: found, removed: before - list.length, notFound: op.ids.filter((id) => !found.includes(id)) });
        return;
      }
      case 'remove_completed': {
        const before = list.length;
        list = list.filter((item) => !item.completed);
        results.push({ op: 'remove_completed', index, removed: before - list.length });
        return;
      }
    }
  });

  return { items: list, results };
}

/* ──────────────────────────────── Meal plan ──────────────────────────────── */

type MealType = (typeof MEAL_TYPES)[number];

export type MealPlanOp =
  | { op: 'add'; date: string; mealType: MealType; recipe: Json }
  | { op: 'remove'; entryIds: string[] }
  | { op: 'move'; entryId: string; toDate: string; toMealType: MealType };

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validMealType(value: unknown): value is MealType {
  return typeof value === 'string' && (MEAL_TYPES as readonly string[]).includes(value);
}

export function parseMealPlanOps(input: unknown): { ops?: MealPlanOp[]; errors: string[] } {
  if (!Array.isArray(input) || input.length === 0) return { errors: ['ops must be a non-empty array'] };
  if (input.length > MAX_OPS) return { errors: [`ops may hold at most ${MAX_OPS} operations`] };
  const ops: MealPlanOp[] = [];
  const errors: string[] = [];
  input.forEach((raw, index) => {
    const at = `ops[${index}]`;
    if (!isRecord(raw)) { errors.push(`${at} must be an object`); return; }
    switch (raw.op) {
      case 'add': {
        if (!validDate(raw.date)) { errors.push(`${at}.date must be a valid YYYY-MM-DD date`); return; }
        if (!validMealType(raw.mealType)) { errors.push(`${at}.mealType must be one of ${MEAL_TYPES.join(', ')}`); return; }
        const recipe = raw.recipe;
        if (!isRecord(recipe) || typeof recipe.id !== 'string' || !recipe.id || typeof recipe.name !== 'string' || !recipe.name.trim()) {
          errors.push(`${at}.recipe must be an object with string id and name`); return;
        }
        if (recipe.ingredients !== undefined && (!Array.isArray(recipe.ingredients) || recipe.ingredients.some((line) => typeof line !== 'string'))) {
          errors.push(`${at}.recipe.ingredients must be an array of strings`); return;
        }
        if (JSON.stringify(recipe).length > MAX_ENTRY_BYTES) { errors.push(`${at}.recipe must serialize to at most ${MAX_ENTRY_BYTES} characters`); return; }
        ops.push({ op: 'add', date: raw.date, mealType: raw.mealType, recipe });
        return;
      }
      case 'remove': {
        const ids = idList(raw.entryIds);
        if (!ids) { errors.push(`${at}.entryIds must be 1-${MAX_IDS_PER_OP} entry ids`); return; }
        ops.push({ op: 'remove', entryIds: ids });
        return;
      }
      case 'move': {
        if (typeof raw.entryId !== 'string' || !raw.entryId) { errors.push(`${at}.entryId is required`); return; }
        if (!validDate(raw.toDate)) { errors.push(`${at}.toDate must be a valid YYYY-MM-DD date`); return; }
        if (!validMealType(raw.toMealType)) { errors.push(`${at}.toMealType must be one of ${MEAL_TYPES.join(', ')}`); return; }
        ops.push({ op: 'move', entryId: raw.entryId, toDate: raw.toDate, toMealType: raw.toMealType });
        return;
      }
      default:
        errors.push(`${at}.op must be one of add, remove, move`);
    }
  });
  return errors.length ? { errors } : { ops, errors: [] };
}

type Plan = Record<string, Record<string, unknown[]>>;

function emptyDay(): Record<string, unknown[]> {
  return Object.fromEntries(MEAL_TYPES.map((mealType) => [mealType, []]));
}

/** Removes an entry wherever it is; returns it, or null when absent. */
function takeEntry(plan: Plan, entryId: string): Json | null {
  for (const day of Object.values(plan)) {
    for (const mealType of Object.keys(day)) {
      const slot = day[mealType];
      const index = slot.findIndex((entry) => isRecord(entry) && entry.id === entryId);
      if (index >= 0) return slot.splice(index, 1)[0] as Json;
    }
  }
  return null;
}

export function applyMealPlanOps(mealPlan: Plan, ops: MealPlanOp[], ctx: OpContext): { mealPlan: Plan; results: OpResult[] } {
  const plan: Plan = JSON.parse(JSON.stringify(mealPlan ?? {}));
  const results: OpResult[] = [];
  const dayFor = (date: string) => {
    plan[date] = { ...emptyDay(), ...(plan[date] ?? {}) };
    return plan[date];
  };

  ops.forEach((op, index) => {
    switch (op.op) {
      case 'add': {
        // The app stores each entry as a copy of the recipe with a fresh
        // entry id. recipeId keeps the link back to the recipe itself.
        const entry: Json = { ...op.recipe, id: ctx.newId(), recipeId: op.recipe.id, addedBy: ctx.source, addedAt: ctx.now };
        dayFor(op.date)[op.mealType].push(entry);
        results.push({ op: 'add', index, ids: [String(entry.id)] });
        return;
      }
      case 'remove': {
        const found = op.entryIds.filter((id) => takeEntry(plan, id) !== null);
        results.push({ op: 'remove', index, ids: found, removed: found.length, notFound: op.entryIds.filter((id) => !found.includes(id)) });
        return;
      }
      case 'move': {
        const entry = takeEntry(plan, op.entryId);
        if (!entry) { results.push({ op: 'move', index, notFound: [op.entryId] }); return; }
        dayFor(op.toDate)[op.toMealType].push(entry);
        results.push({ op: 'move', index, ids: [op.entryId] });
        return;
      }
    }
  });

  return { mealPlan: plan, results };
}
