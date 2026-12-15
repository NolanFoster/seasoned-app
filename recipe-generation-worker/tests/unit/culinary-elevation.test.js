import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from '../../src/index.js';
import {
  analyzeFlavorGaps,
  classifyDishArchetypes,
  formatElevationContextForPrompt,
  normalizeElevationStyle,
  normalizeEquipmentList,
  retrieveElevationContext
} from '../../src/culinary-knowledge/retriever.js';
import {
  ACTIVE_ELEVATION_PROMPT_KV_KEY,
  DEFAULT_ELEVATION_PROMPT_VERSION,
  resolveElevationSystemPrompt
} from '../../src/prompt-registry.js';
import { scoreElevationOutput } from '../../src/elevation-scoring.js';
import { elevateRecipeWithKnowledge } from '../../src/handlers/elevate-handler.js';

describe('Structured Culinary Knowledge Retriever', () => {
  const chickenBrothRecipe = {
    name: 'Homemade Chicken Bone Broth',
    description: 'Simple simmered chicken soup broth',
    cuisine: 'American',
    ingredients: [
      '3 lbs chicken bones and backs',
      '1 yellow onion, halved',
      '2 carrots, chopped',
      '8 cups water',
      '1 tsp salt'
    ],
    instructions: [
      'Place bones, vegetables, and water in a large pot.',
      'Simmer gently for 4 hours and strain.'
    ]
  };

  it('normalizes elevation styles (including legacy aliases) and equipment aliases cleanly', () => {
    expect(normalizeElevationStyle('faster-smarter')).toBe('faster_smarter');
    expect(normalizeElevationStyle('modern-fast')).toBe('faster_smarter');
    expect(normalizeElevationStyle('modern_precision')).toBe('modern_precision');
    expect(normalizeElevationStyle('restaurant_depth')).toBe('restaurant_depth');
    expect(normalizeElevationStyle('unknown')).toBe('chef_polish');
    expect(normalizeElevationStyle(null)).toBe('chef_polish');

    expect(normalizeEquipmentList([])).toEqual(['stovetop', 'oven']);
    expect(normalizeEquipmentList(['InstaPot', 'cast iron', 'thermometer', 'airfryer'])).toEqual([
      'instant_pot',
      'cast_iron',
      'instant_read_thermometer',
      'air_fryer'
    ]);
  });

  it('classifies dish archetypes and detects missing flavor dimensions', () => {
    expect(classifyDishArchetypes(chickenBrothRecipe)).toContain('broth_soup');
    expect(classifyDishArchetypes({ name: 'Beef Stir Fry', ingredients: ['flank steak'], instructions: ['Cook in wok'] })).toContain('stir_fry');
    expect(classifyDishArchetypes({ name: 'Mystery Dish', ingredients: ['salt'], instructions: ['Warm up'] })).toEqual(['sear_saute']);

    const gaps = analyzeFlavorGaps(chickenBrothRecipe);
    expect(gaps.missing).toEqual(expect.arrayContaining(['acid', 'umami', 'fresh_herb', 'texture_finish']));
  });

  it('retrieves 60-min Instant Pot clear broth ONLY when user owns an Instant Pot', () => {
    const withInstantPot = retrieveElevationContext(chickenBrothRecipe, {
      style: 'modern_fast',
      equipment: ['stovetop', 'oven', 'instant_pot']
    });
    expect(withInstantPot.techniqueCards.map((t) => t.id)).toContain('ip_clear_broth');

    const withoutInstantPot = retrieveElevationContext(chickenBrothRecipe, {
      style: 'modern_fast',
      equipment: ['stovetop', 'oven']
    });
    expect(withoutInstantPot.techniqueCards.map((t) => t.id)).not.toContain('ip_clear_broth');
  });

  it('strictly filters out hard allergens, soft avoids, and incompatible dietary techniques', () => {
    const tomatoPasta = {
      name: 'Weeknight Tomato Pasta',
      cuisine: 'Italian',
      ingredients: ['1 lb spaghetti', '28 oz crushed tomatoes', '2 cloves garlic', '2 tbsp olive oil'],
      instructions: ['Boil pasta', 'Simmer tomatoes with garlic', 'Toss together']
    };

    const restricted = retrieveElevationContext(tomatoPasta, {
      style: 'chef_polish',
      equipment: ['stovetop'],
      hardAllergens: ['fish', 'soy', 'milk', 'wheat', 'tree_nuts'],
      dietary: ['vegan'],
      softAvoids: ['fennel']
    });

    const suggestedItems = restricted.flavorCards.flatMap((c) => c.suggestions.map((s) => s.item.toLowerCase()));
    expect(suggestedItems.some((item) => item.includes('anchovy'))).toBe(false);
    expect(suggestedItems.some((item) => item.includes('miso'))).toBe(false);
    expect(suggestedItems.some((item) => item.includes('parmesan'))).toBe(false);
    expect(suggestedItems.some((item) => item.includes('fennel'))).toBe(false);

    const techIds = restricted.techniqueCards.map((t) => t.id);
    expect(techIds).not.toContain('monter_au_beurre');
    expect(techIds).not.toContain('gelatin_pan_sauce');
    expect(techIds).not.toContain('silky_cheese_emulsion');
  });

  it('boosts flavor pairings already in the user pantry and formats prompt context cleanly', () => {
    const tomatoPasta = {
      name: 'Simple Tomato Pasta',
      cuisine: 'Italian',
      ingredients: ['1 lb spaghetti', '28 oz crushed tomatoes', '2 tbsp olive oil'],
      instructions: ['Cook pasta and sauce']
    };

    const ctx = retrieveElevationContext(tomatoPasta, {
      style: 'chef_polish',
      equipment: ['stovetop', 'cast_iron'],
      pantryIngredients: [{ name: 'sherry vinegar' }, { name: 'white miso' }],
      elevationFocus: 'brighter sauce with deeper umami'
    });

    const tomatoCard = ctx.flavorCards.find((c) => c.id === 'tomato');
    expect(tomatoCard).toBeDefined();
    expect(tomatoCard.suggestions.some((s) => s.pantryMatch === true)).toBe(true);

    const formatted = formatElevationContextForPrompt(ctx);
    expect(formatted).toContain('IN USER PANTRY');
    expect(formatted).toContain('Available kitchen equipment');
    expect(formatted).toContain('cast_iron');
    expect(formatElevationContextForPrompt(null)).toBe('');
  });

  it('unlocks slower precision modern techniques (sous-vide / reverse-sear) in modern_precision mode without penalizing time', () => {
    const thickSteak = {
      name: 'Pan-Seared Ribeye Steak',
      ingredients: ['2 thick ribeye steaks', '1 tbsp oil', 'salt', 'black pepper'],
      instructions: ['Sear steak in skillet until cooked']
    };

    const precision = retrieveElevationContext(thickSteak, {
      style: 'modern_precision',
      equipment: ['stovetop', 'oven', 'sous_vide', 'instant_read_thermometer'],
      maxCookTimeMin: 35
    });
    expect(precision.techniqueCards.some((t) => t.id === 'sous_vide_precision')).toBe(true);

    const faster = retrieveElevationContext(thickSteak, {
      style: 'faster_smarter',
      equipment: ['stovetop', 'oven', 'sous_vide', 'air_fryer']
    });
    expect(faster.techniqueCards.map((t) => t.id)).not.toContain('sous_vide_precision');
  });

  it('unlocks slower classical techniques in restaurant_depth mode and respects maxCookTime', () => {
    const beefBraise = {
      name: 'Red Wine Beef Short Ribs',
      ingredients: ['3 lbs beef short ribs', '2 cups beef broth', '1 onion', '2 carrots'],
      instructions: ['Brown ribs', 'Braise in pot until tender']
    };

    const deep = retrieveElevationContext(beefBraise, {
      style: 'restaurant_depth',
      equipment: ['stovetop', 'oven', 'dutch_oven']
    });
    expect(deep.techniqueCards.some((t) => t.id === 'dutch_oven_cracked_braise' || t.id === 'roast_bones_aromatics')).toBe(true);

    const quick = retrieveElevationContext(beefBraise, {
      style: 'chef_polish',
      equipment: ['stovetop', 'oven', 'dutch_oven'],
      maxCookTimeMin: 40
    });
    expect(quick.techniqueCards.every((t) => t.timeImpact !== 'slower')).toBe(true);
  });
});

