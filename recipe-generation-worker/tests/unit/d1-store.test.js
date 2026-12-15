import { describe, it, expect, vi } from 'vitest';
import worker from '../../src/index.js';
import {
  extractCandidateAnchorTerms,
  loadCuratedKnowledgeFromD1,
  loadFoodSciencePairingsFromD1
} from '../../src/culinary-knowledge/d1-store.js';
import {
  formatElevationContextForPrompt,
  retrieveElevationContextWithD1
} from '../../src/culinary-knowledge/retriever.js';
import { scoreElevationOutput } from '../../src/elevation-scoring.js';
import { FLAVOR_AFFINITIES } from '../../src/culinary-knowledge/flavor-affinities.js';

describe('Expanded curated flavor pack', () => {
  it('contains 36 chef-curated anchors including lamb, duck, eggplant, berries, chocolate, and citrus', () => {
    const ids = new Set(FLAVOR_AFFINITIES.map((entry) => entry.id));
    expect(FLAVOR_AFFINITIES.length).toBeGreaterThanOrEqual(36);
    for (const expected of ['lamb', 'duck', 'eggplant', 'berries', 'chocolate', 'citrus', 'avocado', 'coconut']) {
      expect(ids.has(expected)).toBe(true);
    }
  });
});

describe('D1 Culinary Knowledge Store', () => {
  it('extracts both exact and singularized 1-gram and 2-gram anchor terms and strips units/prep words', () => {
    const terms = extractCandidateAnchorTerms({
      name: 'Roasted Butternut Squash & Strawberry Tart with Asparagus & Oats',
      ingredients: [
        '2 cups fresh strawberries, sliced',
        '1 lb peeled butternut squash (diced)',
        '1 bunch asparagus spears',
        '1 cup rolled oats and couscous',
        '8 oz green beans, trimmed',
        '3 cloves garlic, minced',
        null
      ]
    });

    expect(terms).toContain('butternut squash');
    expect(terms).toContain('strawberry');
    expect(terms).toContain('asparagus');
    expect(terms).toContain('oats');
    expect(terms).toContain('couscous');
    expect(terms).toContain('green beans');
    expect(terms).toContain('green bean');
    expect(terms).not.toContain('cups');
    expect(terms).not.toContain('sliced');
    expect(terms.length).toBeLessThanOrEqual(30);
  });

  it('loads FlavorGraph food-science pairings from D1 and falls back gracefully on errors', async () => {
    expect(await loadFoodSciencePairingsFromD1(null, ['strawberry'])).toEqual([]);
    expect(await loadFoodSciencePairingsFromD1({ prepare: vi.fn() }, [])).toEqual([]);

    const all = vi.fn().mockResolvedValue({
      results: [
        {
          anchor_norm: 'strawberry',
          paired_item: 'rhubarb',
          pmi_score: 0.339,
          shared_compounds: 107,
          top_compounds: 'benzaldehyde, 3,4-Dihydroxybenzoic Acid',
          combined_score: 0.57,
          allergens_json: '[]'
        },
        {
          anchor_norm: 'strawberry',
          paired_item: 'mascarpone',
          pmi_score: 0.25,
          shared_compounds: 12,
          top_compounds: '',
          combined_score: 0.3,
          allergens_json: 'invalid-json'
        }
      ]
    });
    const bind = vi.fn().mockReturnValue({ all });
    const prepare = vi.fn().mockReturnValue({ bind });

    const rows = await loadFoodSciencePairingsFromD1({ prepare }, ['strawberry']);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining('FROM food_science_pairings WHERE anchor_norm IN'));
    expect(bind).toHaveBeenCalledWith('strawberry', 60);
    expect(rows).toEqual([
      {
        anchor: 'strawberry',
        pairedItem: 'rhubarb',
        pmiScore: 0.339,
        sharedCompounds: 107,
        topCompounds: 'benzaldehyde, 3,4-Dihydroxybenzoic Acid',
        combinedScore: 0.57,
        allergens: []
      },
      {
        anchor: 'strawberry',
        pairedItem: 'mascarpone',
        pmiScore: 0.25,
        sharedCompounds: 12,
        topCompounds: '',
        combinedScore: 0.3,
        allergens: []
      }
    ]);

    const failingDb = { prepare: vi.fn().mockImplementation(() => { throw new Error('d1 offline'); }) };
    expect(await loadFoodSciencePairingsFromD1(failingDb, ['strawberry'])).toEqual([]);
  });

  it('loads curated anchors and techniques from D1 when seeded, and returns null when empty or failing', async () => {
    expect(await loadCuratedKnowledgeFromD1(null)).toBeNull();

    const emptyDb = {
      prepare: vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) })
    };
    expect(await loadCuratedKnowledgeFromD1(emptyDb)).toBeNull();

    const seededDb = {
      prepare: vi.fn().mockImplementation((sql) => {
        if (sql.includes('curated_flavor_anchors')) {
          return {
            all: vi.fn().mockResolvedValue({
              results: [{ id: 'lamb', aliases_json: '["lamb"]', cuisine_bridges_json: '{"indian":["cumin"]}' }]
            })
          };
        }
        if (sql.includes('curated_flavor_pairings')) {
          return {
            all: vi.fn().mockResolvedValue({
              results: [{ anchor_id: 'lamb', role: 'acid', item: 'pomegranate molasses', note: 'cuts richness', allergens_json: '[]' }]
            })
          };
        }
        return {
          all: vi.fn().mockResolvedValue({
            results: [{
              id: 't1',
              name: 'Custom Tech',
              category: 'modern',
              applies_to_json: '["sear_saute"]',
              required_equipment_json: '["stovetop"]',
              time_impact: 'same',
              skill_level: 'beginner',
              when_to_use: 'Always',
              parameters: 'Hot pan',
              why_it_works: 'Maillard',
              safety_notes: 'Dry meat'
            }]
          })
        };
      })
    };

    const hydrated = await loadCuratedKnowledgeFromD1(seededDb);
    expect(hydrated.curatedAffinities).toHaveLength(1);
    expect(hydrated.curatedAffinities[0].roles.acid[0].item).toBe('pomegranate molasses');
    expect(hydrated.techniquePlaybook[0].id).toBe('t1');

    const errorDb = { prepare: vi.fn().mockImplementation(() => { throw new Error('boom'); }) };
    expect(await loadCuratedKnowledgeFromD1(errorDb)).toBeNull();
  });
});

