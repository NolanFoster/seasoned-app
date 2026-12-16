/** Name, unit, and quantity helpers kept in step with shared/pantry-planning.js and user-management-worker. */

export function normalizeName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[()[\]{},;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const UNIT_ALIASES: Record<string, string> = {
  bag: 'bag', bags: 'bag', bottle: 'bottle', bottles: 'bottle', box: 'box', boxes: 'box',
  can: 'can', cans: 'can', cup: 'cup', cups: 'cup', c: 'cup',
  dozen: 'dozen', doz: 'dozen',
  gram: 'g', grams: 'g', g: 'g', kilogram: 'kg', kilograms: 'kg', kg: 'kg',
  pound: 'lb', pounds: 'lb', lb: 'lb', lbs: 'lb', ounce: 'oz', ounces: 'oz', oz: 'oz',
  tablespoon: 'tbsp', tablespoons: 'tbsp', tbsp: 'tbsp', teaspoon: 'tsp', teaspoons: 'tsp', tsp: 'tsp',
  milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', ml: 'ml',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l', l: 'l',
  pinch: 'pinch', pinches: 'pinch', bunch: 'bunch', bunches: 'bunch',
  clove: 'clove', cloves: 'clove', slice: 'slice', slices: 'slice',
  piece: 'piece', pieces: 'piece', sprig: 'sprig', sprigs: 'sprig',
  rack: 'rack', racks: 'rack', head: 'head', heads: 'head', stalk: 'stalk', stalks: 'stalk',
  stick: 'stick', sticks: 'stick', jar: 'jar', jars: 'jar', pkg: 'package', package: 'package', packages: 'package',
};

const KNOWN_UNITS = new Set(Object.keys(UNIT_ALIASES));
const STOP_WORDS = new Set(['a', 'an', 'and', 'of', 'or', 'the', 'to', 'for', 'with', 'divided', 'as', 'needed']);
export const PANTRY_STAPLES = new Set(['salt', 'water', 'ice', 'pepper', 'black pepper', 'kosher salt', 'sea salt']);

const UNICODE_FRACTIONS: Record<string, number> = {
  '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875,
};

const NUMBER_TOKEN = '(?:\\d+\\s+\\d+\\s*\\/\\s*\\d+|\\d+\\s*\\/\\s*\\d+|\\d+(?:\\.\\d+)?|\\.\\d+|[¼½¾⅓⅔⅛⅜⅝⅞])';
const LEADING_QTY_RE = new RegExp(`^\\s*(${NUMBER_TOKEN})(?:\\s*[-–]\\s*${NUMBER_TOKEN})?\\s*(.*)$`);

export function normalizeUnit(value: string | null | undefined): string {
  const unit = (value ?? '').trim().toLowerCase();
  return UNIT_ALIASES[unit] ?? unit;
}

/** Used when the user has not chosen a time zone (legacy tokens, grants made before the setting existed). */
export const DEFAULT_TIME_ZONE = 'UTC';

/**
 * The canonical IANA name of a time zone ("america/new_york" becomes
 * "America/New_York"), or null when the runtime does not know it.
 */
export function normalizeTimeZone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const zone = value.trim();
  if (!zone || zone.length > 64) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * Today's calendar date in `timeZone` as YYYY-MM-DD, plus `days`.
 *
 * The meal plan is keyed by the day the user sees on their calendar, so
 * "today" has to be their local date: in UTC it is already tomorrow on a US
 * evening.
 */
export function isoDate(days = 0, now = new Date(), timeZone = DEFAULT_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return addDays(`${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`, days);
}

/** A YYYY-MM-DD date moved by `days`. */
export function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Parse a plain number, fraction ("1/2"), mixed number ("1 1/2"), or unicode fraction. */
export function parseNumericToken(value: string): number | null {
  const text = value.trim();
  if (UNICODE_FRACTIONS[text] !== undefined) return UNICODE_FRACTIONS[text];
  const mixed = text.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/);
  if (mixed && Number(mixed[3]) !== 0) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const fraction = text.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (fraction && Number(fraction[2]) !== 0) return Number(fraction[1]) / Number(fraction[2]);
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return Number(text);
  return null;
}

/** A grocery quantity string that is just a number ("2", "1.5"), as a number. */
export function plainNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) return Number(value);
  return null;
}

/**
 * Parse a grocery quantity string such as "2", "1/2", "500 g", or "1 dozen"
 * into a numeric quantity and optional unit.
 */