describe('Elevation prompt registry', () => {
  it('resolves default, explicit code variant, and KV canary overrides safely', async () => {
    const def = await resolveElevationSystemPrompt({});
    expect(def.version).toBe(DEFAULT_ELEVATION_PROMPT_VERSION);
    expect(def.source).toBe('default');

    const variant = await resolveElevationSystemPrompt({}, DEFAULT_ELEVATION_PROMPT_VERSION);
    expect(variant.source).toBe('code-variant');

    const customPrompt = 'A'.repeat(160);
    const kv = {
      get: vi.fn().mockResolvedValue(JSON.stringify({
        version: 'recipe-elevate-v2-canary',
        systemPrompt: customPrompt,
        rolloutPercent: 50
      }))
    };

    const hit = await resolveElevationSystemPrompt({ RECIPE_STORAGE: kv }, null, { random: () => 0.1 });
    expect(kv.get).toHaveBeenCalledWith(ACTIVE_ELEVATION_PROMPT_KV_KEY);
    expect(hit).toEqual({ version: 'recipe-elevate-v2-canary', systemPrompt: customPrompt, source: 'kv-override' });

    const miss = await resolveElevationSystemPrompt({ RECIPE_STORAGE: kv }, null, { random: () => 0.9 });
    expect(miss.source).toBe('default');

    const badKv = { get: vi.fn().mockRejectedValue(new Error('kv down')) };
    const fallback = await resolveElevationSystemPrompt({ RECIPE_STORAGE: badKv });
    expect(fallback.source).toBe('default');
  });
});

