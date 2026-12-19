import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { PantryService, normalizePantryItemInput, validatePantryItemInput } from '../../src/services/pantry';
import {
  extractTrailingScanSize,
  inferPantryLocation,
  normalizePantryName,
  normalizePantryUnit,
  resolvePantryLocation,
} from '../../src/services/pantry-normalize';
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

  it('rejects invalid names, locations, quantities, and dates', () => {
    expect(validatePantryItemInput({ name: '', location: 'counter', quantity: -1, expiresOn: 'tomorrow' })).toEqual([
      'name must be a non-empty string of at most 200 characters',
      'quantity must be a non-negative number',
      'location must be one of fridge, freezer, pantry, other',
      'expires_on must be a valid date in YYYY-MM-DD format',
    ]);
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
    expect(parseQuantityText('1,5 L')).toEqual({ quantity: 1.5, unit: 'l' });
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

describe('pantry normalization helpers and import consistency', () => {
  it('cleans receipt names and expands unambiguous abbreviations without inventing missing words', () => {
    expect(normalizePantryName('  ORG   BBY  SPNCH  ')).toBe('Organic Baby Spinach');
    expect(normalizePantryName('EL PATO SCE CHILI')).toBe('El Pato Sauce Chili');
    expect(normalizePantryName('El Pato SCE Chili')).toBe('El Pato Sauce Chili');
    expect(normalizePantryName('PEDIALYTE ADVANCED')).toBe('Pedialyte Advanced');
    expect(normalizePantryName('Snoqualmie Danish')).toBe('Snoqualmie Danish');
    expect(normalizePantryName('  Whole\u00A0Milk  ')).toBe('Whole Milk');
    expect(normalizePantryName(null)).toBe('');
  });

  it('canonicalizes unit spellings and casing while leaving empty units null', () => {
    expect(normalizePantryUnit('Cans')).toBe('can');
    expect(normalizePantryUnit('Box')).toBe('box');
    expect(normalizePantryUnit('FL. OZ.')).toBe('fl oz');
    expect(normalizePantryUnit('Fluid Ounces')).toBe('fl oz');
    expect(normalizePantryUnit('Liters')).toBe('l');
    expect(normalizePantryUnit('lbs.')).toBe('lb');
    expect(normalizePantryUnit('Pkg')).toBe('package');
    expect(normalizePantryUnit('Sachet')).toBe('sachet');
    expect(normalizePantryUnit('constructor')).toBe('constructor');
    expect(normalizePantryName('toString constructor')).toBe('toString constructor');
    expect(normalizePantryUnit('   ')).toBeNull();
    expect(normalizePantryUnit(undefined)).toBeNull();
  });

  it('extracts trailing package size only when unambiguous', () => {
    expect(extractTrailingScanSize('ORG BBY SPNCH 5OZ')).toEqual({ name: 'ORG BBY SPNCH', quantity: 5, unit: 'oz' });
    expect(extractTrailingScanSize('Sparkling Water 12 fl oz')).toEqual({ name: 'Sparkling Water', quantity: 12, unit: 'fl oz' });
    expect(extractTrailingScanSize('Vitamin C')).toEqual({ name: 'Vitamin C', quantity: null, unit: null });
  });

  it('infers storage locations accurately while preserving explicit user choices', () => {
    expect(inferPantryLocation('Vanilla Ice Cream')).toBe('freezer');
    expect(inferPantryLocation('Frozen Peas')).toBe('freezer');
    expect(inferPantryLocation('Pedialyte Advanced')).toBe('pantry');
    expect(inferPantryLocation('El Pato Sauce Chili')).toBe('pantry');
    expect(inferPantryLocation('Peanut Butter')).toBe('pantry');
    expect(inferPantryLocation('Chicken Broth')).toBe('pantry');
    expect(inferPantryLocation('Ice Cream Cones')).toBe('pantry');
    expect(inferPantryLocation('Organic Baby Spinach')).toBe('fridge');
    expect(inferPantryLocation('Whole Milk')).toBe('fridge');

    expect(resolvePantryLocation(undefined, 'Vanilla Ice Cream')).toBe('freezer');
    expect(resolvePantryLocation('auto', 'Pedialyte Advanced')).toBe('pantry');
    expect(resolvePantryLocation('fridge', 'Vanilla Ice Cream')).toBe('fridge');
    expect(resolvePantryLocation('other', 'Pedialyte Advanced')).toBe('other');
  });

  it('normalizes names, units, and auto locations on POST and PATCH pantry inputs', () => {
    expect(validatePantryItemInput({ name: 'Vanilla Ice Cream', location: 'auto', unit: 'Pints' })).toEqual([]);
    expect(validatePantryItemInput({ name: 'Vanilla Ice Cream', location: null })).toEqual([]);
    expect(normalizePantryItemInput({
      name: '  EL PATO SCE CHILI ',
      quantity: 2,
      unit: 'Cans',
      location: 'auto',
    })).toEqual({
      name: 'El Pato Sauce Chili',
      quantity: 2,
      unit: 'can',
      location: 'pantry',
      expires_on: null,
      tags: [],
    });

    expect(normalizePantryItemInput({
      name: 'Vanilla Ice Cream',
      quantity: 1,
      unit: 'Pint',
    })).toEqual({
      name: 'Vanilla Ice Cream',
      quantity: 1,
      unit: 'pint',
      location: 'freezer',
      expires_on: null,
      tags: [],
    });

    // Partial update without location leaves existing location alone; auto re-infers from name
    expect(normalizePantryItemInput({ unit: 'Box' }, { partial: true })).toEqual({ unit: 'box' });
    expect(normalizePantryItemInput({ name: 'Vanilla Ice Cream', location: 'auto' }, { partial: true })).toEqual({
      name: 'Vanilla Ice Cream',
      location: 'freezer',
    });
  });

  it('fixes receipt scan misclassifications (ice cream -> freezer, Pedialyte -> pantry, trailing size units)', () => {
    const items = parsePantryScanResponse({
      items: [
        { name: 'PEDIALYTE ADVANCED', quantity: 1, unit: 'Bottle', location: 'other', confidence: 0.9 },
        { name: 'VANILLA ICE CREAM', quantity: 1, unit: 'Pint', location: 'fridge', confidence: 0.95 },
        { name: 'ORG BBY SPNCH 5OZ', quantity: null, unit: null, location: 'other', confidence: 0.88 },
        { name: 'EL PATO SCE CHILI', quantity: 2, unit: 'Cans', location: 'other', confidence: 0.92 },
      ],
    });
    expect(items).toEqual([
      expect.objectContaining({ name: 'Pedialyte Advanced', quantity: 1, unit: 'bottle', location: 'pantry' }),
      expect.objectContaining({ name: 'Vanilla Ice Cream', quantity: 1, unit: 'pint', location: 'freezer' }),
      expect.objectContaining({ name: 'Organic Baby Spinach', quantity: 5, unit: 'oz', location: 'fridge' }),
      expect.objectContaining({ name: 'El Pato Sauce Chili', quantity: 2, unit: 'can', location: 'pantry' }),
    ]);
  });

  it('infers barcode location from product name when categories_tags are empty and normalizes units', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 1,
      product: {
        product_name_en: 'VANILLA ICE CREAM',
        brands: 'Snoqualmie',
        product_quantity: '1',
        product_quantity_unit: 'Pints',
        categories_tags: [],
      },
    }), { status: 200 }));
    const res = await lookupBarcodeProduct('0076808280098', fetchMock as unknown as typeof fetch);
    expect(res).toEqual({
      found: true,
      product: expect.objectContaining({
        name: 'Vanilla Ice Cream',
        quantity: 1,
        unit: 'pint',
        location: 'freezer',
      }),
    });
  });
});
