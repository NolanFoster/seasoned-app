import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock the opik module to prevent real network calls during tests
vi.mock('opik', () => ({
  Opik: vi.fn().mockImplementation(() => ({
    flush: vi.fn().mockResolvedValue(undefined),
    trace: vi.fn().mockReturnValue({
      id: 'mock-trace-id',
      span: vi.fn().mockReturnValue({ id: 'mock-span-id', end: vi.fn(), error: vi.fn() }),
      end: vi.fn(),
      error: vi.fn()
    }),
    span: vi.fn().mockReturnValue({ id: 'mock-span-id', end: vi.fn(), error: vi.fn() })
  }))
}));

import { handleGenerate } from '../../src/handlers/generate-handler.js';
import { DEFAULT_RECIPE_MODEL } from '../../src/recipe-model.js';
import { Opik } from 'opik';
import { mockEnv, mockEnvWithOpik, createPostRequest, assertCorsHeaders, assertJsonResponse } from '../setup.js';

describe('Generate Handler - Unit Tests', () => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  // Mock AI and RECIPE_VECTORS for tests
  const mockAI = {
    run: vi.fn()
  };

  const mockVectors = {
    query: vi.fn()
  };

  const mockKVStorage = {
    get: vi.fn()
  };

  const mockImageGenerationService = {
    fetch: vi.fn()
  };

  const enhancedMockEnv = {
    ...mockEnv,
    AI: mockAI,
    RECIPE_VECTORS: mockVectors,
    RECIPE_STORAGE: mockKVStorage,
    IMAGE_GENERATION_SERVICE: mockImageGenerationService
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Default mock responses
    mockAI.run.mockImplementation((model, params) => {
      if (model === '@cf/baai/bge-small-en-v1.5') {
        return Promise.resolve({
          data: [[0.1, 0.2, 0.3, 0.4, 0.5]] // Mock embedding
        });
      } else if (model === DEFAULT_RECIPE_MODEL) {
        // Extract request info from the user prompt to make dynamic responses
        const userMessage = params.messages?.find(m => m.role === 'user')?.content || '';

        // Determine cuisine and dietary from the prompt
        let cuisine = 'Asian-inspired';
        let dietary = [];

        if (userMessage.includes('asian')) {
          cuisine = 'asian';
        }
        if (userMessage.includes('vegetarian')) {
          dietary = ['vegetarian'];
        }
        if (userMessage.includes('gluten-free')) {
          dietary.push('gluten-free');
        }
        if (userMessage.includes('low-sodium')) {
          dietary.push('low-sodium');
        }

        // Return valid JSON matching our schema
        const mockRecipe = {
          name: 'Chicken Rice Bowl',
          description: 'A delicious and easy chicken rice bowl perfect for a quick meal',
          ingredients: [
            '2 cups cooked rice',
            '1 lb chicken breast, diced',
            '2 tbsp olive oil',
            '1 onion, chopped',
            'Salt and pepper to taste'
          ],
          instructions: [
            'Heat olive oil in a large pan over medium heat',
            'Cook chicken until golden brown, about 6-8 minutes',
            'Add onion and cook until soft, about 3-4 minutes',
            'Season with salt and pepper',
            'Serve over rice and enjoy'
          ],
          prepTime: '10 minutes',
          cookTime: '15 minutes',
          totalTime: '25 minutes',
          servings: '4 servings',
          difficulty: 'Easy',
          cuisine: cuisine,
          dietary: dietary,
          tips: [
            'Use leftover rice for best results',
            'Can substitute chicken with tofu for vegetarian option'
          ],
          nutrition: {
            calories: '350 per serving',
            protein: '25g',
            carbs: '40g',
            fat: '8g'
          },
          storage: 'Store leftovers in refrigerator for up to 3 days'
        };

        return Promise.resolve({
          response: mockRecipe
        });
      }
    });

    mockVectors.query.mockResolvedValue({
      matches: [
        {
          id: 'recipe-1',
          score: 0.9,
          metadata: {
            title: 'Similar Chicken Recipe',
            description: 'A delicious chicken dish'
          }
        }
      ]
    });

    // Mock KV storage responses
    mockKVStorage.get.mockResolvedValue(JSON.stringify({
      data: {
        name: 'Mock Chicken Recipe',
        description: 'A test recipe',
        ingredients: ['1 lb chicken breast', '2 cups rice', '1 tbsp oil'],
        instructions: ['Cook chicken', 'Prepare rice', 'Combine and serve'],
        prepTime: '10 minutes',
        cookTime: '20 minutes',
        recipeYield: '4'
      }
    }));

    // Mock image generation service responses
    mockImageGenerationService.fetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        success: true,
        imageUrl: 'https://images.seasonedapp.com/recipe-test-image.jpg',
        imageId: 'recipe-test-123',
        metadata: {
          recipeName: 'Test Recipe',
          style: 'realistic',
          aspectRatio: '1:1',
          generatedAt: new Date().toISOString()
        }
      })
    });
  });

  describe('Recipe Generation', () => {
    it('returns ingredient entities only when the feature flag is on', async () => {
      const onResponse = await handleGenerate(
        createPostRequest('/generate', { ingredients: ['rice'], dietary: ['vegan'] }),
        { INGREDIENT_ENTITY_V1: 'on' },
        corsHeaders
      );
      const onData = await onResponse.json();

      expect(onResponse.status).toBe(200);
      expect(onData.recipe.ingredientEntities).toHaveLength(3);
      expect(onData.recipe.ingredientEntities[0]).toMatchObject({
        modelId: 'ingredient-entity-v1',
        parseStatus: 'parsed'
      });
      expect(onData.recipe.dietaryComparison.requestedDietary).toEqual(['vegan']);
      expect(onData.recipe.derivedDietaryStyles).toEqual(['undetermined']);

      const offResponse = await handleGenerate(
        createPostRequest('/generate', { ingredients: ['rice'] }),
        {},
        corsHeaders
      );
      const offData = await offResponse.json();
      expect(offData.recipe).not.toHaveProperty('ingredientEntities');
    });

    it('uses the RECIPE_MODEL override and accepts a JSON-text reply', async () => {
      const candidate = '@cf/mistralai/mistral-small-3.1-24b-instruct';
      const scoutImpl = mockAI.run.getMockImplementation();
      mockAI.run.mockImplementation(async (model, params) => {
        if (model !== candidate) return scoutImpl(model, params);
        const scoutReply = await scoutImpl(DEFAULT_RECIPE_MODEL, params);
        return { response: JSON.stringify(scoutReply.response) };
      });

      const response = await handleGenerate(
        createPostRequest('/generate', { ingredients: ['chicken', 'rice'] }),
        { ...enhancedMockEnv, RECIPE_MODEL: candidate },
        corsHeaders
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(mockAI.run).toHaveBeenCalledWith(candidate, expect.any(Object));
      expect(mockAI.run).not.toHaveBeenCalledWith(DEFAULT_RECIPE_MODEL, expect.any(Object));
      expect(data.recipe.name).toBeDefined();
      expect(data.recipe.provenance.model).toBe(candidate);
    });

    it('retries a cut-off model reply and still returns the recipe', async () => {
      const scoutImpl = mockAI.run.getMockImplementation();
      let recipeCalls = 0;
      mockAI.run.mockImplementation(async (model, params) => {
        if (model !== DEFAULT_RECIPE_MODEL) return scoutImpl(model, params);
        recipeCalls += 1;
        if (recipeCalls === 1) return { response: '{"name":"Half a recipe","ingredients":["1 cup ri' };
        return scoutImpl(model, params);
      });

      const response = await handleGenerate(
        createPostRequest('/generate', { ingredients: ['chicken', 'rice'] }),
        enhancedMockEnv,
        corsHeaders
      );

      expect(response.status).toBe(200);
      expect(recipeCalls).toBe(2);
      const data = await response.json();
      expect(data.recipe.name).toBeDefined();
    });

    it('spells out hidden allergen sources and unverifiable ingredients in the prompt', async () => {
      await handleGenerate(
        createPostRequest('/generate', { recipeName: 'Creamy pasta', hardAllergens: ['dairy', 'tree_nuts'] }),
        enhancedMockEnv,
        corsHeaders
      );
      const call = mockAI.run.mock.calls.find(([model]) => model === DEFAULT_RECIPE_MODEL);
      const prompt = call[1].messages.find(({ role }) => role === 'user').content;
      expect(prompt).toContain('cashews');
      expect(prompt).toContain('milk/dairy');
      expect(prompt).not.toMatch(/tree_nuts/);
      expect(prompt).toMatch(/broth/);
    });

    it('should generate recipe successfully with valid ingredients', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        cuisine: 'italian'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      assertJsonResponse(response);
      assertCorsHeaders(response);

      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).toBeDefined();
      expect(data.recipe.ingredients).toBeInstanceOf(Array);
      expect(data.recipe.instructions).toBeInstanceOf(Array);
      expect(data.recipe.qualityBar).toMatchObject({
        status: 'passed',
        generationMethod: 'llama-ai'
      });
      expect(data.recipe.provenance).toMatchObject({
        source: 'ai_generated',
        generationMethod: 'llama-ai',
        similarRecipeIds: ['recipe-1']
      });
      expect(data.environment).toBe('test');

      // Verify AI calls were made
      expect(mockAI.run).toHaveBeenCalledWith('@cf/baai/bge-small-en-v1.5', expect.any(Object));
      expect(mockAI.run).toHaveBeenCalledWith(DEFAULT_RECIPE_MODEL, expect.any(Object));
      expect(mockVectors.query).toHaveBeenCalled();
    });

    it('prioritizes a bounded pantry snapshot when usePantry is enabled', async () => {
      const request = createPostRequest('/generate', {
        recipeName: 'Pantry dinner',
        usePantry: true,
        pantryIngredients: [
          { name: 'chickpeas', quantity: 2, unit: 'cans', expiresOn: '2026-08-22' },
          { name: ' CHICKPEAS ', quantity: -4, unit: null },
          { name: 'spinach', quantity: null, unit: null }
        ],
        prioritizeExpiring: true
      });
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const llamaCall = mockAI.run.mock.calls.find(([model]) => model === DEFAULT_RECIPE_MODEL);
      const prompt = llamaCall[1].messages.find(({ role }) => role === 'user').content;
      expect(prompt).toContain('prioritize using these ingredients already in the user\'s pantry');
      expect(prompt).toContain('chickpeas, spinach');
      expect(prompt).toContain('chickpeas (use by 2026-08-22)');
    });

    it('should apply culinary profile defaults without overriding explicit request fields', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        cuisine: 'italian',
        servings: 6,
        culinaryProfile: {
          diet_tags: ['vegan'],
          cuisine_likes: ['thai'],
          default_servings: 2,
          max_cook_time_min: 25,
          equipment: ['oven'],
          hard_allergens: ['peanuts']
        }
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      expect(mockAI.run).toHaveBeenCalledWith(
        DEFAULT_RECIPE_MODEL,
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'user',
              content: expect.stringContaining('must be vegan')
            })
          ])
        })
      );

      const llamaCall = mockAI.run.mock.calls.find(([model]) => model === DEFAULT_RECIPE_MODEL);
      const prompt = llamaCall[1].messages.find(({ role }) => role === 'user').content;
      expect(prompt).toContain('serves 6 people');
      expect(prompt).toContain('italian cuisine');
      expect(prompt).toContain('total cooking time under 25 minutes');
      expect(prompt).toContain('using only available equipment: oven');
      expect(prompt).toContain('must not contain these hard allergens, including hidden sources: peanuts (peanuts, peanut butter, peanut oil, satay)');

      const data = await response.json();
      expect(data.appliedConstraints).toMatchObject({
        dietary: ['vegan'],
        equipment: ['oven'],
        hardAllergens: ['peanuts'],
        servings: 6,
        maxCookTime: 25
      });
      expect(data.recipe.appliedConstraints).toEqual(data.appliedConstraints);
    });

    it('should include every generation constraint in the prompt and response echo', async () => {
      const requestBody = {
        recipeName: 'Tofu stir fry',
        ingredients: ['tofu'],
        cuisine: 'thai',
        dietary: ['vegan'],
        servings: 2,
        maxCookTime: 20,
        cookingMethod: 'stovetop',
        culinaryProfile: {
          hard_allergens: ['peanuts'],
          soft_avoids: ['cilantro'],
          cuisine_dislikes: ['french'],
          skill_level: 'beginner',
          spice_level: 4,
          exclude_ingredients: ['mushrooms'],
          equipment: ['stovetop']
        }
      };

      const response = await handleGenerate(createPostRequest('/generate', requestBody), enhancedMockEnv, corsHeaders);
      const data = await response.json();
      const llamaCall = mockAI.run.mock.calls.find(([model]) => model === DEFAULT_RECIPE_MODEL);
      const prompt = llamaCall[1].messages.find(({ role }) => role === 'user').content;

      expect(prompt).toContain('using stovetop cooking method');
      expect(prompt).toContain('using only available equipment: stovetop');
      expect(prompt).toContain('must not contain these hard allergens, including hidden sources: peanuts (peanuts, peanut butter, peanut oil, satay)');
      expect(prompt).toContain('avoid these ingredients or flavors when possible: cilantro');
      expect(prompt).toContain('do not use: mushrooms');
      expect(prompt).toContain('must use these ingredients: tofu');
      expect(prompt).toContain('write for a beginner home cook');
      expect(prompt).toContain('target spice level 4 out of 5');
      expect(prompt).toContain('avoid these cuisines: french');
      expect(data.appliedConstraints).toMatchObject({
        softAvoids: ['cilantro'],
        excludeIngredients: ['mushrooms'],
        skillLevel: 'beginner',
        spiceLevel: 4,
        cuisineDislikes: ['french']
      });
    });

    it('should accept the profile alias for backwards-compatible clients', async () => {
      const request = createPostRequest('/generate', {
        ingredients: ['pasta'],
        profile: { diet_tags: ['vegetarian'], default_servings: 3 }
      });
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.recipe.servings).toBe(3);
      expect(data.recipe.dietary).toEqual(['vegetarian']);
    });

    it('should handle complex request with all optional fields', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice', 'vegetables'],
        cuisine: 'asian',
        dietary: ['gluten-free', 'low-sodium'],
        servings: 4,
        maxCookTime: 30,
        mealType: 'dinner',
        cookingMethod: 'stir-fry'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.cuisine).toBe('asian');
      expect(data.recipe.dietary).toEqual(['gluten-free', 'low-sodium']);
    });

    it('should handle minimal request with only ingredients', async () => {
      const requestBody = {
        ingredients: ['pasta']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.sourceIngredients).toEqual(['pasta']);
    });

    it('should reject requests without recipeName or ingredients', async () => {
      const requestBody = {
        cuisine: 'italian'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe('Either recipeName or ingredients field is required. ingredients must be a non-empty array if provided.');
    });

    it('should reject requests with empty ingredients array', async () => {
      const requestBody = {
        ingredients: []
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe('Either recipeName or ingredients field is required. ingredients must be a non-empty array if provided.');
    });

    it('should handle AI embedding failure gracefully', async () => {
      mockAI.run.mockImplementation((model) => {
        if (model === 'bge-small-en-v1.5') {
          return Promise.resolve(null); // Simulate embedding failure
        }
        return Promise.resolve({ response: 'Default recipe' });
      });

      const requestBody = {
        ingredients: ['chicken', 'rice']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(500);
      const data = await response.json();
      expect(data.error).toBe('Failed to process recipe generation request');
    });

    it('should handle LLaMA failure gracefully', async () => {
      mockAI.run.mockImplementation((model) => {
        if (model === 'bge-small-en-v1.5') {
          return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
        }
        return Promise.reject(new Error('LLaMA failed'));
      });

      const requestBody = {
        ingredients: ['chicken', 'rice']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(500);
      const data = await response.json();
      expect(data.error).toBe('Failed to process recipe generation request');
    });

    it('should work without similar recipes', async () => {
      mockVectors.query.mockResolvedValue({ matches: [] });

      const requestBody = {
        ingredients: ['exotic-ingredient']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.similarRecipesFound).toBe(0);
    });

    it('should generate recipe using recipeName', async () => {
      const requestBody = {
        recipeName: 'Chicken Teriyaki Bowl'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).toBeDefined();
    });

    it('should work with mixed recipeName and additional constraints', async () => {
      const requestBody = {
        recipeName: 'Healthy Pasta Salad',
        dietary: ['vegetarian'],
        servings: 6
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.dietary).toEqual(['vegetarian']);
    });
  });

  describe('Recipe Parsing', () => {
    it('should handle recipe generation with various input formats', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        cuisine: 'italian',
        dietary: ['gluten-free'],
        mealType: 'dinner',
        servings: 4
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.ingredients).toBeDefined();
      expect(data.recipe.instructions).toBeDefined();
    });

    it('should handle recipe generation with recipe name only', async () => {
      const requestBody = {
        recipeName: 'Chicken Teriyaki Bowl'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe generation with mixed recipe name and constraints', async () => {
      const requestBody = {
        recipeName: 'Healthy Pasta Salad',
        ingredients: ['pasta', 'vegetables'],
        dietary: ['vegetarian']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });
  });

  describe('Recipe Parsing Edge Cases', () => {
    it('should handle recipe with measurement patterns when no ingredients found', async () => {
      const requestBody = {
        ingredients: ['exotic-ingredient'],
        cuisine: 'fusion'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with remaining lines as instructions when no instruction section found', async () => {
      const requestBody = {
        ingredients: ['pasta', 'sauce'],
        cuisine: 'italian'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with time information in various formats', async () => {
      const requestBody = {
        ingredients: ['chicken', 'vegetables'],
        cuisine: 'asian',
        mealType: 'dinner'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });
  });

  describe('Recipe Parsing Fallback Logic', () => {
    it('should use fallback logic when no clear recipe structure is found', async () => {
      const requestBody = {
        ingredients: ['mystery-ingredient'],
        cuisine: 'experimental'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with only measurement patterns and no clear sections', async () => {
      const requestBody = {
        ingredients: ['unknown-item'],
        cuisine: 'fusion'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });
  });

  describe('Fallback Logic Coverage', () => {
    it('should handle recipe with no clear sections and trigger fallback logic', async () => {
      const requestBody = {
        ingredients: ['mystery-item'],
        cuisine: 'experimental'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with measurement patterns in fallback logic', async () => {
      const requestBody = {
        ingredients: ['unknown-ingredient'],
        cuisine: 'fusion'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with remaining lines as instructions in fallback logic', async () => {
      const requestBody = {
        ingredients: ['pasta', 'sauce'],
        cuisine: 'italian'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with time extraction in various formats', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        cuisine: 'asian'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with servings extraction', async () => {
      const requestBody = {
        ingredients: ['beef', 'potatoes'],
        cuisine: 'american'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with recipe name extraction from first line', async () => {
      const requestBody = {
        ingredients: ['special-ingredient'],
        cuisine: 'mystery'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });

    it('should handle recipe with description from unknown section', async () => {
      const requestBody = {
        ingredients: ['unique-ingredient'],
        cuisine: 'experimental'
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
    });
  });

  describe('Content-Type validation', () => {
    it('should reject requests without Content-Type header', async () => {
      const request = new Request('https://test.com/generate', {
        method: 'POST',
        body: JSON.stringify({ ingredients: ['chicken'] })
      });

      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(400);
      assertJsonResponse(response);
      assertCorsHeaders(response);
      const data = await response.json();
      expect(data.error).toBe('Content-Type must be application/json');
    });

    it('should reject requests with non-JSON Content-Type', async () => {
      const request = new Request('https://test.com/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain'
        },
        body: 'some text'
      });

      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe('Content-Type must be application/json');
    });

    it('should accept Content-Type with charset', async () => {
      const requestBody = { ingredients: ['chicken'] };
      const request = new Request('https://test.com/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify(requestBody)
      });

      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.sourceIngredients).toEqual(requestBody.ingredients);
    });
  });

  describe('Error handling', () => {
    it('should handle malformed JSON gracefully', async () => {
      const request = new Request('https://test.com/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: 'invalid json {'
      });

      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(500);
      assertJsonResponse(response);
      assertCorsHeaders(response);
      const data = await response.json();
      expect(data.error).toBe('Failed to process recipe generation request');
      expect(data.details).toBeDefined();
    });

    it('should handle empty JSON object', async () => {
      const request = createPostRequest('/generate', {});
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe('Either recipeName or ingredients field is required. ingredients must be a non-empty array if provided.');
    });

    it('should handle errors gracefully and return proper error response', async () => {
      const request = new Request('https://test.com/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: 'invalid json'
      });

      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(500);
      const data = await response.json();
      expect(data.error).toBe('Failed to process recipe generation request');
      expect(data.details).toBeDefined();
    });
  });

  describe('Environment handling', () => {
    it('should use development environment when ENVIRONMENT is not set', async () => {
      const requestBody = { ingredients: ['chicken'] };
      const request = createPostRequest('/generate', requestBody);

      const envWithoutEnvironment = {
        AI: mockAI,
        RECIPE_VECTORS: mockVectors,
        RECIPE_STORAGE: mockKVStorage
      };

      const response = await handleGenerate(request, envWithoutEnvironment, corsHeaders);

      const data = await response.json();
      expect(data.environment).toBe('development');
    });

    it('should use provided environment variable', async () => {
      const requestBody = { ingredients: ['chicken'] };
      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      const data = await response.json();
      expect(data.environment).toBe('test');
    });
  });

  describe('Opik Tracing Integration', () => {
    it('should attempt to enable Opik tracing when API key is provided', async () => {
      const consoleSpy = vi.spyOn(console, 'log');

      const envWithOpik = {
        ...enhancedMockEnv,
        ...mockEnvWithOpik
      };

      const requestBody = {
        ingredients: ['chicken', 'rice']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, envWithOpik, corsHeaders);

      expect(response.status).toBe(200);

      // Check that Opik tracing was attempted (even if it fails due to missing SDK in test env)
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Opik')
      );

      consoleSpy.mockRestore();
    });

    it('should return the generation trace id so a save can be scored as feedback', async () => {
      const envWithOpik = {
        ...enhancedMockEnv,
        ...mockEnvWithOpik
      };

      const request = createPostRequest('/generate', { ingredients: ['chicken', 'rice'] });
      const response = await handleGenerate(request, envWithOpik, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.traceId).toBe('mock-trace-id');
      expect(data.recipe.traceId).toBe('mock-trace-id');
    });

    it('should omit the trace id when tracing is disabled', async () => {
      const request = createPostRequest('/generate', { ingredients: ['chicken', 'rice'] });
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.traceId).toBeUndefined();
      expect(data.recipe.traceId).toBeUndefined();
    });

    it('should gracefully handle Opik tracing disabled when no API key', async () => {
      const consoleSpy = vi.spyOn(console, 'log');

      const requestBody = {
        ingredients: ['chicken', 'rice']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);

      // Should not attempt to create Opik traces when no API key
      expect(consoleSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Creating Opik trace')
      );

      consoleSpy.mockRestore();
    });
  });

  describe('Recipe Elevation Integration', () => {
    it('should elevate recipe when elevate option is true in mock mode', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeDefined();
      expect(data.recipe.elevationMethod).toBe('mock-ai');
      expect(data.recipe.mockMode).toBe(true);
    });

    it('should not elevate recipe when elevate option is false', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
      expect(data.recipe.elevationMethod).toBeUndefined();
    });

    it('should not elevate recipe when elevate option is not provided', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
      expect(data.recipe.elevationMethod).toBeUndefined();
    });

    it('should work with recipeName and elevation', async () => {
      const requestBody = {
        recipeName: 'Chicken Teriyaki Bowl',
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeDefined();
    });

    it('should work with complex request and elevation', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice', 'vegetables'],
        cuisine: 'asian',
        dietary: ['gluten-free', 'low-sodium'],
        servings: 4,
        maxCookTime: 30,
        mealType: 'dinner',
        cookingMethod: 'stir-fry',
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).toContain('Elevated');
      expect(data.recipe.cuisine).toBe('asian');
      expect(data.recipe.dietary).toEqual(['gluten-free', 'low-sodium']);
      expect(data.recipe.elevatedAt).toBeDefined();
    });

    it('should handle elevation with mixed recipeName and additional constraints', async () => {
      const requestBody = {
        recipeName: 'Healthy Pasta Salad',
        dietary: ['vegetarian'],
        servings: 6,
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.name).toContain('Elevated');
      expect(data.recipe.dietary).toEqual(['vegetarian']);
      expect(data.recipe.elevatedAt).toBeDefined();
    });

    it('should handle elevation failure gracefully in mock mode', async () => {
      // Create an environment that will cause elevateRecipe to fail
      const failingEnv = {
        AI: {
          run: vi.fn().mockRejectedValue(new Error('AI service unavailable'))
        }
      };

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, failingEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.elevationError).toBe('Recipe elevation failed, returning original recipe');
      expect(data.recipe.elevationFailed).toBe(true);
      expect(data.recipe.name).not.toContain('Elevated');
    });

    it('should handle elevation failure gracefully in AI mode', async () => {
      // Create an environment that allows recipe generation but fails elevation
      const failingEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model, _params) => {
            // Allow recipe generation to succeed
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({
                data: [[0.1, 0.2, 0.3, 0.4, 0.5]] // Mock embedding
              });
            } else if (model === DEFAULT_RECIPE_MODEL) {
              // Check if this is an elevation call by looking for the culinary expert prompt
              const systemMessage = _params.messages?.find(m => m.role === 'system')?.content || '';
              if (systemMessage.includes('expert culinary teacher')) {
                // This is an elevation call - make it fail
                return Promise.reject(new Error('Elevation AI service unavailable'));
              } else {
                // This is a regular recipe generation call - make it succeed
                return Promise.resolve({
                  response: {
                    name: 'Chicken Rice Bowl',
                    description: 'A delicious and easy chicken rice bowl',
                    ingredients: ['2 cups cooked rice', '1 lb chicken breast, diced'],
                    instructions: ['Heat oil', 'Cook chicken', 'Serve over rice'],
                    prepTime: '10 minutes',
                    cookTime: '15 minutes',
                    totalTime: '25 minutes',
                    servings: '4 servings',
                    difficulty: 'Easy',
                    cuisine: 'Asian',
                    dietary: []
                  }
                });
              }
            }
            return Promise.resolve({ response: 'Default response' });
          })
        }
      };

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, failingEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.elevationError).toBe('Recipe elevation failed, returning original recipe');
      expect(data.recipe.elevationFailed).toBe(true);
      expect(data.recipe.name).not.toContain('Elevated');
    });

    it('should handle elevation with truthy but non-boolean values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: 'true' // String instead of boolean
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because 'true' !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle elevation with numeric values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: 1 // Number instead of boolean
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because 1 !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle elevation with null values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: null
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because null !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });
  });

  describe('ISO Time Normalization', () => {
    it('should normalize ISO time formats in recipe generation', async () => {
      // Create a mock environment that returns a recipe with ISO time formats
      const isoTimeEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model, _params) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({
                data: [[0.1, 0.2, 0.3, 0.4, 0.5]]
              });
            } else if (model === DEFAULT_RECIPE_MODEL) {
              return Promise.resolve({
                response: {
                  name: 'Test Recipe',
                  description: 'A test recipe with ISO time formats',
                  ingredients: ['1 cup test ingredient'],
                  instructions: ['Test instruction'],
                  prepTime: 'PT15M', // ISO format
                  cookTime: 'PT1H30M', // ISO format with hours and minutes
                  totalTime: 'PT2H', // ISO format with hours only
                  servings: '4 servings',
                  difficulty: 'Easy',
                  cuisine: 'Test',
                  dietary: []
                }
              });
            }
            return Promise.resolve({ response: 'Default response' });
          })
        }
      };

      const requestBody = {
        ingredients: ['test'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, isoTimeEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.prepTime).toBe('15 minutes');
      expect(data.recipe.cookTime).toBe('1 hour 30 minutes');
      expect(data.recipe.totalTime).toBe('2 hours');
    });

    it('should handle various ISO time format edge cases', async () => {
      // Create a mock environment that returns a recipe with various ISO time formats
      const isoTimeEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model, _params) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({
                data: [[0.1, 0.2, 0.3, 0.4, 0.5]]
              });
            } else if (model === DEFAULT_RECIPE_MODEL) {
              return Promise.resolve({
                response: {
                  name: 'Test Recipe 2',
                  description: 'A test recipe with various ISO time formats',
                  ingredients: ['1 cup test ingredient'],
                  instructions: ['Test instruction'],
                  prepTime: 'PT0M', // Zero minutes
                  cookTime: 'PT1H', // One hour
                  totalTime: 'PT30M', // 30 minutes
                  servings: '4 servings',
                  difficulty: 'Easy',
                  cuisine: 'Test',
                  dietary: []
                }
              });
            }
            return Promise.resolve({ response: 'Default response' });
          })
        }
      };

      const requestBody = {
        ingredients: ['test'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, isoTimeEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.prepTime).toBe('PT0M'); // Should remain unchanged for zero minutes
      expect(data.recipe.cookTime).toBe('1 hour');
      expect(data.recipe.totalTime).toBe('30 minutes');
    });

    it('should handle invalid ISO time formats', async () => {
      // Create a mock environment that returns a recipe with invalid ISO time formats
      const isoTimeEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model, _params) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({
                data: [[0.1, 0.2, 0.3, 0.4, 0.5]]
              });
            } else if (model === DEFAULT_RECIPE_MODEL) {
              return Promise.resolve({
                response: {
                  name: 'Test Recipe 3',
                  description: 'A test recipe with invalid ISO time formats',
                  ingredients: ['1 cup test ingredient'],
                  instructions: ['Test instruction'],
                  prepTime: 'INVALID', // Invalid format
                  cookTime: 'PT', // Incomplete format
                  totalTime: 'PT1H30M', // Valid format
                  servings: '4 servings',
                  difficulty: 'Easy',
                  cuisine: 'Test',
                  dietary: []
                }
              });
            }
            return Promise.resolve({ response: 'Default response' });
          })
        }
      };

      const requestBody = {
        ingredients: ['test'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, isoTimeEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.prepTime).toBe('INVALID'); // Should remain unchanged
      expect(data.recipe.cookTime).toBe('PT'); // Should remain unchanged
      expect(data.recipe.totalTime).toBe('1 hour 30 minutes'); // Should be normalized
    });

    it('should handle ISO time with only minutes and zero hours', async () => {
      // Create a mock environment that returns a recipe with ISO time formats
      const isoTimeEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model, _params) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({
                data: [[0.1, 0.2, 0.3, 0.4, 0.5]]
              });
            } else if (model === DEFAULT_RECIPE_MODEL) {
              return Promise.resolve({
                response: {
                  name: 'Test Recipe 4',
                  description: 'A test recipe with ISO time formats',
                  ingredients: ['1 cup test ingredient'],
                  instructions: ['Test instruction'],
                  prepTime: 'PT45M', // 45 minutes only
                  cookTime: 'PT0H30M', // 0 hours, 30 minutes
                  totalTime: 'PT1H15M', // 1 hour 15 minutes
                  servings: '4 servings',
                  difficulty: 'Easy',
                  cuisine: 'Test',
                  dietary: []
                }
              });
            }
            return Promise.resolve({ response: 'Default response' });
          })
        }
      };

      const requestBody = {
        ingredients: ['test'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, isoTimeEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.prepTime).toBe('45 minutes');
      expect(data.recipe.cookTime).toBe('30 minutes');
      expect(data.recipe.totalTime).toBe('1 hour 15 minutes');
    });

    it('should handle elevation with undefined values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: undefined
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because undefined !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle elevation with empty string values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: ''
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because '' !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle elevation with false values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because false !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle elevation with object values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: {}
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because {} !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle elevation with array values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        elevate: []
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not elevate because [] !== true
      expect(data.recipe.name).not.toContain('Elevated');
      expect(data.recipe.elevatedAt).toBeUndefined();
    });

    it('should handle complex recipe parsing edge cases', async () => {
      // Create a mock environment that returns a complex recipe with various edge cases
      const complexEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model, _params) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({
                data: [[0.1, 0.2, 0.3, 0.4, 0.5]]
              });
            } else if (model === DEFAULT_RECIPE_MODEL) {
              return Promise.resolve({
                response: {
                  name: 'Complex Test Recipe',
                  description: 'A complex recipe with various edge cases',
                  ingredients: [
                    '1 cup flour',
                    '2 eggs',
                    '1/2 cup milk'
                  ],
                  instructions: [
                    'Mix dry ingredients',
                    'Add wet ingredients',
                    'Bake at 350°F for 30 minutes'
                  ],
                  prepTime: 'PT15M', // ISO format
                  cookTime: 'PT30M', // ISO format
                  totalTime: 'PT45M', // ISO format
                  servings: 6, // Numeric instead of string
                  difficulty: 'Medium',
                  cuisine: 'American',
                  dietary: ['vegetarian'],
                  tips: [
                    'Preheat oven before mixing',
                    'Check doneness with toothpick'
                  ],
                  nutrition: {
                    calories: '250 per serving',
                    protein: '8g',
                    carbs: '35g',
                    fat: '6g'
                  }
                }
              });
            }
            return Promise.resolve({ response: 'Default response' });
          })
        }
      };

      const requestBody = {
        ingredients: ['flour', 'eggs', 'milk'],
        elevate: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, complexEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.prepTime).toBe('15 minutes');
      expect(data.recipe.cookTime).toBe('30 minutes');
      expect(data.recipe.totalTime).toBe('45 minutes');
      expect(data.recipe.servings).toBe('6 servings'); // Should be converted to string
    });
  });

  describe('Image Generation Integration', () => {
    it('should generate image when generateImage option is true in mock mode', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBe('https://images.seasonedapp.com/recipe-test-image.jpg');
    });

    it('should generate image when generateImage option is true in AI mode', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBe('https://images.seasonedapp.com/recipe-test-image.jpg');

      // Verify image generation service was called
      expect(mockImageGenerationService.fetch).toHaveBeenCalledWith(
        'https://ai-image-generation-worker/generate',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: expect.stringContaining('"recipe"')
        })
      );
    });

    it('should not generate image when generateImage option is false', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: false
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();

      // Verify image generation service was not called
      expect(mockImageGenerationService.fetch).not.toHaveBeenCalled();
    });

    it('should not generate image when generateImage option is not provided', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice']
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();

      // Verify image generation service was not called
      expect(mockImageGenerationService.fetch).not.toHaveBeenCalled();
    });

    it('should handle image generation failure gracefully in mock mode', async () => {
      // Mock image generation service to fail
      mockImageGenerationService.fetch.mockRejectedValue(new Error('Image service unavailable'));

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, mockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();
      expect(data.recipe.imageGenerationError).toBe('Image generation failed, recipe generated without image');
    });

    it('should handle image generation failure gracefully in AI mode', async () => {
      // Mock image generation service to fail
      mockImageGenerationService.fetch.mockRejectedValue(new Error('Image service unavailable'));

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();
      expect(data.recipe.imageGenerationError).toBe('Image generation failed, recipe generated without image');
    });

    it('should handle image generation service returning unsuccessful response', async () => {
      // Mock image generation service to return unsuccessful response
      mockImageGenerationService.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          success: false,
          error: 'Image generation failed'
        })
      });

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();
      expect(data.recipe.imageGenerationError).toBe('Image generation failed, recipe generated without image');
    });

    it('should handle image generation service returning HTTP error', async () => {
      // Mock image generation service to return HTTP error
      mockImageGenerationService.fetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error'
      });

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();
      expect(data.recipe.imageGenerationError).toBe('Image generation failed, recipe generated without image');
    });

    it('should work with image generation and elevation together', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true,
        elevate: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // In AI mode, elevation works but may not change the name significantly
      expect(data.recipe.name).toBeDefined();
      expect(data.recipe.image_url).toBe('https://images.seasonedapp.com/recipe-test-image.jpg');
      expect(data.recipe.elevatedAt).toBeDefined();
    });

    it('should work with image generation and recipeName', async () => {
      const requestBody = {
        recipeName: 'Chicken Teriyaki Bowl',
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBe('https://images.seasonedapp.com/recipe-test-image.jpg');
    });

    it('should work with image generation and complex request', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice', 'vegetables'],
        cuisine: 'asian',
        dietary: ['gluten-free', 'low-sodium'],
        servings: 4,
        maxCookTime: 30,
        mealType: 'dinner',
        cookingMethod: 'stir-fry',
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.cuisine).toBe('asian');
      expect(data.recipe.dietary).toEqual(['gluten-free', 'low-sodium']);
      expect(data.recipe.image_url).toBe('https://images.seasonedapp.com/recipe-test-image.jpg');
    });

    it('should handle image generation with truthy but non-boolean values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: 'true' // String instead of boolean
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not generate image because 'true' !== true
      expect(data.recipe.image_url).toBeUndefined();
      expect(mockImageGenerationService.fetch).not.toHaveBeenCalled();
    });

    it('should handle image generation with numeric values', async () => {
      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: 1 // Number instead of boolean
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, enhancedMockEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      // Should not generate image because 1 !== true
      expect(data.recipe.image_url).toBeUndefined();
      expect(mockImageGenerationService.fetch).not.toHaveBeenCalled();
    });

    it('should handle image generation when service is not available', async () => {
      const envWithoutImageService = {
        ...enhancedMockEnv,
        IMAGE_GENERATION_SERVICE: undefined
      };

      const requestBody = {
        ingredients: ['chicken', 'rice'],
        generateImage: true
      };

      const request = createPostRequest('/generate', requestBody);
      const response = await handleGenerate(request, envWithoutImageService, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe).toBeDefined();
      expect(data.recipe.image_url).toBeUndefined();
      expect(data.recipe.imageGenerationError).toBe('Image generation failed, recipe generated without image');
    });
  });

  describe('AI Response Field Normalization', () => {
    it('should normalize uppercase field names from AI (Ingredients, Instructions, Name, Description)', async () => {
      const uppercaseFieldEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                Name: 'Uppercase Recipe',
                Description: 'A recipe with uppercase fields',
                Ingredients: ['1 cup flour', '2 eggs'],
                Instructions: ['Mix well', 'Bake for 30 min'],
                prepTime: '10 minutes',
                cookTime: '30 minutes',
                totalTime: '40 minutes',
                servings: '4 servings',
                difficulty: 'Easy'
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['flour', 'eggs'] });
      const response = await handleGenerate(request, uppercaseFieldEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.name).toBe('Uppercase Recipe');
      expect(data.recipe.description).toBe('A recipe with uppercase fields');
      expect(data.recipe.ingredients).toEqual(['1 cup flour', '2 eggs']);
      expect(data.recipe.instructions).toEqual(['Mix well', 'Bake for 30 min']);
    });

    it('should apply fallback values when recipe is missing optional fields', async () => {
      const minimalFieldEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                ingredients: ['1 cup flour'],
                instructions: ['Mix and bake'],
                prepTime: '10 minutes',
                cookTime: '30 minutes',
                totalTime: '40 minutes',
                difficulty: 'Easy'
                // Missing: name, servings, cuisine, dietary
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', {
        ingredients: ['flour'],
        cuisine: 'Italian',
        dietary: ['vegan']
      });
      const response = await handleGenerate(request, minimalFieldEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.name).toBeDefined(); // fallback applied
      expect(data.recipe.servings).toBeDefined(); // fallback applied
      expect(data.recipe.cuisine).toBe('Italian'); // from request
      expect(data.recipe.dietary).toEqual(['vegan']); // from request
    });

    it('should handle dietaryConsiderations as array', async () => {
      const dietaryArrayEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                name: 'Diet Recipe',
                description: 'A dietary recipe',
                ingredients: ['1 cup oats'],
                instructions: ['Cook oats'],
                prepTime: '5 minutes',
                cookTime: '10 minutes',
                totalTime: '15 minutes',
                servings: '2 servings',
                difficulty: 'Easy',
                dietaryConsiderations: ['vegan', 'gluten-free']
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['oats'] });
      const response = await handleGenerate(request, dietaryArrayEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(Array.isArray(data.recipe.dietary)).toBe(true);
    });

    it('should handle dietaryConsiderations as string', async () => {
      const dietaryStringEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                name: 'Vegan Recipe',
                description: 'A vegan recipe',
                ingredients: ['1 cup lentils'],
                instructions: ['Cook lentils'],
                prepTime: '5 minutes',
                cookTime: '20 minutes',
                totalTime: '25 minutes',
                servings: '4 servings',
                difficulty: 'Easy',
                dietaryConsiderations: 'vegan'
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['lentils'] });
      const response = await handleGenerate(request, dietaryStringEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(Array.isArray(data.recipe.dietary)).toBe(true);
    });

    it('should handle object-type ingredients (convert to array)', async () => {
      const objectIngredientsEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                name: 'Object Ingredients Recipe',
                description: 'A recipe with object-type ingredients',
                ingredients: { flour: '1 cup', eggs: '2', butter: '100g' },
                instructions: ['Mix all', 'Bake at 350F'],
                prepTime: '10 minutes',
                cookTime: '30 minutes',
                totalTime: '40 minutes',
                servings: '4 servings',
                difficulty: 'Easy'
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['flour'] });
      const response = await handleGenerate(request, objectIngredientsEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(Array.isArray(data.recipe.ingredients)).toBe(true);
    });

    it('should block null/undefined ingredients as a catastrophic quality failure', async () => {
      const nullIngredientsEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                name: 'No Ingredients Recipe',
                description: 'A recipe with null ingredients',
                ingredients: null,
                instructions: null,
                prepTime: '10 minutes',
                cookTime: '30 minutes',
                totalTime: '40 minutes',
                servings: '4 servings',
                difficulty: 'Easy'
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['test'] });
      const response = await handleGenerate(request, nullIngredientsEnv, corsHeaders);

      expect(response.status).toBe(422);
      const data = await response.json();
      expect(data).toMatchObject({
        error: 'Recipe failed quality validation',
        code: 'RECIPE_QUALITY_BLOCK',
        qualityBar: { blockingIssues: ['missing_ingredients', 'missing_instructions'] }
      });
      expect(data.recipe).toBeUndefined();
    });

    it('should handle nested recipe structure from AI (flatten recipe.recipe)', async () => {
      const nestedRecipeEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                recipe: {
                  name: 'Nested Recipe',
                  description: 'A recipe in nested structure',
                  ingredients: ['1 cup rice'],
                  instructions: ['Cook rice'],
                  prepTime: '5 minutes',
                  cookTime: '20 minutes',
                  totalTime: '25 minutes',
                  servings: '2 servings',
                  difficulty: 'Easy',
                  cuisine: 'Asian',
                  dietary: []
                }
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['rice'] });
      const response = await handleGenerate(request, nestedRecipeEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.name).toBe('Nested Recipe');
    });
  });

  describe('Similarity Search Edge Cases', () => {
    it('should handle vectorize returning no matches property', async () => {
      const envWithNoMatches = {
        ...enhancedMockEnv,
        RECIPE_VECTORS: {
          query: vi.fn().mockResolvedValue({}) // no matches property
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['chicken'] });
      const response = await handleGenerate(request, envWithNoMatches, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.similarRecipesFound).toBe(0);
    });

    it('should handle KV returning null recipe (success: false)', async () => {
      const envWithNullKV = {
        ...enhancedMockEnv,
        RECIPE_STORAGE: {
          get: vi.fn().mockResolvedValue(null) // recipe not found
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['chicken'] });
      const response = await handleGenerate(request, envWithNullKV, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      // Recipe generates OK even though similar recipes KV lookup failed
      expect(data.recipe.similarRecipesFound).toBe(0);
    });
  });

  describe('Opik Tracing Error Handling', () => {
    it('should create error trace when Opik is active and AI generation fails', async () => {
      const envWithOpikAndFailingLLM = {
        ...enhancedMockEnv,
        ...mockEnvWithOpik,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.reject(new Error('LLaMA service unavailable'));
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['chicken'] });
      const response = await handleGenerate(request, envWithOpikAndFailingLLM, corsHeaders);

      // Should return 500 because LLaMA failed
      expect(response.status).toBe(500);
      const data = await response.json();
      expect(data.error).toBe('Failed to process recipe generation request');
    });
  });

  describe('ISO Time Additional Edge Cases', () => {
    it('should normalize PT2H1M to "2 hours 1 minute" (plural hours, singular minute)', async () => {
      const isoTimeEnv = {
        ...enhancedMockEnv,
        AI: {
          run: vi.fn().mockImplementation((model) => {
            if (model === '@cf/baai/bge-small-en-v1.5') {
              return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
            }
            return Promise.resolve({
              response: {
                name: 'Time Test Recipe',
                description: 'Testing time normalization',
                ingredients: ['1 cup test'],
                instructions: ['Test instruction'],
                prepTime: 'PT2H1M',
                cookTime: 'PT1M',
                totalTime: 'PT1H1M',
                servings: '4 servings',
                difficulty: 'Easy',
                cuisine: 'Test',
                dietary: []
              }
            });
          })
        }
      };

      const request = createPostRequest('/generate', { ingredients: ['test'] });
      const response = await handleGenerate(request, isoTimeEnv, corsHeaders);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.recipe.prepTime).toBe('2 hours 1 minute');
      expect(data.recipe.cookTime).toBe('1 minute');
      expect(data.recipe.totalTime).toBe('1 hour 1 minute');
    });
  });
});

