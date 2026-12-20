import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { PantryService, normalizePantryItemInput, validatePantryItemInput } from '../../src/services/pantry';
import {
  PANTRY_SCAN_MODEL,
  PANTRY_SCAN_PROMPT,
  RECEIPT_SCAN_PROMPT,
  arrayBufferToBase64,
  detectPantryItems,
  normalizeScanMode,
  parsePantryScanResponse,
  validatePantryPhoto,
} from '../../src/services/pantry-scan';
import {
  BarcodeLookupUpstreamError,
  inferLocationFromCategories,
  lookupBarcodeProduct,
  normalizeBarcode,
  parseQuantityText,
} from '../../src/services/pantry-barcode';
import type { Bindings } from '../../src/types/env';

const SECRET = 'test-secret-that-is-long-enough-for-hs256';

async function tokenFor(userId: string) {
  return new SignJWT({ email: `${userId}@example.com` })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer('auth-worker.nolanfoster.workers.dev')
    .setAudience('seasoned-app')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));
}

function env(overrides: Partial<Bindings> = {}): Bindings {
  return {
    ENVIRONMENT: 'preview',
    JWT_SECRET: SECRET,
    PANTRY_ENABLED: 'true',
    USER_DB: { prepare: vi.fn() } as never,
    ...overrides,
  };
}