describe('D1-backed retrieval, allergen filtering, and prompt formatting', () => {
  function makeMockCulinaryDb(scienceRows = []) {
    return {
      prepare: vi.fn().mockImplementation((sql) => {
        if (sql.includes('food_science_pairings')) {
          return { bind: vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue({ results: scienceRows }) }) };
        }
        return { all: vi.fn().mockResolvedValue({ results: [] }) };
      })
    };
  }

  it('merges FlavorGraph food-science cards, filters allergens/avoids, and boosts pantry items', async () => {
    const db = makeMockCulinaryDb([
      {
        anchor_norm: 'strawberry',
        paired_item: 'toasted almond slivers',
        pmi_score: 0.4,
        shared_compounds: 50,
        top_compounds: 'benzaldehyde',
        combined_score: 0.85,
        allergens_json: '["tree_nuts"]'
      },
      {
        anchor_norm: 'strawberry',
        paired_item: 'rhubarb',
        pmi_score: 0.34,
        shared_compounds: 107,
        top_compounds: 'benzaldehyde, 3,4-Dihydroxybenzoic Acid',
        combined_score: 0.57,
        allergens_json: '[]'
      },
      {
        anchor_norm: 'strawberry',
        paired_item: 'tarragon',
        pmi_score: 0.21,
        shared_compounds: 0,
        top_compounds: '',
        combined_score: 0.14,
        allergens_json: '[]'
      }
    ]);

    const recipe = {
      name: 'Simple Strawberry Tart',
      ingredients: ['2 cups strawberries', '2 tbsp sugar', '1 tsp butter'],
      instructions: ['Slice berries and bake in crust']
    };

    const ctx = await retrieveElevationContextWithD1(
      recipe,
      {
        style: 'chef_polish',
        equipment: ['oven', 'stovetop'],
        hardAllergens: ['tree_nuts'],
        pantryIngredients: [{ name: 'tarragon' }]
      },
      db
    );

    expect(ctx.kbSource).toBe('d1+curated');
    expect(ctx.cardIds).toContain('flavor:berries');
    expect(ctx.cardIds).toContain('science:strawberry');
    const items = ctx.foodScienceCards.flatMap((c) => c.pairings.map((p) => p.item));
    expect(items).not.toContain('toasted almond slivers');
    expect(items).toContain('rhubarb');
    const tarragonEntry = ctx.foodScienceCards.flatMap((c) => c.pairings).find((p) => p.item === 'tarragon');
    expect(tarragonEntry?.pantryMatch).toBe(true);

    const prompt = formatElevationContextForPrompt(ctx);
    expect(prompt).toContain('Open Food-Science Molecular Pairings');
    expect(prompt).toContain('107 shared compounds');
    expect(prompt).toContain('tarragon (IN USER PANTRY)');
  });

  it('falls back cleanly to bundled knowledge when CULINARY_KB_DB is null', async () => {
    const ctx = await retrieveElevationContextWithD1(
      { name: 'Pan-Seared Lamb Chops', ingredients: ['4 lamb chops', 'salt'], instructions: ['Sear chops'] },
      { style: 'modern_precision', equipment: ['cast_iron', 'stovetop', 'instant_read_thermometer'] },
      null
    );
    expect(ctx.kbSource).toBe('bundled');
    expect(ctx.cardIds).toContain('flavor:lamb');
  });

  it('scores elevated recipes applying a food-science pairing as grounded', () => {
    const base = { name: 'Strawberry Salad', ingredients: ['2 cups strawberries'], instructions: ['Toss'] };
    const ctx = {
      style: 'chef_polish',
      equipment: ['stovetop'],
      techniqueCards: [],
      flavorCards: [],
      foodScienceCards: [{ anchor: 'strawberry', pairings: [{ item: 'rhubarb', sharedCompounds: 107 }] }]
    };
    const elevated = {
      ingredients: ['2 cups strawberries', '1/2 cup shaved rhubarb'],
      instructions: ['Toss strawberries with macerated rhubarb.'],
      elevationChanges: [
        { category: 'flavor_pairing', title: 'Rhubarb bridge', whatChanged: 'Added shaved rhubarb', whyItWorks: 'Shares 107 aroma compounds with strawberry.' },
        { category: 'technique', title: 'Maceration', whatChanged: 'Macerated 10 min', whyItWorks: 'Concentrates juice.' }
      ],
      allergenValidation: 'PASSED',
      processSafetyValidation: 'PASSED'
    };

    const scores = Object.fromEntries(scoreElevationOutput(base, elevated, ctx).map((s) => [s.name, s.value]));
    expect(scores.elevation_grounded_cards).toBe(1);
  });

  it('reports kbSource d1+curated in POST /elevate responses when D1 returns rows', async () => {
    const db = makeMockCulinaryDb([
      {
        anchor_norm: 'lamb',
        paired_item: 'coriander',
        pmi_score: 0.23,
        shared_compounds: 7,
        top_compounds: '2,4,5-Trimethylthiazole, octanoic acid',
        combined_score: 0.42,
        allergens_json: '[]'
      }
    ]);
    const run = vi.fn().mockResolvedValue({
      response: {
        name: 'Coriander-Crusted Lamb Chops',
        description: 'Seared chops with coriander and rosemary',
        ingredients: ['4 lamb chops', '1 tsp toasted coriander', '1 sprig rosemary'],
        instructions: ['Preheat cast iron', 'Sear chops to 130°F internal'],
        prepTime: '10 minutes',
        cookTime: '10 minutes',
        totalTime: '20 minutes',
        servings: '4 servings',
        difficulty: 'Medium',
        elevationSummary: 'Crust chops with coriander and pull precisely at 130°F.',
        elevationChanges: [
          { category: 'flavor_pairing', title: 'Coriander molecular bridge', whatChanged: 'Added toasted coriander', whyItWorks: 'Shares key aroma compounds with lamb.' },
          { category: 'technique', title: 'Precision temp pull', whatChanged: 'Used thermometer to pull at 130°F', whyItWorks: 'Prevents overcooking.' }
        ]
      }
    });

    const response = await worker.fetch(new Request('https://example.test/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRecipe: { name: 'Lamb Chops', ingredients: ['4 lamb chops'], instructions: ['Pan sear'] },
        elevationStyle: 'modern_precision',
        culinaryProfile: { equipment: ['stovetop', 'cast_iron', 'instant_read_thermometer'] }
      })
    }), { AI: { run }, CULINARY_KB_DB: db });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.elevationMetadata.kbSource).toBe('d1+curated');
    expect(body.elevationMetadata.knowledgeCardsUsed).toContain('flavor:lamb');
    expect(body.elevationMetadata.knowledgeCardsUsed).toContain('science:lamb');
  });
});
