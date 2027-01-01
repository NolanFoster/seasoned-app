/**
 * Conservative, authored ingredient-role scaling for serving-count changes.
 *
 * Only exact ingredient names in this module's lexicon can be scaled. Unknown
 * lines remain byte-for-byte unchanged, and no model-provided role is read.
 */
import { formatQuantity, formatYield, parseServings, scaleIngredientLine } from './recipe-scale.js'

export const SERVING_SCALE_ROLES_MODEL_ID = 'serving-scale-roles-v1'
export const SERVING_SCALE_ROLES_FLAG = 'SERVING_SCALE_ROLES_V1'
export const SERVING_SCALE_ROLES_TABLE_VERSION = '1.0.0'

const STRUCTURAL_NAMES = new Set([
  // Starches and flour.
  'all purpose flour', 'ap flour', 'bread flour', 'cake flour', 'cornmeal', 'flour',
  'oat flour', 'pastry flour', 'self raising flour', 'self rising flour', 'semolina',
  'whole wheat flour', 'rice', 'brown rice', 'white rice', 'pasta', 'spaghetti',
  'noodles', 'oats', 'rolled oats', 'quinoa', 'barley', 'cornstarch',
  // Sugar and bulk sweeteners.
  'sugar', 'granulated sugar', 'white sugar', 'brown sugar', 'light brown sugar',
  'dark brown sugar', 'powdered sugar', 'confectioners sugar', 'maple syrup', 'honey',
  'molasses',
  // Fats and dairy.
  'butter', 'salted butter', 'unsalted butter', 'olive oil', 'vegetable oil',
  'canola oil', 'coconut oil', 'avocado oil', 'neutral oil', 'oil', 'ghee', 'lard',
  'shortening', 'milk', 'whole milk', 'skim milk', 'oat milk', 'soy milk',
  'coconut milk', 'cream', 'heavy cream', 'half and half', 'sour cream', 'yogurt',
  'greek yogurt', 'cheese', 'cheddar cheese', 'parmesan cheese',
  // Liquids explicitly treated as batch structure.
  'stock', 'broth', 'chicken stock', 'chicken broth', 'beef stock', 'beef broth',
  'vegetable stock', 'vegetable broth', 'bone broth', 'water',
  // Common produce, legumes, and non-protein structural ingredients. Exact
  // entries only: these are not substring or fuzzy matches.
  'artichoke', 'arugula', 'asparagus', 'avocado', 'banana', 'bell pepper',
  'beet', 'broccoli', 'brussels sprout', 'cabbage', 'carrot', 'cauliflower',
  'celery', 'corn', 'cucumber', 'eggplant', 'garlic', 'green bean', 'green onion',
  'jalapeno', 'kale', 'leek', 'lemon', 'lime', 'mushroom', 'onion', 'orange',
  'parsnip', 'pea', 'potato', 'pumpkin', 'radish', 'spinach', 'squash', 'sweet potato',
  'tomato', 'zucchini', 'apple', 'berry', 'blueberry', 'cherry', 'grape', 'pear',
  'peach', 'plum', 'strawberry', 'raspberry', 'blackberry', 'chickpea', 'lentil',
  'bean', 'black bean', 'kidney bean', 'white bean', 'tofu',
  // Explicitly listed variants used in recipe text.
  'all purpose wheat flour', 'yellow onion', 'red onion', 'white onion',
  'red bell pepper', 'green bell pepper', 'yellow bell pepper', 'roma tomato',
  'canned tomato', 'diced tomato', 'crushed tomato', 'frozen pea', 'frozen corn',
])

const PROTEIN_MASS_NAMES = new Set([
  'beef', 'ground beef', 'steak', 'chicken', 'chicken breast', 'chicken thigh',
  'ground chicken', 'turkey', 'ground turkey', 'turkey breast', 'pork', 'pork chop',
  'ground pork', 'ham', 'lamb', 'ground lamb', 'salmon', 'cod', 'tuna', 'shrimp',
  'prawn', 'fish', 'white fish', 'sausage', 'bacon',
])

