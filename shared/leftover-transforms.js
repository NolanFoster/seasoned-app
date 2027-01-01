/**
 * Transformative Leftover Cascade Planner V1 (#536)
 *
 * Implements component-to-new-dish transformation graphs, fresh finisher calculations,
 * and multi-day meal remix cascades.
 */

import { analyzeRecipeAllergens, normalizeAllergenList } from './allergen-graph.js'

export const TRANSFORMATION_TEMPLATES = {
  'roast_turkey': [
    {
      id: 'turkey_stock',
      title: 'Thanksgiving Turkey Stock',
      effortMin: 20,
      requiresFresh: ['Onion', 'Carrot', 'Celery', 'Bay leaf', 'Peppercorns'],
      yieldServings: 8,
      instructions: ['Cover the carcass with cold water.', 'Simmer with onion, carrot, celery, and bay for 2–3 hours.', 'Strain and chill. Skim the fat before using.'],
    },
    {
      id: 'turkey_sandwich',
      title: 'Cranberry Turkey Sandwich',
      effortMin: 10,
      requiresFresh: ['Bread', 'Cranberry sauce', 'Mayo or mustard', 'Lettuce'],
      yieldServings: 2,
      instructions: ['Slice cold turkey.', 'Spread cranberry sauce and mayo on bread.', 'Layer turkey and lettuce. Serve the same day.'],
    },
    {
      id: 'turkey_pot_pie',
      title: 'Turkey Pot Pie',
      effortMin: 35,
      requiresFresh: ['Pie crust', 'Frozen peas and carrots', 'Onion', 'Butter', 'Flour', 'Stock or broth'],
      yieldServings: 6,
      instructions: ['Cook onion in butter, stir in flour, then stock.', 'Fold in diced turkey and peas.', 'Cover with crust and bake at 400°F until the crust is browned and the filling is bubbling, about 30 minutes.'],
    },
    {
      id: 'turkey_hash',
      title: 'Turkey Hash with Eggs',
      effortMin: 20,
      requiresFresh: ['Potatoes', 'Onion', 'Eggs', 'Leftover gravy (optional)'],
      yieldServings: 4,
      instructions: ['Dice potatoes and onion and pan-fry until browned.', 'Fold in chopped turkey and warm through.', 'Top with fried eggs. Heat leftovers until piping hot.'],
    },
  ],
  'roast_chicken': [
    {
      id: 'chicken_tinga_tacos',
      title: 'Chicken Tinga Tacos',
      effortMin: 15,
      requiresFresh: ['Tortillas', 'Chipotle in adobo', 'Cilantro', 'Lime', 'Cotija cheese'],
      yieldServings: 4,
      instructions: ['Shred cooked chicken.', 'Simmer with blended chipotle tomato sauce for 10 mins.', 'Serve in warm tortillas with fresh toppings.'],
    },
    {
      id: 'chicken_fried_rice',
      title: 'Quick Chicken Fried Rice',
      effortMin: 15,
      requiresFresh: ['Day-old rice', 'Eggs', 'Green onions', 'Frozen peas and carrots', 'Soy sauce'],
      yieldServings: 4,
      instructions: ['Dice chicken.', 'Stir-fry cold rice, veggies, and scrambled eggs in high heat.', 'Toss in chicken and soy sauce until piping hot.'],
    },
    {
      id: 'tarragon_chicken_salad',
      title: 'French Tarragon Chicken Salad',
      effortMin: 10,
      requiresFresh: ['Fresh tarragon', 'Dijon mustard', 'Celery', 'Greek yogurt or mayo', 'Crusty bread'],
      yieldServings: 3,
      instructions: ['Dice cold roast chicken.', 'Fold with diced celery, chopped tarragon, dijon, and yogurt/mayo.', 'Serve on toasted bread or salad greens.'],
    },
  ],
  'pulled_pork': [
    {
      id: 'pork_carnitas_enchiladas',
      title: 'Pork Enchiladas Verde',
      effortMin: 20,
      requiresFresh: ['Salsa verde', 'Corn tortillas', 'Monterey jack cheese', 'Cilantro'],
      yieldServings: 4,
      instructions: ['Roll pork into tortillas with salsa verde and cheese; bake 15 mins at 400°F.'],
    },
    {
      id: 'bbq_pork_quesadillas',
      title: 'Crispy Pork & Caramelized Onion Quesadillas',
      effortMin: 15,
      requiresFresh: ['Flour tortillas', 'Onions', 'Cheddar cheese', 'BBQ sauce'],
      yieldServings: 3,
      instructions: ['Sauté onions.', 'Layer pork, onions, and cheese in tortillas; crisp on skillet.'],
    },
  ],
  'roasted_root_veg': [
    {
      id: 'roasted_veg_frittata',
      title: 'Herb & Roasted Veggie Frittata',
      effortMin: 15,
      requiresFresh: ['6 eggs', 'Feta cheese', 'Fresh herbs', 'Milk'],
      yieldServings: 4,
      instructions: ['Warm roasted veggies in oven-safe skillet.', 'Pour whisked eggs and cheese over veggies.', 'Bake at 375°F until set (12-15 mins).'],
    },
  ],
}

