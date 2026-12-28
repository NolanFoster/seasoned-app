import {
  getHouseholdMeasureGramsMode,
  HOUSEHOLD_MEASURE_ROWS,
  HOUSEHOLD_MEASURE_TABLE_VERSION,
  measureAllowsRetention,
  resolveMeasureGrams,
} from '../household-measure-v1.js';
import { groundRecipeNutrition } from '../nutrition-grounding.js';

const flourCandidate = {
  foodCode: '168936',
  foodName: 'Wheat flour, white, all-purpose, enriched, unbleached',
  confidence: 0.95,
  source: 'USDA FoodData Central',
  dbVersion: 'SR Legacy',
  nutrientsPer100g: { calories: 364, proteinContent: 10.3 },
};
const appleCandidate = {
  foodCode: '9001',
  foodName: 'Apple, raw',
  confidence: 0.95,
  source: 'Test Food Composition DB',
  dbVersion: '2026.01',
  nutrientsPer100g: { calories: 52, proteinContent: 0.26 },
};

function providerFor(candidatesByName) {
  return {
    resolveIngredient: vi.fn(
      async (ingredient) => candidatesByName[ingredient.name] || [],
    ),
  };
}

describe('household measure grams v1', () => {
  test('is opt-in and supports an explicit shadow mode', () => {
    expect(getHouseholdMeasureGramsMode()).toBe('off');
    expect(getHouseholdMeasureGramsMode({})).toBe('off');
    expect(
      getHouseholdMeasureGramsMode({ HOUSEHOLD_MEASURE_GRAMS_V1: 'shadow' }),
    ).toBe('shadow');
    expect(
      getHouseholdMeasureGramsMode({ household_measure_grams_v1: 'on' }),
    ).toBe('on');
    expect(getHouseholdMeasureGramsMode('true')).toBe('on');
    expect(getHouseholdMeasureGramsMode('false')).toBe('off');
  });

  test('uses exact authored food/form/unit rows and carries their version', () => {
    const flour = resolveMeasureGrams({
      canonicalId: '168936',
      form: 'as listed',
      quantity: 1,
      unit: 'cup',
    });
    expect(flour).toMatchObject({
      grams: 125,
      measure_basis: 'tabled',
      row_id: 'fdc-168936-cup',
      table_version: HOUSEHOLD_MEASURE_TABLE_VERSION,
      source:
        'USDA FoodData Central SR Legacy, FDC 168936, 1 cup (foodPortions)',
    });
    expect(
      resolveMeasureGrams({
        canonicalId: '168936',
        form: 'chopped',
        quantity: 1,
        unit: 'cup',
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
    expect(
      resolveMeasureGrams({
        canonicalId: '168936',
        form: {},
        quantity: 1,
        unit: 'cup',
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
    expect(
      resolveMeasureGrams({
        canonicalId: '9001',
        form: 'as_listed',
        quantity: 1,
        unit: 'cup',
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
    expect(
      resolveMeasureGrams({
        canonicalId: 'all-purpose flour',
        quantity: 1,
        unit: 'cup',
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
    expect(
      HOUSEHOLD_MEASURE_ROWS.every((row) => row.source && row.table_version),
    ).toBe(true);
  });

  test('keeps stated mass on the mass path without a table row', () => {
    expect(
      resolveMeasureGrams({ canonicalId: null, quantity: 200, unit: 'g' }),
    ).toMatchObject({ grams: 200, measure_basis: 'mass', table_version: null });
    expect(
      resolveMeasureGrams({ canonicalId: null, quantity: 1, unit: 'oz' }),
    ).toMatchObject({ grams: 28.3495, measure_basis: 'mass' });
  });

  test('parses parenthetical mass without multiplying by the container count', () => {
    expect(
      resolveMeasureGrams({
        canonicalId: '123',
        quantity: 1,
        unit: 'unit',
        rawLine: '1 (14 ounce) can diced tomatoes',
      }),
    ).toMatchObject({
      grams: 396.893,
      measure_basis: 'mass',
      source: 'parenthetical_mass',
    });
    expect(
      resolveMeasureGrams({
        quantity: 1,
        unit: 'unit',
        rawLine: '1 (about 14 oz) can diced tomatoes',
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
  });

  test.each([
    ['salt to taste', 'unit'],
    ['1 pinch salt', 'unit'],
    ['2 carrots', 'unit'],
    ['2 pinches salt', 'pinches'],
    ['1 head garlic', 'head'],
    ['1 can diced tomatoes', 'unit'],
  ])(
    'does not convert unbounded or unknown measures such as %s',
    (rawLine, unit) => {
      expect(
        resolveMeasureGrams({
          canonicalId: '9001',
          quantity: 1,
          unit,
          rawLine,
        }),
      ).toMatchObject({
        grams: null,
        measure_basis: 'measure_unlocked',
        reason: 'measure_unlocked',
      });
    },
  );

  test('rejects model gram notes that disagree with a mass or table lock', () => {
    expect(
      resolveMeasureGrams({
        canonicalId: '168936',
        quantity: 1,
        unit: 'cup',
        grams: 120,
      }),
    ).toMatchObject({
      grams: null,
      measure_basis: 'measure_unlocked',
      row_id: 'fdc-168936-cup',
    });
    expect(
      resolveMeasureGrams({
        canonicalId: '168936',
        quantity: 1,
        unit: 'cup',
        grams: 125.4,
      }),
    ).toMatchObject({ grams: 125, measure_basis: 'tabled' });
    expect(
      resolveMeasureGrams({
        canonicalId: '168936',
        quantity: 1,
        unit: 'cup',
        rawLine: '1 cup all-purpose flour (120 g)',
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
    expect(
      resolveMeasureGrams({
        canonicalId: '123',
        quantity: 200,
        unit: 'g',
        weightGrams: 250,
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
    expect(
      resolveMeasureGrams({
        canonicalId: '9001',
        quantity: 1,
        unit: 'cup',
        grams: 120,
      }),
    ).toMatchObject({ grams: null, measure_basis: 'measure_unlocked' });
  });

  test('allows retention only on locked mass or table measures', () => {
    expect(measureAllowsRetention('mass')).toBe(true);
    expect(measureAllowsRetention('tabled')).toBe(true);
    expect(measureAllowsRetention('measure_unlocked')).toBe(false);
    expect(measureAllowsRetention(undefined)).toBe(false);
    expect(measureAllowsRetention('legacy')).toBe(false);
  });
});

describe('household measure grounding integration', () => {
  test('uses the legacy grams while off or shadowing, and logs the shadow decision', async () => {
    const provider = providerFor({ 'all-purpose flour': [flourCandidate] });
    const ingredient = '1 cup all-purpose flour';
    const legacy = await groundRecipeNutrition([ingredient], { provider });
    const shadowEvents = [];
    const shadow = await groundRecipeNutrition([ingredient], {
      provider,
      householdMeasureGramsFlag: 'shadow',
      measureLogger: (event) => shadowEvents.push(event),
    });

    expect(shadow).toEqual(legacy);
    expect(legacy.groundedIngredients[0].weightGrams).toBeCloseTo(140.3, 1);
    expect(shadowEvents).toEqual([
      expect.objectContaining({
        unit: 'cup',
        rawName: ingredient,
        canonicalId: '168936',
        matchedRowId: 'fdc-168936-cup',
        legacyGrams: legacy.groundedIngredients[0].weightGrams,
        decision: 'tabled',
      }),
    ]);
  });

  test('uses tabled grams and labels table provenance only when enabled', async () => {
    const result = await groundRecipeNutrition(['1 cup all-purpose flour'], {
      provider: providerFor({ 'all-purpose flour': [flourCandidate] }),
      householdMeasureGramsFlag: 'on',
    });

    expect(result.groundedIngredients[0]).toMatchObject({
      weightGrams: 125,
      measure_basis: 'tabled',
      table_version: HOUSEHOLD_MEASURE_TABLE_VERSION,
    });
    expect(result.nutritionProvenance.grounded_ingredients[0]).toMatchObject({
      measure_basis: 'tabled',
      table_version: HOUSEHOLD_MEASURE_TABLE_VERSION,
    });
  });

  test('abstains on unlocked lines without nutrient contribution and keeps them in coverage', async () => {
    const result = await groundRecipeNutrition(
      [
        { name: 'apple', quantity: 100, unit: 'g' },
        '2 carrots',
        'salt to taste',
        '1 pinch salt',
        '1 (14 ounce) can diced tomatoes',
        '1 can diced tomatoes',
      ],
      {
        provider: {
          resolveIngredient: vi.fn(async (ingredient) => {
            if (ingredient.name === 'apple') return [appleCandidate];
            if (ingredient.name.includes('carrot')) return [appleCandidate];
            if (ingredient.name.includes('tomatoes')) return [appleCandidate];
            return [];
          }),
        },
        householdMeasureGramsFlag: 'on',
      },
    );

    expect(result.processedIngredients).toBe(2);
    expect(
      result.groundedIngredients.map((ingredient) => ingredient.weightGrams),
    ).toEqual([100, 396.89]);
    expect(result.nutritionProvenance.coverage_pct).toBe(33.3);
    expect(result.uncertainIngredients).toEqual([
      { index: 1, name: 'carrots', reason: 'measure_unlocked' },
      { index: 2, name: 'salt to taste', reason: 'measure_unlocked' },
      { index: 3, name: 'pinch salt', reason: 'measure_unlocked' },
      { index: 5, name: 'can diced tomatoes', reason: 'measure_unlocked' },
    ]);
    expect(result.nutrition.calories).toBe('258.4');
  });

  test('rejects conflicting model weights and ignores a matching note as a source', async () => {
    const provider = providerFor({ 'all-purpose flour': [flourCandidate] });
    const mismatch = await groundRecipeNutrition(
      [
        {
          name: 'all-purpose flour',
          quantity: 1,
          unit: 'cup',
          grams: 120,
        },
      ],
      { provider, householdMeasureGramsFlag: 'on' },
    );
    const withinRounding = await groundRecipeNutrition(
      [
        {
          name: 'all-purpose flour',
          quantity: 1,
          unit: 'cup',
          grams: 125.4,
        },
      ],
      { provider, householdMeasureGramsFlag: 'on' },
    );

    expect(mismatch.success).toBe(false);
    expect(mismatch.groundedIngredients).toEqual([]);
    expect(mismatch.uncertainIngredients).toEqual([
      { index: 0, name: 'all-purpose flour', reason: 'measure_unlocked' },
    ]);
    expect(withinRounding.groundedIngredients[0]).toMatchObject({
      weightGrams: 125,
      measure_basis: 'tabled',
    });
  });

  test('does not let an unmatched household measure reach composition gap-fill', async () => {
    const sampleField = vi.fn(async () => 1);
    const result = await groundRecipeNutrition(['1 cup chopped spinach'], {
      provider: providerFor({}),
      householdMeasureGramsFlag: 'on',
      compositionGapFillFlag: 'on',
      compositionGapFill: { mode: 'on', sampleField },
    });

    expect(result.success).toBe(false);
    expect(result.totalIngredients).toBe(1);
    expect(result.nutritionProvenance.coverage_pct).toBe(0);
    expect(result.uncertainIngredients).toEqual([
      { index: 0, name: 'chopped spinach', reason: 'measure_unlocked' },
    ]);
    expect(sampleField).not.toHaveBeenCalled();
  });
});