describe('pantry validation and normalization', () => {
  it('normalizes tags, location, and optional values', () => {
    expect(normalizePantryItemInput({ name: '  Chickpeas  ', quantity: '2', unit: ' cans ', tags: ['Staple', 'staple'] })).toEqual({
      name: 'Chickpeas', quantity: 2, unit: 'can', location: 'pantry', expires_on: null, tags: ['staple'],
    });
  });

  it('infers a missing location from the name on create, but keeps one the caller chose', () => {
    expect(normalizePantryItemInput({ name: 'Vanilla ice cream' })).toMatchObject({ location: 'freezer' });
    expect(normalizePantryItemInput({ name: 'Vanilla ice cream', location: null })).toMatchObject({ location: 'freezer' });
    expect(normalizePantryItemInput({ name: 'Vanilla ice cream', location: '' })).toMatchObject({ location: 'freezer' });
    expect(normalizePantryItemInput({ name: 'Vanilla ice cream', location: 'fridge' })).toMatchObject({ location: 'fridge' });
    expect(normalizePantryItemInput({ name: 'Mystery item' })).toMatchObject({ location: 'pantry' });
  });

  it('normalizes receipt-style names and moves a pack size out of the name on create', () => {
    expect(normalizePantryItemInput({ name: 'ORG BBY SPNCH 5OZ' })).toMatchObject({
      name: 'Organic Baby Spinach', quantity: 5, unit: 'oz', location: 'fridge',
    });
    // A quantity the caller gave is never overwritten by the size in the name.
    expect(normalizePantryItemInput({ name: 'Pedialyte 1L', quantity: 2 })).toMatchObject({ name: 'Pedialyte 1L', quantity: 2, unit: null });
  });

  it('normalizes only the fields sent on a partial update and never infers a location', () => {
    expect(normalizePantryItemInput({ unit: 'Boxes' }, { partial: true })).toEqual({ unit: 'box' });
    expect(normalizePantryItemInput({ name: 'FROZEN PEAS' }, { partial: true })).toEqual({ name: 'Frozen Peas' });
    expect(normalizePantryItemInput({ name: 'Ice cream', unit: '  ' }, { partial: true })).toEqual({ name: 'Ice cream', unit: null });
  });

  it('treats a blank location as unset on create only', () => {
    expect(validatePantryItemInput({ name: 'Rice', location: null })).toEqual([]);
    expect(validatePantryItemInput({ name: 'Rice', location: '' })).toEqual([]);
    expect(validatePantryItemInput({ location: '' }, { partial: true })).toEqual(['location must be one of fridge, freezer, pantry, other']);
  });

  it('rejects invalid names, locations, quantities, and dates', () => {
    expect(validatePantryItemInput({ name: '', location: 'counter', quantity: -1, expiresOn: 'tomorrow' })).toEqual([
      'name must be a non-empty string of at most 200 characters',
      'quantity must be a non-negative number',
      'location must be one of fridge, freezer, pantry, other',
      'expires_on must be a valid date in YYYY-MM-DD format',
    ]);
  });

  describe('default expiry on create', () => {
    const today = '2026-03-01';

    it('estimates a date from the category and the final storage location when none was given', () => {
      expect(normalizePantryItemInput({ name: 'Whole milk', location: 'fridge' }, { today }).expires_on).toBe('2026-03-08');
      expect(normalizePantryItemInput({ name: 'Whole milk', location: 'freezer' }, { today }).expires_on).toBe('2026-05-30');
      // Location inferred from the name feeds the estimate: ice cream -> freezer -> 90 days.
      expect(normalizePantryItemInput({ name: 'Vanilla ice cream' }, { today }).expires_on).toBe('2026-05-30');
      expect(normalizePantryItemInput({ name: 'Ground beef' }, { today }).expires_on).toBe('2026-03-03');
      // Same food, different shelf: bread on the counter vs the freezer.
      expect(normalizePantryItemInput({ name: 'Sourdough bread', location: 'pantry' }, { today }).expires_on).toBe('2026-03-06');
      expect(normalizePantryItemInput({ name: 'Sourdough bread', location: 'freezer' }, { today }).expires_on).toBe('2026-05-30');
    });

    it('treats blank and null as "not provided" on create', () => {
      for (const expires_on of [undefined, null, '']) {
        expect(normalizePantryItemInput({ name: 'Eggs', expires_on }, { today }).expires_on).toBe('2026-03-29');
      }
      expect(normalizePantryItemInput({ name: 'Eggs', expiresOn: null }, { today }).expires_on).toBe('2026-03-29');
    });

    it('keeps an explicit date, in either casing, over the estimate', () => {
      expect(normalizePantryItemInput({ name: 'Whole milk', expires_on: '2026-03-02' }, { today }).expires_on).toBe('2026-03-02');
      expect(normalizePantryItemInput({ name: 'Whole milk', expiresOn: '2027-01-01' }, { today }).expires_on).toBe('2027-01-01');
      // Even a date in the past: that is the user's call (and it flags the item as expired).
      expect(normalizePantryItemInput({ name: 'Whole milk', expires_on: '2020-01-01' }, { today }).expires_on).toBe('2020-01-01');
    });

    it('gives shelf-stable food no date', () => {
      for (const name of ['Basmati rice', 'Canned black beans', 'Peanut butter', 'Potato chips', 'Black pepper', 'Pedialyte Advanced']) {
        expect(normalizePantryItemInput({ name }, { today }).expires_on).toBeNull();
      }
    });

    it('never adds or changes an expiry on update', () => {
      expect(normalizePantryItemInput({ name: 'Whole milk', location: 'fridge' }, { partial: true, today })).not.toHaveProperty('expires_on');
      expect(normalizePantryItemInput({ expires_on: null }, { partial: true, today }).expires_on).toBeNull();
      expect(normalizePantryItemInput({ expires_on: '2026-04-01' }, { partial: true, today }).expires_on).toBe('2026-04-01');
    });
  });

  it('allows partial updates without silently requiring a name', () => {
    expect(validatePantryItemInput({ location: 'freezer' }, { partial: true })).toEqual([]);
    expect(validatePantryItemInput({}, { partial: true })).toEqual([]);
  });
});

