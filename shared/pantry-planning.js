/*
 * Deterministic pantry/planner helpers shared by the browser and workers.
 *
 * Pantry matching is deliberately conservative: a match must share a
 * meaningful ingredient token (or a known alias), and expired inventory never
 * satisfies a grocery line. This keeps a fuzzy convenience feature from
 * silently hiding an item the cook still needs to buy.
 */

import {
  getServingScaleRolesMode,
  scaleRecipeToServings,
  summarizeServingScaleRoles,
} from './serving-scale-roles-v1.js'
import {
  LEADING_AMOUNT_RE,
  NUMBER_PATTERN,
  STOP_WORDS,
  UNIT_ALIASES,
  aliasPhrase,
  ingredientNamesMatch,
  singularizeToken,
} from './ingredient-match.js'

export {
  canonicalIngredientAlternatives,
  canonicalIngredientKey,
  findPossibleDuplicates,
  ingredientMatchKind,
  ingredientNamesMatch,
  splitIngredientAlternatives,
} from './ingredient-match.js'

const UNIT_TOKENS = new Set(Object.keys(UNIT_ALIASES))

// These ingredients are normally tracked as kitchen supplies rather than
// consumed inventory. A caller can opt a name back in with `trackedStaples`
// when a household keeps measured stock (for example, a baker tracking salt).
export const PANTRY_LEDGER_STAPLES = Object.freeze(['salt', 'water', 'ice', 'pepper'])

function asText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return String(value.name || value.ingredient || value.text || '')
  return String(value)
}

function parseNumber(value) {
  const text = String(value).trim()
  const unicode = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875 }
  if (unicode[text] !== undefined) return unicode[text]
  const mixed = text.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/)
  if (mixed && Number(mixed[3]) !== 0) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3])
  const fraction = text.match(/^(\d+)\s*\/\s*(\d+)$/)
  if (fraction && Number(fraction[2]) !== 0) return Number(fraction[1]) / Number(fraction[2])
  const number = Number(text)
  return Number.isFinite(number) ? number : null
}

/*
 * Normalization is pure and runs O(items x lines) times during grocery
 * grounding and pantry classification, so the same handful of strings is
 * normalized over and over. Memoize it, bounded so a long-lived isolate cannot
 * grow the cache without limit.
 */
const NORMALIZED_NAME_CACHE = new Map()
const NORMALIZED_NAME_CACHE_LIMIT = 5000

/** Return a stable, quantity-free ingredient name for fuzzy matching. */
export function isPantryLedgerStaple(value, { trackedStaples = [] } = {}) {
  const name = normalizeIngredientName(value)
  if (!name) return false
  const tracked = new Set((Array.isArray(trackedStaples) ? trackedStaples : [])
    .map((item) => normalizeIngredientName(item))
    .filter(Boolean))
  return PANTRY_LEDGER_STAPLES.includes(name) && !tracked.has(name)
}

export function normalizeIngredientName(value) {
  const cacheKey = typeof value === 'string' ? value : null
  if (cacheKey !== null) {
    const cached = NORMALIZED_NAME_CACHE.get(cacheKey)
    if (cached !== undefined) return cached
  }
  const normalized = computeNormalizedIngredientName(value)
  if (cacheKey !== null) {
    if (NORMALIZED_NAME_CACHE.size >= NORMALIZED_NAME_CACHE_LIMIT) NORMALIZED_NAME_CACHE.clear()
    NORMALIZED_NAME_CACHE.set(cacheKey, normalized)
  }
  return normalized
}

