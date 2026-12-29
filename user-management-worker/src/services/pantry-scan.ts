import { normalizePantryEntry } from './pantry-normalize';

export const PANTRY_SCAN_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
export const MAX_PANTRY_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_PANTRY_SCAN_ITEMS = 50;

export type PantryScanMode = 'photo' | 'receipt';

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_NAME_LENGTH = 200;
const MAX_TAG_LENGTH = 40;

export const PANTRY_SCAN_PROMPT = `You identify food items in a refrigerator, freezer, pantry, or kitchen shelf photo.
Return ONLY valid JSON with this shape: {"items":[{"name":"string","quantity":number|null,"unit":"string|null","location":"fridge|freezer|pantry|other","confidence":number}]}
Include only food or cooking ingredients that are visibly present. Do not infer hidden items, brands, expiration dates, allergens, or safety. Quantity is an estimate only; use null when it cannot be read. Use confidence from 0 to 1. Keep names short and specific. If no items are visible, return {"items":[]}.`;

export const RECEIPT_SCAN_PROMPT = `You extract food and cooking ingredient purchases from a grocery store receipt photo.
Return ONLY valid JSON with this shape: {"items":[{"name":"string","quantity":number|null,"unit":"string|null","location":"fridge|freezer|pantry|other","confidence":number}]}
Rules:
- Expand abbreviated receipt item names into clean, natural, COMPLETE product names. Keep the brand and the product type, and never cut a name short (e.g. "ORG BBY SPNCH 5OZ" -> "organic baby spinach", quantity 5, unit "oz", location "fridge"; "EL PATO SCE CHILI" -> "El Pato chili sauce", location "pantry").
- Use singular, lower-case units such as "oz", "lb", "can", "box", "bottle". Never write "Cans" or "Box".
- Include ONLY food, beverages, spices, and cooking ingredients.
- IGNORE non-food items (bags, paper towels, soap, cleaning supplies), store headers, tax, subtotals, totals, discounts, coupons, loyalty points, and payment lines.
- Infer the most likely storage location ("fridge", "freezer", "pantry", or "other") for each food item. Ice cream and anything frozen go in the "freezer"; shelf-stable drinks (soda, Pedialyte, sports drinks), canned goods and dry goods go in the "pantry".
- Use quantity and unit when shown on the receipt (weight, count, volume); otherwise quantity 1 and unit null (or null if unclear).
- Use confidence from 0 to 1. If no food items are readable, return {"items":[]}.`;

export function normalizeScanMode(raw: unknown): PantryScanMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'receipt' ? 'receipt' : 'photo';
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x2000; // 8192 bytes — avoids call stack overflow on large photos
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export interface PantryScanFile {
  size: number;
  type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface PantryScanAI {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface PantryScanItem {
  name: string;
  quantity: number | null;
  unit: string | null;
  location: 'fridge' | 'freezer' | 'pantry' | 'other';
  tags: string[];
  confidence: number;
  needsReview: true;
}

export function validatePantryPhoto(file: unknown): string[] {
  if (!file || typeof file !== 'object') return ['Choose a pantry photo first'];
  const candidate = file as Partial<PantryScanFile>;
  const size = Number(candidate.size);
  if (!Number.isFinite(size) || size <= 0) return ['The pantry photo is empty'];
  if (size > MAX_PANTRY_PHOTO_BYTES) return ['Pantry photos must be 10 MB or smaller'];
  if (typeof candidate.type !== 'string' || !ALLOWED_IMAGE_TYPES.has(candidate.type.toLowerCase())) {
    return ['Use a JPG, PNG, or WebP pantry photo'];
  }
  if (typeof candidate.arrayBuffer !== 'function') return ['The pantry photo could not be read'];
  return [];
}

function responseText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = responseText(entry);
      if (text) return text;
    }
    return JSON.stringify(value);
  }
  const object = value as Record<string, unknown>;
  if (Array.isArray(object.items) || Array.isArray(object.ingredients)) return JSON.stringify(value);
  for (const key of ['response', 'description', 'choices', 'message', 'text', 'output', 'output_text', 'content', 'result']) {
    const nested = object[key];
    if (typeof nested === 'string') return nested;
    if (nested && typeof nested === 'object') {
      const text = responseText(nested);
      if (text) return text;
    }
  }
  return '';
}

