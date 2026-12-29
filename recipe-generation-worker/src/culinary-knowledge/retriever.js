import { FLAVOR_AFFINITIES } from './flavor-affinities.js';
import { TECHNIQUE_PLAYBOOK } from './technique-playbook.js';
import {
  extractCandidateAnchorTerms,
  loadCuratedKnowledgeFromD1,
  loadFoodSciencePairingsFromD1
} from './d1-store.js';

export const ELEVATION_STYLES = Object.freeze([
  'chef_polish',
  'faster_smarter',
  'modern_precision',
  'restaurant_depth'
]);
export const DEFAULT_ELEVATION_STYLE = 'chef_polish';

const STYLE_ALIASES = Object.freeze({
  modern_fast: 'faster_smarter',
  faster: 'faster_smarter',
  fast: 'faster_smarter',
  modern: 'modern_precision',
  precision: 'modern_precision',
  restaurant: 'restaurant_depth'
});

const DEFAULT_EQUIPMENT = Object.freeze(['stovetop', 'oven']);

const EQUIPMENT_ALIASES = Object.freeze({
  pressure_cooker: 'instant_pot',
  instapot: 'instant_pot',
  instant_pot: 'instant_pot',
  airfryer: 'air_fryer',
  air_fryer: 'air_fryer',
  slowcooker: 'slow_cooker',
  crockpot: 'slow_cooker',
  crock_pot: 'slow_cooker',
  slow_cooker: 'slow_cooker',
  castiron: 'cast_iron',
  cast_iron_skillet: 'cast_iron',
  cast_iron: 'cast_iron',
  dutchoven: 'dutch_oven',
  dutch_oven: 'dutch_oven',
  sousvide: 'sous_vide',
  immersion_circulator: 'sous_vide',
  sous_vide: 'sous_vide',
  thermometer: 'instant_read_thermometer',
  meat_thermometer: 'instant_read_thermometer',
  instant_read_thermometer: 'instant_read_thermometer',
  stove: 'stovetop',
  range: 'stovetop',
  stovetop: 'stovetop',
  oven: 'oven',
  grill: 'grill',
  blender: 'blender',
  immersion_blender: 'blender',
  food_processor: 'food_processor',
  microwave: 'microwave'
});

const ARCHETYPE_PATTERNS = Object.freeze([
  { id: 'broth_soup', pattern: /\b(?:broth|stock|soup|ramen|pho|bisque|chowder|consomm[eé]|minestrone|gumbo|pozole)\b/i },
  { id: 'braise_stew', pattern: /\b(?:braise|braised|stew|rag[uù]|curry|chili|pot roast|short ribs?|chuck|brisket|carnitas|osso buco|pulled pork|dal|dahl|tagine)\b/i },
  { id: 'pasta_noodle', pattern: /\b(?:pasta|spaghetti|penne|rigatoni|fettuccine|linguine|lasagna|mac and cheese|macaroni|gnocchi|orzo|risotto|noodles?|carbonara|bolognese|alfredo|cacio)\b/i },
  { id: 'stir_fry', pattern: /\b(?:stir[- ]?fry|wok|fried rice|lo mein|chow mein|kung pao|teriyaki|pad thai|bulgogi)\b/i },
  { id: 'roast_bake', pattern: /\b(?:roast|roasted|bake|baked|sheet[- ]?pan|casserole|gratin|broil|broiled|oven)\b/i },
  { id: 'sear_saute', pattern: /\b(?:sear|seared|pan[- ]?seared|saut[eé]|skillet|steak|chops?|cutlet|piccata|marsala|scampi|burger|meatball|salmon|chicken breast|chicken thigh)\b/i },
  { id: 'salad_grain', pattern: /\b(?:salad|slaw|grain bowl|quinoa|farro|couscous|tabbouleh|bowl|vinaigrette)\b/i },
  { id: 'sauce_dip', pattern: /\b(?:sauce|gravy|marinara|pesto|salsa|hummus|dip|aioli|dressing|glaze|reduction|queso)\b/i }
]);

