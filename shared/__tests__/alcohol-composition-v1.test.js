import { describe, expect, it } from 'vitest';
import { resolveAlcoholGrams } from '../alcohol-composition-v1.js';

const base = {
  foodCode: '12345',
  nutrientsPer100g: [{ nutrientId: 1018, value: 10 }, { nutrientId: 1008, value: 200 }],
  edibleGrams: 100,
  massBasis: 'stated_mass',
};

describe('resolveAlcoholGrams', () => {
  it('uses only nutrient 1018 and preserves its composition basis', () => {
    expect(resolveAlcoholGrams(base)).toMatchObject({
      basis: 'composition_1018', alcohol_g: 10, grams_per_100g: 10,
      foodCode: '12345', table_version: null, source: 'fdc-1018', nutrient_id: 1018,
    });
  });
  it('abstains without nutrient 1018, rather than returning zero', () => {
    expect(resolveAlcoholGrams({ ...base, nutrientsPer100g: [{ nutrientId: 1008, value: 200 }] }))
      .toEqual({ basis: 'alcohol_unlocked', reason: 'nutrient_1018_unavailable' });
    expect(resolveAlcoholGrams({ ...base, nutrientsPer100g: [{ nutrientId: 1018, value: null }] }).basis)
      .toBe('alcohol_unlocked');
  });
  it('requires an upstream locked mass and refuses unbounded measures', () => {
    expect(resolveAlcoholGrams({ ...base, massBasis: 'density_estimate' }).basis).toBe('alcohol_unlocked');
    expect(resolveAlcoholGrams({ ...base, massBasis: undefined }).basis).toBe('alcohol_unlocked');
  });
  it('requires a matching edible form when refuse applies', () => {
    expect(resolveAlcoholGrams({ ...base, refuseApplies: true, portionBasis: 'raw_weight' }))
      .toMatchObject({ basis: 'alcohol_unlocked', reason: 'refuse_unlocked' });
    expect(resolveAlcoholGrams({ ...base, refuseApplies: true, portionBasis: 'edible_matched_form' }).basis)
      .toBe('composition_1018');
  });
  it('rejects model ABV/alcohol contradictions without averaging', () => {
    expect(resolveAlcoholGrams({ ...base, modelAbv: 0.12 }))
      .toMatchObject({ basis: 'alcohol_unlocked', reason: 'model_composition_conflict' });
    expect(resolveAlcoholGrams({ ...base, modelAlcoholGrams: 8 }))
      .toMatchObject({ basis: 'alcohol_unlocked', reason: 'model_composition_conflict' });
    expect(resolveAlcoholGrams({ ...base, modelAlcoholGrams: 10.04 }).basis).toBe('composition_1018');
  });
  it('does not infer ethanol from beverage density or add energy', () => {
    const result = resolveAlcoholGrams({ ...base, edibleGrams: 234, modelAbv: undefined });
    expect(result.alcohol_g).toBe(23.4);
    expect(result).not.toHaveProperty('calories');
    expect(result).not.toHaveProperty('energyDeltaKcal');
  });
  it('abstains on alcoholic/non-alcoholic or beverage-kind mismatch', () => {
    expect(resolveAlcoholGrams({ ...base, ingredientName: 'non-alcoholic beer', foodDescription: 'beer' }).basis)
      .toBe('alcohol_unlocked');
    expect(resolveAlcoholGrams({ ...base, ingredientName: 'red wine', foodDescription: 'beer' }).basis)
      .toBe('alcohol_unlocked');
  });
});
