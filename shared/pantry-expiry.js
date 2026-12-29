/**
 * Default "use by" dates for pantry items that were added without one.
 *
 * One implementation for every ingestion path: user-management-worker applies
 * it on POST /me/pantry-items (the app UI, receipt/photo/barcode adds and the
 * MCP tools all end up there), seasoned-mcp-worker applies it with the user's
 * local date when it adds or restocks items, and the app uses it for offline
 * items and the form hint.
 *
 * The dates are estimates for the *perishables* people actually lose track of
 * (dairy, meat, produce, bread, leftovers, frozen food). Shelf-stable food
 * (rice, canned goods, spices, ...) gets no default, because an invented date
 * would only produce false "expiring soon" alerts. An explicit date from the
 * caller always wins; defaults are never applied to updates.
 *
 * Keep this file dependency-free: it is bundled into more than one worker.
 */

/** Days a freshly bought item typically stays good, by storage location. */
const GENERIC_SHELF_LIFE_DAYS = Object.freeze({
  // Unknown refrigerated food is most often something fresh; a week is a cautious guess.
  fridge: 7,
  // Quality (not safety) horizon for generic frozen food.
  freezer: 180,
})

const LOCATIONS = ['fridge', 'freezer', 'pantry', 'other']

/** Shelf-stable: no estimate wherever it is stored. */
const NONE = Object.freeze({ pantry: null, fridge: null, freezer: null })

/**
 * First match wins, so specific exceptions come before the broad words they
 * would otherwise trip ("peanut butter" before "butter", "canned tuna" before
 * "tuna"). `days` maps a location to a number of days, or to `null` for "does
 * not expire by default here". A location a rule does not mention falls back
 * to the generic fridge/freezer guess (and to nothing for pantry/other). `NONE` marks
 * shelf-stable categories that get no estimate in any location.
 * The "other" location is treated as "pantry".
 */