const GAP_PATTERNS = Object.freeze({
  acid: /\b(?:vinegar|lemon|lime|citrus|orange juice|wine|sherry|buttermilk|yogurt|capers?|pickled?|tamarind|sumac|yuzu|verjuice|tomato(?:es)?)\b/i,
  umami: /\b(?:miso|soy sauce|tamari|fish sauce|anchov(?:y|ies)|parmesan|parmigiano|pecorino|mushroom|porcini|shiitake|kombu|worcestershire|tomato paste|nutritional yeast|oyster sauce|msg|bouillon)\b/i,
  fresh_herb: /\b(?:basil|parsley|cilantro|dill|chives|tarragon|mint|scallions?|green onions?|chervil)\b/i,
  texture_finish: /\b(?:toasted|crispy|crunch(?:y)?|nuts?|almonds?|walnuts?|pecans?|pine nuts?|pepitas?|pumpkin seeds?|sesame|breadcrumbs?|panko|pangrattato|croutons?|fried shallots?|chili crisp|gremolata)\b/i
});

const ROLE_TO_GAP = Object.freeze({
  umami: 'umami',
  acid: 'acid',
  herb_spice: 'fresh_herb',
  aromatic: 'fresh_herb',
  texture_finish: 'texture_finish'
});

const TECHNIQUE_DIET_EXCLUSIONS = Object.freeze({
  gelatin_pan_sauce: ['vegetarian', 'vegan'],
  monter_au_beurre: ['vegan', 'dairy_free'],
  silky_cheese_emulsion: ['vegan', 'dairy_free']
});

const TECHNIQUE_ALLERGEN_EXCLUSIONS = Object.freeze({
  monter_au_beurre: ['milk'],
  silky_cheese_emulsion: ['milk']
});

export function normalizeElevationStyle(raw) {
  if (typeof raw !== 'string') return DEFAULT_ELEVATION_STYLE;
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const mapped = STYLE_ALIASES[cleaned] || cleaned;
  return ELEVATION_STYLES.includes(mapped) ? mapped : DEFAULT_ELEVATION_STYLE;
}

export function normalizeEquipmentList(rawEquipment) {
  if (!Array.isArray(rawEquipment) || rawEquipment.length === 0) {
    return [...DEFAULT_EQUIPMENT];
  }
  const normalized = [];
  for (const item of rawEquipment) {
    if (typeof item !== 'string') continue;
    const key = item.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) continue;
    const mapped = EQUIPMENT_ALIASES[key] || key;
    if (!normalized.includes(mapped)) normalized.push(mapped);
  }
  return normalized.length > 0 ? normalized : [...DEFAULT_EQUIPMENT];
}

function recipeTextBlob(recipe) {
  const parts = [
    recipe?.name || '',
    recipe?.description || '',
    recipe?.cuisine || '',
    ...(Array.isArray(recipe?.ingredients) ? recipe.ingredients : []),
    ...(Array.isArray(recipe?.instructions) ? recipe.instructions : [])
  ];
  return parts.join('\n').toLowerCase();
}

export function classifyDishArchetypes(recipe) {
  const titleText = `${recipe?.name || ''} ${recipe?.description || ''}`.toLowerCase();
  const fullText = recipeTextBlob(recipe);
  const scored = [];

  for (const { id, pattern } of ARCHETYPE_PATTERNS) {
    let score = 0;
    if (pattern.test(titleText)) score += 4;
    if (pattern.test(fullText)) score += 2;
    if (score > 0) scored.push({ id, score });
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) return ['sear_saute'];
  return scored.slice(0, 2).map((entry) => entry.id);
}

export function analyzeFlavorGaps(recipe) {
  const text = `${recipe?.name || ''}\n${(Array.isArray(recipe?.ingredients) ? recipe.ingredients : []).join('\n')}`.toLowerCase();
  const present = [];
  const missing = [];
  for (const [dimension, pattern] of Object.entries(GAP_PATTERNS)) {
    if (pattern.test(text)) present.push(dimension);
    else missing.push(dimension);
  }
  return { present, missing };
}