function jsonFromResponse(text: string): unknown {
  const withoutFence = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!withoutFence) return null;
  try {
    return JSON.parse(withoutFence);
  } catch {
    // Models occasionally add a short sentence around otherwise valid JSON.
    const starts = [withoutFence.indexOf('{'), withoutFence.indexOf('[')].filter((index) => index >= 0);
    const start = starts.length ? Math.min(...starts) : -1;
    const end = Math.max(withoutFence.lastIndexOf('}'), withoutFence.lastIndexOf(']'));
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(withoutFence.slice(start, end + 1)); } catch { return null; }
  }
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function confidenceValue(value: unknown): number {
  const parsed = finiteNumber(value);
  if (parsed === null) return 0.5;
  const normalized = parsed > 1 && parsed <= 100 ? parsed / 100 : parsed;
  return Math.max(0, Math.min(1, normalized));
}

function quantityValue(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function candidateArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  const object = value as Record<string, unknown>;
  return Array.isArray(object.items) ? object.items : Array.isArray(object.ingredients) ? object.ingredients : [];
}

function normalizedCandidate(value: unknown): PantryScanItem | null {
  if (!value || typeof value !== 'object') return null;
  const object = value as Record<string, unknown>;
  const rawName = object.name ?? object.item ?? object.ingredient;
  if (typeof rawName !== 'string') return null;
  const name = rawName.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME_LENGTH);
  if (!name) return null;
  const rawUnit = object.unit;
  // Names, units and locations are normalized the same way as manual and MCP adds,
  // except that the model's location is only a guess a confident name rule can correct.
  const entry = normalizePantryEntry({
    name,
    quantity: quantityValue(object.quantity),
    unit: rawUnit,
    location: typeof object.location === 'string' ? object.location.trim().toLowerCase() : null,
  }, { source: 'scan' });
  if (!entry.name) return null;
  const rawTags = Array.isArray(object.tags) ? object.tags : [];
  const tags = rawTags
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().toLowerCase().slice(0, MAX_TAG_LENGTH))
    .filter(Boolean)
    .slice(0, 10);
  return {
    name: entry.name,
    quantity: entry.quantity,
    unit: entry.unit,
    location: entry.location,
    tags,
    confidence: confidenceValue(object.confidence),
    needsReview: true,
  };
}

export function parsePantryScanResponse(value: unknown): PantryScanItem[] {
  const parsed = typeof value === 'string' ? jsonFromResponse(value) : value;
  const items = candidateArray(parsed)
    .map(normalizedCandidate)
    .filter((item): item is PantryScanItem => item !== null);
  const deduped = new Map<string, PantryScanItem>();
  for (const item of items) {
    const key = `${item.location}:${item.name.toLocaleLowerCase()}`;
    const previous = deduped.get(key);
    if (!previous || item.confidence > previous.confidence) deduped.set(key, item);
  }
  return [...deduped.values()].slice(0, MAX_PANTRY_SCAN_ITEMS);
}

export async function detectPantryItems(
  file: PantryScanFile,
  ai: PantryScanAI,
  options: { mode?: PantryScanMode } = {},
): Promise<PantryScanItem[]> {
  const errors = validatePantryPhoto(file);
  if (errors.length > 0) throw new Error(errors[0]);
  const mode = normalizeScanMode(options.mode);
  const prompt = mode === 'receipt' ? RECEIPT_SCAN_PROMPT : PANTRY_SCAN_PROMPT;
  const mimeType = file.type.toLowerCase();
  const base64 = arrayBufferToBase64(await file.arrayBuffer());
  const dataUri = `data:${mimeType};base64,${base64}`;
  const response = await ai.run(PANTRY_SCAN_MODEL, {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUri } },
        ],
      },
    ],
    max_tokens: 1500,
    temperature: 0.1,
  });
  return parsePantryScanResponse(responseText(response));
}