const DESSERT_OR_DRINK_RE = /\b(cake|pie|tart|cookie|brownie|mousse|pudding|ice cream|gelato|sorbet|smoothie|shake|latte|cocktail|muffin|donut|doughnut|cupcake|frosting|icing|candy|fudge|cheesecake)\b/i
const ROAST_SIGNAL_RE = /\broast(?:ed|ing)?\b/i
const ROOT_VEG_SIGNAL_RE = /\b(root\s+veg(?:etable)?s?|roasted\s+veg(?:gie|etable)?s?|carrots?|parsnips?|beets?|beetroots?|turnips?|rutabagas?|sweet\s+potato(?:es)?|potato(?:es)?|butternut|squash|cauliflower|broccoli|brussels\s+sprouts?|zucchini|eggplant|aubergine|bell\s+peppers?|asparagus|veggies?|vegetables?)\b/i

const MEAT_OR_POULTRY_RE = /\b(turkey|chicken|pork|beef|lamb|meat|carcass)\b/i
const MAYO_RE = /\bmayo\b/i
const PIE_CRUST_RE = /\bpie\s+crust\b/i
const NON_CORN_TORTILLA_RE = /(?<!corn\s)\btortillas?\b/i
const GRAVY_RE = /\bgravy\b/i
const OPAQUE_STOCK_RE = /\bstock\s+or\s+broth\b/i
const HONEY_RE = /\bhoney\b/i

function lineText(item) {
  if (typeof item === 'string') return item.trim()
  if (!item || typeof item !== 'object') return ''
  for (const field of ['name', 'text', 'ingredient', 'original']) {
    if (typeof item[field] === 'string' && item[field].trim()) return item[field].trim()
  }
  return ''
}

function isRoastedVegBase(recipe, name, ingredients) {
  if (DESSERT_OR_DRINK_RE.test(name)) return false
  const instructions = (recipe.instructions || []).map(lineText)
  const hasRoastSignal = ROAST_SIGNAL_RE.test(name)
    || ingredients.some((line) => ROAST_SIGNAL_RE.test(line))
    || instructions.some((line) => ROAST_SIGNAL_RE.test(line))
  if (!hasRoastSignal) return false
  return ROOT_VEG_SIGNAL_RE.test(name) || ingredients.some((line) => ROOT_VEG_SIGNAL_RE.test(line))
}

function normalizeDietaryList(value) {
  if (!Array.isArray(value)) return new Set()
  return new Set(
    value
      .map((item) => String(item || '').trim().toLowerCase().replace(/[\s-]+/g, '_'))
      .filter(Boolean),
  )
}

function linesMatch(lines, pattern) {
  return lines.some((line) => pattern.test(line))
}

function transformConflictsWithConstraints(template, { hardAllergens = [], dietary = [] } = {}) {
  const lines = [
    template.title,
    ...(template.requiresFresh || []),
    ...(template.instructions || []),
  ].filter(Boolean)
  const freshLines = (template.requiresFresh || []).filter(Boolean)
  const lowerLines = lines.map((line) => line.toLowerCase())

  const normalizedAllergens = normalizeAllergenList(hardAllergens)
  if (normalizedAllergens.length > 0) {
    const summary = analyzeRecipeAllergens(lines, normalizedAllergens)
    if (summary.blocked.length > 0 || summary.may_contain_uncertain.length > 0) return true
    if (summary.unknown_hard_allergens.some((custom) => {
      const term = custom.replace(/_/g, ' ')
      return lowerLines.some((line) => line.includes(term))
    })) {
      return true
    }
    if (normalizedAllergens.includes('eggs') && linesMatch(lines, MAYO_RE)) return true
    if (normalizedAllergens.includes('wheat') && (
      linesMatch(lines, PIE_CRUST_RE)
      || linesMatch(freshLines, NON_CORN_TORTILLA_RE)
      || linesMatch(lines, GRAVY_RE)
    )) {
      return true
    }
    if (normalizedAllergens.includes('milk') && linesMatch(lines, GRAVY_RE)) return true
    if (linesMatch(lines, OPAQUE_STOCK_RE) || linesMatch(lines, GRAVY_RE)) return true
  }

  const dietTags = normalizeDietaryList(dietary)
  if (dietTags.size > 0) {
    const hasDairy = analyzeRecipeAllergens(lines, ['milk']).blocked.length > 0 || linesMatch(lines, GRAVY_RE)
    const hasEggs = analyzeRecipeAllergens(lines, ['eggs']).blocked.length > 0 || linesMatch(lines, MAYO_RE)
    const hasWheat = analyzeRecipeAllergens(lines, ['wheat']).blocked.length > 0
      || linesMatch(lines, PIE_CRUST_RE)
      || linesMatch(freshLines, NON_CORN_TORTILLA_RE)
      || linesMatch(lines, GRAVY_RE)
    const hasMeat = linesMatch(lines, MEAT_OR_POULTRY_RE)
    const hasSeafoodOrHoney = analyzeRecipeAllergens(lines, ['fish', 'shellfish']).blocked.length > 0
      || linesMatch(lines, HONEY_RE)

    if ((dietTags.has('dairy_free') || dietTags.has('dairyfree')) && hasDairy) return true
    if ((dietTags.has('egg_free') || dietTags.has('eggfree')) && hasEggs) return true
    if ((dietTags.has('gluten_free') || dietTags.has('glutenfree')) && hasWheat) return true
    if ((dietTags.has('vegetarian') || dietTags.has('pescatarian')) && hasMeat) return true
    if (dietTags.has('vegan') && (hasMeat || hasDairy || hasEggs || hasSeafoodOrHoney)) return true
  }

  return false
}