describe('Deterministic elevation Opik scorers', () => {
  it('scores grounded, well-scoped elevations at 1.0 and catches bloat or hallucinated gear', () => {
    const base = {
      name: 'Chicken Broth',
      ingredients: ['3 lbs chicken bones', '1 onion', '8 cups water', '1 tsp salt'],
      instructions: ['Simmer bones and onion in water for 4 hours']
    };
    const ctx = retrieveElevationContext(base, {
      style: 'modern_fast',
      equipment: ['stovetop', 'oven', 'instant_pot']
    });

    const goodElevated = {
      name: '60-Minute Golden Instant Pot Chicken Broth',
      ingredients: [...base.ingredients, '1 strip kombu', '1 tsp apple cider vinegar'],
      instructions: ['Pressure cook on High Pressure 55 min with 25 min natural pressure release.', 'Finish with apple cider vinegar off-heat.'],
      elevationStyle: 'modern_fast',
      elevationChanges: [
        {
          category: 'modern_equipment',
          title: '60-Minute Instant Pot Clear Broth',
          whatChanged: 'Switched 4-hour stovetop simmer to 55 min high pressure + 25 min natural release.',
          whyItWorks: 'Pressurized extraction yields silky gelatin without clouding the broth.',
          techniqueId: 'ip_clear_broth'
        },
        {
          category: 'flavor_pairing',
          title: 'Kombu umami & cider vinegar finish',
          whatChanged: 'Added a strip of kombu during extraction and 1 tsp cider vinegar off-heat.',
          whyItWorks: 'Natural glutamates deepen richness while off-heat acid brightens the finish.'
        }
      ],
      allergenValidation: 'PASSED',
      processSafetyValidation: 'PASSED'
    };

    const goodScores = Object.fromEntries(scoreElevationOutput(base, goodElevated, ctx).map((s) => [s.name, s.value]));
    expect(goodScores).toEqual({
      elevation_diff_quality: 1,
      elevation_bloat_guard: 1,
      elevation_equipment_match: 1,
      elevation_grounded_cards: 1,
      elevation_safety_clean: 1
    });

    // Now test hallucinated Instant Pot when user only has stovetop + bloated ingredients + no diff
    const stovetopCtx = retrieveElevationContext(base, { style: 'chef_polish', equipment: ['stovetop'] });
    const badElevated = {
      name: 'Overcomplicated Broth',
      ingredients: [...base.ingredients, 'a', 'b', 'c', 'd', 'e', 'f', 'g'],
      instructions: ['Cook in an Instant Pot on high pressure for 60 minutes.'],
      elevationStyle: 'chef_polish',
      elevationChanges: [],
      allergenValidation: 'FAILED',
      processSafetyValidation: 'PASSED'
    };
    const badScores = Object.fromEntries(scoreElevationOutput(base, badElevated, stovetopCtx).map((s) => [s.name, s.value]));
    expect(badScores.elevation_diff_quality).toBe(0);
    expect(badScores.elevation_bloat_guard).toBeLessThan(1);
    expect(badScores.elevation_equipment_match).toBe(0);
    expect(badScores.elevation_safety_clean).toBe(0);
  });
});

