/**
 * Single source of truth for how pantry items are cleaned up on the way in.
 *
 * Every ingestion path uses it: POST/PATCH /me/pantry-items (the Seasoned app
 * UI and the MCP pantry tools both end up there), receipt and photo scans, and
 * barcode lookups. The seasoned-mcp-worker imports this same file so its merge
 * matching agrees with what the backend stores.
 *
 * Keep this file dependency-free: it is bundled into more than one worker.
 */

export const PANTRY_LOCATIONS = ['fridge', 'freezer', 'pantry', 'other'] as const;
export type PantryLocationName = (typeof PANTRY_LOCATIONS)[number];

/** Location used when nothing was chosen and the name gives no hint. */
export const DEFAULT_PANTRY_LOCATION: PantryLocationName = 'pantry';

const MAX_NAME_LENGTH = 200;
const MAX_UNIT_LENGTH = 40;

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

/** Spelling variants mapped to one canonical, lower-case, singular unit. */
const UNIT_ALIASES: Record<string, string> = {
  // weight
  g: 'g', gram: 'g', grams: 'g', gm: 'g', kg: 'kg', kilogram: 'kg', kilograms: 'kg', kilo: 'kg', kilos: 'kg',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', oz: 'oz', ounce: 'oz', ounces: 'oz',
  // volume
  ml: 'ml', milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml',
  l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l', ltr: 'l',
  'fl oz': 'fl oz', floz: 'fl oz', 'fl. oz': 'fl oz', 'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz',
  gal: 'gal', gallon: 'gal', gallons: 'gal', qt: 'qt', quart: 'qt', quarts: 'qt', pt: 'pt', pint: 'pt', pints: 'pt',
  cup: 'cup', cups: 'cup', c: 'cup', tbsp: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp', tbs: 'tbsp',
  tsp: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp',
  // containers and counts
  bag: 'bag', bags: 'bag', bottle: 'bottle', bottles: 'bottle', btl: 'bottle', box: 'box', boxes: 'box',
  can: 'can', cans: 'can', tin: 'can', tins: 'can', jar: 'jar', jars: 'jar', carton: 'carton', cartons: 'carton',
  pouch: 'pouch', pouches: 'pouch', tub: 'tub', tubs: 'tub', loaf: 'loaf', loaves: 'loaf',
  pkg: 'package', pkgs: 'package', pk: 'package', pack: 'package', packs: 'package', package: 'package', packages: 'package',
  packet: 'packet', packets: 'packet',
  piece: 'piece', pieces: 'piece', pc: 'piece', pcs: 'piece', each: 'piece', ea: 'piece', ct: 'piece', count: 'piece',
  dozen: 'dozen', doz: 'dozen', bunch: 'bunch', bunches: 'bunch', head: 'head', heads: 'head',
  stalk: 'stalk', stalks: 'stalk', stick: 'stick', sticks: 'stick', slice: 'slice', slices: 'slice',
  clove: 'clove', cloves: 'clove', sprig: 'sprig', sprigs: 'sprig', pinch: 'pinch', pinches: 'pinch',
  rack: 'rack', racks: 'rack',
};

