/*
 * Canonical ingredient matching shared by the browser, the workers and the
 * Seasoned MCP server.
 *
 * One implementation answers "is this the same thing I already have?" for
 * pantry duplicate checks, grocery-list pantry coverage and recipe coverage, so
 * the app and MCP agree. A name is reduced to a canonical token set:
 *
 *   - leading amounts and units, prep notes after a comma ("garlic, minced"),
 *     and "to taste" style tails are dropped;
 *   - brand prefixes ("Duke's", "Hellmann's", "Kraft", "Trader Joe's") are dropped;
 *   - common qualifiers ("organic", "fresh", "large", "dry" before wine, ...)
 *     are dropped;
 *   - "A or B" names are split into alternatives. A name is covered when ANY
 *     alternative is covered, because the cook only needs one of them.
 *
 * Matching keeps the long-standing subset rule: a smaller token set covers a
 * larger one only when every one of its tokens is present ("white wine" covers
 * "dry white wine"; "red wine" does not cover "white wine"). That rule is
 * deliberately lenient about more-specific names, as it always has been.
 */

export const UNIT_ALIASES = {
  bag: 'bag', bags: 'bag', bottle: 'bottle', bottles: 'bottle', box: 'box', boxes: 'box',
  can: 'can', cans: 'can', cup: 'cup', cups: 'cup', c: 'cup',
  gram: 'g', grams: 'g', g: 'g', kilogram: 'kg', kilograms: 'kg', kg: 'kg',
  pound: 'lb', pounds: 'lb', lb: 'lb', lbs: 'lb', ounce: 'oz', ounces: 'oz', oz: 'oz',
  tablespoon: 'tbsp', tablespoons: 'tbsp', tbsp: 'tbsp', teaspoon: 'tsp', teaspoons: 'tsp', tsp: 'tsp',
  milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', ml: 'ml',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l', l: 'l',
  pinch: 'pinch', pinches: 'pinch', bunch: 'bunch', bunches: 'bunch',
  clove: 'clove', cloves: 'clove', slice: 'slice', slices: 'slice',
  piece: 'piece', pieces: 'piece', sprig: 'sprig', sprigs: 'sprig',
}

export const NUMBER_PATTERN = '(?:\\d+\\s+\\d+\\s*\\/\\s*\\d+|\\d+\\s*\\/\\s*\\d+|\\d+(?:\\.\\d+)?|\\.\\d+|[¼½¾⅓⅔⅛⅜⅝⅞])'
export const LEADING_AMOUNT_RE = new RegExp(`^\\s*(${NUMBER_PATTERN})(?:\\s*[-–]\\s*${NUMBER_PATTERN})?\\s*`, 'i')

export const INGREDIENT_ALIASES = new Map([
  ['scallion', 'green onion'], ['scallions', 'green onion'], ['green onions', 'green onion'],
  ['spring onion', 'green onion'], ['spring onions', 'green onion'],
  ['garbanzo bean', 'chickpea'], ['garbanzo beans', 'chickpea'], ['chickpeas', 'chickpea'],
  ['chiles', 'chili'], ['chile', 'chili'], ['chilies', 'chili'], ['chilli', 'chili'], ['chillies', 'chili'],
  ['tomatoes', 'tomato'], ['potatoes', 'potato'], ['onions', 'onion'], ['carrots', 'carrot'],
  ['lemons', 'lemon'], ['limes', 'lime'], ['apples', 'apple'], ['bananas', 'banana'],
  ['eggs', 'egg'], ['mushrooms', 'mushroom'], ['berries', 'berry'], ['strawberries', 'strawberry'],
])

export const STOP_WORDS = new Set(['a', 'an', 'and', 'of', 'or', 'the', 'to', 'for', 'with', 'divided', 'as', 'needed'])

const UNIT_TOKENS = new Set(Object.keys(UNIT_ALIASES).concat(['dozen', 'doz', 'jar', 'jars', 'package', 'packages', 'pkg', 'stick', 'sticks']))