/**
 * Suggests transformative next-day dishes from a hero producer recipe,
 * filtered against hard allergens and dietary constraints.
 * @param {object} recipe
 * @param {object} [options]
 * @param {string[]} [options.hardAllergens]
 * @param {string[]} [options.dietary]
 * @returns {Array<object>}
 */
export function suggestLeftoverTransforms(recipe, options = {}) {
  if (!recipe || recipe.generationMethod === 'leftover-transform') return []
  const name = String(recipe.name || '').trim()
  const ingredients = (recipe.ingredients || []).map(lineText).filter(Boolean)

  const mentions = (pattern) => pattern.test(name) || ingredients.some((line) => pattern.test(line))

  let baseTemplates = null
  let fallbackSourceName = 'Base'

  if (mentions(/\bturkey\b/i)) {
    baseTemplates = TRANSFORMATION_TEMPLATES.roast_turkey
    fallbackSourceName = 'Roast Turkey'
  } else if (mentions(/\bchicken\b/i)) {
    baseTemplates = TRANSFORMATION_TEMPLATES.roast_chicken
    fallbackSourceName = 'Roast Chicken'
  } else if (mentions(/\bpork\b/i)) {
    baseTemplates = TRANSFORMATION_TEMPLATES.pulled_pork
    fallbackSourceName = 'Pork'
  } else if (isRoastedVegBase(recipe, name, ingredients)) {
    baseTemplates = TRANSFORMATION_TEMPLATES.roasted_root_veg
    fallbackSourceName = 'Roasted Base'
  }

  if (!baseTemplates) return []

  const hardAllergens = options.hardAllergens
    ?? recipe.appliedConstraints?.hardAllergens
    ?? recipe.appliedConstraints?.hard_allergens
    ?? []
  const dietary = options.dietary
    ?? recipe.appliedConstraints?.dietary
    ?? []

  const sourceRecipeName = name || fallbackSourceName
  return baseTemplates
    .filter((template) => !transformConflictsWithConstraints(template, { hardAllergens, dietary }))
    .map((t) => ({
      ...t,
      sourceRecipeName,
      lineageBadge: `Remix from ${sourceRecipeName}`,
    }))
}

/**
 * Converts a leftover transformation suggestion into a standalone Recipe object
 * so users can view the full recipe, cook it, or schedule it in the Meal Planner.
 * @param {object} transform
 * @param {object} [baseRecipe]
 * @returns {object|null}
 */
export function transformToRecipeObject(transform, baseRecipe = null) {
  if (!transform) return null
  const effortMinutes = Number(transform.effortMin) || 15
  const baseName = baseRecipe?.name || transform.sourceRecipeName || ''
  const baseIngredient = baseName ? `Leftover ${baseName}` : null
  const ingredients = [
    ...(baseIngredient ? [baseIngredient] : []),
    ...(Array.isArray(transform.requiresFresh) ? transform.requiresFresh : []),
  ]
  const appliedConstraints = baseRecipe?.appliedConstraints
    ? { ...baseRecipe.appliedConstraints }
    : undefined

  return {
    id: `remix-${transform.id}`,
    name: transform.title,
    description: transform.lineageBadge
      || (baseName ? `Remix from ${baseName}.` : 'Next-day leftover remix.'),
    source: 'adapted',
    generationMethod: 'leftover-transform',
    prep_time: `PT${effortMinutes}M`,
    total_time: `PT${effortMinutes}M`,
    recipe_yield: transform.yieldServings ? `${transform.yieldServings} servings` : '4 servings',
    ingredients,
    instructions: Array.isArray(transform.instructions) ? [...transform.instructions] : [],
    ...(baseName ? { adapted_from: baseRecipe?.id || baseName, original_name: baseName } : {}),
    ...(appliedConstraints ? { appliedConstraints } : {}),
  }
}
