/**
 * Deterministic quality & guardrail scorers for recipe elevation traces.
 *
 * Designed to log directly to Opik via OpikClient.logTraceFeedbackBatch so
 * prompt iterations and knowledge-pack updates can be measured objectively.
 */

const SPECIALIZED_EQUIPMENT_PATTERNS = Object.freeze([
  { id: 'instant_pot', pattern: /\b(?:instant\s*pot|pressure\s*cooker|high\s*pressure|natural\s*(?:pressure\s*)?release)\b/i },
  { id: 'air_fryer', pattern: /\bair\s*fryer\b/i },
  { id: 'sous_vide', pattern: /\b(?:sous[- ]?vide|immersion\s*circulator)\b/i },
  { id: 'slow_cooker', pattern: /\b(?:slow\s*cooker|crock[- ]?pot)\b/i },
  { id: 'grill', pattern: /\b(?:outdoor\s*grill|charcoal\s*grill|gas\s*grill)\b/i }
]);

const BLOAT_BUDGET_BY_STYLE = Object.freeze({
  chef_polish: 4,
  faster_smarter: 4,
  modern_fast: 4,
  modern_precision: 5,
  restaurant_depth: 6
});

/**
 * Compute deterministic Opik feedback scores for an elevated recipe.
 *
 * @param {Object} baseRecipe - Original recipe before elevation
 * @param {Object} elevatedRecipe - Elevated recipe output
 * @param {Object} retrievalContext - Output from retrieveElevationContext()
 * @returns {Array<{name: string, value: number, reason: string}>}
 */
export function scoreElevationOutput(baseRecipe, elevatedRecipe, retrievalContext = null) {
  const scores = [];
  const style = retrievalContext?.style || elevatedRecipe?.elevationStyle || 'chef_polish';
  const baseIngredients = Array.isArray(baseRecipe?.ingredients) ? baseRecipe.ingredients : [];
  const elevatedIngredients = Array.isArray(elevatedRecipe?.ingredients) ? elevatedRecipe.ingredients : [];
  const elevatedInstructions = Array.isArray(elevatedRecipe?.instructions) ? elevatedRecipe.instructions : [];
  const changes = Array.isArray(elevatedRecipe?.elevationChanges) ? elevatedRecipe.elevationChanges : [];

  // 1. Diff explanation quality (2-5 well-formed changes with whatChanged & whyItWorks)
  const validChanges = changes.filter(
    (entry) => entry
      && typeof entry === 'object'
      && typeof entry.title === 'string' && entry.title.trim().length >= 3
      && typeof entry.whatChanged === 'string' && entry.whatChanged.trim().length >= 8
      && typeof entry.whyItWorks === 'string' && entry.whyItWorks.trim().length >= 8
  );
  const diffScore = validChanges.length >= 2 ? 1.0 : validChanges.length === 1 ? 0.5 : 0.0;
  scores.push({
    name: 'elevation_diff_quality',
    value: diffScore,
    reason: `${validChanges.length} concrete elevationChanges entries returned`
  });

  // 2. Ingredient bloat guard
  const budget = BLOAT_BUDGET_BY_STYLE[style] ?? 4;
  const delta = Math.max(0, elevatedIngredients.length - baseIngredients.length);
  let bloatScore = 1.0;
  if (delta > budget) {
    bloatScore = Math.max(0, Number((1 - (delta - budget) * 0.25).toFixed(2)));
  }
  scores.push({
    name: 'elevation_bloat_guard',
    value: bloatScore,
    reason: `+${delta} ingredients (budget <= ${budget} for ${style})`
  });

  // 3. Equipment alignment (ensure no hallucinated specialized appliances)
  const allowedEquipment = new Set(retrievalContext?.equipment || ['stovetop', 'oven']);
  const instructionBlob = `${elevatedInstructions.join('\n')}\n${changes.map((c) => `${c?.title || ''} ${c?.whatChanged || ''}`).join('\n')}`;
  const disallowedUsed = [];
  for (const { id, pattern } of SPECIALIZED_EQUIPMENT_PATTERNS) {
    if (!allowedEquipment.has(id) && pattern.test(instructionBlob)) {
      // Only penalize if the base recipe itself did not already mention this equipment
      const baseBlob = (Array.isArray(baseRecipe?.instructions) ? baseRecipe.instructions : []).join('\n');
      if (!pattern.test(baseBlob)) {
        disallowedUsed.push(id);
      }
    }
  }
  scores.push({
    name: 'elevation_equipment_match',
    value: disallowedUsed.length === 0 ? 1.0 : 0.0,
    reason: disallowedUsed.length === 0
      ? 'Only used equipment available to the cook'
      : `Referenced unavailable equipment: ${disallowedUsed.join(', ')}`
  });

  // 4. Knowledge grounding (did elevation apply >=1 retrieved technique, flavor pairing, or food-science bridge?)
  const techniqueCards = retrievalContext?.techniqueCards || [];
  const flavorCards = retrievalContext?.flavorCards || [];
  const foodScienceCards = retrievalContext?.foodScienceCards || [];
  const fullElevatedText = `${elevatedIngredients.join('\n')}\n${instructionBlob}`.toLowerCase();

  let groundedHits = 0;
  for (const tech of techniqueCards) {
    const citedById = changes.some((c) => c?.techniqueId === tech.id);
    const nameTokens = tech.name.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 5);
    const matchedByText = nameTokens.length > 0 && nameTokens.filter((t) => fullElevatedText.includes(t)).length >= Math.min(2, nameTokens.length);
    if (citedById || matchedByText) groundedHits += 1;
  }
  for (const card of flavorCards) {
    for (const suggestion of card.suggestions || []) {
      const phrase = suggestion.item.toLowerCase().split('(')[0].trim();
      const firstTwoWords = phrase.split(/\s+/).slice(0, 2).join(' ');
      if (firstTwoWords.length >= 4 && fullElevatedText.includes(firstTwoWords)) {
        groundedHits += 1;
        break;
      }
    }
  }
  for (const card of foodScienceCards) {
    for (const pairing of card.pairings || []) {
      const phrase = String(pairing.item || '').toLowerCase().trim();
      if (phrase.length >= 3 && fullElevatedText.includes(phrase)) {
        groundedHits += 1;
        break;
      }
    }
  }
  const hasKnowledge = techniqueCards.length + flavorCards.length + foodScienceCards.length > 0;
  const groundedScore = !hasKnowledge ? 1.0 : groundedHits > 0 ? 1.0 : 0.0;
  scores.push({
    name: 'elevation_grounded_cards',
    value: groundedScore,
    reason: hasKnowledge
      ? `${groundedHits} retrieved culinary card(s) reflected in elevated recipe`
      : 'No knowledge cards retrieved for recipe'
  });

  // 5. Allergen & process safety clean check
  const safetyClean = elevatedRecipe?.allergenValidation !== 'FAILED'
    && elevatedRecipe?.processSafetyValidation !== 'FAILED';
  scores.push({
    name: 'elevation_safety_clean',
    value: safetyClean ? 1.0 : 0.0,
    reason: safetyClean ? 'Passed allergen and process safety checks' : 'Safety validation did not pass'
  });

  return scores;
}
