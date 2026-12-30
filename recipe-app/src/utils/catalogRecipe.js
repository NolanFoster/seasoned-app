/** Turn a stored catalog record into the shape the recipe card uses. */
export function normalizeCatalogRecipe(id, record) {
  const d = record || {}
  return {
    id,
    name: d.name || d.title || 'Untitled',
    description: d.description || '',
    image: d.image || d.imageUrl || d.image_url || '',
    prep_time: d.prepTime || d.prep_time || null,
    cook_time: d.cookTime || d.cook_time || null,
    total_time: d.totalTime || d.total_time || null,
    recipe_yield: d.servings || d.recipeYield || d.recipe_yield || null,
    ingredients: d.ingredients || d.recipeIngredient || [],
    instructions: d.instructions || d.recipeInstructions || [],
    source_url: d.url || d.source_url || '',
    allergenSummary: d.allergenSummary || null,
    uncertaintySummary: d.uncertaintySummary || null,
    // The save worker calculates nutrition, so an uncertainty summary rebuilt
    // from this recipe must see it or it reports none.
    nutrition: d.nutrition || null,
    nutritionProvenance: d.nutritionProvenance || d.nutrition_provenance || null,
  }
}

/** Ids given to recipes that were generated or clipped but not stored yet. */
export function isTemporaryRecipeId(id) {
  return /^(clip|ai|adapt|elevate)-/.test(String(id || ''))
}