describe('PantryService', () => {
  it('lists normalized rows for only the requested user', async () => {
    const prepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({
        all: vi.fn().mockResolvedValue({ results: [{
          id: 3, user_id: 'user-a', name: 'Tomatoes', quantity: 2, unit: 'cans', location: 'pantry',
          expires_on: null, tags: '["staple"]', created_at: '2026-01-01', updated_at: '2026-01-01',
        }] }),
      }),
    });
    const items = await new PantryService({ prepare } as never).listItems('user-a');
    expect(items[0]).toMatchObject({ id: 3, user_id: 'user-a', tags: ['staple'] });
    expect(prepare.mock.calls[0][0]).toContain('WHERE user_id = ?');
    expect(prepare.mock.results[0].value.bind).toHaveBeenCalledWith('user-a');
  });

  it('updates using both the authenticated user and item id', async () => {
    const bind = vi.fn().mockReturnValue({ first: vi.fn().mockResolvedValue({
      id: 4, user_id: 'user-a', name: 'Rice', quantity: 1, unit: 'bag', location: 'freezer',
      expires_on: null, tags: '[]', created_at: '2026-01-01', updated_at: '2026-01-02',
    }) });
    const prepare = vi.fn().mockReturnValue({ bind });
    const item = await new PantryService({ prepare } as never).updateItem('user-a', 4, { location: 'freezer' });
    expect(item?.location).toBe('freezer');
    expect(bind).toHaveBeenCalledWith('freezer', 'user-a', 4);
    expect(prepare.mock.calls[0][0]).toContain('WHERE user_id = ? AND id = ?');
  });
});

describe('authenticated pantry routes', () => {
  it('rejects missing authentication before touching D1', async () => {
    const prepare = vi.fn();
    const response = await app.fetch(new Request('https://example.test/me/pantry-items'), env({ USER_DB: { prepare } as never }));
    expect(response.status).toBe(401);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('reports an unconfigured deployment separately from a rejected token', async () => {
    const prepare = vi.fn();
    const response = await app.fetch(new Request('https://example.test/me/pantry-items', {
      headers: { authorization: `Bearer ${await tokenFor('user-a')}` },
    }), env({ JWT_SECRET: undefined, USER_DB: { prepare } as never }));
    const rawBody = await response.json();
    const body = (typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody) as { success: boolean; message: string };
    expect(response.status).toBe(503);
    expect(body.message).toBe('Authentication is not configured on this deployment');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('returns the authenticated user pantry rows and not a caller-supplied id', async () => {
    const all = vi.fn().mockResolvedValue({ results: [] });
    const bind = vi.fn().mockReturnValue({ all });
    const prepare = vi.fn().mockReturnValue({ bind });
    const response = await app.fetch(new Request('https://example.test/me/pantry-items?user_id=other', {
      headers: { authorization: `Bearer ${await tokenFor('user-a')}` },
    }), env({ USER_DB: { prepare } as never }));
    const rawBody = await response.json();
    const body = (typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody) as { success: boolean; data: unknown[] };
    expect(response.status).toBe(200);
    expect(body).toEqual({ success: true, data: [] });
    expect(bind).toHaveBeenCalledWith('user-a');
  });

  it('normalizes what the app UI and MCP tools send through POST and PATCH /me/pantry-items', async () => {
    const row = (overrides: Record<string, unknown>) => ({
      id: 8, user_id: 'user-a', name: 'x', quantity: null, unit: null, location: 'pantry',
      expires_on: null, tags: '[]', created_at: '2026-01-01', updated_at: '2026-01-01', ...overrides,
    });
    const bind = vi.fn().mockReturnValue({ first: vi.fn().mockResolvedValue(row({})) });
    const prepare = vi.fn().mockReturnValue({ bind });
    const headers = { authorization: `Bearer ${await tokenFor('user-a')}`, 'content-type': 'application/json' };

    // No location chosen (the UI's "Auto" option, or an MCP call that omitted it): inferred from the name.
    await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'POST', headers, body: JSON.stringify({ name: 'SNOQUALMIE VANILLA ICE CREAM', quantity: 1, unit: 'Cartons' }),
    }), env({ USER_DB: { prepare } as never }));
    // No expiry sent either, so the estimate for frozen dessert applies (the test clock is 2024-01-01, +90 days).
    expect(bind).toHaveBeenLastCalledWith('user-a', 'Snoqualmie Vanilla Ice Cream', 1, 'carton', 'freezer', '2024-03-31', '[]');

    // A location the user picked is kept, even when the name suggests otherwise.
    await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'POST', headers, body: JSON.stringify({ name: 'Ice cream', location: 'fridge' }),
    }), env({ USER_DB: { prepare } as never }));
    // The estimate follows the location that was kept: ice cream left in the fridge gets the generic fridge guess.
    expect(bind).toHaveBeenLastCalledWith('user-a', 'Ice cream', null, null, 'fridge', '2024-01-08', '[]');

    // An explicit date is stored exactly as sent, whatever the category estimate would be.
    await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'POST', headers, body: JSON.stringify({ name: 'Whole milk', expiresOn: '2024-02-14' }),
    }), env({ USER_DB: { prepare } as never }));
    expect(bind).toHaveBeenLastCalledWith('user-a', 'Whole milk', null, null, 'fridge', '2024-02-14', '[]');

    // Same through the snake_case field the MCP tools send; shelf-stable food gets no estimate.
    await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'POST', headers, body: JSON.stringify({ name: 'Basmati rice', expires_on: null }),
    }), env({ USER_DB: { prepare } as never }));
    expect(bind).toHaveBeenLastCalledWith('user-a', 'Basmati rice', null, null, 'pantry', null, '[]');

    // Updates normalize the unit spelling and leave the location alone.
    await app.fetch(new Request('https://example.test/me/pantry-items/8', {
      method: 'PATCH', headers, body: JSON.stringify({ unit: 'Cans' }),
    }), env({ USER_DB: { prepare } as never }));
    expect(bind).toHaveBeenLastCalledWith('can', 'user-a', 8);
  });

  it('validates and creates an item under the verified subject', async () => {
    const bind = vi.fn().mockReturnValue({ first: vi.fn().mockResolvedValue({
      id: 8, user_id: 'user-a', name: 'Oats', quantity: 1, unit: 'bag', location: 'pantry',
      expires_on: '2026-12-01', tags: '["breakfast"]', created_at: '2026-01-01', updated_at: '2026-01-01',
    }) });
    const prepare = vi.fn().mockReturnValue({ bind });
    const response = await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor('user-a')}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Oats', quantity: 1, unit: 'bag', expiresOn: '2026-12-01', tags: ['breakfast'] }),
    }), env({ USER_DB: { prepare } as never }));
    expect(response.status).toBe(201);
    const rawBody = await response.json();
    const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    expect(body).toMatchObject({ success: true, data: { user_id: 'user-a', name: 'Oats', tags: ['breakfast'] } });
    expect(bind).toHaveBeenCalledWith('user-a', 'Oats', 1, 'bag', 'pantry', '2026-12-01', '["breakfast"]');
  });
});