export function singularizeToken(token) {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1)
  return token
}

export function aliasPhrase(value) {
  let result = value
  for (const [from, to] of INGREDIENT_ALIASES) {
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    result = result.replace(new RegExp(`\\b${escaped}\\b`, 'g'), to)
  }
  return result
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * Brand names that are not possessive ("Kraft", "Land O'Lakes"), written as
 * apostrophe-free lower-case phrases. Only dropped as a *prefix* of a name, so
 * "san marzano tomatoes" or "pacific cod" are never touched. Possessive brands
 * ("Duke's", "Hellmann's", "Trader Joe's") are handled generically.
 */
const BRAND_PREFIXES = [
  'heinz', 'kraft', 'best foods', 'land o lakes', 'land olakes', 'pillsbury', 'gold medal', 'king arthur', 'bertolli', 'barilla',
  'mccormick', 'morton', 'diamond crystal', 'domino', 'philadelphia', 'tillamook', 'kerrygold', 'organic valley',
  'oatly', 'chobani', 'fage', 'dannon', 'yoplait', 'ragu', 'prego', 'classico', 'goya', 'old el paso', 'ortega',
  'rotel', 'ro tel', 'del monte', 'dole', 'green giant', 'birds eye', 'great value', 'kirkland signature', 'kirkland',
  'trader joes', 'whole foods market', 'whole foods 365', '365', 'good and gather', 'simply organic', 'swanson',
  'progresso', 'knorr', 'kikkoman', 'lea and perrins', 'cholula', 'tabasco', 'sir kensington', 'hormel',
  'oscar mayer', 'sargento', 'cabot', 'cento', 'quaker', 'kellogg', 'general mills', 'betty crocker',
  'duncan hines', 'nestle', 'hershey', 'ghirardelli', 'lindt', 'el pato', 'frank red hot', 'franks red hot',
  'bobs red mill', 'newmans own', 'blue plate', 'hidden valley', 'skippy', 'jif', 'crisco', 'wesson', 'pam',
  'smucker', 'welch', 'sun maid', 'ocean spray', 'planters', 'nutella', 'sriracha huy fong', 'huy fong',
].map((phrase) => phrase.split(' '))

/** Possessives that are part of the ingredient's name, not a brand. */
const NON_BRAND_POSSESSIVES = new Set([
  'bakers', 'farmers', 'confectioners', 'devils', 'birds', 'shepherds', 'cooks', 'hunters', 'brewers', 'poor mans',
  'jewish', 'lady', 'ladys', 'mans', 'womans', 'butchers', 'grandmas', 'grandmothers',
])

/** Words that describe quality, size or prep rather than which ingredient it is. */
const QUALIFIERS = new Set([
  'organic', 'natural', 'pure', 'real', 'premium', 'quality', 'fresh', 'freshly', 'ripe', 'large', 'medium', 'small',
  'jumbo', 'boneless', 'skinless', 'homemade', 'storebought', 'good', 'best', 'optional', 'extra', 'virgin',
  'chopped', 'minced', 'diced', 'sliced', 'shredded', 'grated', 'peeled', 'melted', 'softened', 'cubed', 'halved',
  'trimmed', 'rinsed', 'drained', 'finely', 'roughly', 'thinly', 'coarsely', 'plus', 'more', 'about', 'approximately',
])

/** Wine-like products where "dry" / "cooking" only describe the style. */
const WINE_WORDS = new Set([
  'wine', 'sherry', 'vermouth', 'marsala', 'port', 'sake', 'madeira', 'brandy', 'cognac', 'champagne', 'prosecco',
  'chardonnay', 'sauvignon', 'riesling', 'merlot', 'cabernet', 'pinot', 'rose',
])
const WINE_STYLE_WORDS = new Set(['dry', 'cooking'])

const SYNONYMS = new Map([
  ['mayo', 'mayonnaise'], ['stock', 'broth'], ['courgette', 'zucchini'], ['aubergine', 'eggplant'],
])

// ---------------------------------------------------------------------------
// Canonical form
// ---------------------------------------------------------------------------

const PREP_AFTER_COMMA = /^(?:\s*(?:finely|roughly|thinly|coarsely|freshly|lightly|very)\s+)?(?:minced|chopped|diced|sliced|divided|melted|softened|cubed|grated|shredded|crushed|peeled|trimmed|drained|rinsed|beaten|halved|quartered|juiced|zested|toasted|packed|cut|at room|room temp|plus|for|to taste|or to taste|optional|if |as needed|about|more|ground|cooked|uncooked|cold|warm|chilled|thawed|seeded|pitted|cored|stemmed|torn|crumbled|mashed|pureed|sifted|squeezed|patted)/

function asText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return String(value.name || value.ingredient || value.text || '')
  return String(value)
}