function computeNormalizedIngredientName(value) {
  let text = asText(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[()\[\]{},;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  text = text.replace(LEADING_AMOUNT_RE, '')
  const words = text.split(/\s+/)
  while (words.length && UNIT_TOKENS.has(words[0])) words.shift()
  text = aliasPhrase(words.join(' ')).replace(/\s+/g, ' ').trim()
  return text.split(' ').map(singularizeToken).filter((token) => !STOP_WORDS.has(token)).join(' ')
}

/** Parse a grocery/pantry quantity while preserving the unit for safe comparison. */
export function parsePantryQuantity(value, unit = '') {
  if (value === null || value === undefined || value === '') return { amount: null, unit: null }
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? { amount: value, unit: UNIT_ALIASES[String(unit).toLowerCase()] || null } : { amount: null, unit: null }
  const text = String(value).trim()
  const match = text.match(new RegExp(`^(${NUMBER_PATTERN})\\s*([a-zA-Z]+)?`, 'i'))
  if (!match) return { amount: null, unit: null }
  const parsed = parseNumber(match[1])
  if (parsed === null || parsed < 0) return { amount: null, unit: null }
  const parsedUnit = (match[2] || unit || '').toLowerCase()
  return { amount: parsed, unit: UNIT_ALIASES[parsedUnit] || null }
}

/** Parse an ingredient line into a matchable name and optional amount. */
export function parsePantryIngredient(value) {
  if (value && typeof value === 'object') {
    const rawName = value.name || value.ingredient || value.text || ''
    const embedded = parsePantryIngredient(rawName)
    const hasQuantity = value.quantity !== undefined || value.amount !== undefined || value.unit !== undefined
    if (!hasQuantity) return embedded
    const quantity = parsePantryQuantity(value.quantity ?? value.amount, value.unit || '')
    return {
      raw: asText(value).trim(),
      name: embedded.name,
      amount: quantity.amount ?? embedded.amount,
      unit: quantity.unit || embedded.unit,
    }
  }
  const raw = asText(value).trim()
  const match = raw.match(LEADING_AMOUNT_RE)
  const amount = match ? parsePantryQuantity(match[1]) : { amount: null, unit: null }
  const rest = match ? raw.slice(match[0].length) : raw
  const unitMatch = rest.match(/^([a-zA-Z]+)\b\s*/)
  const unit = unitMatch && UNIT_TOKENS.has(unitMatch[1].toLowerCase())
    ? UNIT_ALIASES[unitMatch[1].toLowerCase()]
    : null
  const name = unitMatch && unit ? rest.slice(unitMatch[0].length) : rest
  return { raw, name: normalizeIngredientName(name), amount: amount.amount, unit: unit || amount.unit }
}

/**
 * Return true when two ingredient names are safely equivalent enough for a
 * grocery/pantry convenience match. Delegates to the canonical matcher in
 * ingredient-match.js, which drops brand prefixes and common qualifiers,
 * and treats "A or B" as alternatives (either one is enough).
 */
export function pantryNamesMatch(left, right) {
  return ingredientNamesMatch(left, right)
}

/**
 * Pantry expiry values are calendar dates, not UTC instants. Interpret them
 * in the cook's local timezone so an item remains usable through the end of
 * its selected day (the same contract used by the pantry date input).
 */
function localDateEndOfDay(value) {
  const match = String(value || '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day, 23, 59, 59, 999)
  // Date normalisation (for example, 2026-02-30 -> March 2) means the input
  // was not a real calendar date and should not affect pantry matching.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date
}

function isExpired(expiresOn, now = new Date()) {
  if (!expiresOn) return false
  const expiry = localDateEndOfDay(expiresOn)
  return expiry !== null && expiry.getTime() < now.getTime()
}

/** Return whether a pantry record is past its expiry date. */
export function isPantryItemExpired(item, { now = new Date() } = {}) {
  return isExpired(item?.expiresOn || item?.expires_on, now)
}

function compatibleUnits(left, right) {
  if (!left && !right) return true
  if (!left || !right) return false
  if (left === right) return true
  const mass = new Set(['g', 'kg', 'oz', 'lb'])
  const volume = new Set(['ml', 'l', 'tsp', 'tbsp', 'cup'])
  return (mass.has(left) && mass.has(right)) || (volume.has(left) && volume.has(right))
}

const MASS_UNITS = new Set(['g', 'kg', 'oz', 'lb'])
const VOLUME_UNITS = new Set(['ml', 'l', 'tsp', 'tbsp', 'cup'])

// Units that name a package of unknown size. Count units (piece, clove, slice) are deliberately
// absent: one egg says nothing about how much of it a "100 g" request needs.
const CONTAINER_UNITS = new Set([
  'bottle', 'jar', 'can', 'box', 'bag', 'package', 'pkg', 'carton', 'tub', 'tube', 'jug', 'container', 'pouch', 'tin',
])

function isContainerUnit(rawUnit) {
  const unit = String(rawUnit || '').trim().toLowerCase().replace(/s$/, '')
  return CONTAINER_UNITS.has(unit)
}

/**
 * Stock held as a container ("1 bottle", "1 jar") cannot be compared with a measured request
 * ("1/2 cup"), but any whole container holds at least a small amount. True when the request is a
 * spoonful-to-a-cup volume or up to ~100 g, which a stocked bottle or jar covers; larger or
 * unclear requests, and count units, still need a real quantity check.
 */
function containerCoversSmallMeasure(grocery, pantry, pantryRawUnit) {
  // A partly used container ("0.01 bottle") may hold next to nothing, so only whole containers count.
  if (pantry.amount === null || pantry.amount < 1 || grocery.amount === null) return false
  if (!isContainerUnit(pantryRawUnit)) return false
  if (VOLUME_UNITS.has(grocery.unit)) {
    const ml = convertAmount(grocery.amount, grocery.unit, 'ml')
    return ml !== null && ml <= 240
  }
  if (MASS_UNITS.has(grocery.unit)) {
    const grams = convertAmount(grocery.amount, grocery.unit, 'g')
    return grams !== null && grams <= 100
  }
  return false
}

function convertAmount(amount, from, to) {
  if (amount === null || !from || !to || from === to) return amount
  const conversions = {
    g: { kg: 0.001, oz: 0.035273962, lb: 0.00220462 },
    kg: { g: 1000, oz: 35.273962, lb: 2.20462 },
    oz: { g: 28.3495, kg: 0.0283495, lb: 0.0625 },
    lb: { g: 453.592, kg: 0.453592, oz: 16 },
    ml: { l: 0.001, tsp: 0.202884, tbsp: 0.067628, cup: 0.00422675 },
    l: { ml: 1000, tsp: 202.884, tbsp: 67.628, cup: 4.22675 },
    tsp: { tbsp: 1 / 3, cup: 1 / 48, ml: 4.92892, l: 0.00492892 },
    tbsp: { tsp: 3, cup: 1 / 16, ml: 14.7868, l: 0.0147868 },
    cup: { tsp: 48, tbsp: 16, ml: 236.588, l: 0.236588 },
  }
  const multiplier = conversions[from]?.[to]
  return multiplier ? amount * multiplier : null
}

function itemName(item) {
  return item?.name || item?.ingredient || item?.text || ''
}

function pantryMatchesFor(groceryItem, pantryItems, now) {
  const rawName = groceryItem?.name || groceryItem?.ingredient || groceryItem
  const ingredient = parsePantryIngredient(rawName)
  // Match on the raw text, not the normalized name: normalization drops the "or"
  // between alternatives and the apostrophe that marks a brand ("Duke's").
  const wanted = asText(rawName)
  return (Array.isArray(pantryItems) ? pantryItems : []).filter((item) => {
    return item && !isExpired(item.expiresOn || item.expires_on, now) && pantryNamesMatch(wanted, itemName(item))
  }).map((item) => ({ item, ingredient }))
}

function formatAmount(amount) {
  if (amount === null || amount === undefined) return ''
  if (Math.abs(amount - Math.round(amount)) < 0.0001) return String(Math.round(amount))
  return String(Math.round(amount * 100) / 100)
}

/** Find the best non-expired pantry match for an ingredient. */
export function findPantryMatch(groceryItem, pantryItems, { now = new Date() } = {}) {
  const matches = pantryMatchesFor(groceryItem, pantryItems, now)
  if (!matches.length) return null
  const wanted = matches[0].ingredient
  return matches.sort((a, b) => {
    const aName = normalizeIngredientName(itemName(a.item))
    const bName = normalizeIngredientName(itemName(b.item))
    return Math.abs(aName.length - wanted.name.length) - Math.abs(bName.length - wanted.name.length)
  })[0].item
}

/** Render a grocery line's amount the way the UI shows it ("3 tablespoons"). */
function displayQuantity(item) {
  return `${String(item?.quantity ?? '').trim()} ${String(item?.unit ?? '').trim()}`.trim()
}

/**
 * Stable key for "the same amount written twice": canonical when the amount
 * parses ("3 tablespoons" and "3 tbsp" are one key), literal text otherwise.
 */
function quantityKey(item) {
  const parsed = parsePantryQuantity(item?.quantity, item?.unit)
  if (parsed.amount === null) return displayQuantity(item).toLowerCase()
  return `${parsed.amount}|${parsed.unit || ''}`
}

/**
 * Fold `extra`'s amount into `target`, which is already in the merged list.
 * Amounts are summed only when both sides parse to compatible units; anything
 * else is kept side by side ("1 can + 2 cups") so no requested amount is lost.
 */
function mergeQuantityInto(target, extra) {
  const targetText = displayQuantity(target)
  const extraText = displayQuantity(extra)
  if (!extraText) return
  if (!targetText) {
    target.quantity = extra.quantity ?? ''
    target.unit = extra.unit ?? ''
    return
  }

  const left = parsePantryQuantity(target.quantity, target.unit)
  const right = parsePantryQuantity(extra.quantity, extra.unit)
  if (left.amount !== null && right.amount !== null && compatibleUnits(left.unit, right.unit)) {
    const converted = left.unit && right.unit
      ? convertAmount(right.amount, right.unit, left.unit)
      : right.amount
    if (converted !== null) {
      target.quantity = `${formatAmount(left.amount + converted)}${left.unit ? ` ${left.unit}` : ''}`
      target.unit = ''
      return
    }
  }

  // Units that cannot be summed (a can plus a cup) stay visible as both parts.
  const parts = targetText.split(' + ')
  if (parts.includes(extraText)) return
  target.quantity = [...parts, extraText].join(' + ')
  target.unit = ''
}

/**
 * Collapse grocery lines naming the same ingredient into a single line.
 *
 * The aggregator prompt asks the LLM for one line per ingredient, but a small
 * instruct model still repeats an item inside a category and mirrors the same
 * lines under a second aisle ("unsalted butter 3 tbsp" and "4 tbsp" listed in
 * Dairy and again in Pantry Staples). Nothing downstream can tell those from
 * genuine lines, so collapse them here, before pantry classification.
 *
 * Matching is exact on the normalized name: the lenient token-overlap matcher
 * used for pantry lookups would fold "peanut butter" into "butter". The first
 * occurrence keeps its name, category and staple flag, so aisle order and the
 * buy/owned classification stay as the model intended.
 *
 * Amounts are summed, with one exception: an identical amount arriving from a
 * different category is a mirrored copy of a line already counted, and summing
 * it would double the quantity the cook has to buy. Repeats within one
 * category are still summed — there they are separate recipe lines the model
 * failed to combine.
 */
export function mergeDuplicateGroceryItems(items) {
  const merged = []
  const byName = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    const key = item && typeof item === 'object' && item.name
      ? normalizeIngredientName(item.name) || String(item.name).trim().toLowerCase()
      : ''
    if (!key) {
      merged.push(item)
      continue
    }

    const categoryKey = String(item.category ?? '').trim().toLowerCase()
    const existing = byName.get(key)
    if (!existing) {
      const copy = { ...item }
      byName.set(key, { item: copy, amountSources: new Map([[quantityKey(item), categoryKey]]) })
      merged.push(copy)
      continue
    }

    const amountKey = quantityKey(item)
    const seenIn = existing.amountSources.get(amountKey)
    if (seenIn !== undefined && seenIn !== categoryKey) continue

    mergeQuantityInto(existing.item, item)
    if (seenIn === undefined) existing.amountSources.set(amountKey, categoryKey)
  }
  return merged
}

/**
 * Mark generated grocery lines as buy, owned, or optional_staple. Quantities
 * are reduced only when both sides provide compatible numeric units. The
 * original requested quantity remains available for transparency.
 */
export function classifyGroceryItems(items, pantryItems, { now = new Date() } = {}) {
  return (Array.isArray(items) ? items : []).map((item) => {
    if (!item || typeof item !== 'object') return item
    const matches = pantryMatchesFor(item, pantryItems, now)
    const groceryQuantity = parsePantryQuantity(item.quantity, item.unit)
    let available = 0
    let hasMeasuredInventory = false
    let hasUnknownInventory = false
    let hasIncompatibleUnit = false
    let hasContainerCover = false
    const pantryItemIds = []
    for (const { item: pantryItem } of matches) {
      pantryItemIds.push(pantryItem.id)
      const pantryQuantity = parsePantryQuantity(pantryItem.quantity, pantryItem.unit)
      if (pantryQuantity.amount === null) {
        hasUnknownInventory = true
        continue
      }
      if (groceryQuantity.amount !== null && !compatibleUnits(groceryQuantity.unit, pantryQuantity.unit)) {
        if (containerCoversSmallMeasure(groceryQuantity, pantryQuantity, pantryItem.unit)) hasContainerCover = true
        else hasIncompatibleUnit = true
        continue
      }
      const converted = groceryQuantity.unit && pantryQuantity.unit
        ? convertAmount(pantryQuantity.amount, pantryQuantity.unit, groceryQuantity.unit)
        : pantryQuantity.amount
      if (converted !== null) {
        hasMeasuredInventory = true
        available += converted
      }
    }

    let inventoryStatus = 'buy'
    let missingQuantity = null
    if (matches.length && (hasUnknownInventory || hasContainerCover || groceryQuantity.amount === null)) {
      inventoryStatus = 'owned'
    } else if (matches.length && groceryQuantity.amount !== null && hasMeasuredInventory) {
      if (available + 0.0001 >= groceryQuantity.amount) inventoryStatus = 'owned'
      else {
        missingQuantity = groceryQuantity.amount - available
        inventoryStatus = 'buy'
      }
    } else if (matches.length && !hasIncompatibleUnit) {
      inventoryStatus = 'owned'
    } else if (item.optionalStaple || item.isStaple === true) {
      // Category names are aisle labels, not proof that an item is already
      // on hand. Trust the LLM's explicit staple marker so a specialty item
      // placed in "Pantry Staples" still appears in Buy.
      inventoryStatus = 'optional_staple'
    }

    const next = {
      ...item,
      inventoryStatus,
      pantryItemIds,
      requestedQuantity: item.requestedQuantity || item.quantity || '',
    }
    if (missingQuantity !== null) {
      next.pantryQuantity = `${formatAmount(available)}${groceryQuantity.unit ? ` ${groceryQuantity.unit}` : ''}`
      next.missingQuantity = `${formatAmount(missingQuantity)}${groceryQuantity.unit ? ` ${groceryQuantity.unit}` : ''}`
      next.quantity = next.missingQuantity
    } else if (matches.length) {
      next.pantryQuantity = item.quantity || 'On hand'
    }
    return next
  })
}

/** Return pantry items that expire today or within the next `days` days. */
export function getExpiringPantryItems(items, days = 7, { now = new Date() } = {}) {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  end.setDate(end.getDate() + Math.max(0, days))
  end.setHours(23, 59, 59, 999)
  return (Array.isArray(items) ? items : [])
    .filter((item) => {
      const expiry = localDateEndOfDay(item?.expiresOn || item?.expires_on)
      return expiry !== null && expiry >= start && expiry <= end
    })
    .sort((a, b) => String(a.expiresOn || a.expires_on).localeCompare(String(b.expiresOn || b.expires_on)))
}

/**
 * Build explicit, user-confirmable pantry operations for a completed recipe.
 * Unknown quantities are represented as remove operations because the user
 * has opted into consuming the item and cannot be given a safe numeric delta.
 */
export function buildPantryDepletionPlan(recipe, pantryItems, {
  now = new Date(),
  servingsCooked = null,
  trackedStaples = [],
  servingScaleRolesFlag = undefined,
  onServingScaleAudit = null,
} = {}) {
  const requirements = new Map()
  const recipeServings = Number(recipe?.servings || recipe?.recipe_yield || recipe?.yield || 0)
  const requestedServings = Number(servingsCooked)
  const servingScaleMode = getServingScaleRolesMode(servingScaleRolesFlag)
  const servingScaleResult = servingScaleMode === 'off'
    ? null
    : scaleRecipeToServings({ recipe, targetServings: servingsCooked })
  if (servingScaleMode === 'shadow' && servingScaleResult && typeof onServingScaleAudit === 'function') {
    try { onServingScaleAudit(summarizeServingScaleRoles(servingScaleResult)) } catch { /* audit callbacks must not affect pantry output */ }
  }
  const useRoleScaledLines = servingScaleMode === 'on' && servingScaleResult?.ok
  const scale = servingScaleMode === 'on'
    ? 1
    : Number.isFinite(requestedServings) && requestedServings > 0 && recipeServings > 0
      ? requestedServings / recipeServings
      : 1
  const recipeIngredients = useRoleScaledLines
    ? servingScaleResult.recipe.ingredients
    : Array.isArray(recipe?.ingredients) ? recipe.ingredients : []
  for (const ingredient of recipeIngredients) {
    const parsed = parsePantryIngredient(ingredient)
    if (!parsed.name || isPantryLedgerStaple(parsed.name, { trackedStaples })) continue
    if (parsed.amount !== null) parsed.amount *= scale

    const existing = requirements.get(parsed.name)
    if (!existing) {
      requirements.set(parsed.name, { ...parsed })
      continue
    }
    // Combine repeated recipe lines so an ingredient is never deducted twice
    // from the same pantry item. If quantities cannot be combined safely, keep
    // the requirement unmeasured and ask the user to confirm removing one item.
    if (existing.amount === null || parsed.amount === null || !compatibleUnits(existing.unit, parsed.unit)) {
      existing.amount = null
      existing.unit = null
      continue
    }
    const converted = existing.unit && parsed.unit
      ? convertAmount(parsed.amount, parsed.unit, existing.unit)
      : parsed.amount
    if (converted === null) {
      existing.amount = null
      existing.unit = null
    } else {
      existing.amount += converted
    }
  }

  const operations = []
  const operationByItem = new Map()
  const itemStates = new Map()

  function itemState(item) {
    const key = String(item.id)
    let state = itemStates.get(key)
    if (!state) {
      const parsed = parsePantryQuantity(item.quantity, item.unit)
      state = { remaining: parsed.amount, unit: parsed.unit, removed: false }
      itemStates.set(key, state)
    }
    return state
  }

  function addOperation(item, requirement, action, amount, unit, remainingQuantity) {
    const key = String(item.id)
    const existing = operationByItem.get(key)
    if (!existing) {
      const operation = {
        pantryItemId: item.id,
        ingredient: requirement.name,
        action,
        amount,
        unit,
        expectedQuantity: item.quantity ?? null,
      }
      if (remainingQuantity !== undefined) operation.remainingQuantity = remainingQuantity
      operationByItem.set(key, operation)
      operations.push(operation)
      return
    }

    // A pantry record can match more than one recipe line (for example,
    // "milk" and "coconut milk"). Keep one operation per record so the
    // completion UI and sequential API updates cannot apply stale deltas.
    if (existing.ingredient !== requirement.name && !existing.ingredient.split(' / ').includes(requirement.name)) {
      existing.ingredient = `${existing.ingredient} / ${requirement.name}`
    }
    if (action === 'remove' || existing.action === 'remove') {
      existing.action = 'remove'
      existing.amount = null
      existing.unit = null
      existing.remainingQuantity = null
      return
    }
    existing.amount = Math.round((existing.amount + amount) * 10000) / 10000
    existing.unit = existing.unit || unit
    existing.remainingQuantity = remainingQuantity
  }

  for (const requirement of requirements.values()) {
    if (requirement.amount !== null && requirement.amount <= 0) continue
    const matches = pantryMatchesFor({ name: requirement.name }, pantryItems, now)
      .filter(({ item }) => parsePantryQuantity(item.quantity, item.unit).amount !== 0)
      .sort((a, b) => {
        const aExpiry = a.item.expiresOn || a.item.expires_on
        const bExpiry = b.item.expiresOn || b.item.expires_on
        if (!aExpiry && !bExpiry) return 0
        if (!aExpiry) return 1
        if (!bExpiry) return -1
        return String(aExpiry).localeCompare(String(bExpiry))
      })
    if (!matches.length) continue

    // A recipe line without a measurable amount ("salt to taste", for
    // example) cannot produce a numeric delta. Removing one matched item is
    // deliberately explicit in the review UI rather than silently mutating it.
    if (requirement.amount === null) {
      const match = matches.find(({ item }) => !itemState(item).removed)?.item
      if (match) {
        itemState(match).removed = true
        addOperation(match, requirement, 'remove', null, null)
      }
      continue
    }

    let remainingNeed = requirement.amount
    let appliedMeasuredOperation = false
    for (const { item } of matches) {
      if (remainingNeed <= 0.0001) break
      const state = itemState(item)
      if (state.removed || state.remaining === null || !compatibleUnits(requirement.unit, state.unit)) continue
      const neededInPantryUnit = requirement.unit && state.unit
        ? convertAmount(remainingNeed, requirement.unit, state.unit)
        : remainingNeed
      if (neededInPantryUnit === null) continue

      const decrement = Math.min(state.remaining, neededInPantryUnit)
      if (decrement <= 0) continue
      const consumed = requirement.unit && state.unit
        ? convertAmount(decrement, state.unit, requirement.unit)
        : decrement
      if (consumed === null || consumed <= 0) continue

      state.remaining = Math.max(0, state.remaining - decrement)
      if (state.remaining <= 0.0001) {
        state.remaining = 0
        state.removed = true
      }
      remainingNeed -= consumed
      appliedMeasuredOperation = true
      addOperation(
        item,
        requirement,
        state.removed ? 'remove' : 'update',
        Math.round(decrement * 10000) / 10000,
        state.unit || requirement.unit || null,
        state.removed ? null : Math.round(state.remaining * 10000) / 10000,
      )
    }

    // Preserve the conservative behavior when an item matches by name but
    // has no usable quantity/unit: let the user approve removing it. The
    // state guard prevents that same record being removed again for another
    // matching ingredient.
    if (!appliedMeasuredOperation && matches.length > 0) {
      const match = matches.find(({ item }) => !itemState(item).removed)?.item
      if (match) {
        itemState(match).removed = true
        addOperation(match, requirement, 'remove', null, null)
      }
    }
  }
  return operations
}

export function formatPantryQuantity(value, unit = '') {
  const parsed = parsePantryQuantity(value, unit)
  if (parsed.amount === null) return String(value || '').trim()
  return `${formatAmount(parsed.amount)}${parsed.unit ? ` ${parsed.unit}` : ''}`
}