const RULES = [
  // Shelf-stable items that merely mention a perishable word.
  { pattern: /\b(black|white|cayenne|ground|crushed) pepper\b|\bpepper flakes?\b|\bpeppercorns?\b/, days: NONE },
  { pattern: /\b(powder|seasoning|extract|spices?|rub)\b/, days: NONE },
  { pattern: /\b(cake|brownie|pancake|waffle|muffin|bread|cornbread|cookie|biscuit|pizza|baking|soup|drink|dip) mix\b/, days: NONE },
  { pattern: /\b(mac|macaroni) (and|&|n) cheese\b|\begg noodles?\b/, days: NONE },
  { pattern: /\b(chips|crisps|starch|flakes)\b|\bfries\b/, days: NONE },
  { pattern: /\b(broth|stock|bouillon)\b/, days: { pantry: null, fridge: 7 } },
  { pattern: /\b(tomato|pasta|pizza|apple) ?(sauce|paste)\b|\b(fish|oyster|hoisin|teriyaki|steak) sauce\b/, days: { pantry: null, fridge: 90 } },
  { pattern: /\bjerky\b/, days: { pantry: null, fridge: 60 } },
  { pattern: /\b(butter lettuce)\b/, days: { fridge: 5, pantry: 3 } },
  { pattern: /\b(peanut|almond|cashew|nut|sunflower|cookie|apple) butter\b/, days: { pantry: null, fridge: 180 } },
  { pattern: /\b(coconut|evaporated|condensed|powdered) milk\b/, days: { pantry: null, fridge: 7 } },
  { pattern: /\b(shelf[- ]stable|uht) (milk|cream)\b/, days: { pantry: 120, fridge: 7 } },
  { pattern: /\bcream of (mushroom|chicken|celery|tartar)\b/, days: NONE },
  { pattern: /\b(milk|white|dark) chocolate\b/, days: NONE },
  { pattern: /\b(dried|dehydrated|freeze[- ]dried)\b/, days: NONE },
  { pattern: /\b(canned|jarred)\b/, days: { pantry: null } },
  { pattern: /\bcheese (crackers?|puffs?|curls?|its|powder|sauce mix)\b/, days: NONE },
  { pattern: /\bice cream (cones?|cups?|toppings?|sauce|syrup|mix|salt)\b/, days: { pantry: null } },
  { pattern: /\b(butter|kidney|black|pinto|garbanzo|navy|lima|refried|baked) beans?\b/, days: NONE },

  // Frozen desserts keep a shorter quality window than generic frozen food.
  { pattern: /\b(ice cream|gelato|sorbet|sherbet|popsicles?|ice pops?)\b/, days: { freezer: 90 } },
  { pattern: /\b(ice cubes?)\b/, days: { freezer: null } },

  // Prepared food and leftovers.
  { pattern: /\b(leftovers?|cooked|takeout|take[- ]out|soup|stew|casserole|meal prep)\b/, days: { fridge: 4, freezer: 90 } },

  // Dairy and eggs.
  { pattern: /\b(sour cream|creme fraiche)\b/, days: { fridge: 21, freezer: null } },
  { pattern: /\b(cream cheese|cottage cheese|ricotta|mozzarella|brie|camembert|feta|burrata|goat cheese|queso fresco|fresh cheese)\b/, days: { fridge: 14, freezer: 90 } },
  { pattern: /\b(creamer)\b/, days: { fridge: 14, freezer: null, pantry: null } },
  { pattern: /\b(half and half|half & half|heavy cream|whipping cream|cream)\b/, days: { fridge: 10, freezer: 90 } },
  { pattern: /\b(buttermilk|kefir)\b/, days: { fridge: 14, freezer: 90 } },
  { pattern: /\b(milk)\b/, days: { fridge: 7, freezer: 90 } },
  { pattern: /\b(yogh?urt)\b/, days: { fridge: 14, freezer: 60 } },
  { pattern: /\b(parmesan|parmigiano|pecorino|cheddar|gouda|swiss|provolone|gruyere|manchego|asiago|havarti|colby|monterey jack|pepper jack)\b/, days: { fridge: 42, freezer: 180 } },
  { pattern: /\b(cheese)\b/, days: { fridge: 28, freezer: 180 } },
  { pattern: /\b(butter|margarine)\b/, days: { fridge: 60, freezer: 270 } },
  { pattern: /\b(eggs?)\b/, days: { fridge: 28, freezer: null } },

  // Meat, poultry and fish (raw unless the name says otherwise).
  { pattern: /\b(hot dogs?|franks?|frankfurters?)\b/, days: { fridge: 14, freezer: 60 } },
  { pattern: /\b(bacon)\b/, days: { fridge: 7, freezer: 30 } },
  { pattern: /\b(deli|lunch meat|cold cuts?|salami|prosciutto|pastrami|bologna|sliced (ham|turkey))\b/, days: { fridge: 5, freezer: 60 } },
  { pattern: /\b(ham)\b/, days: { fridge: 5, freezer: 90 } },
  { pattern: /\b(sausages?|bratwurst|chorizo|kielbasa)\b/, days: { fridge: 3, freezer: 60 } },
  { pattern: /\b(ground (beef|turkey|pork|chicken|lamb|meat)|minced (beef|meat))\b/, days: { fridge: 2, freezer: 120 } },
  { pattern: /\b(smoked|lox|gravlax|cured)\b/, days: { fridge: 10, freezer: 60 } },
  { pattern: /\b(chicken|turkey|duck|poultry|wings?|drumsticks?|thighs?)\b/, days: { fridge: 2, freezer: 180 } },
  { pattern: /\b(salmon|tuna|cod|tilapia|trout|halibut|fish|fillets?|shrimp|prawns?|scallops?|crab|lobster|mussels?|clams?|oysters?)\b/, days: { fridge: 2, freezer: 120 } },
  { pattern: /\b(beef|pork|lamb|steaks?|roasts?|ribs?|chops?|brisket|tenderloin|veal)\b/, days: { fridge: 4, freezer: 180 } },

  // Refrigerated ready-to-eat items.
  { pattern: /\b(guacamole)\b/, days: { fridge: 3, freezer: null } },
  { pattern: /\b(hummus|tzatziki|fresh salsa|pico de gallo|dip)\b/, days: { fridge: 7, freezer: null } },
  { pattern: /\b(tofu|tempeh|seitan)\b/, days: { fridge: 7, freezer: 150 } },
  { pattern: /\b(fresh pasta|gnocchi|dumplings?|fresh noodles?)\b/, days: { fridge: 5, freezer: 90 } },
  { pattern: /\b(orange juice|apple juice|fresh juice|juice)\b/, days: { fridge: 7, freezer: 180, pantry: null } },
  { pattern: /\b(cookie dough|biscuit dough|pizza dough|dough)\b/, days: { fridge: 7, freezer: 90 } },

  // Long-lived condiments that live in the fridge once opened.
  { pattern: /\b(ketchup|mustard|hot sauce|soy sauce|worcestershire|jam|jelly|preserves|pickles?|kimchi|sauerkraut|olives?(?! oil)|capers|maple syrup|salsa|bbq sauce|barbecue sauce|salad dressing|dressing)\b/, days: { fridge: 180, freezer: null, pantry: null } },
  { pattern: /\b(mayo|mayonnaise)\b/, days: { fridge: 90, freezer: null, pantry: null } },

  // Bakery.
  { pattern: /\b(bread|bagels?|buns?|rolls?|baguette|loaf|tortillas?|pita|naan|english muffins?|croissants?|muffins?|donuts?|doughnuts?|danish|pastr(y|ies))\b/, days: { pantry: 5, fridge: 10, freezer: 90 } },
  { pattern: /\b(cake|pie|brownies?)\b/, days: { pantry: 4, fridge: 7, freezer: 90 } },

  // Produce that is best kept in the fridge.
  { pattern: /\b(lettuce|spinach|kale|arugula|salad (mix|kit)|mixed greens|spring mix|chard|bok choy|cabbage|romaine)\b/, days: { fridge: 5, pantry: 3 } },
  { pattern: /\b(strawberr(y|ies)|raspberr(y|ies)|blackberr(y|ies)|blueberr(y|ies)|berries|cherries|grapes?)\b/, days: { fridge: 5, pantry: 2 } },
  { pattern: /\b(mushrooms?|green beans?|snap peas|snow peas|asparagus|broccoli|cauliflower|zucchini|squash blossoms?|corn on the cob|sweet corn)\b/, days: { fridge: 7, pantry: 2 } },
  { pattern: /\b(cucumbers?|celery|bell peppers?|peppers?|jalapenos?|serranos?|habaneros?|eggplants?|radish(es)?|beets?|leeks?|green onions?|scallions?)\b/, days: { fridge: 10, pantry: 3 } },
  { pattern: /\b(cilantro|parsley|basil|mint|dill|chives|thyme|rosemary|sage|herbs?)\b/, days: { fridge: 7, pantry: 2 } },
  { pattern: /\b(carrots?|parsnips?)\b/, days: { fridge: 28, pantry: 7 } },
  { pattern: /\b(apples?|pears?)\b/, days: { fridge: 28, pantry: 7 } },
  { pattern: /\b(oranges?|lemons?|limes?|grapefruit|clementines?|mandarins?|tangerines?)\b/, days: { fridge: 21, pantry: 7 } },
  { pattern: /\b(peach(es)?|plums?|nectarines?|apricots?|mango(es)?|melons?|cantaloupe|honeydew|watermelon|pineapple|kiwi)\b/, days: { fridge: 5, pantry: 4 } },

  // Produce that is best kept on the counter.
  { pattern: /\b(bananas?|plantains?)\b/, days: { pantry: 5, fridge: 7 } },
  { pattern: /\b(avocados?)\b/, days: { pantry: 4, fridge: 5 } },
  { pattern: /\b(tomato(es)?)\b/, days: { pantry: 5, fridge: 7 } },
  { pattern: /\b(potato(es)?|sweet potato(es)?|yams?)\b/, days: { pantry: 30, fridge: 30 } },
  { pattern: /\b(onions?|shallots?)\b/, days: { pantry: 30, fridge: 30 } },
  { pattern: /\b(garlic)\b/, days: { pantry: 60, fridge: 60 } },
  { pattern: /\b(butternut|acorn|spaghetti|winter) squash\b/, days: { pantry: 60, fridge: 60 } },
  { pattern: /\b(pumpkins?)\b/, days: { pantry: 60, fridge: 60 } },

  // Dry staples. Last, so "oat milk", "green beans" and "sugar snap peas" are caught by their own rules first.
  { pattern: /\b(rice|pasta|spaghetti|macaroni|penne|fusilli|linguine|noodles?|ramen|flour|sugar|salt|cereal|granola|oats?|oatmeal|crackers?|cookies?|honey|coffee|tea|lentils?|chickpeas?|quinoa|couscous|breadcrumbs?|cornmeal|cocoa|olive oil|vegetable oil|canola oil|vinegar)\b/, days: NONE },
]

