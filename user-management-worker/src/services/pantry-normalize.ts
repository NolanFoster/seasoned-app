export const PANTRY_LOCATIONS = ['fridge', 'freezer', 'pantry', 'other'] as const;
export type PantryLocation = (typeof PANTRY_LOCATIONS)[number];

export const MAX_NAME_LENGTH = 200;
export const MAX_UNIT_LENGTH = 40;

const LOCATION_SET = new Set<string>(PANTRY_LOCATIONS);

const TITLE_CASE_MINOR_WORDS = new Set([
  'a', 'an', 'and', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'with',
]);

const UPPERCASE_ACRONYMS = new Set(['bbq', 'gf', 'ipa', 'msg', 'uht', 'usda']);

const RECEIPT_ABBREVIATIONS: Record<string, string> = {
  org: 'organic',
  bby: 'baby',
  spnch: 'spinach',
  sce: 'sauce',
  chkn: 'chicken',
  chckn: 'chicken',
  brst: 'breast',
  grnd: 'ground',
  whl: 'whole',
  mlk: 'milk',
  chz: 'cheese',
  brn: 'brown',
  wht: 'white',
  frz: 'frozen',
  frzn: 'frozen',
  frsh: 'fresh',
  pdr: 'powder',
  pwdr: 'powder',
  ext: 'extract',
  veg: 'vegetable',
  avoc: 'avocado',
  broc: 'broccoli',
  strawb: 'strawberry',
  blubry: 'blueberry',
  raspb: 'raspberry',
  choc: 'chocolate',
  van: 'vanilla',
  alm: 'almond',
  yog: 'yogurt',
  bttr: 'butter',
  crm: 'cream',
  jal: 'jalapeno',
  cil: 'cilantro',
  grlc: 'garlic',
  onin: 'onion',
};

export const PANTRY_UNIT_ALIASES: Record<string, string> = {
  bag: 'bag',
  bags: 'bag',
  bar: 'bar',
  bars: 'bar',
  block: 'block',
  blocks: 'block',
  bottle: 'bottle',
  bottles: 'bottle',
  btl: 'bottle',
  btls: 'bottle',
  box: 'box',
  boxes: 'box',
  bx: 'box',
  bunch: 'bunch',
  bunches: 'bunch',
  can: 'can',
  cans: 'can',
  carton: 'carton',
  cartons: 'carton',
  case: 'case',
  cases: 'case',
  clove: 'clove',
  cloves: 'clove',
  cont: 'container',
  container: 'container',
  containers: 'container',
  ctn: 'carton',
  cup: 'cup',
  cups: 'cup',
  c: 'cup',
  dash: 'dash',
  dashes: 'dash',
  doz: 'dozen',
  dozen: 'dozen',
  dozens: 'dozen',
  drop: 'drop',
  drops: 'drop',
  ea: 'each',
  each: 'each',
  'fl oz': 'fl oz',
  floz: 'fl oz',
  'fluid oz': 'fl oz',
  'fluid ounce': 'fl oz',
  'fluid ounces': 'fl oz',
  g: 'g',
  gal: 'gal',
  gallon: 'gal',
  gallons: 'gal',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  head: 'head',
  heads: 'head',
  jar: 'jar',
  jars: 'jar',
  kg: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  l: 'l',
  lb: 'lb',
  lbs: 'lb',
  liter: 'l',
  liters: 'l',
  litre: 'l',
  litres: 'l',
  loaf: 'loaf',
  loaves: 'loaf',
  mg: 'mg',
  milligram: 'mg',
  milligrams: 'mg',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  millilitre: 'ml',
  millilitres: 'ml',
  oz: 'oz',
  ounce: 'oz',
  ounces: 'oz',
  pack: 'pack',
  packs: 'pack',
  package: 'package',
  packages: 'package',
  pc: 'piece',
  pcs: 'piece',
  piece: 'piece',
  pieces: 'piece',
  pinch: 'pinch',
  pinches: 'pinch',
  pint: 'pint',
  pints: 'pint',
  pk: 'pack',
  pks: 'pack',
  pkg: 'package',
  pkgs: 'package',
  pouch: 'pouch',
  pouches: 'pouch',
  pt: 'pint',
  pts: 'pint',
  qt: 'quart',
  qts: 'quart',
  quart: 'quart',
  quarts: 'quart',
  rack: 'rack',
  racks: 'rack',
  roll: 'roll',
  rolls: 'roll',
  sheet: 'sheet',
  sheets: 'sheet',
  sleeve: 'sleeve',
  sleeves: 'sleeve',
  slice: 'slice',
  slices: 'slice',
  sprig: 'sprig',
  sprigs: 'sprig',
  stalk: 'stalk',
  stalks: 'stalk',
  stick: 'stick',
  sticks: 'stick',
  tbsp: 'tbsp',
  tbsps: 'tbsp',
  tablespoon: 'tbsp',
  tablespoons: 'tbsp',
  tray: 'tray',
  trays: 'tray',
  tsp: 'tsp',
  tsps: 'tsp',
  teaspoon: 'tsp',
  teaspoons: 'tsp',
  tub: 'tub',
  tubs: 'tub',
};