function buildBlockedAllergens(hardAllergens = [], dietary = []) {
  const blocked = new Set(
    (Array.isArray(hardAllergens) ? hardAllergens : [])
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim().toLowerCase().replace(/[\s-]+/g, '_'))
  );
  const dietSet = new Set(
    (Array.isArray(dietary) ? dietary : [])
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim().toLowerCase().replace(/[\s-]+/g, '_'))
  );
  if (dietSet.has('vegan')) {
    blocked.add('milk');
    blocked.add('eggs');
    blocked.add('fish');
    blocked.add('shellfish');
  }
  if (dietSet.has('vegetarian')) {
    blocked.add('fish');
    blocked.add('shellfish');
  }
  if (dietSet.has('dairy_free')) blocked.add('milk');
  if (dietSet.has('gluten_free')) blocked.add('wheat');
  return { blockedAllergens: blocked, dietSet };
}

function buildAvoidTerms(softAvoids = [], excludeIngredients = []) {
  return [...(Array.isArray(softAvoids) ? softAvoids : []), ...(Array.isArray(excludeIngredients) ? excludeIngredients : [])]
    .filter((item) => typeof item === 'string' && item.trim().length > 1)
    .map((item) => item.trim().toLowerCase());
}

function normalizePantryNames(pantryIngredients = []) {
  if (!Array.isArray(pantryIngredients)) return [];
  return pantryIngredients
    .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
    .filter((name) => typeof name === 'string' && name.trim().length > 1)
    .map((name) => name.trim().toLowerCase());
}

function matchesPantry(candidateItem, pantryNames) {
  if (!pantryNames.length) return false;
  const lower = candidateItem.toLowerCase();
  return pantryNames.some((pantryName) => lower.includes(pantryName) || pantryName.includes(lower));
}

