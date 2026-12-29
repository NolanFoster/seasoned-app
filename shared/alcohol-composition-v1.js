/** Composition-only alcohol resolver. It never estimates ABV or adds energy. */
export const ALCOHOL_COMPOSITION_FLAG = 'alcohol_retention_v1';
export const ALCOHOL_NUTRIENT_ID = 1018;

function unlocked(reason) {
  return { basis: 'alcohol_unlocked', reason };
}

function getNutrientValue(nutrientsPer100g) {
  if (!nutrientsPer100g || typeof nutrientsPer100g !== 'object') return null;
  if (Array.isArray(nutrientsPer100g)) {
    const row = nutrientsPer100g.find((item) => Number(item?.nutrientId) === ALCOHOL_NUTRIENT_ID);
    return row?.value;
  }
  return nutrientsPer100g[ALCOHOL_NUTRIENT_ID] ?? nutrientsPer100g['1018'];
}

/**
 * Resolve alcohol solely from FDC nutrient 1018 and already-locked edible mass.
 * modelAbv/modelAlcoholGrams are contradiction checks, never data sources.
 */
export function resolveAlcoholGrams({
  foodCode,
  nutrientsPer100g,
  edibleGrams,
  massBasis,
  portionBasis,
  refuseApplies = false,
  modelAbv,
  modelAlcoholGrams,
  ingredientName,
  foodDescription,
} = {}) {
  const code = String(foodCode ?? '').trim();
  const gramsPer100g = getNutrientValue(nutrientsPer100g);
  if (!code || gramsPer100g === null || gramsPer100g === undefined ||
      !Number.isFinite(Number(gramsPer100g)) || Number(gramsPer100g) < 0) {
    return unlocked('nutrient_1018_unavailable');
  }
  if (!Number.isFinite(edibleGrams) || edibleGrams < 0) return unlocked('edible_mass_unlocked');
  if (!['stated_mass', 'tabled_measure'].includes(massBasis)) return unlocked('edible_mass_unlocked');
  if (refuseApplies && !['edible_tabled', 'edible_matched_form'].includes(portionBasis)) {
    return unlocked('refuse_unlocked');
  }
  if (ingredientName && foodDescription) {
    const ingredient = ingredientName.toLowerCase();
    const description = foodDescription.toLowerCase();
    const alcoholic = /\b(wine|beer|ale|lager|spirits?|vodka|rum|whisk(?:e)?y|brandy|liqueur|cooking wine)\b/;
    const nonAlcoholic = /\b(non[- ]?alcoholic|alcohol[- ]free|dealcoholized)\b/;
    const ingredientType = ingredient.match(alcoholic)?.[0]?.replace(/s$/, '');
    const descriptionType = description.match(alcoholic)?.[0]?.replace(/s$/, '');
    if (nonAlcoholic.test(ingredient) !== nonAlcoholic.test(description) ||
        (ingredientType && descriptionType && ingredientType !== descriptionType)) {
      return unlocked('food_description_mismatch');
    }
  }
  const alcoholG = Number(gramsPer100g) * edibleGrams / 100;
  if ((modelAbv !== undefined && modelAbv !== null && modelAbv !== '') ||
      (modelAlcoholGrams !== undefined && modelAlcoholGrams !== null && modelAlcoholGrams !== '')) {
    const modelValues = [modelAbv, modelAlcoholGrams]
      .filter((value) => value !== undefined && value !== null && value !== '')
      .map(Number);
    if (modelValues.some((value) => !Number.isFinite(value) || Math.abs(value - alcoholG) > 0.05)) {
      return unlocked('model_composition_conflict');
    }
  }
  return {
    basis: 'composition_1018',
    alcohol_g: alcoholG,
    grams_per_100g: Number(gramsPer100g),
    foodCode: code,
    table_version: null,
    source: 'fdc-1018',
    nutrient_id: ALCOHOL_NUTRIENT_ID,
  };
}