describe('pantry photo scanning', () => {
  it('validates supported image types and the 10 MB limit', () => {
    expect(validatePantryPhoto({ size: 0, type: 'image/jpeg', arrayBuffer: vi.fn() })).toEqual(['The pantry photo is empty']);
    expect(validatePantryPhoto({ size: 1, type: 'image/gif', arrayBuffer: vi.fn() })).toEqual(['Use a JPG, PNG, or WebP pantry photo']);
    expect(validatePantryPhoto({ size: 10 * 1024 * 1024 + 1, type: 'image/jpeg', arrayBuffer: vi.fn() })).toEqual(['Pantry photos must be 10 MB or smaller']);
    expect(validatePantryPhoto({ size: 4, type: 'image/jpeg', arrayBuffer: vi.fn() })).toEqual([]);
  });

  it('parses, normalizes, and deduplicates model candidates', () => {
    expect(parsePantryScanResponse('```json\n{"items":[{"name":"  Spinach ","quantity":"2","unit":"bags","location":"fridge","confidence":85},{"name":"spinach","location":"fridge","confidence":0.4},{"name":"unknown"}]}\n```')).toEqual([
      expect.objectContaining({ name: 'Spinach', quantity: 2, unit: 'bag', location: 'fridge', confidence: 0.85, needsReview: true }),
      expect.objectContaining({ name: 'unknown', location: 'pantry', confidence: 0.5 }),
    ]);
  });

  it('cleans receipt output: abbreviations, unit spelling, and locations the model got wrong', () => {
    const items = parsePantryScanResponse({ items: [
      { name: 'ORG BBY SPNCH 5OZ', quantity: null, unit: null, location: 'fridge', confidence: 0.9 },
      { name: 'Snoqualmie Vanilla Ice Cream', quantity: 1, unit: 'Box', location: 'fridge', confidence: 0.8 },
      { name: 'Pedialyte Advanced', quantity: 2, unit: 'Bottles', location: 'other', confidence: 0.8 },
      { name: 'El Pato SCE Chili', quantity: 3, unit: 'Cans', location: 'pantry', confidence: 0.8 },
    ] });
    expect(items).toEqual([
      expect.objectContaining({ name: 'Organic Baby Spinach', quantity: 5, unit: 'oz', location: 'fridge' }),
      expect.objectContaining({ name: 'Snoqualmie Vanilla Ice Cream', quantity: 1, unit: 'box', location: 'freezer' }),
      expect.objectContaining({ name: 'Pedialyte Advanced', quantity: 2, unit: 'bottle', location: 'pantry' }),
      expect.objectContaining({ name: 'El Pato Sauce Chili', quantity: 3, unit: 'can', location: 'pantry' }),
    ]);
  });

  it('keeps the model location when the name gives no hint, and dedupes on the cleaned name', () => {
    const items = parsePantryScanResponse({ items: [
      { name: 'DINNER ROLLS', location: 'freezer', confidence: 0.4 },
      { name: 'Dinner Rolls', location: 'freezer', confidence: 0.7 },
    ] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: 'Dinner Rolls', location: 'freezer', confidence: 0.7 });
  });

  it('sends a base64 multimodal data URI to Llama 4 Scout and returns reviewable candidates', async () => {
    const run = vi.fn().mockResolvedValue({ response: '{"items":[{"name":"Tomatoes","quantity":3,"unit":"cans","location":"pantry","confidence":0.92}]}' });
    const file = { size: 3, type: 'image/png', arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer };
    const items = await detectPantryItems(file, { run });
    const expectedUri = `data:image/png;base64,${arrayBufferToBase64(Uint8Array.from([1, 2, 3]).buffer)}`;
    expect(run).toHaveBeenCalledWith(PANTRY_SCAN_MODEL, expect.objectContaining({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: PANTRY_SCAN_PROMPT },
            { type: 'image_url', image_url: { url: expectedUri } },
          ],
        },
      ],
    }));
    expect(items[0]).toMatchObject({ name: 'Tomatoes', quantity: 3, unit: 'can', location: 'pantry', needsReview: true });
  });

  it('uses the receipt prompt when mode is receipt and parses OpenAI-style choices responses', async () => {
    expect(normalizeScanMode('receipt')).toBe('receipt');
    expect(normalizeScanMode('RECEIPT')).toBe('receipt');
    expect(normalizeScanMode('unknown')).toBe('photo');

    const run = vi.fn().mockResolvedValue({
      choices: [{ message: { content: '{"items":[{"name":"Organic Baby Spinach","quantity":5,"unit":"oz","location":"fridge","confidence":0.95}]}' } }],
    });
    const file = { size: 3, type: 'image/jpeg', arrayBuffer: async () => Uint8Array.from([4, 5, 6]).buffer };
    const items = await detectPantryItems(file, { run }, { mode: 'receipt' });
    expect(run).toHaveBeenCalledWith(PANTRY_SCAN_MODEL, expect.objectContaining({
      messages: [
        expect.objectContaining({
          content: expect.arrayContaining([
            { type: 'text', text: RECEIPT_SCAN_PROMPT },
          ]),
        }),
      ],
    }));
    expect(items[0]).toMatchObject({ name: 'Organic Baby Spinach', quantity: 5, unit: 'oz', location: 'fridge' });
  });

  it('requires authentication before parsing a scan upload', async () => {
    const response = await app.fetch(new Request('https://example.test/me/pantry-scan', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data' },
    }), env({ AI: { run: vi.fn() } }));
    expect(response.status).toBe(401);
  });

  it('rejects non-multipart and oversized uploads before parsing the body', async () => {
    const token = await tokenFor('user-a');
    const ai = { run: vi.fn() };
    const invalidType = await app.fetch(new Request('https://example.test/me/pantry-scan', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }), env({ AI: ai }));
    expect(invalidType.status).toBe(400);

    const oversized = await app.fetch(new Request('https://example.test/me/pantry-scan', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'multipart/form-data; boundary=test',
        'content-length': String(10 * 1024 * 1024 + 64 * 1024 + 1),
      },
    }), env({ AI: ai }));
    expect(oversized.status).toBe(413);
    expect(ai.run).not.toHaveBeenCalled();
  });

  it('can be disabled independently from the manual pantry API', async () => {
    const token = await tokenFor('user-a');
    const response = await app.fetch(new Request('https://example.test/me/pantry-scan', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/form-data' },
    }), env({ AI: { run: vi.fn() }, PANTRY_SCAN_ENABLED: 'false' }));
    expect(response.status).toBe(404);
  });

  it('returns a clear setup error when Workers AI is not bound', async () => {
    const token = await tokenFor('user-a');
    const response = await app.fetch(new Request('https://example.test/me/pantry-scan', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'Content-Type': 'multipart/form-data' },
    }), env());
    expect(response.status).toBe(503);
  });
});

