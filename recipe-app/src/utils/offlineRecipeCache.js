/**
 * Local offline cache for full recipe objects so saved, viewed, and planned
 * recipes remain searchable and readable without a network connection.
 */

const CACHE_KEY = 'seasoned_cached_recipes'
const MAX_CACHED_RECIPES = 50

export function offlineRecipeCacheKey(userId) {
  const scope = userId ? String(userId).trim() : ''
  return scope ? `${CACHE_KEY}::${scope}` : CACHE_KEY
}

function readRawCache(userId = null) {
  if (typeof localStorage === 'undefined') return []
  try {
    const parsed = JSON.parse(localStorage.getItem(offlineRecipeCacheKey(userId)) || '[]')
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === 'object' && r.name) : []
  } catch {
    return []
  }
}

function writeRawCache(recipes, userId = null) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(offlineRecipeCacheKey(userId), JSON.stringify(recipes.slice(0, MAX_CACHED_RECIPES)))
  } catch {
    // Best-effort storage (quota exceeded or private browsing)
  }
}

function recipeIdentity(recipe) {
  if (!recipe || typeof recipe !== 'object') return ''
  if (recipe.id) return `id:${String(recipe.id)}`
  if (recipe.name) return `name:${String(recipe.name).trim().toLowerCase()}`
  return ''
}

/**
 * Returns cached recipes ordered most-recently-cached first.
 * @param {string|null} [userId]
 * @returns {Array<Object>}
 */
export function getCachedRecipes(userId = null) {
  return readRawCache(userId)
}

/**
 * Inserts or updates a single recipe in the offline cache.
 * @param {Object} recipe
 * @param {string|null} [userId]
 */
export function cacheRecipe(recipe, userId = null) {
  if (!recipe || typeof recipe !== 'object' || !recipe.name) return
  cacheRecipes([recipe], userId)
}

/**
 * Inserts or updates multiple recipes in the offline cache.
 * @param {Array<Object>} recipes
 * @param {string|null} [userId]
 */
export function cacheRecipes(recipes, userId = null) {
  if (!Array.isArray(recipes) || recipes.length === 0) return
  const existing = readRawCache(userId)
  const byIdentity = new Map()

  for (const item of recipes) {
    if (!item || typeof item !== 'object' || !item.name) continue
    const key = recipeIdentity(item)
    if (!key) continue
    byIdentity.set(key, item)
  }

  for (const item of existing) {
    const key = recipeIdentity(item)
    if (!key || byIdentity.has(key)) continue
    byIdentity.set(key, item)
  }

  writeRawCache(Array.from(byIdentity.values()).slice(0, MAX_CACHED_RECIPES), userId)
}

/**
 * Searches cached recipes plus any caller-supplied recipes (e.g. recentRecipes,
 * mealPlan, upNext) by substring match on name, description, or ingredients.
 *
 * @param {string} query
 * @param {Array<Object>} extraRecipes
 * @param {string|null} [userId]
 * @returns {Array<Object>}
 */
export function searchCachedRecipes(query, extraRecipes = [], userId = null) {
  const normalized = String(query || '').trim().toLowerCase()
  if (normalized.length < 2) return []

  const seenIds = new Set()
  const seenNames = new Set()
  const pool = []

  const addCandidate = (recipe) => {
    if (!recipe || typeof recipe !== 'object' || !recipe.name) return
    const idKey = recipe.id ? String(recipe.id) : ''
    const nameKey = String(recipe.name).trim().toLowerCase()
    if ((idKey && seenIds.has(idKey)) || seenNames.has(nameKey)) return
    if (idKey) seenIds.add(idKey)
    seenNames.add(nameKey)
    pool.push(recipe)
  }

  for (const r of readRawCache(userId)) addCandidate(r)
  if (Array.isArray(extraRecipes)) {
    for (const r of extraRecipes) addCandidate(r)
  }

  return pool.filter((recipe) => {
    if (String(recipe.name || '').toLowerCase().includes(normalized)) return true
    if (String(recipe.description || '').toLowerCase().includes(normalized)) return true
    if (Array.isArray(recipe.ingredients)) {
      return recipe.ingredients.some((ing) => {
        const text = typeof ing === 'string' ? ing : ing?.name || ''
        return String(text).toLowerCase().includes(normalized)
      })
    }
    return false
  })
}

/**
 * Collects unique recipes scheduled in a mealPlan object and upNext list.
 * @param {Object} mealPlan
 * @param {Array<Object>} upNext
 * @returns {Array<Object>}
 */
export function collectPlannedRecipes(mealPlan = {}, upNext = []) {
  const collected = []
  if (mealPlan && typeof mealPlan === 'object') {
    Object.values(mealPlan).forEach((day) => {
      if (!day || typeof day !== 'object') return
      Object.values(day).forEach((slot) => {
        if (Array.isArray(slot)) collected.push(...slot)
      })
    })
  }
  if (Array.isArray(upNext)) {
    collected.push(...upNext)
  }
  return collected
}