const FREEZER_NAME_PATTERNS: RegExp[] = [
  /\bfrozen\b/i,
  /\bice\s+cream\b(?!\s+cones?\b)/i,
  /\bgelato\b/i,
  /\bsorbet\b/i,
  /\bsherbet\b/i,
  /\bpopsicles?\b/i,
  /\bfroyo\b/i,
  /\bfreeze\s+pops?\b/i,
  /\bice\s+pops?\b/i,
  /\bice\s+cubes?\b/i,
  /\btater\s+tots?\b/i,
  /\bfish\s+sticks?\b/i,
  /\bchicken\s+nuggets?\b/i,
];

const PANTRY_OVERRIDE_PATTERNS: RegExp[] = [
  /\b(peanut|almond|cashew|sunflower|cookie|cocoa|apple)\s+butter\b/i,
  /\bsunbutter\b/i,
  /\btahini\b/i,
  /\bbutterscotch\b/i,
  /\b(evaporated|condensed|powdered|dry)\s+milk\b/i,
  /\bcoconut\s+(milk|cream)\b/i,
  /\bcream\s+of\s+(tartar|mushroom|chicken|celery)\b/i,
  /\bmac(?:aroni)?\s*(?:and|&|n)\s*cheese\b/i,
  /\bcheese\s+(puffs?|crackers?|sauce|powder)\b/i,
  /\bcheez-?its?\b/i,
  /\b(chicken|beef|vegetable|bone)\s+(broth|stock|bouillon)\b/i,
  /\bbeef\s+jerky\b/i,
  /\bcanned\b/i,
  /\bshelf[- ]stable\b/i,
  /\bpowdered\b/i,
  /\bdried\b/i,
  /\btuna\b/i,
  /\bsardines?\b/i,
  /\banchovies\b/i,
  /\begg\s+noodles?\b/i,
  /\bice\s+cream\s+cones?\b/i,
  /\bvinegar\b/i,
  /\b(chili|hot|soy|fish|teriyaki|worcestershire|bbq|barbecue|pasta|marinara|tomato)\s+sauce\b/i,
  /\bpedialyte\b/i,
  /\bgatorade\b/i,
  /\belectrolytes?\b/i,
  /\b(black|kidney|pinto|navy|cannellini|garbanzo|refried|baked)\s+beans?\b/i,
  /\bchickpeas?\b/i,
  /\blentils?\b/i,
  /\bdanish\b/i,
];