function isAvoided(itemText, avoidTerms) {
  if (!avoidTerms.length) return false;
  const lower = itemText.toLowerCase();
  return avoidTerms.some((term) => lower.includes(term));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeTerm(text, term) {
  return new RegExp(`\\b${escapeRegExp(term.toLowerCase())}\\b`, 'i').test(text);
}

function selectFlavorCards(recipe, { affinities = FLAVOR_AFFINITIES, blockedAllergens, avoidTerms, pantryNames, flavorGaps, cuisine }) {
  const ingredientBlob = `${recipe?.name || ''}\n${(Array.isArray(recipe?.ingredients) ? recipe.ingredients : []).join('\n')}`.toLowerCase();
  const normalizedCuisine = typeof cuisine === 'string' ? cuisine.trim().toLowerCase() : '';
  const matchedAnchors = [];

  for (const anchor of affinities) {
    const matchedAlias = anchor.aliases.find((alias) => containsWholeTerm(ingredientBlob, alias));
    if (!matchedAlias) continue;

    const suggestions = [];
    for (const [role, entries] of Object.entries(anchor.roles)) {
      for (const entry of entries) {
        const entryAllergens = Array.isArray(entry.allergens) ? entry.allergens : [];
        if (entryAllergens.some((allergen) => blockedAllergens.has(allergen))) continue;
        if (isAvoided(entry.item, avoidTerms)) continue;

        const alreadyInRecipe = containsWholeTerm(ingredientBlob, entry.item);
        const pantryMatch = matchesPantry(entry.item, pantryNames);
        const fillsGap = flavorGaps.missing.includes(ROLE_TO_GAP[role]);

        let score = 1;
        if (pantryMatch) score += 5;
        if (fillsGap) score += 3;
        if (alreadyInRecipe) score -= 2;

        suggestions.push({
          role,
          item: entry.item,
          note: entry.note,
          pantryMatch,
          fillsGap,
          score
        });
      }
    }

    suggestions.sort((a, b) => b.score - a.score);
    const topSuggestions = suggestions.slice(0, 3);
    if (topSuggestions.length === 0) continue;

    const cuisineBridge = normalizedCuisine && anchor.cuisineBridges?.[normalizedCuisine]
      ? anchor.cuisineBridges[normalizedCuisine].filter((item) => !isAvoided(item, avoidTerms))
      : [];

    const anchorScore = topSuggestions.reduce((sum, item) => sum + item.score, 0)
      + (containsWholeTerm(String(recipe?.name || ''), matchedAlias) ? 4 : 0);

    matchedAnchors.push({
      id: anchor.id,
      matchedOn: matchedAlias,
      suggestions: topSuggestions,
      cuisineBridge,
      score: anchorScore
    });
  }

  matchedAnchors.sort((a, b) => b.score - a.score);
  return matchedAnchors.slice(0, 4);
}

function selectTechniqueCards({ playbook = TECHNIQUE_PLAYBOOK, archetypes, style, equipmentList, maxCookTimeMin, skillLevel, blockedAllergens, dietSet, elevationFocus }) {
  const equipmentSet = new Set(equipmentList);
  const focusLower = typeof elevationFocus === 'string' ? elevationFocus.toLowerCase() : '';
  const scored = [];

  for (const card of playbook) {
    // 1. Strict equipment gate: every required piece of equipment must be available.
    if (!card.requiredEquipment.every((eq) => equipmentSet.has(eq))) continue;

    // 2. Strict diet & allergen compatibility gate.
    const excludedDiets = TECHNIQUE_DIET_EXCLUSIONS[card.id] || [];
    if (excludedDiets.some((diet) => dietSet.has(diet))) continue;
    const excludedAllergens = TECHNIQUE_ALLERGEN_EXCLUSIONS[card.id] || [];
    if (excludedAllergens.some((allergen) => blockedAllergens.has(allergen))) continue;

    // 3. Dish archetype match.
    const archetypeMatches = card.appliesTo.filter((arch) => archetypes.includes(arch)).length;
    if (archetypeMatches === 0) continue;

    // 4. Time budget filter for quick weeknight runs (modern_precision and restaurant_depth allow slower precision craft).
    const allowsSlowCraft = style === 'restaurant_depth' || style === 'modern_precision';
    if (!allowsSlowCraft && Number.isFinite(maxCookTimeMin) && maxCookTimeMin > 0 && maxCookTimeMin <= 45 && card.timeImpact === 'slower') {
      continue;
    }

    let score = archetypeMatches * 3;

    // Prefer techniques leveraging specialized equipment the user explicitly owns
    const usesSpecializedGear = card.requiredEquipment.some((eq) => eq !== 'stovetop' && eq !== 'oven');
    if (usesSpecializedGear) score += 4;

    if (style === 'faster_smarter') {
      if (card.timeImpact === 'faster') score += 8;
      if (card.category === 'modern') score += 3;
      if (card.timeImpact === 'slower') score -= 10;
    } else if (style === 'modern_precision') {
      if (card.category === 'modern') score += 8;
      if (usesSpecializedGear) score += 3;
    } else if (style === 'restaurant_depth') {
      if (card.category === 'classical') score += 3;
      if (card.timeImpact === 'slower') score += 3;
    } else {
      // chef_polish: balanced classical + high-leverage modern without slowing dinner down
      if (card.timeImpact === 'same' || card.timeImpact === 'faster') score += 2;
      if (card.timeImpact === 'slower') score -= 3;
    }

    if (skillLevel === 'beginner' && card.skillLevel === 'beginner') score += 2;
    if (focusLower) {
      const cardText = `${card.name} ${card.id} ${card.requiredEquipment.join(' ')} ${card.whenToUse}`.toLowerCase();
      const focusTokens = focusLower.split(/[^a-z0-9_]+/).filter((token) => token.length >= 4);
      for (const token of focusTokens) {
        if (cardText.includes(token)) score += 4;
      }
    }

    scored.push({ ...card, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3);
}

function selectFoodScienceCards(recipe, {
  foodSciencePairings = [],
  curatedFlavorCards = [],
  blockedAllergens,
  avoidTerms,
  pantryNames
}) {
  if (!Array.isArray(foodSciencePairings) || foodSciencePairings.length === 0) return [];

  const ingredientBlob = `${recipe?.name || ''}\n${(Array.isArray(recipe?.ingredients) ? recipe.ingredients : []).join('\n')}`.toLowerCase();
  const curatedItems = new Set(
    curatedFlavorCards
      .flatMap((card) => (card.suggestions || []).map((s) => String(s.item || '').toLowerCase()))
      .filter(Boolean)
  );

  const byAnchor = new Map();
  for (const row of foodSciencePairings) {
    if (!row || typeof row.anchor !== 'string' || typeof row.pairedItem !== 'string') continue;
    const entryAllergens = Array.isArray(row.allergens) ? row.allergens : [];
    if (entryAllergens.some((allergen) => blockedAllergens.has(allergen))) continue;
    if (isAvoided(row.pairedItem, avoidTerms)) continue;
    if (containsWholeTerm(ingredientBlob, row.pairedItem)) continue;
    const pairedLower = row.pairedItem.toLowerCase();
    if ([...curatedItems].some((item) => item.includes(pairedLower) || pairedLower.includes(item))) continue;

    const pantryMatch = matchesPantry(row.pairedItem, pantryNames);
    const score = (Number(row.combinedScore) || 0) + (pantryMatch ? 0.5 : 0);

    if (!byAnchor.has(row.anchor)) byAnchor.set(row.anchor, []);
    byAnchor.get(row.anchor).push({
      item: row.pairedItem,
      pmiScore: Number(row.pmiScore) || 0,
      sharedCompounds: Number(row.sharedCompounds) || 0,
      topCompounds: typeof row.topCompounds === 'string' ? row.topCompounds : '',
      pantryMatch,
      score
    });
  }

  const cards = [];
  for (const [anchor, pairings] of byAnchor.entries()) {
    pairings.sort((a, b) => b.score - a.score);
    const topPairings = pairings.slice(0, 3);
    if (topPairings.length === 0) continue;
    const inTitleBoost = containsWholeTerm(String(recipe?.name || ''), anchor) ? 0.35 : 0;
    cards.push({
      anchor,
      pairings: topPairings,
      score: topPairings[0].score + inTitleBoost
    });
  }

  cards.sort((a, b) => b.score - a.score);
  return cards.slice(0, 2);
}

/**
 * Deterministically retrieve allergen-safe, equipment-gated Flavor Affinity,
 * Open Food-Science (FlavorGraph), and Technique cards for recipe elevation.
 */
export function retrieveElevationContext(recipe, options = {}) {
  const style = normalizeElevationStyle(options.style);
  const equipment = normalizeEquipmentList(options.equipment);
  const archetypes = classifyDishArchetypes(recipe);
  const flavorGaps = analyzeFlavorGaps(recipe);
  const { blockedAllergens, dietSet } = buildBlockedAllergens(options.hardAllergens, options.dietary);
  const avoidTerms = buildAvoidTerms(options.softAvoids, options.excludeIngredients);
  const pantryNames = normalizePantryNames(options.pantryIngredients);

  const affinities = Array.isArray(options.curatedAffinities) && options.curatedAffinities.length > 0
    ? options.curatedAffinities
    : FLAVOR_AFFINITIES;
  const playbook = Array.isArray(options.techniquePlaybook) && options.techniquePlaybook.length > 0
    ? options.techniquePlaybook
    : TECHNIQUE_PLAYBOOK;

  const flavorCards = selectFlavorCards(recipe, {
    affinities,
    blockedAllergens,
    avoidTerms,
    pantryNames,
    flavorGaps,
    cuisine: recipe?.cuisine
  });

  const foodScienceCards = selectFoodScienceCards(recipe, {
    foodSciencePairings: options.foodSciencePairings || [],
    curatedFlavorCards: flavorCards,
    blockedAllergens,
    avoidTerms,
    pantryNames
  });

  const techniqueCards = selectTechniqueCards({
    playbook,
    archetypes,
    style,
    equipmentList: equipment,
    maxCookTimeMin: options.maxCookTimeMin,
    skillLevel: options.skillLevel || 'intermediate',
    blockedAllergens,
    dietSet,
    elevationFocus: options.elevationFocus
  });

  const kbSource = options.kbSource
    || (foodScienceCards.length > 0 ? 'd1+curated' : 'bundled');

  return {
    style,
    equipment,
    archetypes,
    flavorGaps,
    flavorCards,
    foodScienceCards,
    techniqueCards,
    kbSource,
    cardIds: [
      ...flavorCards.map((card) => `flavor:${card.id}`),
      ...foodScienceCards.map((card) => `science:${card.anchor}`),
      ...techniqueCards.map((card) => `technique:${card.id}`)
    ]
  };
}

/**
 * Async D1-backed wrapper: queries `CULINARY_KB_DB` for FlavorGraph food-science
 * pairings (plus optional D1 curated overrides) and feeds them through the exact
 * same deterministic allergen/equipment/pantry retriever pipeline.
 */
export async function retrieveElevationContextWithD1(recipe, options = {}, db = null) {
  if (!db || typeof db.prepare !== 'function') {
    return retrieveElevationContext(recipe, { ...options, kbSource: 'bundled' });
  }

  const candidateTerms = extractCandidateAnchorTerms(recipe);
  const [foodSciencePairings, curatedFromD1] = await Promise.all([
    loadFoodSciencePairingsFromD1(db, candidateTerms),
    loadCuratedKnowledgeFromD1(db)
  ]);

  const usedD1 = foodSciencePairings.length > 0 || Boolean(curatedFromD1);
  return retrieveElevationContext(recipe, {
    ...options,
    foodSciencePairings,
    curatedAffinities: curatedFromD1?.curatedAffinities || options.curatedAffinities,
    techniquePlaybook: curatedFromD1?.techniquePlaybook || options.techniquePlaybook,
    kbSource: usedD1 ? 'd1+curated' : 'bundled'
  });
}

/**
 * Format retrieved culinary knowledge into a compact, high-signal prompt block.
 */
export function formatElevationContextForPrompt(context) {
  if (!context) return '';
  const lines = [];

  lines.push(`### Grounded Culinary Context (Style: ${context.style})`);
  lines.push(`- Detected dish type: ${context.archetypes.join(', ')}`);
  lines.push(`- Available kitchen equipment (ONLY recommend techniques using these): ${context.equipment.join(', ')}`);
  if (context.flavorGaps?.missing?.length > 0) {
    lines.push(`- Missing flavor dimensions in base recipe: ${context.flavorGaps.missing.join(', ')}`);
  }

  if (context.techniqueCards?.length > 0) {
    lines.push('\n### Applicable Classical & Modern Techniques (apply 1-2 where they genuinely improve this dish):');
    for (const tech of context.techniqueCards) {
      lines.push(
        `- [${tech.id}] ${tech.name} (${tech.category}, ${tech.timeImpact}): ${tech.parameters} Why: ${tech.whyItWorks} Safety: ${tech.safetyNotes}`
      );
    }
  }

  if (context.flavorCards?.length > 0) {
    lines.push('\n### Flavor Affinity Pairings (pick 1-2 high-impact additions; do not bloat the ingredient list):');
    for (const card of context.flavorCards) {
      const pairings = card.suggestions
        .map((s) => `${s.item} (${s.role}${s.pantryMatch ? ', IN USER PANTRY' : ''}: ${s.note})`)
        .join('; ');
      const bridgeText = card.cuisineBridge?.length ? ` | Cuisine bridge: ${card.cuisineBridge.join(', ')}` : '';
      lines.push(`- For ${card.matchedOn}: ${pairings}${bridgeText}`);
    }
  }

  if (context.foodScienceCards?.length > 0) {
    lines.push('\n### Open Food-Science Molecular Pairings (FlavorGraph shared flavor compounds & co-occurrence):');
    for (const card of context.foodScienceCards) {
      const pairingList = card.pairings
        .map((p) => {
          const compoundNote = p.sharedCompounds > 0
            ? `${p.sharedCompounds} shared compounds${p.topCompounds ? `: ${p.topCompounds}` : ''}`
            : `co-occurrence score ${p.pmiScore.toFixed(2)}`;
          return `${p.item}${p.pantryMatch ? ' (IN USER PANTRY)' : ''} [${compoundNote}]`;
        })
        .join('; ');
      lines.push(`- Molecular bridges for ${card.anchor}: ${pairingList}`);
    }
  }

  return lines.join('\n');
}