describe('Allergen safety enforcement', () => {
  const allergenCorsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
  const allergenMockAI = { run: vi.fn() };
  const allergenEnv = {
    ...mockEnv,
    AI: allergenMockAI,
    RECIPE_VECTORS: { query: vi.fn().mockResolvedValue({ matches: [] }) }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    allergenMockAI.run.mockImplementation((model) => {
      if (model === '@cf/baai/bge-small-en-v1.5') {
        return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
      }
      return Promise.resolve({
        response: {
          name: 'Rice bowl',
          description: 'Safe test recipe',
          ingredients: ['2 cups rice', '1 cup carrots'],
          instructions: ['Mix and serve'],
          prepTime: '5 minutes',
          cookTime: '5 minutes',
          totalTime: '10 minutes',
          servings: '2 servings',
          difficulty: 'Easy',
          dietary: []
        }
      });
    });
  });

  it('fails closed without returning a generated recipe containing a hard allergen', async () => {
    allergenMockAI.run.mockImplementation((model) => {
      if (model === '@cf/baai/bge-small-en-v1.5') {
        return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
      }
      return Promise.resolve({
        response: {
          name: 'Peanut satay',
          description: 'Unsafe test recipe',
          ingredients: ['1 cup peanuts', '2 cups rice'],
          instructions: ['Mix and serve'],
          prepTime: '5 minutes',
          cookTime: '5 minutes',
          totalTime: '10 minutes',
          servings: '2 servings',
          difficulty: 'Easy',
          dietary: []
        }
      });
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Satay',
      hardAllergens: ['peanut']
    }), { ...allergenEnv, INGREDIENT_ENTITY_V1: 'on' }, allergenCorsHeaders);

    expect(response.status).toBe(422);
    const data = await response.json();
    expect(data).toMatchObject({
      error: 'Recipe failed allergen safety validation',
      code: 'ALLERGEN_SAFETY_BLOCK',
      allergenSummary: {
        checked: true,
        blocked: ['peanuts']
      }
    });
    expect(data.recipe).toBeUndefined();
  });

  it('echoes a passed allergen validation summary for safe generated recipes', async () => {
    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Rice bowl',
      hardAllergens: ['peanuts']
    }), allergenEnv, allergenCorsHeaders);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe).toMatchObject({
      allergenValidation: 'PASSED',
      allergenSummary: { checked: true, blocked: [] }
    });
  });


  it('does not treat a vector-match title as ingredient evidence', async () => {
    allergenEnv.RECIPE_VECTORS.query.mockResolvedValueOnce({
      matches: [{ id: 'missing-recipe', score: 0.9, metadata: { title: 'Peanut bowl' } }]
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Rice bowl',
      hardAllergens: ['peanuts']
    }), allergenEnv, allergenCorsHeaders);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.similarRecipesFound).toBe(0);
  });
});