/** Same folding as the location rules: accents removed, lower case, single spaces. */
function foldName(name) {
  if (typeof name !== 'string') return ''
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function column(location) {
  return LOCATIONS.includes(location) ? (location === 'other' ? 'pantry' : location) : 'pantry'
}

/**
 * How many days an item of this name typically lasts in this location, or null
 * when it is shelf-stable (or too unclear to guess) and should get no date.
 */
export function defaultShelfLifeDays(name, location) {
  const text = foldName(name)
  if (!text) return null
  const where = column(location)
  const rule = RULES.find((candidate) => candidate.pattern.test(text))
  const days = rule ? rule.days : {}
  if (Object.prototype.hasOwnProperty.call(days, where)) {
    const value = days[where]
    return Number.isFinite(value) && value > 0 ? value : null
  }
  return GENERIC_SHELF_LIFE_DAYS[where] ?? null
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** `YYYY-MM-DD` for a Date, in UTC. */
export function toIsoDate(date) {
  return date.toISOString().slice(0, 10)
}

/** Adds whole days to a `YYYY-MM-DD` date (calendar arithmetic, no DST drift). */
export function addDaysToIsoDate(isoDate, days) {
  const match = ISO_DATE.exec(isoDate || '')
  if (!match) return null
  const base = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  if (Number.isNaN(base.getTime()) || toIsoDate(base) !== isoDate) return null
  base.setUTCDate(base.getUTCDate() + days)
  return toIsoDate(base)
}

/**
 * The estimated expiry date for a new item, or null when it should not get one.
 *
 * `today` is the user's calendar date (`YYYY-MM-DD`); it defaults to today in
 * UTC, which callers that know the user's time zone should override.
 */
export function defaultPantryExpiry({ name, location, today } = {}) {
  const days = defaultShelfLifeDays(name, location)
  if (days === null) return null
  return addDaysToIsoDate(today || toIsoDate(new Date()), days)
}

/**
 * The date to store for a new item: the caller's own date when there is one
 * (explicit overrides are never touched), otherwise the estimate.
 * `estimated` tells callers which of the two they got.
 */
export function resolvePantryExpiry({ explicit, name, location, today } = {}) {
  if (typeof explicit === 'string' && explicit.trim()) return { expires_on: explicit.trim(), estimated: false }
  const expires_on = defaultPantryExpiry({ name, location, today })
  return { expires_on, estimated: expires_on !== null }
}
