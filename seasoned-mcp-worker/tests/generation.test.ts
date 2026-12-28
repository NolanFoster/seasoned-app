import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Env } from '../src/env';
import { MCP_SCOPES } from '../src/scopes';
import { createServer } from '../src/server';
import { callTool, connect, fakeService, jsonResponse, makeEnv as baseEnv, tokenFor } from './helpers';

/** A client on a server built for an OAuth grant with exactly these scopes. */
async function connectWithScopes(env: Env, scopes: readonly string[]) {
  const server = createServer(env, 'downstream-token', () => new Date(), scopes, 'user-a');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'scoped-test', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}
const ALL_BUT_PROFILE = MCP_SCOPES.filter((scope) => scope !== 'profile:read');

/** With OAUTH_KV bound the OAuth provider is active and checks the token audience. */
const makeEnv = (overrides: Partial<Env> = {}) => baseEnv({ MCP_RESOURCE_URL: 'https://mcp.test/mcp', ...overrides });

function memoryKv() {
  const store = new Map<string, string>();
  const kv = {
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
  } as unknown as KVNamespace;
  return { kv, store };
}

const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
const today = new Date().toISOString().slice(0, 10);
const addDays = (date: string, days: number) => {
  const parsed = new Date(`${date}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
};

const PROFILE = {
  user_id: 'user-a',
  diet_tags: ['vegetarian'],
  hard_allergens: ['shellfish', 'dairy'],
  created_at: '2026-01-01',
  updated_at: '2026-01-02',
};

/** user-management-worker with a profile, a pantry, and a meal plan that applies PATCH ops. */
function userService(options: { profile?: () => unknown; plan?: Record<string, Record<string, unknown[]>>; groceryFails?: boolean; patchPlan?: () => unknown } = {}) {
  const state = { revision: 3, mealPlan: structuredClone(options.plan ?? {}) as Record<string, Record<string, unknown[]>>, nextId: 1 };
  const service = fakeService({
    'GET /me/culinary-profile': options.profile ?? (() => ({ success: true, data: PROFILE })),
    'GET /me/pantry-items': () => ({
      success: true,
      data: [{ id: 1, name: 'Mushrooms', quantity: 250, unit: 'g', location: 'fridge', expires_on: soon, tags: [] }],
    }),
    'GET /me/meal-plan': () => ({ success: true, data: { mealPlan: state.mealPlan, upNext: [], revision: state.revision, updatedAt: null } }),
    'PATCH /me/meal-plan': ({ body }) => {
      if (options.patchPlan) return options.patchPlan();
      if (body.expectedRevision !== undefined && body.expectedRevision !== state.revision) {
        return jsonResponse({ success: false, message: 'Meal plan changed', data: { mealPlan: state.mealPlan, upNext: [], revision: state.revision } }, 409);
      }
      const results = body.ops.map((op: any, index: number) => {
        const id = `entry-${state.nextId++}`;
        state.mealPlan[op.date] ??= {};
        (state.mealPlan[op.date][op.mealType] ??= []).push({ ...op.recipe, id, recipeId: op.recipe.id });
        return { op: 'add', index, ids: [id] };
      });
      state.revision += 1;
      return { success: true, data: { mealPlan: state.mealPlan, upNext: [], revision: state.revision, updatedAt: null }, results };
    },
    'PATCH /me/grocery-list': ({ body }) => options.groceryFails
      ? jsonResponse({ success: false, message: 'boom' }, 500)
      : { success: true, data: { items: [], revision: 9, lastGeneratedAt: null, updatedAt: null }, results: body.ops.map((_: unknown, index: number) => ({ op: 'add', index, ids: [`g${index}`] })) },
  });
  return { ...service, state };
}

function generationService(overrides: Record<string, (request: { body: any }) => unknown> = {}) {
  return fakeService({
    'POST /generate': ({ body }) => ({
      success: true,
      recipe: {
        id: 'gen-1',
        name: `AI ${body.recipeName || 'Pantry Bowl'}`,
        ingredients: ['250 g mushrooms', '1 cup rice'],
        instructions: ['Saute mushrooms.'],
        allergenSummary: { status: 'safe', hardAllergens: body.hardAllergens },
        traceId: 'trace_abc-123',
      },
      appliedConstraints: { dietary: body.dietary ?? [] },
      processSafetySummary: { cook_gate: 'allow' },
      traceId: 'trace_abc-123',
    }),
    'POST /adapt': ({ body }) => ({
      success: true,
      recipe: {
        ...body.baseRecipe,
        name: `${body.baseRecipe.name} (dairy-free)`,
        ingredients: ['1 tbsp olive oil', '2 cups rice'],
        instructions: ['Cook.'],
        substitutions: [{ from: '1 tbsp butter', to: '1 tbsp olive oil', reason: 'Replaces dairy.' }],
        adaptationNotes: ['Kept the dish identity.'],
        allergenSummary: { status: 'safe' },
      },
      processSafetySummary: { cook_gate: 'allow' },
    }),
    'POST /elevate': ({ body }) => ({
      success: true,
      recipe: {
        ...body.baseRecipe,
        name: `Elevated ${body.baseRecipe.name}`,
        elevationStyle: body.elevationStyle || 'chef_polish',
        elevationSummary: 'Elevated with seared crust and pantry aromatics.',
        elevationChanges: [
          {
            category: 'flavor_pairing',
            title: 'Umami finish',
            whatChanged: 'Finish with sautéed mushrooms.',
            whyItWorks: 'Deepens savory richness using pantry mushrooms.',
            pantryMatch: Array.isArray(body.pantryIngredients) && body.pantryIngredients.includes('Mushrooms'),
          },
          {
            category: 'technique',
            title: 'Temper yolks off heat',
            whatChanged: 'Remove pan from burner before stirring in eggs.',
            whyItWorks: 'Prevents scrambling and creates a glossy emulsion.',
            techniqueId: 'temper_emulsion',
          },
        ],
        tips: ['Temper the yolks off the heat.'],
        appliedConstraints: body.constraints,
        allergenSummary: { status: 'safe' },
        traceId: 'trace-elev',
      },
      elevationMetadata: {
        style: body.elevationStyle || 'chef_polish',
        kbSource: 'd1+curated',
        traceId: 'trace-elev',
      },
      traceId: 'trace-elev',
    }),
    'POST /pairings': ({ body }) => ({
      success: true,
      method: 'llama-ai-pairings',
      hardAllergens: body.hardAllergens,
      sides: [
        { type: 'side_veg', name: 'Roasted Broccoli', description: 'Crisp.', prepMinutes: 5, cookMinutes: 20, ingredients: ['1 head broccoli'], instructions: ['Roast.'] },
        { type: 'starch', name: 'Rice', description: '', prepMinutes: 2, cookMinutes: 18, ingredients: ['1 cup rice'], instructions: ['Simmer.'] },
      ],
    }),
    'POST /meal-plan-fill': ({ body }) => ({
      success: true,
      meals: body.slots.map((slot: string, index: number) => {
        const [date, mealType] = slot.split('::');
        return {
          slot,
          date,
          mealType,
          recipe: {
            name: `Meal ${index + 1}`,
            ingredients: [`${index + 1} cup rice`, '2 cloves garlic'],
            instructions: ['Cook it.'],
            allergenSummary: { status: 'safe' },
          },
        };
      }),
      warnings: [],
      filledCount: body.slots.length,
    }),
    'POST /feedback': () => ({ success: true, recorded: true }),
    ...overrides,
  });
}

describe('recipe_generate', () => {
  it('sends the constraint fields the worker reads and merges saved allergies with explicit ones', async () => {
    const user = userService();
    const gen = generationService();
    const { kv } = memoryKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));

    const res = await callTool(client, 'recipe_generate', {
      recipe_name: 'Mushroom Risotto',
      dietary: ['Gluten-Free'],
      allergens: ['nuts'],
      max_time_minutes: 30,
      servings: 2,
      equipment: ['stovetop'],
      exclude_ingredients: ['cilantro'],
      skill_level: 'beginner',
      spice_level: 1,
      meal_type: 'dinner',
      use_pantry: true,
    });
    expect(res.isError).toBe(false);
    const body = gen.calls[0].body;
    // max_time_minutes used to be sent as maxTimeMinutes, which the worker never read.
    expect(body).toMatchObject({
      recipeName: 'Mushroom Risotto',
      maxCookTime: 30,
      servings: 2,
      dietary: ['gluten_free'],
      equipment: ['stovetop'],
      excludeIngredients: ['cilantro'],
      skillLevel: 'beginner',
      spiceLevel: 1,
      mealType: 'dinner',
      usePantry: true,
    });
    expect(body.maxTimeMinutes).toBeUndefined();
    // Profile allergens (dairy -> milk) and "nuts" (both nut allergens) in one list.
    expect([...body.hardAllergens].sort()).toEqual(['milk', 'peanuts', 'shellfish', 'tree_nuts']);
    // The profile goes to the worker without the user's id or timestamps, and
    // carries the canonical merged allergens (the worker unions it with hardAllergens).
    expect(Object.keys(body.culinaryProfile).sort()).toEqual(['diet_tags', 'exclude_ingredients', 'hard_allergens']);
    expect([...body.culinaryProfile.hard_allergens].sort()).toEqual(['milk', 'peanuts', 'shellfish', 'tree_nuts']);
    expect(body.culinaryProfile.exclude_ingredients).toEqual(['cilantro']);
    expect(body.pantryIngredients).toEqual([{ name: 'Mushrooms', quantity: 250, unit: 'g', expiresOn: soon }]);
    // The generation worker never gets the user's token.
    expect(gen.calls[0].authorization).toBeNull();

    expect(res.data.recipe.name).toBe('AI Mushroom Risotto');
    expect(res.data.trace_id).toBe('trace_abc-123');
    expect(res.data.remaining_this_hour).toBe(29);
    expect(res.data.allergen_summary).toMatchObject({ status: 'safe' });
    expect(res.data.process_safety_summary).toEqual({ cook_gate: 'allow' });
    expect(res.data.applied_constraints).toEqual({ dietary: ['gluten_free'] });
    expect(res.data.note).toBeUndefined();
  });

  it('refuses allergens the safety gate cannot check, before calling anything', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_generate', { recipe_name: 'Salad', allergens: ['mustard', 'peanut'], use_pantry: false });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe('invalid_input');
    expect(res.data.unrecognized).toEqual(['mustard']);
    expect(res.summary).toContain('exclude_ingredients');
    expect(gen.calls).toHaveLength(0);
  });

  it('applies saved allergies even with use_profile: false', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_generate', { recipe_name: 'Satay', use_pantry: false, use_profile: false, dietary: [] });
    expect(res.isError).toBe(false);
    expect([...gen.calls[0].body.hardAllergens].sort()).toEqual(['milk', 'shellfish']);
    // Diet and defaults are not applied, so the worker gets no profile.
    expect(gen.calls[0].body.culinaryProfile).toBeUndefined();
  });

  it('asks for allergens when the grant cannot read the profile, instead of generating without them', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connectWithScopes(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }), ALL_BUT_PROFILE);

    const refused = await callTool(client, 'recipe_generate', { recipe_name: 'Pasta', use_pantry: false });
    expect(refused.isError).toBe(true);
    expect(refused.data.error.code).toBe('invalid_input');
    expect(refused.summary).toContain('Ask the user about food allergies');
    expect(gen.calls).toHaveLength(0);
    expect(user.calls.some((call) => call.path === '/me/culinary-profile')).toBe(false);

    // The user answered "none": an empty list is an answer.
    const none = await callTool(client, 'recipe_generate', { recipe_name: 'Pasta', use_pantry: false, allergens: [] });
    expect(none.isError).toBe(false);
    expect(none.data.note).toContain('profile:read not granted');
    expect(gen.calls[0].body.hardAllergens).toEqual([]);

    const pairings = await callTool(client, 'recipe_pairings', { recipe: { name: 'Steak', ingredients: ['1 steak'] } });
    expect(pairings.data.error.code).toBe('invalid_input');
  });

  it('fails closed when the profile cannot be read, whatever use_profile says', async () => {
    const gen = generationService();
    // profile:read is granted but refused: auth-worker or user-management is misconfigured.
    const refusing = userService({ profile: () => jsonResponse({ success: false, code: 'forbidden_scope' }, 403) });
    const scoped = await connectWithScopes(makeEnv({ USER_MGMT: refusing.binding, RECIPE_GEN: gen.binding }), MCP_SCOPES);
    const refused = await callTool(scoped, 'recipe_generate', { recipe_name: 'Pasta', use_pantry: false, allergens: ['peanuts'] });
    expect(refused.data.error.code).toBe('unavailable');
    expect(refused.summary).toContain('configuration problem');

    const broken = userService({ profile: () => jsonResponse({ success: false }, 500) });
    const client = await connect(makeEnv({ USER_MGMT: broken.binding, RECIPE_GEN: gen.binding }));
    for (const useProfile of [true, false]) {
      const failed = await callTool(client, 'recipe_generate', { recipe_name: 'Pasta', use_pantry: false, use_profile: useProfile });
      expect(failed.data.error.code).toBe('unavailable');
      expect(failed.summary).not.toContain('use_profile');
    }
    expect(gen.calls).toHaveLength(0);
  });

  it('explains a missing backend profile:read scope when the grant has it (stale auth-worker)', async () => {
    const gen = generationService();
    const refusing = userService({
      profile: () => jsonResponse({ success: false, code: 'forbidden_scope', requiredScope: 'profile:read', message: 'Token is missing required scope: profile:read' }, 403),
    });
    const scoped = await connectWithScopes(makeEnv({ USER_MGMT: refusing.binding, RECIPE_GEN: gen.binding }), MCP_SCOPES);
    for (const allergens of [undefined, ['peanuts'], []]) {
      const refused = await callTool(scoped, 'recipe_generate', { recipe_name: 'Pasta', use_pantry: false, ...(allergens ? { allergens } : {}) });
      expect(refused.isError).toBe(true);
      expect(refused.data.error.code).toBe('unavailable');
      expect(refused.summary).toContain('does not carry profile:read');
      expect(refused.summary).toContain('auth-worker');
      expect(refused.summary).toContain('configuration problem');
      expect(refused.data).toMatchObject({ cause: 'downstream_token_missing_scope', required_scope: 'profile:read' });
    }
    // Still fails closed: nothing is generated and passing allergens does not bypass it.
    expect(gen.calls).toHaveLength(0);

    // A 403 that is not a scope refusal keeps the generic configuration message.
    const other = userService({ profile: () => jsonResponse({ success: false, message: 'Forbidden' }, 403) });
    const generic = await callTool(
      await connectWithScopes(makeEnv({ USER_MGMT: other.binding, RECIPE_GEN: gen.binding }), MCP_SCOPES),
      'recipe_generate',
      { recipe_name: 'Pasta', use_pantry: false },
    );
    expect(generic.data.error.code).toBe('unavailable');
    expect(generic.summary).toContain('configuration problem');
    expect(generic.summary).not.toContain('does not carry profile:read');
    expect(gen.calls).toHaveLength(0);
  });

  it('reports a safety block with its summaries instead of a bare rejection', async () => {
    const user = userService();
    const gen = generationService({
      'POST /generate': () => jsonResponse({
        error: 'Recipe failed allergen safety validation',
        code: 'ALLERGEN_SAFETY_BLOCK',
        allergenSummary: { status: 'blocked', violations: ['shellfish'] },
      }, 422),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_generate', { recipe_name: 'Shrimp Scampi', use_pantry: false });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe('safety_blocked');
    expect(res.data.safety_code).toBe('ALLERGEN_SAFETY_BLOCK');
    expect(res.data.allergen_summary).toEqual({ status: 'blocked', violations: ['shellfish'] });
    expect(res.summary).toContain('withheld');
  });

  it('falls back without pantry context when pantry:read is missing, and reports a missing generation service', async () => {
    const gen = generationService();
    const user = fakeService({
      'GET /me/culinary-profile': () => ({ success: true, data: {} }),
      'GET /me/pantry-items': () => jsonResponse({ success: false, code: 'forbidden_scope' }, 403),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_generate', { recipe_name: 'Simple Pasta', use_pantry: true });
    expect(res.isError).toBe(false);
    expect(res.data.note).toContain('pantry:read');

    expect((await callTool(client, 'recipe_generate', { use_pantry: false })).isError).toBe(true);

    const noGen = await connect(makeEnv({ USER_MGMT: user.binding }));
    const unavailable = await callTool(noGen, 'recipe_generate', { recipe_name: 'Soup', use_pantry: false });
    expect(unavailable.data.error.code).toBe('unavailable');
  });
});

describe('generation budget', () => {
  it('is shared across tools, charges one unit per recipe, and refuses requests that would exceed it', async () => {
    const user = userService();
    const gen = generationService();
    const { kv } = memoryKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));

    for (let i = 0; i < 25; i += 1) {
      expect((await callTool(client, 'recipe_generate', { recipe_name: `Dish ${i}`, use_pantry: false })).isError).toBe(false);
    }
    const pairing = await callTool(client, 'recipe_pairings', { recipe: { name: 'Steak', ingredients: ['1 steak'] } });
    expect(pairing.data.remaining_this_hour).toBe(4);

    // 4 left: a full call of meals fits, one more recipe does not.
    const week = await callTool(client, 'meal_plan_generate', { from: today, days: 7 });
    expect(week.isError).toBe(false);
    expect(week.data.meals).toHaveLength(4);
    expect(week.data.more_empty_slots).toBe(3);
    expect(week.data.remaining_this_hour).toBe(0);

    const callsBefore = gen.calls.length;
    const limited = await callTool(client, 'recipe_adapt', { recipe: { name: 'Toast', ingredients: ['1 slice bread'] }, allergens: ['wheat'] });
    expect(limited.isError).toBe(true);
    expect(limited.data.error.code).toBe('rate_limited');
    expect(limited.data).toMatchObject({ limit: 30, remaining: 0, requested: 1 });
    expect(gen.calls.length).toBe(callsBefore);
  });
});

describe('recipe_adapt', () => {
  it('adapts a catalog recipe with substitutions, sending the base recipe and constraints', async () => {
    const user = userService();
    const gen = generationService();
    const save = fakeService({
      'GET /api/recipes/r1': () => ({ data: { title: 'Butter Rice', ingredients: ['1 tbsp butter', '2 cups rice'], instructions: ['Cook.'], servings: '4' } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, RECIPE_SAVE: save.binding }));

    const res = await callTool(client, 'recipe_adapt', { recipe_id: 'r1', servings: 2, preserve: ['the rice'], use_profile: false, allergens: ['dairy'] });
    expect(res.isError).toBe(false);
    const body = gen.calls[0].body;
    expect(body.baseRecipe).toMatchObject({ id: 'r1', name: 'Butter Rice', ingredients: ['1 tbsp butter', '2 cups rice'], servings: '4' });
    // Saved allergies (shellfish, dairy) apply even with use_profile: false.
    expect(body).toMatchObject({ servings: 2, preserve: ['the rice'] });
    expect([...body.hardAllergens].sort()).toEqual(['milk', 'shellfish']);
    expect(res.data.adapted_from).toBe('r1');
    // The worker echoes the base recipe's id; the adaptation must not reuse it.
    expect(res.data.recipe.id).not.toBe('r1');
    expect(res.data.recipe.id).toMatch(/^adapted-/);
    expect(res.data.recipe.name).toBe('Butter Rice (dairy-free)');
    expect(res.data.substitutions).toEqual([{ from: '1 tbsp butter', to: '1 tbsp olive oil', reason: 'Replaces dairy.' }]);
    expect(res.data.adaptation_notes).toEqual(['Kept the dish identity.']);
    expect(res.data.allergen_summary).toEqual({ status: 'safe' });
  });

  it('takes an inline recipe and refuses ambiguous or aimless requests', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));

    const inline = await callTool(client, 'recipe_adapt', { recipe: { name: 'Pancakes', ingredients: ['1 cup flour', '1 egg'] }, dietary: ['vegan'] });
    expect(inline.isError).toBe(false);
    expect(inline.data.adapted_from).toBeNull();
    expect(gen.calls[0].body.culinaryProfile).toBeDefined();

    const both = await callTool(client, 'recipe_adapt', { recipe_id: 'r1', recipe: { name: 'X', ingredients: ['y'] }, servings: 2 });
    expect(both.isError).toBe(true);
    const neither = await callTool(client, 'recipe_adapt', { servings: 2 });
    expect(neither.isError).toBe(true);
    // With nothing saved and nothing asked, adapting would be a paid no-op.
    const blank = userService({ profile: () => ({ success: true, data: { hard_allergens: [], diet_tags: [] } }) });
    const blankClient = await connect(makeEnv({ USER_MGMT: blank.binding, RECIPE_GEN: gen.binding }));
    const aimless = await callTool(blankClient, 'recipe_adapt', { recipe: { name: 'X', ingredients: ['y'] } });
    expect(aimless.isError).toBe(true);
    expect(aimless.summary).toContain('elevate: true');
    expect(gen.calls).toHaveLength(1);
  });
});

describe('recipe_pairings', () => {
  it('returns sides that exclude the saved and explicit allergens', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_pairings', { recipe: { name: 'Grilled Steak', ingredients: ['1 lb steak'] }, allergens: ['sesame'] });
    expect(res.isError).toBe(false);
    expect([...gen.calls[0].body.hardAllergens].sort()).toEqual(['milk', 'sesame', 'shellfish']);
    expect(gen.calls[0].body.heroRecipe).toMatchObject({ name: 'Grilled Steak', ingredients: ['1 lb steak'] });
    expect(res.data.method).toBe('generated');
    expect(res.data.sides[0]).toEqual({
      type: 'side_veg', name: 'Roasted Broccoli', description: 'Crisp.', prep_minutes: 5, cook_minutes: 20,
      ingredients: ['1 head broccoli'], instructions: ['Roast.'],
    });
    expect(res.summary).toContain('Roasted Broccoli');
  });
});

describe('meal_plan_generate', () => {
  it('previews empty slots only, then applies the stored proposal without generating again', async () => {
    const user = userService({ plan: { [today]: { dinner: [{ id: 'existing', name: 'Tacos' }] } } });
    const gen = generationService();
    const { kv } = memoryKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));

    const preview = await callTool(client, 'meal_plan_generate', { from: today, days: 3 });
    expect(preview.isError).toBe(false);
    // Today's dinner is taken, so only the next two days are generated.
    expect(gen.calls[0].body.slots).toEqual([`${addDays(today, 1)}::dinner`, `${addDays(today, 2)}::dinner`]);
    expect(gen.calls[0].body.overrides.hardAllergens.sort()).toEqual(['milk', 'shellfish']);
    expect(gen.calls[0].body.culinaryProfile).toBeDefined();
    expect(preview.data.meals.map((meal: any) => meal.recipe.name)).toEqual(['Meal 1', 'Meal 2']);
    expect(preview.data.proposal_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.calls.some((call) => call.method === 'PATCH')).toBe(false);

    const applied = await callTool(client, 'meal_plan_generate', { proposal_id: preview.data.proposal_id, add_to_grocery_list: true });
    expect(applied.isError).toBe(false);
    expect(applied.data.added).toHaveLength(2);
    expect(applied.data.grocery_items_added).toBe(4);
    expect(gen.calls).toHaveLength(1);
    const patch = user.calls.find((call) => call.method === 'PATCH' && call.path === '/me/meal-plan')!;
    expect(patch.body.expectedRevision).toBe(3);
    expect(patch.body.source).toBe('agent');
    const entry = patch.body.ops[0].recipe;
    expect(entry.id).toMatch(/^ai-/);
    expect(entry).toMatchObject({ source: 'ai_generated', name: 'Meal 1', ingredients: ['1 cup rice', '2 cloves garlic'] });

    // A retried apply adds nothing twice.
    const again = await callTool(client, 'meal_plan_generate', { proposal_id: preview.data.proposal_id });
    expect(again.isError).toBe(false);
    expect(again.data.added).toEqual([]);
    expect(again.data.already_applied).toHaveLength(2);
    expect(user.calls.filter((call) => call.method === 'PATCH' && call.path === '/me/meal-plan')).toHaveLength(1);
  });

  it('applies a subset of slots, skips slots filled since the preview, and refuses unknown proposals', async () => {
    const user = userService();
    const gen = generationService();
    const { kv } = memoryKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));

    const preview = await callTool(client, 'meal_plan_generate', { from: today, days: 2, meal_types: ['lunch', 'dinner'] });
    expect(preview.data.meals).toHaveLength(4);

    const notInProposal = await callTool(client, 'meal_plan_generate', { proposal_id: preview.data.proposal_id, slots: [{ date: addDays(today, 5), meal_type: 'dinner' }] });
    expect(notInProposal.isError).toBe(true);

    // The user plans their own lunch for today in the app meanwhile.
    user.state.mealPlan[today] = { lunch: [{ id: 'mine', name: 'Sandwich' }] };
    user.state.revision += 1;

    const subset = await callTool(client, 'meal_plan_generate', {
      proposal_id: preview.data.proposal_id,
      slots: [{ date: today, meal_type: 'lunch' }, { date: today, meal_type: 'dinner' }],
    });
    expect(subset.isError).toBe(false);
    expect(subset.data.added.map((meal: any) => meal.meal_type)).toEqual(['dinner']);
    expect(subset.data.skipped_occupied).toEqual([{ date: today, meal_type: 'lunch', name: 'Meal 1' }]);
    expect(user.state.mealPlan[today].lunch).toHaveLength(1);

    const unknown = await callTool(client, 'meal_plan_generate', { proposal_id: '00000000-0000-4000-8000-000000000000' });
    expect(unknown.data.error.code).toBe('not_found');

    // Another user cannot apply this user's proposal.
    const other = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }), await tokenFor('user-b'));
    const stolen = await callTool(other, 'meal_plan_generate', { proposal_id: preview.data.proposal_id });
    expect(stolen.data.error.code).toBe('not_found');
  });

  it('generates and applies in one call, keeping the proposal on a conflict', async () => {
    const user = userService();
    const gen = generationService();
    const { kv } = memoryKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));

    const direct = await callTool(client, 'meal_plan_generate', { from: today, days: 2, apply: true });
    expect(direct.isError).toBe(false);
    expect(direct.data.added).toHaveLength(2);
    expect(direct.data.revision).toBe(4);

    const conflict = await callTool(client, 'meal_plan_generate', { from: addDays(today, 2), days: 1, apply: true, expected_revision: 1 });
    expect(conflict.isError).toBe(true);
    expect(conflict.data.error.code).toBe('conflict');
    expect(conflict.data.proposal_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(conflict.data.current.revision).toBe(4);
    expect(conflict.summary).toContain(conflict.data.proposal_id);

    const retried = await callTool(client, 'meal_plan_generate', { proposal_id: conflict.data.proposal_id });
    expect(retried.data.added).toHaveLength(1);
  });

  it('reports a grocery failure after planning without failing the plan write', async () => {
    const user = userService({ groceryFails: true });
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 1, apply: true, add_to_grocery_list: true });
    expect(res.isError).toBe(false);
    expect(res.data.added).toHaveLength(1);
    expect(res.data.proposal_id).toBeUndefined();
    expect(res.data.grocery_error).toContain('grocery_build_from_plan');
  });

  it('explains per-slot failures and does nothing when every slot is taken', async () => {
    const full = { [today]: { dinner: [{ id: 'x', name: 'Taken' }] } };
    const user = userService({ plan: full });
    const gen = generationService({
      'POST /meal-plan-fill': () => jsonResponse({
        success: false,
        code: 'FILL_FAILED',
        warnings: [{ slot: `${addDays(today, 1)}::dinner`, code: 'ALLERGEN_SAFETY_BLOCK', message: 'blocked' }],
      }, 422),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));

    const nothing = await callTool(client, 'meal_plan_generate', { from: today, days: 1 });
    expect(nothing.isError).toBe(false);
    expect(nothing.data.meals).toEqual([]);
    expect(gen.calls).toHaveLength(0);

    const blocked = await callTool(client, 'meal_plan_generate', { from: addDays(today, 1), days: 1 });
    expect(blocked.isError).toBe(true);
    expect(blocked.data.error.code).toBe('safety_blocked');
    expect(blocked.data.warnings[0].code).toBe('ALLERGEN_SAFETY_BLOCK');
  });
});

describe('recipe_save feedback', () => {
  it('reports a saved generated recipe to its generation trace, best effort', async () => {
    let saves = 0;
    const save = fakeService({
      'POST /recipe/save': () => (saves++ === 0
        ? { success: true, id: 'saved-1' }
        : jsonResponse({ success: false, id: 'saved-1', error: 'exists' }, 409)),
    });
    const gen = generationService();
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding, RECIPE_GEN: gen.binding }));
    const args = { name: 'AI Risotto', ingredients: ['1 cup rice'], instructions: ['Cook.'], generation_trace_id: 'trace_abc-123' };

    const first = await callTool(client, 'recipe_save', args);
    expect(first.data.feedback_recorded).toBe(true);
    expect(gen.calls[0].body).toEqual({ traceId: 'trace_abc-123', event: 'recipe_saved', surface: 'mcp', recipeId: 'saved-1' });

    // Already saved: no second positive signal for the same recipe.
    const second = await callTool(client, 'recipe_save', args);
    expect(second.data.already_saved).toBe(true);
    expect(second.data.feedback_recorded).toBeUndefined();
    expect(gen.calls).toHaveLength(1);

    // Feedback failure never fails the save.
    const failingGen = generationService({ 'POST /feedback': () => jsonResponse({ success: false }, 500) });
    const failingSave = fakeService({ 'POST /recipe/save': () => ({ success: true, id: 'saved-2' }) });
    const other = await connect(makeEnv({ RECIPE_SAVE: failingSave.binding, RECIPE_GEN: failingGen.binding }));
    const tolerated = await callTool(other, 'recipe_save', { ...args, name: 'Other' });
    expect(tolerated.isError).toBe(false);
    expect(tolerated.data.feedback_recorded).toBe(false);
  });
});

describe('generation edge cases', () => {
  it('refuses saved allergens the gate cannot verify, canonicalizes saved aliases, notes a disabled profile, and passes an expired session through', async () => {
    const gen = generationService();
    // The worker withholds every recipe for an allergen outside its graph, so
    // generating would only spend budget.
    const custom = userService({ profile: () => ({ success: true, data: { hard_allergens: ['Tree Nuts', 'mustard seed', 7] } }) });
    const client = await connect(makeEnv({ USER_MGMT: custom.binding, RECIPE_GEN: gen.binding }));
    const refused = await callTool(client, 'recipe_adapt', { recipe: { name: 'Curry', ingredients: ['rice'] }, servings: 2 });
    expect(refused.data.error.code).toBe('rejected');
    expect(refused.data.unverifiable_saved_allergens).toEqual(['mustard_seed']);
    // Never advise downgrading a real allergy to a best-effort exclusion.
    expect(refused.summary).toContain('do not suggest removing or changing the allergy');
    expect(refused.summary).not.toMatch(/exclusion|change those/i);

    // Pairings screen by text, so a custom allergy still excludes sides that mention it.
    const pairing = await callTool(client, 'recipe_pairings', { recipe: { name: 'Steak', ingredients: ['1 steak'] } });
    expect(pairing.isError).toBe(false);
    // Only text-screened: never listed as excluded, always flagged for the user.
    expect(pairing.data.excluded_allergens).toEqual(['tree_nuts']);
    expect(pairing.data.unverified_allergens).toEqual(['mustard_seed']);
    expect(pairing.summary).toContain('NOT verified safe');
    expect(gen.calls[0].body.hardAllergens).toEqual(['tree_nuts', 'mustard_seed']);
    expect(gen.calls[0].body.culinaryProfile.hard_allergens).toEqual(['tree_nuts', 'mustard_seed']);
    gen.calls.length = 0;
    expect(gen.calls).toHaveLength(0);

    // A saved alias only this server knows ("nuts") reaches /adapt canonical,
    // inside the profile too, since the worker unions the profile's raw list.
    const aliased = userService({ profile: () => ({ success: true, data: { hard_allergens: ['nuts'] } }) });
    const aliasClient = await connect(makeEnv({ USER_MGMT: aliased.binding, RECIPE_GEN: gen.binding }));
    expect((await callTool(aliasClient, 'recipe_adapt', { recipe: { name: 'Curry', ingredients: ['rice'] }, servings: 2 })).isError).toBe(false);
    expect([...gen.calls[0].body.culinaryProfile.hard_allergens].sort()).toEqual(['peanuts', 'tree_nuts']);
    expect([...gen.calls[0].body.hardAllergens].sort()).toEqual(['peanuts', 'tree_nuts']);

    const disabled = userService({ profile: () => jsonResponse({ success: false, message: 'Not Found' }, 404) });
    const disabledClient = await connect(makeEnv({ USER_MGMT: disabled.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(disabledClient, 'recipe_generate', { recipe_name: 'Curry', use_pantry: false });
    expect(res.data.note).toContain('not enabled');

    const expired = userService({ profile: () => jsonResponse({ success: false }, 401) });
    const expiredClient = await connect(makeEnv({ USER_MGMT: expired.binding, RECIPE_GEN: gen.binding }));
    const unauthorized = await callTool(expiredClient, 'recipe_generate', { recipe_name: 'Curry', use_pantry: false });
    expect(unauthorized.data.error.code).toBe('unauthorized');
  });

  it('builds on pantry items when no dish is named, and says so when the pantry is empty', async () => {
    const gen = generationService();
    const user = userService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    expect((await callTool(client, 'recipe_generate', {})).isError).toBe(false);
    expect(gen.calls[0].body.ingredients).toEqual(['Mushrooms']);
    expect(gen.calls[0].body.prioritizeExpiring).toBe(true);

    const empty = fakeService({
      'GET /me/culinary-profile': () => ({ success: true, data: {} }),
      'GET /me/pantry-items': () => ({ success: true, data: [] }),
    });
    const emptyClient = await connect(makeEnv({ USER_MGMT: empty.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(emptyClient, 'recipe_generate', {});
    expect(res.isError).toBe(true);
    expect(res.summary).toContain('Pantry is empty');
  });

  it('maps every safety gate code, and leaves other 422s as rejections', async () => {
    const user = userService();
    for (const [code, field, words] of [
      ['PROCESS_SAFETY_BLOCK', 'processSafetySummary', 'food-process'],
      ['RECIPE_QUALITY_BLOCK', 'qualityBar', 'recipe quality'],
      ['RECIPE_REMEDIATION_ABSTAIN', 'violations', 'safety'],
    ] as const) {
      const gen = generationService({ 'POST /adapt': () => jsonResponse({ error: 'blocked', code, [field]: { x: 1 } }, 422) });
      const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
      const res = await callTool(client, 'recipe_adapt', { recipe: { name: 'Jam', ingredients: ['fruit'] }, servings: 2 });
      expect(res.data.error.code).toBe('safety_blocked');
      expect(res.data.safety_code).toBe(code);
      expect(res.summary).toContain(words);
    }
    const gen = generationService({ 'POST /adapt': () => jsonResponse({ error: 'odd', code: 'SOMETHING_ELSE' }, 422) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_adapt', { recipe: { name: 'Jam', ingredients: ['fruit'] }, servings: 2 });
    expect(res.data.error.code).toBe('rejected');
  });

  it('tells the agent how much budget is left when a request is too big', async () => {
    const user = userService();
    const gen = generationService();
    const { kv, store } = memoryKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));
    expect((await callTool(client, 'recipe_generate', { recipe_name: 'One', use_pantry: false })).isError).toBe(false);
    const [key] = [...store.keys()].filter((k) => k.startsWith('rl:generation:'));
    store.set(key, '27');
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 7 });
    expect(res.data.error.code).toBe('rate_limited');
    expect(res.data).toMatchObject({ remaining: 3, requested: 4 });
    expect(res.summary).toContain('ask for fewer');
  });

  it('pairs a catalog recipe, reports curated fallbacks, and refuses a recipe with no ingredients', async () => {
    const user = userService();
    const gen = generationService({
      'POST /pairings': () => ({ success: true, method: 'curated', sides: [{ name: 'Slaw', ingredients: [{ text: '1 cabbage' }, 5], instructions: 'n/a' }] }),
    });
    const save = fakeService({
      'GET /api/recipes/r1': () => ({ data: { name: 'Pulled Pork', recipeIngredient: ['2 lb pork'], recipeInstructions: [{ text: 'Smoke.' }], prepTime: 'PT10M', cookTime: 'PT8H' } }),
      'GET /api/recipes/empty': () => ({ data: { name: 'Mystery' } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, RECIPE_SAVE: save.binding }));
    const res = await callTool(client, 'recipe_pairings', { recipe_id: 'r1', use_profile: false });
    expect(res.isError).toBe(false);
    expect(gen.calls[0].body.heroRecipe).toMatchObject({ id: 'r1', prepTime: 'PT10M', cookTime: 'PT8H', instructions: ['Smoke.'] });
    expect(res.data.method).toBe('curated');
    expect([...res.data.excluded_allergens].sort()).toEqual(['milk', 'shellfish']);
    expect(res.data.sides[0]).toMatchObject({ type: 'side', name: 'Slaw', prep_minutes: null, ingredients: ['1 cabbage'], instructions: [] });

    const empty = await callTool(client, 'recipe_pairings', { recipe_id: 'empty' });
    expect(empty.isError).toBe(true);
    expect(empty.summary).toContain('no ingredients');
  });

  it('previews without storage, uses the pantry when asked, and reports partial failures', async () => {
    const user = userService();
    const gen = generationService({
      'POST /meal-plan-fill': ({ body }) => ({
        success: true,
        meals: [{ slot: body.slots[0], date: body.slots[0].split('::')[0], mealType: 'dinner', recipe: { name: 'Only One', ingredients: ['rice'], instructions: ['Cook.'] } }],
        warnings: [{ slot: body.slots[1], code: 'LLM_ERROR', message: 'AI inference failed' }],
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 3, max_meals: 2, use_pantry: true });
    expect(res.isError).toBe(false);
    expect(res.data.proposal_id).toBeUndefined();
    expect(res.summary).toContain('apply: true');
    expect(res.data.warnings[0].code).toBe('LLM_ERROR');
    expect(res.data.more_empty_slots).toBe(1);
    expect(gen.calls[0].body.usePantry).toBe(true);
    expect(gen.calls[0].body.pantryIngredients).toHaveLength(1);

    const noStore = await callTool(client, 'meal_plan_generate', { proposal_id: '00000000-0000-4000-8000-000000000000' });
    expect(noStore.data.error.code).toBe('unavailable');
    const stray = await callTool(client, 'meal_plan_generate', { slots: [{ date: today, meal_type: 'dinner' }] });
    expect(stray.isError).toBe(true);
  });

  it('reports a failed fill service as unavailable and an empty fill as an error', async () => {
    const user = userService();
    const down = generationService({ 'POST /meal-plan-fill': () => jsonResponse({ success: false, code: 'FILL_FAILED', warnings: [] }, 502) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: down.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 1 });
    expect(res.data.error.code).toBe('unavailable');

    const empty = generationService({ 'POST /meal-plan-fill': () => ({ success: true, meals: [], warnings: [] }) });
    const emptyClient = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: empty.binding }));
    const none = await callTool(emptyClient, 'meal_plan_generate', { from: today, days: 1 });
    expect(none.isError).toBe(true);
  });
});

describe('review regressions', () => {
  /** KV that, like Cloudflare's, refuses a second write to the same key in quick succession. */
  function strictKv() {
    const store = new Map<string, string>();
    const written = new Set<string>();
    const kv = {
      async get(key: string) { return store.get(key) ?? null; },
      async put(key: string, value: string) {
        if (written.has(key)) throw new Error('KV PUT failed: 429 Too Many Requests');
        written.add(key);
        store.set(key, value);
      },
    } as unknown as KVNamespace;
    return { kv, store, written };
  }

  it('applies, saves the proposal once, and adds groceries even when KV refuses rapid writes', async () => {
    const user = userService();
    const gen = generationService();
    const { kv, store } = strictKv();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));

    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 2, apply: true, add_to_grocery_list: true });
    expect(res.isError).toBe(false);
    expect(res.data.added).toHaveLength(2);
    expect(res.data.grocery_items_added).toBe(4);
    const saved = [...store.entries()].find(([key]) => key.startsWith('mpgen:'));
    expect(JSON.parse(saved![1]).applied_slots).toHaveLength(2);
    expect(res.data.proposal_id).toBeDefined();

    // The budget key was already written this hour: the second call collides but still runs.
    const second = await callTool(client, 'recipe_generate', { recipe_name: 'Soup', use_pantry: false });
    expect(second.isError).toBe(false);
  });

  it('only offers a retry by proposal_id when retrying can succeed', async () => {
    const gen = generationService();
    const { kv } = memoryKv();
    const user = userService({ patchPlan: () => jsonResponse({ success: false, message: 'Invalid meal plan ops' }, 400) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 1, apply: true });
    expect(res.data.error.code).toBe('rejected');
    expect(res.data.proposal_id).toBeUndefined();
    expect(res.summary).not.toContain('retry with proposal_id');
  });

  it('adds more than 100 grocery items in batches', async () => {
    const user = userService();
    const many = Array.from({ length: 40 }, (_, i) => `${i + 1} g spice${i}`);
    const gen = generationService({
      'POST /meal-plan-fill': ({ body }) => ({
        success: true,
        meals: body.slots.map((slot: string) => ({ slot, date: slot.split('::')[0], mealType: 'dinner', recipe: { name: 'Big', ingredients: many, instructions: ['Mix.'] } })),
        warnings: [],
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 3, apply: true, add_to_grocery_list: true });
    expect(res.data.grocery_items_added).toBe(120);
    const groceryPatches = user.calls.filter((call) => call.path === '/me/grocery-list');
    expect(groceryPatches.map((call) => call.body.ops.length)).toEqual([100, 20]);
  });

  it('drops a recipe too large for the plan with a warning, and names unnamed recipes', async () => {
    const user = userService();
    const gen = generationService({
      'POST /meal-plan-fill': ({ body }) => ({
        success: true,
        meals: [
          { date: body.slots[0].split('::')[0], mealType: 'dinner', recipe: { name: '', ingredients: ['rice'], instructions: ['Cook.'] } },
          { date: body.slots[1].split('::')[0], mealType: 'dinner', recipe: { name: 'Epic', ingredients: ['rice'], instructions: ['x'.repeat(40_000)] } },
        ],
        warnings: [],
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 2, apply: true });
    expect(res.isError).toBe(false);
    expect(res.data.added).toEqual([expect.objectContaining({ name: 'Generated recipe' })]);
    expect(res.data.warnings).toEqual([expect.objectContaining({ code: 'RECIPE_TOO_LARGE' })]);
  });

  it('classifies a fill failure by its slots, not the status code', async () => {
    const user = userService();
    const gen = generationService({
      'POST /meal-plan-fill': () => jsonResponse({
        success: false,
        code: 'FILL_FAILED',
        warnings: [{ slot: 'a', code: 'RECIPE_REMEDIATION_ABSTAIN', message: 'abstained' }, { slot: 'b', code: 'PROCESS_SAFETY_BLOCK', message: 'blocked' }],
      }, 502),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 2 });
    expect(res.data.error.code).toBe('safety_blocked');
  });

  it('turns a generation timeout into an actionable error', async () => {
    const user = userService();
    const gen = generationService({
      'POST /generate': () => { throw new DOMException('The operation timed out.', 'TimeoutError'); },
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_generate', { recipe_name: 'Stew', use_pantry: false });
    expect(res.data.error.code).toBe('unavailable');
    expect(res.summary).toContain('longer than 50 s');
    expect(res.summary).toContain('smaller max_meals');
  });

  it('does not hand out a proposal_id it failed to store', async () => {
    const user = userService();
    const gen = generationService();
    const kv = {
      async get() { return null; },
      async put(key: string) { if (key.startsWith('mpgen:')) throw new Error('KV PUT failed: 429'); },
    } as unknown as KVNamespace;
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, OAUTH_KV: kv }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 1, apply: true });
    expect(res.isError).toBe(false);
    expect(res.data.added).toHaveLength(1);
    expect(res.data.proposal_id).toBeUndefined();
    expect(res.data.stored).toBeUndefined();

    const preview = await callTool(client, 'meal_plan_generate', { from: addDays(today, 1), days: 1 });
    expect(preview.data.error.code).toBe('unavailable');
    expect(preview.summary).toContain('apply: true');
  });

  it('says how far a batched grocery add got, so the agent does not double-count', async () => {
    let groceryCalls = 0;
    const user = userService();
    const original = user.binding.fetch.bind(user.binding);
    (user.binding as any).fetch = async (request: Request) => {
      if (new URL(request.url).pathname === '/me/grocery-list' && ++groceryCalls === 2) {
        return jsonResponse({ success: false, message: 'boom' }, 500);
      }
      return original(request);
    };
    const many = Array.from({ length: 60 }, (_, i) => `${i + 1} g spice${i}`);
    const gen = generationService({
      'POST /meal-plan-fill': ({ body }) => ({
        success: true,
        meals: body.slots.map((slot: string) => ({ slot, date: slot.split('::')[0], mealType: 'dinner', recipe: { name: 'Big', ingredients: many, instructions: ['Mix.'] } })),
        warnings: [],
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'meal_plan_generate', { from: today, days: 2, apply: true, add_to_grocery_list: true });
    expect(res.isError).toBe(false);
    expect(res.data.grocery_error).toContain('only 100 of 120');
    expect(res.data.grocery_error).toContain('would count the added items twice');
    // 120 ops: batch 1 is spices 0-59 of meal 1 and 0-39 of meal 2; the rest are named.
    expect(res.data.grocery_items_not_added).toHaveLength(20);
    expect(res.data.grocery_items_not_added[0]).toEqual({ name: 'spice40', quantity: '41', unit: 'g' });
  });

  it('reports a grocery failure in meal_plan_add without hiding that the meals were planned', async () => {
    const user = userService({ groceryFails: true });
    const save = fakeService({
      'GET /api/recipes/r1': () => ({ data: { title: 'Rice', ingredients: ['1 cup rice'], instructions: ['Cook.'] } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_SAVE: save.binding }));
    const res = await callTool(client, 'meal_plan_add', { entries: [{ date: today, meal_type: 'dinner', recipe_id: 'r1' }], add_to_grocery_list: true });
    expect(res.isError).toBe(false);
    expect(res.data.added).toHaveLength(1);
    expect(res.data.grocery_error).toContain('Do not plan the meals again');
    expect(res.summary).toContain('Planned 1 meal(s).');
  });

});

describe('simple generate, adapt and elevate flow', () => {
  it('generates a named dish without bending it toward the pantry', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    expect((await callTool(client, 'recipe_generate', { recipe_name: 'carbonara' })).isError).toBe(false);
    expect(gen.calls[0].body).toMatchObject({ recipeName: 'carbonara', usePantry: false, prioritizeExpiring: false });
    expect(gen.calls[0].body.pantryIngredients).toBeUndefined();
    expect(user.calls.some((call) => call.path === '/me/pantry-items')).toBe(false);

    // Nothing named: the pantry is the point.
    expect((await callTool(client, 'recipe_generate', {})).isError).toBe(false);
    expect(gen.calls[1].body.usePantry).toBe(true);
  });

  it('adapts a returned recipe passed as-is, nulls and extra fields included', async () => {
    const user = userService();
    const gen = generationService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const generated = await callTool(client, 'recipe_generate', { recipe_name: 'carbonara' });
    const asReturned = { ...generated.data.recipe, recipe_yield: null, prep_time: null, description: '', image: '' };
    const res = await callTool(client, 'recipe_adapt', { recipe: asReturned, dietary: ['vegetarian'] });
    expect(res.isError).toBe(false);
    expect(gen.calls[1].body.baseRecipe).toEqual({
      name: 'AI carbonara', description: '', ingredients: ['250 g mushrooms', '1 cup rice'], instructions: ['Saute mushrooms.'],
    });
  });

  it('elevates directly through /elevate with baseRecipe, pantry context, constraints, and style', async () => {
    const user = userService();
    const gen = generationService();
    const save = fakeService({
      'GET /api/recipes/r1': () => ({ data: { title: 'Carbonara', ingredients: ['200 g spaghetti', '100 g guanciale', '2 eggs'], instructions: ['Boil.', 'Toss off heat.'] } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding, RECIPE_SAVE: save.binding }));

    const res = await callTool(client, 'recipe_adapt', { recipe_id: 'r1', elevate: true, servings: 2 });
    expect(res.isError).toBe(false);
    expect(gen.calls[0].path).toBe('/elevate');
    expect(gen.calls[0].body.baseRecipe).toMatchObject({
      id: 'r1',
      name: 'Carbonara',
      ingredients: ['200 g spaghetti', '100 g guanciale', '2 eggs'],
      instructions: ['Boil.', 'Toss off heat.'],
    });
    expect(gen.calls[0].body.constraints).toMatchObject({ servings: 2 });
    expect([...gen.calls[0].body.constraints.hardAllergens].sort()).toEqual(['milk', 'shellfish']);
    expect(gen.calls[0].body.culinaryProfile).toBeDefined();
    expect(gen.calls[0].body.pantryIngredients).toEqual(['Mushrooms']);
    expect(gen.calls[0].body.elevationStyle).toBeUndefined();
    expect(res.data).toMatchObject({
      elevated: true,
      adapted_from: 'r1',
      elevation_style: 'chef_polish',
      elevation_summary: 'Elevated with seared crust and pantry aromatics.',
      elevation_changes: [
        {
          category: 'flavor_pairing',
          title: 'Umami finish',
          what_changed: 'Finish with sautéed mushrooms.',
          why_it_works: 'Deepens savory richness using pantry mushrooms.',
          pantry_match: true,
        },
        {
          category: 'technique',
          title: 'Temper yolks off heat',
          what_changed: 'Remove pan from burner before stirring in eggs.',
          why_it_works: 'Prevents scrambling and creates a glossy emulsion.',
          technique_id: 'temper_emulsion',
        },
      ],
      tips: ['Temper the yolks off the heat.'],
      trace_id: 'trace-elev',
    });
    expect(res.data.recipe.id).toMatch(/^elevated-/);
    expect(res.summary).toContain('Elevated "Carbonara"');

    // Passing elevation_style alone implies elevate: true and forwards elevationStyle.
    const styled = await callTool(client, 'recipe_adapt', {
      recipe: { name: 'Roast Lamb', ingredients: ['4 lamb chops', '1 bunch asparagus'], instructions: ['Roast at 425F.'] },
      elevation_style: 'modern_precision',
    });
    expect(styled.isError).toBe(false);
    expect(gen.calls[1].path).toBe('/elevate');
    expect(gen.calls[1].body.elevationStyle).toBe('modern_precision');
    expect(styled.data.elevation_style).toBe('modern_precision');

    const withPreserve = await callTool(client, 'recipe_adapt', { recipe_id: 'r1', elevate: true, preserve: ['the eggs'] });
    expect(withPreserve.isError).toBe(true);
    const styleWithPreserve = await callTool(client, 'recipe_adapt', { recipe_id: 'r1', elevation_style: 'faster_smarter', preserve: ['the eggs'] });
    expect(styleWithPreserve.isError).toBe(true);
    expect(gen.calls).toHaveLength(2);
  });

  it('says so when elevation fell back to an un-elevated recipe', async () => {
    const user = userService();
    const gen = generationService({
      'POST /elevate': ({ body }) => ({ success: true, recipe: { name: body.baseRecipe.name, ingredients: ['x'], instructions: ['y'], elevationFailed: true } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const res = await callTool(client, 'recipe_adapt', { recipe: { name: 'Toast', ingredients: ['bread'] }, elevate: true });
    expect(res.isError).toBe(false);
    expect(res.data.elevated).toBe(false);
    expect(res.summary).toContain('Could not elevate');
  });

  it('maps /elevate safety blocks to adapt-first guidance and keeps all base ingredients', async () => {
    const user = userService();
    let mode: 'allergen' | 'process' | 'ok' = 'allergen';
    const gen = generationService({
      'POST /elevate': ({ body }) => {
        if (mode === 'allergen') {
          return jsonResponse({ error: 'Allergen violation', code: 'allergen_safety_violation', summary: { blocked: ['milk'] } }, 422);
        }
        if (mode === 'process') {
          return jsonResponse({ error: 'Unsafe temp', code: 'process_safety_violation', summary: { cook_gate: 'block' } }, 422);
        }
        return { success: true, recipe: { name: `Elevated ${body.baseRecipe.name}`, ingredients: body.baseRecipe.ingredients, instructions: ['Simmer.'] } };
      },
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_GEN: gen.binding }));
    const recipe = { name: 'Big Stew', ingredients: Array.from({ length: 34 }, (_, i) => `item ${i + 1}`) };

    const blockedAllergen = await callTool(client, 'recipe_adapt', { recipe, elevate: true });
    expect(blockedAllergen.isError).toBe(true);
    expect(blockedAllergen.data.error.code).toBe('safety_blocked');
    expect(blockedAllergen.data.allergen_summary).toEqual({ blocked: ['milk'] });
    expect(blockedAllergen.summary).toContain('call recipe_adapt for that constraint first');

    mode = 'process';
    const blockedProcess = await callTool(client, 'recipe_adapt', { recipe, elevate: true });
    expect(blockedProcess.isError).toBe(true);
    expect(blockedProcess.data.error.code).toBe('safety_blocked');
    expect(blockedProcess.data.process_safety_summary).toEqual({ cook_gate: 'block' });

    mode = 'ok';
    const ok = await callTool(client, 'recipe_adapt', { recipe, elevate: true });
    expect(ok.isError).toBe(false);
    expect(gen.calls[2].body.baseRecipe.ingredients).toHaveLength(34);
  });

  it('elevates silently without pantryIngredients when pantry:read is missing or fails', async () => {
    const userCalls: string[] = [];
    const failingUser = fakeService({
      'GET /me/culinary-profile': () => ({ success: true, data: PROFILE }),
      'GET /me/pantry-items': () => {
        userCalls.push('pantry');
        return jsonResponse({ error: 'down' }, 500);
      },
    });
    const gen = generationService();
    const env = makeEnv({ USER_MGMT: failingUser.binding, RECIPE_GEN: gen.binding });

    const scopedClient = await connectWithScopes(env, MCP_SCOPES.filter((scope) => scope !== 'pantry:read'));
    const noPantryScope = await callTool(scopedClient, 'recipe_adapt', { recipe: { name: 'Pasta', ingredients: ['1 lb spaghetti'] }, elevate: true });
    expect(noPantryScope.isError).toBe(false);
    expect(userCalls).toHaveLength(0);
    expect(gen.calls[0].body.pantryIngredients).toBeUndefined();
    expect(noPantryScope.data.note).toBeUndefined();

    const fullClient = await connect(env);
    const failedPantryRead = await callTool(fullClient, 'recipe_adapt', { recipe: { name: 'Pasta', ingredients: ['1 lb spaghetti'] }, elevate: true });
    expect(failedPantryRead.isError).toBe(false);
    expect(userCalls).toHaveLength(1);
    expect(gen.calls[1].body.pantryIngredients).toBeUndefined();
  });
});