export function parseQuantityAndUnit(
  rawQuantity: unknown,
  rawUnit?: string | null,
): { quantity: number | null; unit: string | null } {
  const fallbackUnit = rawUnit?.trim() ? rawUnit.trim() : null;
  if (typeof rawQuantity === 'number' && Number.isFinite(rawQuantity) && rawQuantity >= 0) {
    return { quantity: rawQuantity, unit: fallbackUnit };
  }
  if (typeof rawQuantity !== 'string' || !rawQuantity.trim()) {
    return { quantity: null, unit: fallbackUnit };
  }
  const match = rawQuantity.trim().match(LEADING_QTY_RE);
  if (!match) return { quantity: null, unit: fallbackUnit };
  const quantity = parseNumericToken(match[1]);
  if (quantity === null || quantity < 0) return { quantity: null, unit: fallbackUnit };
  const rest = match[2].trim();
  // Accept a trailing single-word unit (e.g. "dozen", "oz", "cans") if no explicit unit was provided.
  const parsedUnit = !fallbackUnit && /^[a-zA-Z]{1,24}$/.test(rest) ? normalizeUnit(rest) : fallbackUnit;
  if (rest && !fallbackUnit && !/^[a-zA-Z]{1,24}$/.test(rest)) {
    return { quantity: null, unit: fallbackUnit };
  }
  return { quantity: Math.round(quantity * 1000) / 1000, unit: parsedUnit };
}

/** Parse a recipe ingredient line like "2 tbsp olive oil, divided" into grocery fields. */
export function parseIngredientLine(raw: string): { name: string; quantity: string; unit: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(LEADING_QTY_RE);
  if (!match) return { name: trimmed, quantity: '', unit: '' };
  const qtyText = match[1].trim();
  let rest = match[2].trim();
  let unit = '';
  const unitMatch = rest.match(/^([a-zA-Z]+)\.?(?:\s+|$)(.*)$/);
  if (unitMatch && KNOWN_UNITS.has(unitMatch[1].toLowerCase()) && unitMatch[2].trim()) {
    unit = normalizeUnit(unitMatch[1]);
    rest = unitMatch[2].trim();
  }
  // Drop leading "of " after a unit (e.g. "1 cup of broth").
  rest = rest.replace(/^of\s+/i, '').trim();
  if (!rest) return { name: trimmed, quantity: '', unit: '' };
  return { name: rest, quantity: qtyText, unit };
}

function singularize(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

function ingredientTokens(value: string): string[] {
  return normalizeName(value)
    .split(' ')
    .map(singularize)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

/** Conservative match between a grocery item name and a pantry item name. */
export function pantryNamesMatch(left: string, right: string): boolean {
  const leftTokens = new Set(ingredientTokens(left));
  const rightTokens = new Set(ingredientTokens(right));
  if (!leftTokens.size || !rightTokens.size) return false;
  const [smaller, larger] = leftTokens.size <= rightTokens.size ? [leftTokens, rightTokens] : [rightTokens, leftTokens];
  const overlap = [...smaller].filter((token) => larger.has(token)).length;
  return overlap === smaller.size && (smaller.size > 1 || [...smaller][0].length >= 3);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  hellip: '…',
};

/** Decode common HTML entities that appear in imported recipe titles/descriptions. */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Truncate text cleanly at a word boundary without chopping a word in half. */
export function truncateWords(text: string, maxLength: number): string {
  const clean = decodeHtmlEntities(text).trim();
  if (clean.length <= maxLength) return clean;
  const slice = clean.slice(0, maxLength - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLength * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[.,;:\s]+$/, '')}…`;
}

const MASS_TO_G: Record<string, number> = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };
const VOL_TO_ML: Record<string, number> = { ml: 1, l: 1000, tsp: 4.92892, tbsp: 14.7868, cup: 236.588 };

/** Convert a numeric amount between compatible mass or volume units, or null if incompatible. */
export function convertQuantity(amount: number, fromUnit: string | null | undefined, toUnit: string | null | undefined): number | null {
  const from = normalizeUnit(fromUnit);
  const to = normalizeUnit(toUnit);
  if (!from || !to) return amount;
  if (from === to) return amount;
  if (from in MASS_TO_G && to in MASS_TO_G) return (amount * MASS_TO_G[from]) / MASS_TO_G[to];
  if (from in VOL_TO_ML && to in VOL_TO_ML) return (amount * VOL_TO_ML[from]) / VOL_TO_ML[to];
  return null;
}

/** Hex SHA-256 of a string (Web Crypto, available in Workers and Node). */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