describe('Food-process safety enforcement', () => {
  const processCorsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
  const processMockAI = { run: vi.fn() };
  const processEnv = {
    ...mockEnv,
    AI: processMockAI,
    RECIPE_VECTORS: { query: vi.fn().mockResolvedValue({ matches: [] }) }
  };

  function mockGeneratedRecipe(recipe) {
    processMockAI.run.mockImplementation((model) => {
      if (model === '@cf/baai/bge-small-en-v1.5') {
        return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
      }
      return Promise.resolve({
        response: {
          description: 'Test recipe',
          prepTime: '5 minutes',
          cookTime: '5 minutes',
          totalTime: '10 minutes',
          servings: '2 servings',
          difficulty: 'Easy',
          dietary: [],
          ...recipe
        }
      });
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blocks a low-acid canning recipe with a 422 and no cookable instructions', async () => {
    mockGeneratedRecipe({
      name: 'Canned Green Beans',
      ingredients: ['3 lbs green beans', 'water'],
      instructions: ['Pack the beans into jars.', 'Process the jars for 25 minutes at 10 lbs pressure.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Canned green beans'
    }), { ...processEnv, INGREDIENT_ENTITY_V1: 'on' }, processCorsHeaders);

    expect(response.status).toBe(422);
    const data = await response.json();
    expect(data).toMatchObject({
      error: 'Recipe failed food-process safety validation',
      code: 'PROCESS_SAFETY_BLOCK',
      processSafetySummary: { blocked: ['home_canning_low_acid'] }
    });
    expect(data.recipe).toBeUndefined();
    expect(JSON.stringify(data)).not.toMatch(/10 lbs pressure/);
  });

  it('blocks wild forage identification', async () => {
    mockGeneratedRecipe({
      name: 'Foraged Mushroom Toast',
      ingredients: ['2 cups foraged mushrooms'],
      instructions: ['Identify the mushrooms you found in the woods.', 'Sauté and serve on toast.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Foraged mushroom toast'
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(422);
    const data = await response.json();
    expect(data.processSafetySummary.blocked).toContain('wild_forage_id');
  });

  it('redirects a water-bath preserve to a tested template instead of blocking', async () => {
    mockGeneratedRecipe({
      name: 'Strawberry Jam',
      ingredients: ['4 cups strawberries', '3 cups sugar', '1/4 cup lemon juice'],
      instructions: ['Cook the jam until set.', 'Water bath can the jars for 10 minutes.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Strawberry jam'
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.processSafetyValidation).toBe('TEMPLATE_REQUIRED');
    expect(data.recipe.processSafetySummary.cook_gate).toBe('block');
    expect(data.recipe.instructions.join(' ')).not.toMatch(/Water bath can the jars for 10 minutes/);
    expect(data.recipe.instructions.join(' ')).toMatch(/National Center for Home Food Preservation/);
    expect(data.processSafetySummary.requires_template).toEqual(['water_bath_preserve']);
  });

  it('warns without withholding a fermentation recipe', async () => {
    mockGeneratedRecipe({
      name: 'Napa Kimchi',
      ingredients: ['1 napa cabbage', '1/4 cup salt'],
      instructions: ['Pack the cabbage into a jar.', 'Ferment at room temperature for 5 days.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Kimchi'
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.processSafetyValidation).toBe('NEEDS_REVIEW');
    expect(data.recipe.processSafetySummary.warnings[0].tag).toBe('fermentation_anaerobic');
    expect(data.recipe.instructions).toHaveLength(2);
  });

  it('marks an ordinary recipe as passed', async () => {
    mockGeneratedRecipe({
      name: 'Roast Chicken',
      ingredients: ['1 whole chicken', 'butter'],
      instructions: ['Roast at 425F for 50 minutes.', 'Rest and carve.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Roast chicken'
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.processSafetyValidation).toBe('PASSED');
    expect(data.recipe.processSafetySummary.tags).toEqual([]);
  });

  it('reports allergens as the primary failure and includes the process summary', async () => {
    mockGeneratedRecipe({
      name: 'Canned Peanut Chicken',
      ingredients: ['1 cup peanuts', '2 lbs chicken'],
      instructions: ['Cook the chicken.', 'Pressure can the jars for the pantry.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Canned peanut chicken',
      hardAllergens: ['peanuts']
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(422);
    const data = await response.json();
    expect(data).toMatchObject({
      error: 'Recipe failed allergen safety validation',
      code: 'ALLERGEN_SAFETY_BLOCK',
      allergenSummary: { blocked: ['peanuts'] },
      processSafetySummary: { blocked: ['home_canning_low_acid'] }
    });
  });

  it('keeps the gates on in production when the flag asks for them off', async () => {
    mockGeneratedRecipe({
      name: 'Canned Green Beans',
      ingredients: ['3 lbs green beans'],
      instructions: ['Pressure can the jars for 25 minutes.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Canned green beans'
    }), { ...processEnv, ENVIRONMENT: 'production', PROCESS_SAFETY_V1: 'false' }, processCorsHeaders);

    expect(response.status).toBe(422);
  });

  it('allows the flag to disable the gates outside production', async () => {
    mockGeneratedRecipe({
      name: 'Canned Green Beans',
      ingredients: ['3 lbs green beans'],
      instructions: ['Pressure can the jars for 25 minutes.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Canned green beans'
    }), { ...processEnv, ENVIRONMENT: 'staging', PROCESS_SAFETY_V1: 'false' }, processCorsHeaders);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.processSafetySummary).toBeUndefined();
  });

  it('incorporates nutrition goals into LLaMA generation prompt', async () => {
    mockGeneratedRecipe({
      name: 'High-Protein Chili',
      ingredients: ['1 lb lean ground turkey', '1 can black beans', '1 can diced tomatoes', 'chili powder'],
      instructions: ['Brown the turkey.', 'Add beans, tomatoes, and chili powder.', 'Simmer for 20 minutes.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Turkey Chili',
      nutritionGoals: {
        focus: 'high_protein',
        targets: {
          protein_g: 35,
          sodium_mg: 600,
          calories_min: 400,
          calories_max: 600
        }
      }
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(200);
    const lastCall = processMockAI.run.mock.calls.find((call) => call[0] === DEFAULT_RECIPE_MODEL);
    expect(lastCall).toBeDefined();
    const promptText = lastCall[1].messages[1].content;
    expect(promptText).toContain('align with nutrition focus: high protein');
    expect(promptText).toContain('target at least 35g protein per serving');
    expect(promptText).toContain('keep sodium under 600mg per serving');
    expect(promptText).toContain('between 400 and 600 calories per serving');
  });

  it('repairs an allergen-blocked generated draft without an extra model call when enabled', async () => {
    mockGeneratedRecipe({
      name: 'Rice Pilaf',
      description: 'A simple rice pilaf.',
      ingredients: ['1 tablespoon butter', '1 cup rice'],
      instructions: ['Cook the rice until tender.'],
      prepTime: '5 minutes',
      cookTime: '15 minutes',
      totalTime: '20 minutes',
      servings: '2',
      cuisine: 'Mediterranean'
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Rice Pilaf',
      hardAllergens: ['milk']
    }), {
      ...processEnv,
      RECIPE_REMEDIATION_V1: 'on'
    }, processCorsHeaders);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.recipe.ingredients[0]).toBe('1 tablespoon olive oil');
    expect(data.recipe.remediation).toMatchObject({ status: 'repaired', attempts: 1 });
    expect(data.remediation.status).toBe('repaired');
    expect(processMockAI.run).toHaveBeenCalledTimes(2); // one embedding and the initial draft only
  });

  it('keeps shadow remediation logs free of recipe and ingredient text', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    mockGeneratedRecipe({
      name: 'Butter rice',
      description: 'A test recipe with private line text.',
      ingredients: ['1 tablespoon butter', '1 cup rice'],
      instructions: ['Cook the rice until tender.'],
      prepTime: '5 minutes',
      cookTime: '15 minutes',
      totalTime: '20 minutes',
      servings: '2'
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Rice Pilaf',
      hardAllergens: ['milk']
    }), {
      ...processEnv,
      RECIPE_REMEDIATION_V1: 'shadow'
    }, processCorsHeaders);
    const data = await response.json();
    const logs = info.mock.calls.map((call) => call.join(' ')).join(' ');

    expect(response.status).toBe(422);
    expect(data.code).toBe('ALLERGEN_SAFETY_BLOCK');
    expect(data).not.toHaveProperty('remediation');
    expect(logs).toContain('ALLERGEN_SAFETY_BLOCK');
    expect(logs).not.toContain('butter');
    expect(logs).not.toContain('Butter rice');
  });

  it('keeps generate rejection status and code unchanged when remediation is off', async () => {
    mockGeneratedRecipe({
      name: 'Rice Pilaf',
      description: 'A simple rice pilaf.',
      ingredients: ['1 tablespoon butter', '1 cup rice'],
      instructions: ['Cook the rice until tender.'],
      prepTime: '5 minutes',
      cookTime: '15 minutes',
      totalTime: '20 minutes',
      servings: '2',
      cuisine: 'Mediterranean'
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Rice Pilaf',
      hardAllergens: ['milk']
    }), processEnv, processCorsHeaders);
    const data = await response.json();

    expect(response.status).toBe(422);
    expect(data.code).toBe('ALLERGEN_SAFETY_BLOCK');
    expect(data).not.toHaveProperty('remediation');
    expect(processMockAI.run).toHaveBeenCalledTimes(2);
  });

  it('incorporates inferred taste preferences into LLaMA prompt as soft guidance', async () => {
    mockGeneratedRecipe({
      name: 'Thai Basil Chicken',
      ingredients: ['1 lb chicken', 'thai basil', 'soy sauce', 'garlic'],
      instructions: ['Stir fry chicken with garlic.', 'Toss in thai basil and sauce.']
    });

    const response = await handleGenerate(createPostRequest('/generate', {
      recipeName: 'Basil Chicken',
      inferredPreferences: {
        top_cuisines: [{ name: 'thai', score: 8.5, count: 4 }],
        top_ingredients: [{ name: 'garlic', score: 6.2, count: 5 }]
      }
    }), processEnv, processCorsHeaders);

    expect(response.status).toBe(200);
    const lastCall = processMockAI.run.mock.calls.find((call) => call[0] === DEFAULT_RECIPE_MODEL);
    expect(lastCall).toBeDefined();
    const promptText = lastCall[1].messages[1].content;
    expect(promptText).toContain('inferred taste preferences (soft guidance');
    expect(promptText).toContain('frequently enjoyed cuisines: thai');
    expect(promptText).toContain('frequently enjoyed ingredients: garlic');
  });
});

describe('Cook program generation rollout', () => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  it('attaches a cook program only when the generation flag is on', async () => {
    const enabled = await handleGenerate(createPostRequest('/generate', { recipeName: 'Test dinner' }), {
      ...mockEnv,
      COOK_PROGRAM_V1: 'on'
    }, corsHeaders);
    const enabledData = await enabled.json();

    expect(enabled.status).toBe(200);
    expect(enabledData.recipe.cookProgram).toMatchObject({ modelId: 'cook-program-v1', status: 'partial' });
    expect(enabledData.recipe.cookProgram.uncompiled.length).toBeGreaterThan(0);

    const disabled = await handleGenerate(createPostRequest('/generate', { recipeName: 'Test dinner' }), mockEnv, corsHeaders);
    const disabledData = await disabled.json();
    expect(disabled.status).toBe(200);
    expect(disabledData.recipe).not.toHaveProperty('cookProgram');
  });
});

describe('Latency and background Opik work', () => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  const validRecipe = {
    name: 'Quick Garlic Pasta',
    description: 'Simple garlic pasta for two.',
    ingredients: ['8 oz pasta', '2 tbsp olive oil', '3 cloves garlic'],
    instructions: ['Boil pasta until al dente.', 'Saute garlic in olive oil and toss with pasta.'],
    prepTime: '5 minutes',
    cookTime: '10 minutes',
    totalTime: '15 minutes',
    servings: '2 servings',
    difficulty: 'Easy',
    cuisine: 'Italian',
    dietary: []
  };

  it('uses ctx.waitUntil so pending Opik flush and feedback batch do not block /generate', async () => {
    let resolveFlush;
    const pendingFlush = new Promise((resolve) => {
      resolveFlush = resolve;
    });
    const scoreBatchOfTraces = vi.fn().mockImplementation(() => pendingFlush);
    const flush = vi.fn().mockImplementation(() => pendingFlush);
    Opik.mockImplementationOnce(() => ({
      config: { projectName: 'recipe-generation' },
      flush,
      trace: vi.fn().mockReturnValue({
        id: 'bg-trace-id',
        data: { id: 'bg-trace-id' },
        span: vi.fn().mockReturnValue({ id: 'bg-span-id', end: vi.fn(), error: vi.fn() }),
        end: vi.fn(),
        error: vi.fn()
      }),
      span: vi.fn().mockReturnValue({ id: 'bg-span-id', end: vi.fn(), error: vi.fn() })
    })).mockImplementationOnce(() => ({
      config: { projectName: 'recipe-generation' },
      flush,
      api: { traces: { scoreBatchOfTraces } },
      trace: vi.fn(),
      span: vi.fn()
    }));

    const backgroundTasks = [];
    const ctx = {
      waitUntil: vi.fn((promise) => backgroundTasks.push(promise))
    };

    const env = {
      ...mockEnvWithOpik,
      AI: {
        run: vi.fn().mockImplementation((model) => {
          if (model === '@cf/baai/bge-small-en-v1.5') return Promise.resolve({ data: [[0.1, 0.2]] });
          return Promise.resolve({ response: validRecipe });
        })
      },
      RECIPE_VECTORS: { query: vi.fn().mockResolvedValue({ matches: [] }) },
      RECIPE_STORAGE: { get: vi.fn().mockResolvedValue(null) }
    };

    // Because flush and scoreBatchOfTraces never resolve yet, handleGenerate
    // can only return if both are scheduled through ctx.waitUntil.
    const response = await handleGenerate(
      createPostRequest('/generate', { recipeName: 'Quick Garlic Pasta' }),
      env,
      corsHeaders,
      ctx
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.traceId).toBe('bg-trace-id');
    expect(ctx.waitUntil).toHaveBeenCalledTimes(2);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(scoreBatchOfTraces).toHaveBeenCalledTimes(1);

    resolveFlush(undefined);
    await Promise.all(backgroundTasks);
  });

  it('fetches similar recipe KV records concurrently', async () => {
    const started = [];
    const resolvers = {};
    const kvGet = vi.fn().mockImplementation((key) => {
      if (key === 'prompt:recipe-gen:active') return Promise.resolve(null);
      started.push(key);
      return new Promise((resolve) => {
        resolvers[key] = resolve;
      });
    });

    const env = {
      ...mockEnv,
      AI: {
        run: vi.fn().mockImplementation((model) => {
          if (model === '@cf/baai/bge-small-en-v1.5') return Promise.resolve({ data: [[0.1, 0.2]] });
          return Promise.resolve({ response: validRecipe });
        })
      },
      RECIPE_VECTORS: {
        query: vi.fn().mockResolvedValue({
          matches: [
            { id: 'r1', score: 0.9, metadata: { title: 'One' } },
            { id: 'r2', score: 0.8, metadata: { title: 'Two' } },
            { id: 'r3', score: 0.7, metadata: { title: 'Three' } }
          ]
        })
      },
      RECIPE_STORAGE: { get: kvGet }
    };

    const generatePromise = handleGenerate(
      createPostRequest('/generate', { recipeName: 'Quick Garlic Pasta' }),
      env,
      corsHeaders
    );

    // Wait for all KV lookups to start before resolving any of them.
    // A sequential loop would hang after starting only the first key.
    await vi.waitFor(() => {
      expect(started).toHaveLength(3);
    });
    expect(started).toEqual(expect.arrayContaining(['r1', 'r2', 'r3']));

    for (const key of started) {
      resolvers[key](JSON.stringify({ name: `Recipe ${key}`, ingredients: ['1 cup rice'], instructions: ['Cook.'] }));
    }

    const response = await generatePromise;
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.similarRecipesFound).toBe(3);
    expect(data.recipe.similarRecipeIds).toEqual(['r1', 'r2', 'r3']);
  });

  it('sanitizes leading delimiter artifacts from model scalar fields', async () => {
    const env = {
      ...mockEnv,
      AI: {
        run: vi.fn().mockImplementation((model) => {
          if (model === '@cf/baai/bge-small-en-v1.5') return Promise.resolve({ data: [[0.1, 0.2]] });
          return Promise.resolve({
            response: {
              ...validRecipe,
              name: ': ',
              servings: ': 2',
              prepTime: ': 10 minutes',
              cookTime: '>15 minutes'
            }
          });
        })
      },
      RECIPE_VECTORS: { query: vi.fn().mockResolvedValue({ matches: [] }) },
      RECIPE_STORAGE: { get: vi.fn().mockResolvedValue(null) }
    };

    const response = await handleGenerate(
      createPostRequest('/generate', { recipeName: 'Simple Tomato Soup', servings: 2 }),
      env,
      corsHeaders
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.recipe.name).toBe('Simple Tomato Soup');
    expect(data.recipe.servings).toBe('2');
    expect(data.recipe.prepTime).toBe('10 minutes');
    expect(data.recipe.cookTime).toBe('15 minutes');
  });

  it('retries once when attempt 1 returns empty ingredients or instructions', async () => {
    let recipeCalls = 0;
    const env = {
      ...mockEnv,
      AI: {
        run: vi.fn().mockImplementation((model) => {
          if (model === '@cf/baai/bge-small-en-v1.5') return Promise.resolve({ data: [[0.1, 0.2]] });
          recipeCalls += 1;
          if (recipeCalls === 1) {
            return Promise.resolve({
              response: {
                ...validRecipe,
                ingredients: [],
                instructions: []
              }
            });
          }
          return Promise.resolve({ response: validRecipe });
        })
      },
      RECIPE_VECTORS: { query: vi.fn().mockResolvedValue({ matches: [] }) },
      RECIPE_STORAGE: { get: vi.fn().mockResolvedValue(null) }
    };

    const response = await handleGenerate(
      createPostRequest('/generate', { recipeName: 'Quick Garlic Pasta' }),
      env,
      corsHeaders
    );

    expect(response.status).toBe(200);
    expect(recipeCalls).toBe(2);
    const data = await response.json();
    expect(data.recipe.ingredients.length).toBeGreaterThan(0);
    expect(data.recipe.instructions.length).toBeGreaterThan(0);
  });

  it('logs only the LLM child span and puts step timings on trace metadata', async () => {
    const spanMock = vi.fn().mockReturnValue({ id: 'llm-span-id', end: vi.fn(), error: vi.fn() });
    const traceMock = vi.fn().mockReturnValue({
      id: 'trace-single-span',
      data: { id: 'trace-single-span' },
      span: spanMock,
      end: vi.fn(),
      error: vi.fn()
    });
    Opik.mockImplementationOnce(() => ({
      config: { projectName: 'recipe-generation' },
      flush: vi.fn().mockResolvedValue(undefined),
      trace: traceMock,
      span: spanMock
    })).mockImplementationOnce(() => ({
      config: { projectName: 'recipe-generation' },
      flush: vi.fn().mockResolvedValue(undefined),
      api: { traces: { scoreBatchOfTraces: vi.fn().mockResolvedValue(undefined) } },
      trace: vi.fn(),
      span: vi.fn()
    }));

    const env = {
      ...mockEnvWithOpik,
      AI: {
        run: vi.fn().mockImplementation((model) => {
          if (model === '@cf/baai/bge-small-en-v1.5') return Promise.resolve({ data: [[0.1, 0.2]] });
          return Promise.resolve({ response: validRecipe });
        })
      },
      RECIPE_VECTORS: { query: vi.fn().mockResolvedValue({ matches: [] }) },
      RECIPE_STORAGE: { get: vi.fn().mockResolvedValue(null) }
    };

    const response = await handleGenerate(
      createPostRequest('/generate', { recipeName: 'Quick Garlic Pasta' }),
      env,
      corsHeaders
    );

    expect(response.status).toBe(200);
    expect(spanMock).toHaveBeenCalledTimes(1);
    expect(spanMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'LLaMA Recipe Generation',
      type: 'llm'
    }));
    const tracePayload = traceMock.mock.calls[0][0];
    expect(tracePayload.metadata).toEqual(expect.objectContaining({
      queryDurationMs: expect.any(Number),
      embeddingDurationMs: expect.any(Number),
      searchDurationMs: expect.any(Number)
    }));
  });
});