function cleanText(value) {
  return asText(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Split a name into "or" alternatives: "dry sherry or dry white wine",
 * "butter, or margarine", "olive oil / vegetable oil", "milk and/or cream".
 * A single name returns a one-element array. Never returns an empty array
 * unless the input is blank.
 */
export function splitIngredientAlternatives(value) {
  const text = cleanText(value)
  if (!text) return []
  const parts = text
    .split(/\s*,?\s+(?:and\/or|or)\s+|\s+\/\s+|\s*\|\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length ? parts : [text]
}

function stripAmountAndUnit(text) {
  let rest = text
  for (let guard = 0; guard < 3; guard += 1) {
    const before = rest
    rest = rest.replace(LEADING_AMOUNT_RE, '').trim()
    rest = rest.replace(/^\([^)]*\d[^)]*\)\s*/, '').trim()
    const unitMatch = rest.match(/^([a-z]+)\.?(?:\s+|$)/)
    if (unitMatch && UNIT_TOKENS.has(unitMatch[1]) && rest.length > unitMatch[0].length) {
      rest = rest.slice(unitMatch[0].length).trim()
    }
    rest = rest.replace(/^of\s+/, '').trim()
    if (rest === before) break
  }
  return rest
}

function stripNotes(text) {
  let result = text.replace(/\([^)]*\d[^)]*\)/g, ' ').replace(/\((?:optional|divided|about[^)]*)\)/g, ' ')
  const comma = result.indexOf(',')
  if (comma !== -1) {
    const tail = result.slice(comma + 1)
    if (PREP_AFTER_COMMA.test(tail)) result = result.slice(0, comma)
  }
  return result
    .replace(/\b(?:to taste|for (?:serving|garnish|dusting|frying|greasing|brushing|topping|sprinkling)|as needed|if desired)\b.*$/, ' ')
    .replace(/[()[\]{},;:*!?]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function bareToken(token) {
  return token.replace(/'/g, '')
}

function startsWithPhrase(bareTokens, phrase) {
  if (bareTokens.length < phrase.length) return false
  return phrase.every((word, index) => bareTokens[index] === word)
}

/** Drop brand prefixes and possessive brand tokens; never empties the name. */
function stripBrands(tokens) {
  let working = tokens.slice()
  let changed = true
  while (changed && working.length > 1) {
    changed = false
    const bare = working.map(bareToken)
    for (const phrase of BRAND_PREFIXES) {
      if (working.length > phrase.length && startsWithPhrase(bare, phrase)) {
        working = working.slice(phrase.length)
        changed = true
        break
      }
    }
  }
  // "Duke's Mayonnaise", "Hellmann's Real Mayonnaise", "Bob's Red Mill" (possessive, anywhere).
  const kept = working.filter((token) => {
    if (!/^[a-z]+'s$/.test(token) && !/^[a-z]+s'$/.test(token)) return true
    return NON_BRAND_POSSESSIVES.has(bareToken(token))
  })
  return kept.length ? kept : working
}

function canonicalTokensForAlternative(alternative) {
  const text = stripNotes(stripAmountAndUnit(alternative))
  // Apostrophes stay on the token so possessive brands ("duke's") can be told from plain words.
  const tokens = stripBrands(text.split(/[^a-z0-9']+/).map((token) => token.replace(/^'+/, '')).filter((token) => token && token !== "'"))
  const joined = aliasPhrase(tokens.map(bareToken).join(' '))
  let words = joined.split(' ').filter(Boolean)
  words = words.flatMap((word) => (SYNONYMS.has(word) ? SYNONYMS.get(word).split(' ') : [word]))
  const hasWine = words.some((word) => WINE_WORDS.has(word))
  const meaningful = words
    .map(singularizeToken)
    .filter((word) => (
      word.length > 1
      && !/^\d+$/.test(word)
      && !STOP_WORDS.has(word)
      && !QUALIFIERS.has(word)
      && !(hasWine && WINE_STYLE_WORDS.has(word))
    ))
  // A name made only of qualifiers ("fresh", "large") keeps its own words.
  const result = meaningful.length ? meaningful : words.map(singularizeToken).filter((word) => word.length > 1)
  return [...new Set(result)]
}

/**
 * Canonical token sets, one per "or" alternative. "Duke's Mayonnaise" gives
 * [["mayonnaise"]]; "Dry sherry or dry white wine" gives
 * [["sherry"], ["white", "wine"]].
 */
export function canonicalIngredientAlternatives(value) {
  const seen = new Set()
  const result = []
  for (const alternative of splitIngredientAlternatives(value)) {
    const tokens = canonicalTokensForAlternative(alternative)
    if (!tokens.length) continue
    const key = [...tokens].sort().join(' ')
    if (seen.has(key)) continue
    seen.add(key)
    result.push(tokens)
  }
  return result
}

/** A stable lower-case display/compare key for the first alternative ("mayonnaise"). */
export function canonicalIngredientKey(value) {
  const [first] = canonicalIngredientAlternatives(value)
  return first ? first.join(' ') : ''
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/**
 * How one alternative of each name relates: 'same' (identical canonical
 * tokens), 'close' (one is a safe subset of the other) or null.
 */
function relateTokens(leftTokens, rightTokens) {
  if (!leftTokens.length || !rightTokens.length) return null
  const left = new Set(leftTokens)
  const right = new Set(rightTokens)
  if (left.size === right.size && [...left].every((token) => right.has(token))) return 'same'
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left]
  if (![...smaller].every((token) => larger.has(token))) return null
  if (smaller.size === 1 && [...smaller][0].length < 3) return null
  return 'close'
}

/**
 * Relationship between two ingredient names, considering "or" alternatives on
 * both sides: 'same' when some pair of alternatives is the same ingredient,
 * 'close' when some pair is a safe subset (one name is a more specific form of
 * the other), otherwise null. `same` wins over `close`.
 */
export function ingredientMatchKind(left, right) {
  const leftAlternatives = canonicalIngredientAlternatives(left)
  const rightAlternatives = canonicalIngredientAlternatives(right)
  let best = null
  for (const a of leftAlternatives) {
    for (const b of rightAlternatives) {
      const kind = relateTokens(a, b)
      if (kind === 'same') return 'same'
      if (kind === 'close') best = 'close'
    }
  }
  return best
}

/** True when two ingredient names are the same or a safe more-specific form. */
export function ingredientNamesMatch(left, right) {
  return ingredientMatchKind(left, right) !== null
}

/**
 * Pantry rows that look like `name`, for duplicate warnings. `same` matches
 * come first. Each result is `{ item, match }`.
 */
export function findPossibleDuplicates(name, existingItems, { getName = (item) => item?.name, excludeId } = {}) {
  const found = []
  for (const item of Array.isArray(existingItems) ? existingItems : []) {
    if (!item || (excludeId !== undefined && item.id === excludeId)) continue
    const kind = ingredientMatchKind(name, getName(item))
    if (kind) found.push({ item, match: kind })
  }
  return found.sort((a, b) => (a.match === b.match ? 0 : a.match === 'same' ? -1 : 1))
}