const POTENT_NAMES = new Set([
  'salt', 'table salt', 'kosher salt', 'sea salt', 'flaky salt', 'flaky sea salt',
  'fleur de sel', 'cayenne', 'cayenne pepper', 'ground cayenne', 'black pepper',
  'ground black pepper', 'white pepper', 'ground white pepper', 'chili powder',
  'chile powder', 'chilli powder', 'chili flakes', 'red pepper flakes',
  'crushed red pepper', 'dried chili', 'dried chile', 'ground cumin', 'cumin',
  'ground coriander', 'coriander', 'paprika', 'smoked paprika', 'ground turmeric',
  'turmeric', 'ground ginger', 'ginger powder', 'ground cinnamon', 'cinnamon',
  'ground nutmeg', 'nutmeg', 'ground allspice', 'allspice', 'ground cardamom',
  'cardamom', 'ground cloves', 'clove spice', 'ground mustard', 'mustard powder',
  'vanilla extract', 'baking powder', 'baking soda', 'instant yeast', 'active dry yeast',
  'dry yeast', 'cream of tartar', 'ground spice', 'ground spices',
])

const FIXED_NAMES = new Set([
  'bay leaf', 'bay leaves', 'cinnamon stick', 'cinnamon sticks', 'whole cinnamon stick',
  'whole cinnamon sticks', 'star anise', 'whole nutmeg',
])

const LEADING_QUANTITY = /^\s*(?:\d+\s+\d+\s*\/\s*\d+|\d+\s*\/\s*\d+|\d+(?:\.\d+)?|[¼½¾⅓⅔⅛⅜⅝⅞])(?:\s*[-–]\s*(?:\d+\s*\/\s*\d+|\d+(?:\.\d+)?|[¼½¾⅓⅔⅛⅜⅝⅞]))?\s*/i
const LEADING_UNITS = new Set([
  'bag', 'bags', 'bottle', 'bottles', 'box', 'boxes', 'can', 'cans', 'cup', 'cups', 'c',
  'g', 'gram', 'grams', 'kg', 'kilogram', 'kilograms', 'lb', 'lbs', 'pound', 'pounds',
  'oz', 'ounce', 'ounces', 'tbsp', 'tablespoon', 'tablespoons', 'tsp', 'teaspoon',
  'teaspoons', 'ml', 'milliliter', 'milliliters', 'l', 'liter', 'liters', 'pinch',
  'pinches', 'bunch', 'bunches', 'clove', 'cloves', 'slice', 'slices', 'piece',
  'pieces', 'sprig', 'sprigs', 'stick', 'sticks', 'jar', 'jars', 'package', 'packages',
  'pkg', 'dozen', 'doz',
])
const MASS_UNITS = new Set(['g', 'gram', 'grams', 'kg', 'kilogram', 'kilograms', 'lb', 'lbs', 'pound', 'pounds', 'oz', 'ounce', 'ounces'])

const FRACTIONS = Object.freeze({
  '¼': 0.25,
  '½': 0.5,
  '¾': 0.75,
  '⅓': 1 / 3,
  '⅔': 2 / 3,
  '⅛': 0.125,
  '⅜': 0.375,
  '⅝': 0.625,
  '⅞': 0.875,
})

function normalizeName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('en-US')
    .replace(/[’']/g, '')
    .replace(/[-–—]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function matchesExactName(lexicon, name) {
  if (lexicon.has(name)) return true
  const singularCandidates = []
  if (name.endsWith('ies') && name.length > 3) singularCandidates.push(`${name.slice(0, -3)}y`)
  if (name.endsWith('oes') && name.length > 3) singularCandidates.push(name.slice(0, -2))
  if (name.endsWith('es') && name.length > 2) singularCandidates.push(name.slice(0, -2))
  if (name.endsWith('s') && name.length > 1) singularCandidates.push(name.slice(0, -1))
  return singularCandidates.some((candidate) => lexicon.has(candidate))
}

function rawLineFor(ingredient) {
  if (typeof ingredient === 'string') return ingredient
  if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)) return ''
  if (typeof ingredient.raw === 'string' && ingredient.raw.trim()) return ingredient.raw
  const name = ingredient.name || ingredient.ingredient || ingredient.item || ingredient.text || ingredient.label || ''
  const quantity = ingredient.quantity ?? ingredient.amount
  const unit = ingredient.unit || ingredient.measure || ''
  if (quantity !== null && quantity !== undefined && String(quantity).trim()) {
    return `${quantity}${unit ? ` ${unit}` : ''}${name ? ` ${name}` : ''}`.trim()
  }
  return String(name)
}

function nameFor(ingredient, raw) {
  if (ingredient && typeof ingredient === 'object' && !Array.isArray(ingredient)) {
    const explicitName = ingredient.name || ingredient.ingredient || ingredient.item || ingredient.text || ingredient.label
    if (typeof explicitName === 'string' && explicitName.trim()) return normalizeName(explicitName)
  }
  let rest = String(raw || '').replace(LEADING_QUANTITY, '')
  const unitMatch = rest.match(/^\s*([a-z]+)\.?\b\s*/i)
  if (unitMatch && LEADING_UNITS.has(unitMatch[1].toLocaleLowerCase('en-US'))) {
    rest = rest.slice(unitMatch[0].length)
  }
  rest = rest.replace(/^\s*of\s+/i, '')
  // Prep notes after a comma do not change the exact ingredient identity.
  rest = rest.replace(/,\s*(?:finely\s+|roughly\s+|thinly\s+|coarsely\s+|freshly\s+)?(?:chopped|minced|diced|sliced|grated|shredded|crushed|peeled|melted|softened|drained|rinsed|divided)\b.*$/i, '')
  rest = rest.replace(/\s*\([^)]*\)\s*/g, ' ')
  return normalizeName(rest)
}

function parseAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  const text = String(value ?? '').trim().replace(/([0-9])([¼½¾⅓⅔⅛⅜⅝⅞])/g, '$1 $2')
  if (FRACTIONS[text] !== undefined) return FRACTIONS[text]
  const mixed = text.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/)
  if (mixed && Number(mixed[3]) !== 0) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3])
  const fraction = text.match(/^(\d+)\s*\/\s*(\d+)$/)
  if (fraction && Number(fraction[2]) !== 0) return Number(fraction[1]) / Number(fraction[2])
  const valueNumber = Number(text)
  return Number.isFinite(valueNumber) && valueNumber > 0 ? valueNumber : null
}

const UNIT_FORMS = Object.freeze({
  bag: ['bag', 'bags'], bottle: ['bottle', 'bottles'], box: ['box', 'boxes'], can: ['can', 'cans'],
  cup: ['cup', 'cups'], gram: ['gram', 'grams'], kilogram: ['kilogram', 'kilograms'],
  pound: ['pound', 'pounds'], ounce: ['ounce', 'ounces'], tablespoon: ['tablespoon', 'tablespoons'],
  teaspoon: ['teaspoon', 'teaspoons'], pinch: ['pinch', 'pinches'], bunch: ['bunch', 'bunches'],
  clove: ['clove', 'cloves'], slice: ['slice', 'slices'], piece: ['piece', 'pieces'],
  sprig: ['sprig', 'sprigs'], stick: ['stick', 'sticks'], jar: ['jar', 'jars'],
})

function normalizeScaledUnit(line) {
  const quantityMatch = String(line).match(/^(\d+(?:\s+\d+\/\d+|\s*\/\s*\d+)?)([\s\S]*)$/)
  if (!quantityMatch || /[-–]/.test(quantityMatch[1])) return line
  const amount = parseAmount(quantityMatch[1])
  const unitMatch = quantityMatch[2].match(/^(\s*)([a-z]+)(\.?)(?=\s|$)/i)
  if (amount === null || !unitMatch) return line
  const forms = Object.values(UNIT_FORMS).find(([singular, plural]) => {
    const unit = unitMatch[2].toLocaleLowerCase('en-US')
    return unit === singular || unit === plural
  })
  if (!forms) return line
  const desired = amount > 1 ? forms[1] : forms[0]
  return `${quantityMatch[1]}${unitMatch[1]}${desired}${unitMatch[3]}${quantityMatch[2].slice(unitMatch[0].length)}`
}

