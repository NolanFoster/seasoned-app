import { inferPantryLocation, normalizePantryName, normalizePantryUnit } from './pantry-normalize';

export type PantryLocation = 'fridge' | 'freezer' | 'pantry' | 'other';

export interface BarcodeProduct {
  barcode: string;
  name: string;
  brand: string | null;
  quantity: number | null;
  unit: string | null;
  location: PantryLocation;
  imageUrl: string | null;
  source: 'open_food_facts';
}

export type BarcodeLookupResult =
  | { found: true; product: BarcodeProduct }
  | { found: false; barcode: string };

export class BarcodeLookupUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BarcodeLookupUpstreamError';
  }
}

const MAX_NAME_LENGTH = 200;
const MAX_UNIT_LENGTH = 40;
const MAX_BRAND_LENGTH = 100;
const LOOKUP_TIMEOUT_MS = 8000;

const OPEN_FOOD_FACTS_FIELDS = [
  'product_name',
  'product_name_en',
  'generic_name',
  'brands',
  'quantity',
  'product_quantity',
  'product_quantity_unit',
  'categories_tags',
  'image_front_small_url',
].join(',');

const FREEZER_KEYWORDS = [
  'frozen',
  'ice-cream',
  'ice-creams',
  'sorbet',
  'gelato',
  'surgele',
  'popsicles',
];

const FRIDGE_KEYWORDS = [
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

export function normalizeBarcode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[\s-]+/g, '');
  if (!/^\d{8,14}$/.test(cleaned)) return null;
  return cleaned;
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ').slice(0, maxLength);
  return trimmed || null;
}

export function parseQuantityText(raw: unknown): { quantity: number | null; unit: string | null } {
  const text = cleanText(raw, 80);
  if (!text) return { quantity: null, unit: null };

  // Handle multi-pack formats like "6 x 12 fl oz" or "2x250ml"
  const multiMatch = text.match(/(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(fl\.?\s*oz|[a-zA-Z]+)?/i);
  if (multiMatch) {
    const count = Number(multiMatch[1].replace(',', '.'));
    const perUnit = Number(multiMatch[2].replace(',', '.'));
    const unit = cleanText((multiMatch[3] || '').replace(/\./g, ''), MAX_UNIT_LENGTH);
    if (Number.isFinite(count) && Number.isFinite(perUnit) && count > 0 && perUnit > 0) {
      const total = Math.round(count * perUnit * 100) / 100;
      return { quantity: total, unit };
    }
  }

  // Handle standard formats like "16 oz", "12 fl oz", "500g", "1.5 L", "1,5 l"
  const singleMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(fl\.?\s*oz|[a-zA-Z]+)?/i);
  if (singleMatch) {
    const quantity = Number(singleMatch[1].replace(',', '.'));
    const unit = cleanText((singleMatch[2] || '').replace(/\./g, ''), MAX_UNIT_LENGTH);
    if (Number.isFinite(quantity) && quantity > 0) {
      return { quantity, unit };
    }
  }

  return { quantity: null, unit: null };
}

export function inferLocationFromCategories(categoriesTags: unknown): PantryLocation {
  if (!Array.isArray(categoriesTags) || categoriesTags.length === 0) return 'pantry';
  const tags = categoriesTags
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.toLowerCase());

  for (const tag of tags) {
    if (FREEZER_KEYWORDS.some((keyword) => tag.includes(keyword))) return 'freezer';
  }
  for (const tag of tags) {
    if (FRIDGE_KEYWORDS.some((keyword) => tag.includes(keyword))) return 'fridge';
  }
  return 'pantry';
}

function parseStructuredQuantity(product: Record<string, unknown>): { quantity: number | null; unit: string | null } {
  const rawQty = product.product_quantity;
  const parsedQty = typeof rawQty === 'number'
    ? rawQty
    : typeof rawQty === 'string' && rawQty.trim()
      ? Number(rawQty.replace(',', '.'))
      : NaN;
  const rawUnit = cleanText(product.product_quantity_unit, MAX_UNIT_LENGTH);

  if (Number.isFinite(parsedQty) && parsedQty > 0) {
    return {
      quantity: Math.round(parsedQty * 100) / 100,
      unit: rawUnit,
    };
  }
  return parseQuantityText(product.quantity);
}

export async function lookupBarcodeProduct(
  rawCode: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BarcodeLookupResult> {
  const barcode = normalizeBarcode(rawCode);
  if (!barcode) {
    throw new Error('Barcode must be 8 to 14 digits');
  }

  const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json?fields=${OPEN_FOOD_FACTS_FIELDS}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'SeasonedApp/1.0 (https://seasonedapp.com)',
      },
      signal: controller.signal,
    });
  } catch (error) {
    throw new BarcodeLookupUpstreamError(
      error instanceof Error ? `Barcode lookup failed: ${error.message}` : 'Barcode lookup failed',
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    return { found: false, barcode };
  }
  if (!response.ok) {
    throw new BarcodeLookupUpstreamError(`Open Food Facts returned status ${response.status}`);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await response.json();
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    body = parsed as Record<string, unknown>;
  } catch {
    throw new BarcodeLookupUpstreamError('Open Food Facts returned invalid JSON');
  }

  const product = body?.product && typeof body.product === 'object' && !Array.isArray(body.product)
    ? body.product as Record<string, unknown>
    : null;

  if (body?.status === 0 || !product) {
    return { found: false, barcode };
  }

  const brand = cleanText(
    typeof product.brands === 'string' ? product.brands.split(',')[0] : null,
    MAX_BRAND_LENGTH,
  );
  const name = cleanText(product.product_name_en, MAX_NAME_LENGTH)
    || cleanText(product.product_name, MAX_NAME_LENGTH)
    || cleanText(product.generic_name, MAX_NAME_LENGTH)
    || brand;

  if (!name) {
    return { found: false, barcode };
  }

  const parsed = parseStructuredQuantity(product);
  const quantity = parsed.quantity;
  const unit = normalizePantryUnit(parsed.unit);
  // Open Food Facts categories win; when they say nothing ("pantry" is the empty answer), the name can still tell.
  const fromCategories = inferLocationFromCategories(product.categories_tags);
  const location = fromCategories !== 'pantry' ? fromCategories : inferPantryLocation(name) ?? 'pantry';
  const rawImage = cleanText(product.image_front_small_url, 500);
  const imageUrl = rawImage && /^https?:\/\//i.test(rawImage) ? rawImage : null;

  return {
    found: true,
    product: {
      barcode,
      name: normalizePantryName(name) || name,
      brand,
      quantity,
      unit,
      location,
      imageUrl,
      source: 'open_food_facts',
    },
  };
}