/** Own-property lookup, so "constructor" or "__proto__" in untrusted input never resolves to something inherited. */
function ownValue(map: Record<string, string>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/** Unknown plural units ("sleeves") fall back to a conservative singular. */
function singularize(word: string): string {
  if (word.length <= 3 || /[^a-z]/.test(word)) return word;
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (/(ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/**
 * The canonical spelling of a unit: lower case, singular, aliases folded
 * ("Cans" -> "can", "LBS." -> "lb", "Fluid Ounces" -> "fl oz"). Blank or
 * non-string input is "no unit" (null).
 */
export function normalizePantryUnit(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.+$/, '').trim();
  if (!cleaned) return null;
  const alias = ownValue(UNIT_ALIASES, cleaned) ?? ownValue(UNIT_ALIASES, cleaned.replace(/\./g, ''));
  return (alias ?? singularize(cleaned)).slice(0, MAX_UNIT_LENGTH);
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/**
 * Receipt abbreviations that are not words in their own right, so expanding
 * them is safe in any casing. Deliberately short: ambiguous ones (WHT, VAN,
 * LT, SC) are left alone rather than guessed.
 */
const NAME_ABBREVIATIONS: Record<string, string> = {
  sce: 'sauce', org: 'organic', orgnc: 'organic', bby: 'baby', spnch: 'spinach',
  chkn: 'chicken', ckn: 'chicken', brst: 'breast', grnd: 'ground', whl: 'whole', pnut: 'peanut', btr: 'butter',
  chs: 'cheese', chse: 'cheese', ygrt: 'yogurt', tmto: 'tomato', tmtos: 'tomatoes', frz: 'frozen',
  frzn: 'frozen', frsh: 'fresh', bnls: 'boneless', sknls: 'skinless', crm: 'cream', swt: 'sweet',
  pwdr: 'powder', jce: 'juice', mshrm: 'mushroom', mshrms: 'mushrooms', strwbry: 'strawberry',
  blubry: 'blueberry', cnd: 'canned', ckd: 'cooked', smkd: 'smoked', slcd: 'sliced', shrd: 'shredded',
  unslt: 'unsalted', rstd: 'roasted',
};

const LOWERCASE_WORDS = new Set(['a', 'an', 'and', 'of', 'the', 'with', 'in', 'for', 'to', 'or', 'on', 'de', 'la', 'el']);
const KEEP_UPPERCASE = new Set(['BBQ', 'OJ', 'IPA', 'XL']);

function capitalize(word: string): string {
  return word.replace(/(^|-)([a-z\u00e0-\u024f])/g, (_m, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`);
}

function titleCaseToken(token: string, index: number): string {
  const lower = token.toLowerCase();
  if (KEEP_UPPERCASE.has(token.toUpperCase())) return token.toUpperCase();
  if (index > 0 && LOWERCASE_WORDS.has(lower)) return lower;
  if (/^\d/.test(lower)) return lower; // "5oz" stays lower case
  return capitalize(lower);
}

/**
 * A tidy display name: whitespace collapsed, stray receipt punctuation and PLU
 * codes dropped, known receipt abbreviations expanded, and SHOUTING receipt
 * text converted to Title Case. Names typed in mixed or lower case keep their
 * casing, so "rice" stays "rice".
 *
 * This cannot recover words a receipt truncated ("Snoqualmie Danish"): there
 * is nothing to expand them from. The receipt prompt asks the model for full
 * names instead.
 */
export function normalizePantryName(value: unknown): string {
  if (typeof value !== 'string') return '';
  let text = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  text = text.replace(/^[\s*#\-\u2013\u2014.,:;]+|[\s*#\-\u2013\u2014,:;]+$/g, '').trim();
  // A leading produce/PLU code ("4011 BANANAS") is receipt noise, not a name.
  text = text.replace(/^\d{4,}\s+(?=\S)/, '');
  if (!text) return '';

  const shouting = !/[a-z\u00df-\u00ff]/.test(text);
  const tokens = text.split(' ').map((raw) => {
    const [, lead = '', core = raw, trail = ''] = raw.match(/^([^A-Za-z0-9]*)(.*?)([^A-Za-z0-9]*)$/) ?? [];
    const expansion = ownValue(NAME_ABBREVIATIONS, core.toLowerCase());
    if (expansion === undefined) return raw;
    // Receipts end abbreviations with a dot ("ORG."); the expanded word does not need it.
    const word = /^[A-Z]/.test(core) ? capitalize(expansion) : expansion;
    return `${lead}${word}${trail.replace(/^\./, '')}`;
  });
  const cased = shouting ? tokens.map(titleCaseToken) : tokens;
  return cased.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
}

const SIZE_AT_END = /^(.*\S)\s+(\d+(?:\.\d+)?)\s*(fl\.?\s?oz|oz|lbs?|kg|g|ml|l|ltr|gal|qt|pt|ct|pk|pack)\.?$/i;

/**
 * Pulls a trailing pack size ("... 5 oz", "... 1L") off a name. Only used when
 * the caller gave neither a quantity nor a unit, which is how a receipt line
 * like "ORG BBY SPNCH 5OZ" arrives.
 */
export function extractTrailingSize(name: string): { name: string; quantity: number; unit: string } | null {
  const match = name.match(SIZE_AT_END);
  if (!match) return null;
  const quantity = Number(match[2]);
  const unit = normalizePantryUnit(match[3]);
  if (!Number.isFinite(quantity) || quantity <= 0 || !unit) return null;
  return { name: match[1].trim(), quantity, unit };
}

// ---------------------------------------------------------------------------
// Storage locations
// ---------------------------------------------------------------------------

type LocationRule = { location: PantryLocationName; pattern: RegExp };

/**
 * First match wins, so specific exceptions come before the broad words they
 * would otherwise trip ("peanut butter" before "butter", "ice cream cone"
 * before "ice cream"). Names that match nothing fall back to the default.
 * The brand entries come from real receipts that were filed in the wrong place.
 */
const LOCATION_RULES: LocationRule[] = [
  // Accessories that merely mention a frozen product.
  { location: 'pantry', pattern: /\bice cream (cones?|cups?|toppings?|sauce|syrup|mix|salt)\b/ },
  // Freezer comes before the shelf-stable lookalikes so "milk chocolate ice cream" is not filed by "milk chocolate".
  { location: 'freezer', pattern: /\b(ice cream|gelato|sorbet|sherbet|frozen|popsicles?|ice pops?|freezer|tater tots?|fish sticks?|ice cubes?)\b/ },
  { location: 'freezer', pattern: /\b(snoqualmie|haagen[- ]dazs|ben (and|&) jerry'?s|talenti|breyers|dreyer'?s)\b/ },
  // Shelf-stable lookalikes of fridge words.
  { location: 'pantry', pattern: /\b(peanut|almond|cashew|nut|sunflower|cookie|apple) butter\b/ },
  { location: 'pantry', pattern: /\b(coconut|evaporated|condensed|powdered|shelf[- ]stable) milk\b/ },
  { location: 'pantry', pattern: /\bcream of (mushroom|chicken|celery|tartar)\b/ },
  { location: 'pantry', pattern: /\b(freeze[- ]dried|dehydrated|canned|jarred)\b/ },
  { location: 'pantry', pattern: /\b(butter|kidney|black|pinto|garbanzo|navy|lima|refried|baked|dried) beans?\b/ },
  { location: 'pantry', pattern: /\b(milk|white|dark) chocolate\b/ },
  { location: 'pantry', pattern: /\bcheese (crackers?|puffs?|curls?|its|powder|sauce mix)\b/ },
  // Shelf-stable drinks, canned goods and staples.
  { location: 'pantry', pattern: /\b(pedialyte|electrolyte|gatorade|powerade|sports drink|el pato|soda|cola|seltzer|sparkling water|tonic)\b/ },
  { location: 'pantry', pattern: /\b(sauce|salsa|ketchup|mustard|mayonnaise|vinegar|olive oil|vegetable oil|canola oil|broth|stock)\b/ },
  // "Fresh pasta" is refrigerated; the broad pasta staple below would catch it first.
  { location: 'fridge', pattern: /\bfresh pasta\b/ },
  { location: 'pantry', pattern: /\b(rice|pasta|noodles?|flour|sugar|cereal|oats?|oatmeal|crackers?|chips|cookies?|honey|syrup|coffee|tea|spices?|lentils?|chickpeas?)\b/ },
  // Fridge.
  { location: 'fridge', pattern: /\b(milk|eggs?|yogh?urt|cheese|butter|margarine|cream|half and half|half & half|kefir|buttermilk)\b/ },
  { location: 'fridge', pattern: /\b(chicken|beef|pork|turkey|lamb|bacon|sausages?|ham|salami|hot dogs?|steaks?|ground (beef|turkey|pork))\b/ },
  { location: 'fridge', pattern: /\b(salmon|tuna steaks?|cod|tilapia|shrimp|prawns?|fish fillets?|crab)\b/ },
  { location: 'fridge', pattern: /\b(tofu|tempeh|hummus|guacamole|deli)\b/ },
  { location: 'fridge', pattern: /\b(lettuce|spinach|kale|arugula|cilantro|parsley|basil|mint|dill|chives|berries|strawberr(y|ies)|blueberr(y|ies)|raspberr(y|ies)|mushrooms?|broccoli|celery|cucumbers?|asparagus|green beans?|snap peas|snow peas)\b/ },
];

/**
 * A storage guess from the item name alone, or null when the name gives no
 * hint (the caller then applies its default).
 */
export function inferPantryLocation(name: unknown): PantryLocationName | null {
  if (typeof name !== 'string') return null;
  const text = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
  if (!text.trim()) return null;
  for (const rule of LOCATION_RULES) {
    if (rule.pattern.test(text)) return rule.location;
  }
  return null;
}

export function isPantryLocation(value: unknown): value is PantryLocationName {
  return typeof value === 'string' && (PANTRY_LOCATIONS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// One item
// ---------------------------------------------------------------------------

export interface PantryEntryInput {
  name?: unknown;
  quantity?: number | null;
  unit?: unknown;
  location?: unknown;
}

export interface NormalizedPantryEntry {
  name: string;
  quantity: number | null;
  unit: string | null;
  location: PantryLocationName;
}

export interface NormalizeEntryOptions {
  /**
   * `manual` (UI form, MCP tools): a location the caller chose is kept.
   * `scan` (receipt/photo model output): the location is only a guess, so a
   * confident name rule wins over it.
   */
  source?: 'manual' | 'scan';
}

/**
 * Normalizes name, unit and location together, since each can inform the
 * others: a pack size in the name becomes the quantity/unit, and the cleaned
 * name decides the default location. Idempotent: running it on its own output
 * changes nothing.
 */
export function normalizePantryEntry(input: PantryEntryInput, { source = 'manual' }: NormalizeEntryOptions = {}): NormalizedPantryEntry {
  let name = normalizePantryName(input.name);
  let quantity = typeof input.quantity === 'number' && Number.isFinite(input.quantity) ? input.quantity : null;
  let unit = normalizePantryUnit(input.unit);

  if (quantity === null && unit === null) {
    const size = extractTrailingSize(name);
    if (size) {
      name = size.name;
      quantity = size.quantity;
      unit = size.unit;
    }
  }

  const inferred = inferPantryLocation(name);
  const given = isPantryLocation(input.location) ? input.location : null;
  const location = source === 'scan'
    ? inferred ?? given ?? DEFAULT_PANTRY_LOCATION
    : given ?? inferred ?? DEFAULT_PANTRY_LOCATION;
  return { name, quantity, unit, location };
}