function scaleObjectIngredient(ingredient, factor) {
  const quantityKey = ingredient.quantity !== undefined ? 'quantity' : ingredient.amount !== undefined ? 'amount' : null
  if (!quantityKey) return { line: ingredient, scaled: false }
  const rawAmount = ingredient[quantityKey]
  const unit = ingredient.unit || ingredient.measure || ''
  const name = ingredient.name || ingredient.ingredient || ingredient.item || ingredient.text || ingredient.label || ''
  const rangeParts = String(rawAmount).split(/\s*[-–]\s*/)
  if (rangeParts.length > 2) return { line: ingredient, scaled: false }
  const amounts = rangeParts.map(parseAmount)
  if (amounts.some((amount) => amount === null)) return { line: ingredient, scaled: false }
  const formatted = amounts.map((amount) => formatQuantity(amount * factor))
  if (formatted.some((amount) => amount === null)) return { line: ingredient, scaled: false }
  const nextQuantity = formatted.join('–')
  const next = { ...ingredient, [quantityKey]: typeof rawAmount === 'number' ? amounts[0] * factor : nextQuantity }
  if (ingredient.quantity !== undefined && ingredient.amount !== undefined) {
    next.amount = typeof ingredient.amount === 'number' ? amounts[0] * factor : nextQuantity
  }
  if (typeof ingredient.raw === 'string' && ingredient.raw.trim()) {
    const scaledRaw = scaleIngredientLine(ingredient.raw, factor)
    if (scaledRaw.scaled) next.raw = scaledRaw.line
  }
  return { line: next, scaled: true }
}

function hasFixedMeasure(raw, name) {
  if (/\b(?:pinch|pinches|to taste|for serving|as needed)\b/i.test(raw)) return true
  return FIXED_NAMES.has(name)
}

function isProteinMassLine(name, ingredient, raw) {
  if (!matchesExactName(PROTEIN_MASS_NAMES, name)) return false
  let unit = ''
  if (ingredient && typeof ingredient === 'object') unit = ingredient.unit || ingredient.measure || ''
  if (!unit) {
    const rest = String(raw || '').replace(LEADING_QUANTITY, '').trim()
    unit = rest.match(/^([a-z]+)\.?\b/i)?.[1] || ''
  }
  return MASS_UNITS.has(String(unit).toLocaleLowerCase('en-US'))
}

/** Resolve the serving-scaling mode. Unrecognized values fail closed to off. */
export function getServingScaleRolesMode(envOrValue) {
  const raw = envOrValue && typeof envOrValue === 'object'
    ? envOrValue[SERVING_SCALE_ROLES_FLAG]
      ?? envOrValue.serving_scale_roles_v1
      ?? envOrValue.servingScaleRolesV1
    : envOrValue
  const value = String(raw ?? '').trim().toLocaleLowerCase('en-US')
  if (value === 'shadow') return 'shadow'
  if (['1', 'true', 'on', 'enabled'].includes(value)) return 'on'
  return 'off'
}

/** Classify one ingredient by exact authored name; role fields supplied by callers are ignored. */
export function classifyServingScaleRole(ingredient) {
  const raw = rawLineFor(ingredient)
  const name = nameFor(ingredient, raw)
  if (hasFixedMeasure(raw, name)) return { role: 'fixed', scale_basis: 'fixed' }
  if (matchesExactName(POTENT_NAMES, name)) return { role: 'potent', scale_basis: 'not_scaled_potent' }
  if (matchesExactName(PROTEIN_MASS_NAMES, name)) {
    return isProteinMassLine(name, ingredient, raw)
      ? { role: 'structural', scale_basis: 'linear_structural' }
      : { role: 'unlocked', scale_basis: 'unlocked', reason: 'protein_mass_unit_unparsed' }
  }
  if (matchesExactName(STRUCTURAL_NAMES, name)) return { role: 'structural', scale_basis: 'linear_structural' }
  return { role: 'unlocked', scale_basis: 'unlocked', reason: name ? 'name_not_in_lexicon' : 'name_unparsed' }
}

function sourceServingsFor(recipe) {
  return parseServings(recipe?.recipe_yield ?? recipe?.recipeYield ?? recipe?.yield ?? recipe?.servings)
}

function unchangedResult(recipe, { reason, tableVersion, sourceServings = null, targetServings = null } = {}) {
  const servingScale = {
    model_id: SERVING_SCALE_ROLES_MODEL_ID,
    table_version: tableVersion,
    applied: false,
    status: reason,
    source_servings: sourceServings,
    target_servings: targetServings,
    scale_factor: null,
    yield_stamped: false,
    lines: [],
  }
  return { ok: false, applied: false, factor: null, recipe, lineResults: [], servingScale, reason }
}

/**
 * Scale only recipe lines whose role and quantity are both locked by v1.
 * Potent/fixed lines keep their listed quantity. Unknown lines are never guessed.
 */