describe('POST /elevate endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects invalid JSON or missing baseRecipe with 400', async () => {
    const badJson = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json'
    }), {});
    expect(badJson.status).toBe(400);

    const missingRecipe = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }), {});
    expect(missingRecipe.status).toBe(400);

    const emptyRecipe = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRecipe: { name: 'Empty', ingredients: [], instructions: [] } })
    }), {});
    expect(emptyRecipe.status).toBe(400);
  });

  it('elevates an existing recipe in one AI pass, preserves image_url, and injects Instant Pot technique', async () => {
    const run = vi.fn().mockResolvedValue({
      response: {
        name: '60-Minute Pressure-Extracted Chicken Broth',
        description: 'Rich, crystal-clear gelatinous chicken broth made in an hour.',
        ingredients: [
          '3 lbs chicken backs and wings',
          '1 yellow onion, halved and charred',
          '2 carrots, roughly chopped',
          '1 strip dried kombu',
          '8 cups cold water',
          '1 tsp apple cider vinegar'
        ],
        instructions: [
          'Char halved onion cut-side down on Sauté mode for 3 minutes.',
          'Add chicken bones, carrots, kombu, and water below MAX fill line; seal and cook High Pressure 55 minutes with 25-minute natural pressure release.',
          'Strain gently and stir in apple cider vinegar off-heat to brighten.'
        ],
        prepTime: '10 minutes',
        cookTime: '1 hour 20 minutes',
        totalTime: '1 hour 30 minutes',
        servings: '8 cups',
        difficulty: 'Easy',
        cuisine: 'American',
        dietary: ['gluten-free'],
        tips: ['Never quick-release hot broth or boiling turbulence will cloud it.'],
        elevationSummary: 'Converted the 4-hour stovetop simmer into a clear 55-minute Instant Pot extraction boosted with kombu and finishing vinegar.',
        elevationChanges: [
          {
            category: 'modern_equipment',
            title: '60-Minute Instant Pot Clear Broth',
            whatChanged: 'Switched to 55 min high pressure + 25 min natural pressure release.',
            whyItWorks: 'Pressurized 250°F extraction dissolves collagen quickly without boiling turbulence.',
            techniqueId: 'ip_clear_broth'
          },
          {
            category: 'flavor_pairing',
            title: 'Kombu umami + cider vinegar finish',
            whatChanged: 'Steeped kombu and finished with 1 tsp apple cider vinegar.',
            whyItWorks: 'Adds natural glutamates and brightens rich savory depth.',
            pantryMatch: true
          }
        ]
      }
    });

    const response = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRecipe: {
          name: 'Chicken Broth',
          description: 'Basic broth',
          image_url: 'https://images.example.com/broth.jpg',
          source_url: 'https://example.com/original-broth',
          ingredients: ['3 lbs chicken bones', '1 onion', '2 carrots', '8 cups water'],
          instructions: ['Simmer everything for 4 hours']
        },
        elevationStyle: 'modern_fast',
        elevationFocus: 'Make rich broth faster in my Instant Pot',
        culinaryProfile: { equipment: ['stovetop', 'oven', 'instant_pot'], skill_level: 'intermediate' },
        pantryIngredients: [{ name: 'apple cider vinegar' }]
      })
    }), { AI: { run } });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.source).toBe('elevated');
    expect(body.recipe.image_url).toBe('https://images.example.com/broth.jpg');
    expect(body.recipe.source_url).toBe('https://example.com/original-broth');
    expect(body.recipe.elevationStyle).toBe('faster_smarter');
    expect(body.recipe.elevationChanges).toHaveLength(2);
    expect(body.recipe.elevationChanges[0].techniqueId).toBe('ip_clear_broth');
    expect(body.recipe.elevationChanges[1].pantryMatch).toBe(true);
    expect(body.elevationMetadata.knowledgeCardsUsed).toContain('technique:ip_clear_broth');

    // Verify prompt injected the Instant Pot card and pantry hint
    expect(run).toHaveBeenCalledTimes(1);
    const userPrompt = run.mock.calls[0][1].messages[1].content;
    expect(userPrompt).toContain('[ip_clear_broth]');
    expect(userPrompt).toContain('IN USER PANTRY');
    expect(userPrompt).toContain('Make rich broth faster in my Instant Pot');
  });

  it('blocks elevated output with 422 if AI introduces a hard allergen', async () => {
    const run = vi.fn().mockResolvedValue({
      response: {
        name: 'Peanut Chicken Stir-Fry',
        description: 'Stir fry with peanuts',
        ingredients: ['1 lb chicken', '2 tbsp crushed peanuts'],
        instructions: ['Stir fry chicken and top with peanuts'],
        prepTime: '10 minutes',
        cookTime: '10 minutes',
        totalTime: '20 minutes',
        servings: '4 servings',
        difficulty: 'Easy'
      }
    });

    const response = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRecipe: {
          name: 'Chicken Stir-Fry',
          ingredients: ['1 lb chicken', '1 cup broccoli'],
          instructions: ['Stir fry chicken and broccoli']
        },
        culinaryProfile: { hard_allergens: ['peanuts'] }
      })
    }), { AI: { run } });

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe('allergen_safety_violation');
  });

  it('supports mock mode on POST /elevate and handles string JSON AI responses', async () => {
    const mockRes = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRecipe: {
          name: 'Tomato Pasta',
          ingredients: ['1 lb spaghetti', '1 cup crushed tomatoes'],
          instructions: ['Boil pasta and heat tomatoes']
        },
        elevationStyle: 'chef_polish'
      })
    }), {});
    expect(mockRes.status).toBe(200);
    const mockBody = await mockRes.json();
    expect(mockBody.recipe.mockMode).toBe(true);
    expect(mockBody.recipe.elevationChanges.length).toBeGreaterThan(0);

    const stringRun = vi.fn().mockResolvedValue({
      response: JSON.stringify({
        Name: 'Elevated Tomato Pasta',
        Description: 'Silky mantecatura pasta',
        Ingredients: { Pasta: '1 lb spaghetti', Tomatoes: '1 cup San Marzano' },
        Instructions: { step1: 'Emulsify with pasta water.' },
        prepTime: '10 min',
        cookTime: '15 min',
        totalTime: '25 min',
        servings: 4,
        difficulty: 'Easy'
      })
    });
    const parsed = await elevateRecipeWithKnowledge(
      { name: 'Tomato Pasta', ingredients: ['pasta'], instructions: ['cook'] },
      { AI: { run: stringRun } }
    );
    expect(parsed.name).toBe('Elevated Tomato Pasta');
    expect(parsed.servings).toBe('4 servings');
    expect(Array.isArray(parsed.ingredients)).toBe(true);
    expect(Array.isArray(parsed.instructions)).toBe(true);
  });

  it('honors requested servings, spiceLevel, cuisine, dietary, exclusions, and time constraints in POST /elevate prompts', async () => {
    const run = vi.fn().mockResolvedValue({
      response: {
        name: 'Elevated Thai Curry',
        description: 'Mild Thai curry scaled for 2',
        ingredients: ['1 cup coconut milk', '1 block tofu'],
        instructions: ['Simmer curry for 15 minutes.'],
        prepTime: '10 min',
        cookTime: '15 min',
        totalTime: '25 min',
        servings: '2 servings',
        difficulty: 'Easy'
      }
    });

    const resWithConstraints = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRecipe: {
          name: 'Tofu Stir-Fry',
          ingredients: ['1 block tofu', '1 tbsp chili flakes', '1 tbsp cilantro'],
          instructions: ['Stir fry tofu.'],
          servings: '4 servings'
        },
        constraints: {
          servings: 2,
          spiceLevel: 0,
          cuisine: 'thai',
          dietary: ['vegetarian'],
          excludeIngredients: ['cilantro'],
          maxCookTime: 30,
          skillLevel: 'beginner'
        }
      })
    }), { AI: { run } });

    expect(resWithConstraints.status).toBe(200);
    const constrainedPrompt = run.mock.calls[0][1].messages[1].content;
    expect(constrainedPrompt).toContain('Target servings: 2');
    expect(constrainedPrompt).toContain('Target spice level: 0/5 (no heat / mild)');
    expect(constrainedPrompt).toContain('Target cuisine style: thai');
    expect(constrainedPrompt).toContain('Dietary requirements (strict): vegetarian');
    expect(constrainedPrompt).toContain('Exclude ingredients (do not include): cilantro');
    expect(constrainedPrompt).toContain('Maximum total cooking time: 30 minutes');
    expect(constrainedPrompt).toContain('Cook skill level: beginner');

    const resWithoutDefaults = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRecipe: {
          name: 'Plain Rice',
          ingredients: ['1 cup rice', '2 cups water'],
          instructions: ['Cook rice.']
        }
      })
    }), { AI: { run } });

    expect(resWithoutDefaults.status).toBe(200);
    const defaultPrompt = run.mock.calls[1][1].messages[1].content;
    expect(defaultPrompt).not.toContain('Target servings:');
    expect(defaultPrompt).not.toContain('Target spice level:');
  });
});
