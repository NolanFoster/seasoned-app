import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_RECIPE_MODEL,
  RecipeModelOutputError,
  getRecipeModel,
  parseModelJson,
  runRecipeModelJson
} from '../../src/recipe-model.js';
import { handleAdapt } from '../../src/handlers/adapt-handler.js';
import { createPostRequest } from '../setup.js';

describe('recipe model selection', () => {
  it('defaults to Llama 3.3 70B FP8 Fast', () => {
    expect(DEFAULT_RECIPE_MODEL).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    expect(getRecipeModel(undefined)).toBe(DEFAULT_RECIPE_MODEL);
    expect(getRecipeModel({})).toBe(DEFAULT_RECIPE_MODEL);
  });

  it('uses a trimmed RECIPE_MODEL override for a Workers AI model', () => {
    expect(getRecipeModel({ RECIPE_MODEL: ' @cf/example/candidate ' })).toBe('@cf/example/candidate');
  });

  it('ignores blank or non-Workers-AI overrides', () => {
    expect(getRecipeModel({ RECIPE_MODEL: '' })).toBe(DEFAULT_RECIPE_MODEL);
    expect(getRecipeModel({ RECIPE_MODEL: '   ' })).toBe(DEFAULT_RECIPE_MODEL);
    expect(getRecipeModel({ RECIPE_MODEL: 'openrouter/some/model' })).toBe(DEFAULT_RECIPE_MODEL);
    expect(getRecipeModel({ RECIPE_MODEL: 42 })).toBe(DEFAULT_RECIPE_MODEL);
  });

  it('routes adapt calls and provenance through the override', async () => {
    const run = vi.fn().mockResolvedValue({
      response: {
        name: 'Adapted Pasta',
        description: 'A better-fit pasta.',
        ingredients: ['8 oz rice noodles', '2 tbsp butter'],
        instructions: ['Boil the rice noodles for 8 minutes.', 'Toss the rice noodles with butter.'],
        prepTime: '10 minutes',
        cookTime: '20 minutes',
        servings: '2 servings',
        substitutions: [{ from: 'pasta', to: 'rice noodles', reason: 'Avoid wheat.' }],
        adaptationNotes: ['Same flavor profile.']
      }
    });

    const response = await handleAdapt(
      createPostRequest('/adapt', {
        recipe: {
          id: 'recipe-123',
          name: 'Creamy Pasta',
          ingredients: ['8 oz pasta', '2 tbsp butter'],
          instructions: ['Boil the pasta.', 'Toss with butter.'],
          servings: '2 servings'
        },
        constraints: { dietary: ['gluten_free'] }
      }),
      { ENVIRONMENT: 'test', RECIPE_MODEL: '@cf/example/candidate', AI: { run } },
      {}
    );

    expect(response.status).toBe(200);
    expect(run.mock.calls[0][0]).toBe('@cf/example/candidate');
    const data = await response.json();
    expect(data.recipe.provenance.model).toBe('@cf/example/candidate');
  });
});

describe('parseModelJson', () => {
  it('passes objects through unchanged', () => {
    const value = { name: 'Dish' };
    expect(parseModelJson(value)).toBe(value);
  });

  it('parses JSON text, with or without a code fence', () => {
    expect(parseModelJson('{"name":"Dish"}')).toEqual({ name: 'Dish' });
    expect(parseModelJson('```json\n{"name":"Dish"}\n```')).toEqual({ name: 'Dish' });
  });

  it('extracts a JSON object wrapped in surrounding prose', () => {
    expect(parseModelJson('Here is the recipe:\n{"name":"Dish"}\nEnjoy!')).toEqual({ name: 'Dish' });
  });

  it('returns non-JSON text unchanged so callers can reject it', () => {
    expect(parseModelJson('not json')).toBe('not json');
  });
});

describe('staging model trial config', () => {
  it('pins Mistral Small 3.1 in staging only', async () => {
    const { readFileSync } = await import('node:fs');
    const toml = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8');
    const sections = toml.split(/^\[/m);
    const varsFor = (name) => sections.find((section) => section.startsWith(`${name}]`)) || '';
    expect(varsFor('env.staging.vars')).toMatch(/^RECIPE_MODEL = "@cf\/mistralai\/mistral-small-3\.1-24b-instruct"$/m);
    for (const name of ['vars', 'env.preview.vars', 'env.production.vars', 'env.development.vars']) {
      expect(varsFor(name)).not.toMatch(/RECIPE_MODEL/);
    }
  });
});

describe('runRecipeModelJson', () => {
  const truncated = '{"name":"Dumplings","ingredients":["2 cups flour","1 cup cabb';

  it('retries once when the first reply is cut off, and returns the parsed second reply', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ response: truncated })
      .mockResolvedValueOnce({ response: '{"name":"Dumplings"}' });

    const result = await runRecipeModelJson({ run }, '@cf/example/model', { messages: [] });

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ response: { name: 'Dumplings' }, attempts: 2 });
  });

  it('does not retry a good first reply', async () => {
    const run = vi.fn().mockResolvedValue({ response: { name: 'Shakshuka' } });
    const result = await runRecipeModelJson({ run }, 'm', {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.response).toEqual({ name: 'Shakshuka' });
  });

  it('raises with a sample of the reply after two unusable replies', async () => {
    const run = vi.fn().mockResolvedValue({ response: truncated });
    const error = await runRecipeModelJson({ run }, '@cf/example/model', {}).catch((caught) => caught);

    expect(run).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(RecipeModelOutputError);
    expect(error.message).toBe('AI returned invalid response type: string. Expected object.');
    expect(error).toMatchObject({ model: '@cf/example/model', attempts: 2, rawLength: truncated.length });
    expect(error.rawSample.head).toBe(truncated);
  });

  it('returns a null response for an empty reply so callers keep their own error', async () => {
    const run = vi.fn().mockResolvedValue({ response: '' });
    const result = await runRecipeModelJson({ run }, 'm', {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.response).toBeNull();
  });

  it('retries once when an object reply fails isUsable and returns the usable second reply', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ response: { name: 'Empty', ingredients: [], instructions: [] } })
      .mockResolvedValueOnce({ response: { name: 'Full', ingredients: ['1 cup rice'], instructions: ['Cook.'] } });

    const result = await runRecipeModelJson(
      { run },
      '@cf/example/model',
      { messages: [] },
      { isUsable: (obj) => Array.isArray(obj.ingredients) && obj.ingredients.length > 0 }
    );

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ response: { name: 'Full' }, attempts: 2 });
  });

  it('returns the final object rather than throwing when all attempts fail isUsable', async () => {
    const incomplete = { name: 'Still Empty', ingredients: [], instructions: [] };
    const run = vi.fn().mockResolvedValue({ response: incomplete });

    const result = await runRecipeModelJson(
      { run },
      '@cf/example/model',
      { messages: [] },
      { isUsable: (obj) => Array.isArray(obj.ingredients) && obj.ingredients.length > 0 }
    );

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ response: incomplete, attempts: 2 });
  });
});