describe('pantry barcode lookup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes valid UPC/EAN barcodes and rejects invalid input', () => {
    expect(normalizeBarcode(' 0049-0000-06346 ')).toBe('0049000006346');
    expect(normalizeBarcode('12345678')).toBe('12345678');
    expect(normalizeBarcode('1234567')).toBeNull();
    expect(normalizeBarcode('abc12345678')).toBeNull();
    expect(normalizeBarcode(null)).toBeNull();
  });

  it('parses single and multi-pack product quantities', () => {
    expect(parseQuantityText('16 oz')).toEqual({ quantity: 16, unit: 'oz' });
    expect(parseQuantityText('12 fl. oz')).toEqual({ quantity: 12, unit: 'fl oz' });
    expect(parseQuantityText('1,5 L')).toEqual({ quantity: 1.5, unit: 'L' });
    expect(parseQuantityText('6 x 12 fl oz')).toEqual({ quantity: 72, unit: 'fl oz' });
    expect(parseQuantityText('no numbers here')).toEqual({ quantity: null, unit: null });
    expect(parseQuantityText('')).toEqual({ quantity: null, unit: null });
  });

  it('infers fridge, freezer, and pantry storage locations from categories', () => {
    expect(inferLocationFromCategories(['en:frozen-foods', 'en:vegetables'])).toBe('freezer');
    expect(inferLocationFromCategories(['en:dairies', 'en:yogurts'])).toBe('fridge');
    expect(inferLocationFromCategories(['en:pastas', 'en:dry-pastas'])).toBe('pantry');
    expect(inferLocationFromCategories([])).toBe('pantry');
  });

  it('maps Open Food Facts responses, missing products, and upstream errors', async () => {
    const fetchOk = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 1,
      product: {
        product_name_en: 'Penne Rigate',
        brands: 'Barilla, Barilla USA',
        product_quantity: '454',
        product_quantity_unit: 'g',
        categories_tags: ['en:pastas'],
        image_front_small_url: 'https://images.openfoodfacts.org/penne.jpg',
      },
    }), { status: 200 }));

    const found = await lookupBarcodeProduct('0076808280098', fetchOk as unknown as typeof fetch);
    expect(fetchOk).toHaveBeenCalledWith(
      expect.stringContaining('/api/v2/product/0076808280098.json'),
      expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': expect.stringContaining('SeasonedApp') }),
      }),
    );
    expect(found).toEqual({
      found: true,
      product: {
        barcode: '0076808280098',
        name: 'Penne Rigate',
        brand: 'Barilla',
        quantity: 454,
        unit: 'g',
        location: 'pantry',
        imageUrl: 'https://images.openfoodfacts.org/penne.jpg',
        source: 'open_food_facts',
      },
    });

    const fetch404 = vi.fn().mockResolvedValue(new Response('{}', { status: 404 }));
    expect(await lookupBarcodeProduct('00000000', fetch404 as unknown as typeof fetch)).toEqual({
      found: false,
      barcode: '00000000',
    });

    const fetchStatusZero = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 0 }), { status: 200 }));
    expect(await lookupBarcodeProduct('00000000', fetchStatusZero as unknown as typeof fetch)).toEqual({
      found: false,
      barcode: '00000000',
    });

    const fetch500 = vi.fn().mockResolvedValue(new Response('oops', { status: 503 }));
    await expect(lookupBarcodeProduct('00000000', fetch500 as unknown as typeof fetch)).rejects.toBeInstanceOf(BarcodeLookupUpstreamError);

    const fetchNetworkErr = vi.fn().mockRejectedValue(new Error('network down'));
    await expect(lookupBarcodeProduct('00000000', fetchNetworkErr as unknown as typeof fetch)).rejects.toBeInstanceOf(BarcodeLookupUpstreamError);
  });

  it('normalizes barcode names and units, and falls back to the name when categories say nothing', async () => {
    const fetchIce = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 1,
      product: { product_name: 'VANILLA ICE CREAM', product_quantity: '1.5', product_quantity_unit: 'Liters', categories_tags: [] },
    }), { status: 200 }));
    expect(await lookupBarcodeProduct('0076808280098', fetchIce as unknown as typeof fetch)).toMatchObject({
      found: true, product: { name: 'Vanilla Ice Cream', quantity: 1.5, unit: 'l', location: 'freezer' },
    });

    // Categories still win over the name.
    const fetchCat = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 1,
      product: { product_name: 'Oat drink', categories_tags: ['en:dairies-substitutes', 'en:milks'] },
    }), { status: 200 }));
    expect(await lookupBarcodeProduct('0076808280098', fetchCat as unknown as typeof fetch)).toMatchObject({
      found: true, product: { name: 'Oat drink', location: 'fridge' },
    });
  });

  it('serves GET /me/pantry-barcode/:code with auth, validation, 404, 502, and scope checks', async () => {
    const unauth = await app.fetch(new Request('https://example.test/me/pantry-barcode/0076808280098'), env());
    expect(unauth.status).toBe(401);

    const token = await tokenFor('user-a');
    const invalid = await app.fetch(new Request('https://example.test/me/pantry-barcode/123', {
      headers: { authorization: `Bearer ${token}` },
    }), env());
    expect(invalid.status).toBe(400);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 1,
        product: {
          product_name: 'Whole Milk',
          brands: 'Horizon Organic',
          quantity: '64 fl oz',
          categories_tags: ['en:milks'],
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response('err', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const ok = await app.fetch(new Request('https://example.test/me/pantry-barcode/0742365001502', {
      headers: { authorization: `Bearer ${token}` },
    }), env());
    expect(ok.status).toBe(200);
    const rawOk = await ok.json();
    const okBody = (typeof rawOk === 'string' ? JSON.parse(rawOk) : rawOk) as { success: boolean; data: Record<string, unknown> };
    expect(okBody.data).toMatchObject({
      barcode: '0742365001502',
      name: 'Whole Milk',
      brand: 'Horizon Organic',
      quantity: 64,
      unit: 'fl oz',
      location: 'fridge',
    });

    const missing = await app.fetch(new Request('https://example.test/me/pantry-barcode/00000000', {
      headers: { authorization: `Bearer ${token}` },
    }), env());
    expect(missing.status).toBe(404);

    const upstream = await app.fetch(new Request('https://example.test/me/pantry-barcode/0742365001502', {
      headers: { authorization: `Bearer ${token}` },
    }), env());
    expect(upstream.status).toBe(502);

    // Agent token without pantry:read is rejected with 403
    const agentNoScope = await new SignJWT({ email: 'user-a@example.com', act: { sub: 'mcp-agent' }, scope: 'recipes:read' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('user-a')
      .setIssuer('auth-worker.nolanfoster.workers.dev')
      .setAudience('seasoned-app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(SECRET));
    const forbidden = await app.fetch(new Request('https://example.test/me/pantry-barcode/0742365001502', {
      headers: { authorization: `Bearer ${agentNoScope}` },
    }), env());
    expect(forbidden.status).toBe(403);
  });
});