const FRIDGE_NAME_PATTERNS: RegExp[] = [
  /\b(whole|skim|2%|1%|oat|almond|soy|lactose[- ]free|raw)\s+milk\b/i,
  /\bmilk\b/i,
  /\bhalf\s*(?:and|&)\s*half\b/i,
  /\b(heavy|whipping|sour)\s+cream\b/i,
  /\bcreamer\b/i,
  /\bbuttermilk\b/i,
  /\b(cream|cottage|swiss|cheddar|mozzarella|feta|gouda|brie|provolone|ricotta|parmesan|goat|shredded|sliced)\s+cheese\b/i,
  /\bcheese\b/i,
  /\byogh?urt\b/i,
  /\bkefir\b/i,
  /\b(unsalted|salted)?\s*butter\b/i,
  /\bmargarine\b/i,
  /\b(eggs?|egg\s+whites?|liquid\s+egg)\b/i,
  /\b(tofu|tempeh|seitan|hummus|guacamole|tzatziki|pesto|kimchi)\b/i,
  /\bfresh\s+salsa\b/i,
  /\b(chicken|turkey|beef|steak|pork|bacon|sausage|ham|lamb|duck|salmon|shrimp|cod|tilapia|crab|lobster|scallops?|deli|cold\s+cuts|hot\s+dogs?)\b/i,
  /\b(spinach|lettuce|romaine|arugula|kale|spring\s+mix|mixed\s+greens|cilantro|parsley|basil|mint|dill|chives|green\s+onions?|scallions?|broccoli|cauliflower|carrots?|celery|cucumbers?|bell\s+peppers?|zucchini|mushrooms?|asparagus|green\s+beans|brussels\s+sprouts|cabbage|radish(?:es)?|beets?|berr(?:y|ies)|strawberr(?:y|ies)|blueberr(?:y|ies)|raspberr(?:y|ies)|blackberr(?:y|ies)|grapes|apples?|pears?|lemons?|limes?)\b/i,
  /\b(fresh|chilled|refrigerated)\b/i,
  /\b(orange\s+juice|kombucha|cold\s+brew)\b/i,
];

const BARCODE_FREEZER_TAGS = [
  'frozen',
  'ice-cream',
  'ice-creams',
  'sorbet',
  'gelato',
  'surgele',
  'popsicles',
];

const BARCODE_FRIDGE_TAGS = [
  'dairy',
  'dairies',
  'milk',
  'milks',
  'cheese',
  'cheeses',
  'yogurt',
  'yogurts',
  'yoghurt',
  'butter',
  'cream',
  'creams',
  'egg',
  'eggs',
  'meat',
  'meats',
  'poultry',
  'beef',
  'pork',
  'chicken',
  'turkey',
  'seafood',
  'fish',
  'deli',
  'cold-cuts',
  'fresh-',
  'refrigerated',
  'chilled',
  'tofu',
  'hummus',
  'produce',
  'fresh-vegetables',
  'fresh-fruits',
  'salads',
];

function capitalizeWord(word: string): string {
  if (!word) return word;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function toTitleCase(text: string): string {
  const words = text.split(' ');
  return words.map((word, index) => {
    const clean = word.toLowerCase();
    if (UPPERCASE_ACRONYMS.has(clean)) return clean.toUpperCase();
    if (index > 0 && index < words.length - 1 && TITLE_CASE_MINOR_WORDS.has(clean)) {
      return clean;
    }
    return capitalizeWord(word);
  }).join(' ');
}

function expandToken(token: string, isAllCapsInput: boolean): string {
  const match = token.match(/^([^a-zA-Z]*)([a-zA-Z]+)([^a-zA-Z]*)$/);
  if (!match) return token;
  const [, prefix, core, suffix] = match;
  const lower = core.toLowerCase();
  const expanded = Object.hasOwn(RECEIPT_ABBREVIATIONS, lower) ? RECEIPT_ABBREVIATIONS[lower] : undefined;
  if (!expanded) return token;
  if (isAllCapsInput) return `${prefix}${expanded}${suffix}`;
  if (core === core.toLowerCase()) return `${prefix}${expanded}${suffix}`;
  return `${prefix}${capitalizeWord(expanded)}${suffix}`;
}

/**
 * Clean display name for pantry and receipt-imported items:
 * - normalizes Unicode NFC and collapses whitespace
 * - expands common unambiguous receipt abbreviations (e.g. ORG -> Organic, SCE -> Sauce)
 * - converts ALL-CAPS receipt lines to clean Title Case while preserving intentional mixed/lowercase input
 */
export function normalizePantryName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.normalize('NFC').replace(/[\u00A0\s]+/g, ' ').trim();
  if (!collapsed) return '';

  const isAllCapsInput = /[A-Z]/.test(collapsed) && !/[a-z]/.test(collapsed);
  const expanded = collapsed
    .split(' ')
    .map((token) => expandToken(token, isAllCapsInput))
    .join(' ');

  const formatted = isAllCapsInput ? toTitleCase(expanded) : expanded;
  return formatted.slice(0, MAX_NAME_LENGTH).trim();
}