export function scaleRecipeToServings({ recipe, targetServings, tableVersion = SERVING_SCALE_ROLES_TABLE_VERSION } = {}) {
  const table = typeof tableVersion === 'string' && tableVersion.trim()
    ? tableVersion.trim()
    : SERVING_SCALE_ROLES_TABLE_VERSION
  const sourceServings = sourceServingsFor(recipe)
  const target = Number(targetServings)
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)
      || !sourceServings || !Number.isFinite(target) || target < 1 || target > 48) {
    return unchangedResult(recipe, { reason: 'invalid_servings', tableVersion: table, sourceServings, targetServings: Number.isFinite(target) ? target : null })
  }

  const factor = target / sourceServings
  const ingredients = Array.isArray(recipe.ingredients) ? recipe.ingredients : []
  const lineResults = []
  const nextIngredients = ingredients.map((ingredient, index) => {
    const classification = classifyServingScaleRole(ingredient)
    if (classification.role !== 'structural') {
      lineResults.push({ index, ...classification, scaled: false, scale_factor: null })
      return ingredient
    }

    const scaled = typeof ingredient === 'string'
      ? (() => {
        const result = scaleIngredientLine(ingredient, factor)
        return result.scaled ? { ...result, line: normalizeScaledUnit(result.line) } : result
      })()
      : scaleObjectIngredient(ingredient, factor)
    if (!scaled.scaled) {
      lineResults.push({ index, role: 'unlocked', scale_basis: 'unlocked', reason: 'quantity_unparsed', scaled: false, scale_factor: null })
      return ingredient
    }
    lineResults.push({ index, ...classification, scaled: true, scale_factor: factor })
    return scaled.line
  })

  const counts = lineResults.reduce((totals, line) => {
    totals[line.role] = (totals[line.role] || 0) + 1
    if (line.scaled) totals.structural_scaled += 1
    return totals
  }, { structural: 0, potent: 0, fixed: 0, unlocked: 0, structural_scaled: 0 })
  const noUnlockedLines = counts.unlocked === 0
  const noPotentLines = counts.potent === 0
  const applied = counts.structural_scaled > 0 && noUnlockedLines && noPotentLines
  const status = counts.unlocked > 0
    ? 'unlocked_lines'
    : counts.potent > 0
      ? 'structural_scaled_potent_not_scaled'
      : counts.structural_scaled > 0
        ? 'applied'
        : 'no_structural_lines'
  const yieldStamped = applied
  const nextRecipe = { ...recipe, ingredients: nextIngredients }
  if (yieldStamped) {
    const originalYield = recipe.recipe_yield ?? recipe.recipeYield ?? recipe.yield ?? recipe.servings
    nextRecipe.recipe_yield = formatYield(originalYield, target)
    if (Object.hasOwn(recipe, 'servings')) nextRecipe.servings = target
  }
  const servingScale = {
    model_id: SERVING_SCALE_ROLES_MODEL_ID,
    table_version: table,
    applied,
    status,
    source_servings: sourceServings,
    target_servings: target,
    scale_factor: factor,
    yield_stamped: yieldStamped,
    counts,
    lines: lineResults,
  }
  nextRecipe.servingScale = servingScale
  return { ok: true, applied, factor, recipe: nextRecipe, lineResults, servingScale, reason: applied ? null : status }
}

/** Build privacy-safe counters for optional shadow telemetry; never include ingredient text. */
export function summarizeServingScaleRoles(result) {
  const counts = { structural: 0, structural_scaled: 0, potent: 0, fixed: 0, unlocked: 0 }
  for (const line of Array.isArray(result?.lineResults) ? result.lineResults : []) {
    if (Object.hasOwn(counts, line.role)) counts[line.role] += 1
    if (line.role === 'structural' && line.scaled) counts.structural_scaled += 1
  }
  return {
    model_id: SERVING_SCALE_ROLES_MODEL_ID,
    table_version: result?.servingScale?.table_version || SERVING_SCALE_ROLES_TABLE_VERSION,
    applied: Boolean(result?.applied),
    status: result?.servingScale?.status || result?.reason || 'unavailable',
    source_servings: result?.servingScale?.source_servings ?? null,
    target_servings: result?.servingScale?.target_servings ?? null,
    scale_factor: Number.isFinite(result?.factor) ? result.factor : null,
    counts,
  }
}
