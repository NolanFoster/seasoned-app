import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_RECIPE_MODEL, getRecipeModel } from '../../src/recipe-model.js';
import { handleAdapt } from '../../src/handlers/adapt-handler.js';
import { createPostRequest } from '../setup.js';

describe('recipe model selection', () => {
  it('defaults to Llama 4 Scout', () => {
    expect(DEFAULT_RECIPE_MODEL).toBe('@cf/meta/llama-4-scout-17b-16e-instruct');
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