/** Canonicalize unit spelling and casing (e.g. "Cans" -> "can", "Box" -> "box", "fl. oz." -> "fl oz"). */
export function normalizePantryUnit(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const canonical = Object.hasOwn(PANTRY_UNIT_ALIASES, cleaned) ? PANTRY_UNIT_ALIASES[cleaned] : cleaned;
  return canonical.slice(0, MAX_UNIT_LENGTH);
}

/** Extract an unambiguous trailing package size/unit from a scan line when quantity/unit are missing. */
export function extractTrailingScanSize(rawName: string): {
  name: string;
  quantity: number | null;
  unit: string | null;
} {
  const match = rawName.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|lbs?|kg|g|ml|l|gal|qt|pt|pks?|packs?|ct)\.?$/i);
  if (!match) return { name: rawName, quantity: null, unit: null };
  const baseName = match[1].trim();
  const quantity = Number(match[2]);
  const rawUnit = match[3].toLowerCase() === 'ct' ? 'piece' : match[3];
  const unit = normalizePantryUnit(rawUnit);
  if (!baseName || !Number.isFinite(quantity) || quantity <= 0 || !unit) {
    return { name: rawName, quantity: null, unit: null };
  }
  return { name: baseName, quantity, unit };
}

export function isValidExplicitLocation(value: unknown): value is PantryLocation {
  return typeof value === 'string' && LOCATION_SET.has(value.trim().toLowerCase());
}

export function isAutoLocation(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed === '' || trimmed === 'auto';
}

/** Infer default storage location from item name and optional Open Food Facts category tags. */
export function inferPantryLocation(
  name: unknown,
  options: { categoriesTags?: unknown } = {},
): PantryLocation {
  const tags = Array.isArray(options.categoriesTags)
    ? options.categoriesTags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.toLowerCase())
    : [];

  for (const tag of tags) {
    if (BARCODE_FREEZER_TAGS.some((keyword) => tag.includes(keyword))) return 'freezer';
  }

  const text = typeof name === 'string' ? name.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (text && FREEZER_NAME_PATTERNS.some((pattern) => pattern.test(text))) {
    return 'freezer';
  }

  if (text && PANTRY_OVERRIDE_PATTERNS.some((pattern) => pattern.test(text))) {
    return 'pantry';
  }

  for (const tag of tags) {
    if (BARCODE_FRIDGE_TAGS.some((keyword) => tag.includes(keyword))) return 'fridge';
  }

  if (text && FRIDGE_NAME_PATTERNS.some((pattern) => pattern.test(text))) {
    return 'fridge';
  }

  return 'pantry';
}

/** Keep a valid explicit location; otherwise infer a sensible storage location from the item name. */
export function resolvePantryLocation(
  location: unknown,
  name: unknown,
  options: { categoriesTags?: unknown } = {},
): PantryLocation {
  if (typeof location === 'string') {
    const cleaned = location.trim().toLowerCase();
    if (cleaned !== 'auto' && LOCATION_SET.has(cleaned)) {
      return cleaned as PantryLocation;
    }
  }
  return inferPantryLocation(name, options);
}
