import { OpikClient, runBackgroundWork } from '../opik-client.js';
import { getRecipeModel, RECIPE_MAX_TOKENS, runRecipeModelJson } from '../recipe-model.js';
import { buildGenerationConstraints, normalizeCulinaryProfile } from '../../../shared/culinary-profile.js';
import { AllergenSafetyError, enforceAllergenSafety } from '../../../shared/allergen-graph.js';
import { ProcessSafetyError, applyProcessSafetyGates, enforceRecipeSafety } from '../process-safety.js';
import { resolveElevationSystemPrompt } from '../prompt-registry.js';
import {
  formatElevationContextForPrompt,
  normalizeElevationStyle,
  retrieveElevationContextWithD1
} from '../culinary-knowledge/retriever.js';
import { scoreElevationOutput } from '../elevation-scoring.js';

const ELEVATION_CHANGE_CATEGORIES = new Set([
  'flavor_pairing',
  'technique',
  'modern_equipment',
  'texture_finish'
]);

const SPICE_LEVEL_LABELS = Object.freeze({
  0: 'no heat / mild',
  1: 'very mild',
  2: 'mild-medium',
  3: 'medium',
  4: 'hot',
  5: 'very hot'
});

export const ELEVATION_SCHEMA = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description: 'Creative and descriptive recipe name'
    },
    description: {
      type: 'string',
      description: 'Brief description of the dish, its flavors, and what makes it special'
    },
    ingredients: {
      type: 'array',
      items: {
        type: 'string',
        description: 'Ingredient with precise quantity and measurements'
      },
      description: 'Complete list of ingredients with quantities'
    },
    instructions: {
      type: 'array',
      items: {
        type: 'string',
        description: 'Clear and specific cooking instruction step'
      },
      description: 'Step-by-step cooking instructions'
    },
    prepTime: {
      type: 'string',
      description: 'Preparation time (e.g., \'15 minutes\')'
    },
    cookTime: {
      type: 'string',
      description: 'Cooking time (e.g., \'30 minutes\')'
    },
    totalTime: {
      type: 'string',
      description: 'Total time including prep and cook time'
    },
    servings: {
      type: 'string',
      description: 'Number of servings (e.g., \'4 servings\')'
    },
    difficulty: {
      type: 'string',
      enum: ['Easy', 'Medium', 'Hard'],
      description: 'Difficulty level of the recipe'
    },
    cuisine: {
      type: 'string',
      description: 'Type of cuisine (e.g., \'Italian\', \'Mexican\')'
    },
    dietary: {
      type: 'array',
      items: {
        type: 'string'
      },
      description: 'Dietary restrictions or preferences (e.g., \'vegetarian\', \'gluten-free\')'
    },
    tips: {
      type: 'array',
      items: {
        type: 'string'
      },
      description: 'Helpful cooking tips and variations'
    },
    elevationSummary: {
      type: 'string',
      description: 'One-sentence summary explaining how the recipe was elevated'
    },
    elevationChanges: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['flavor_pairing', 'technique', 'modern_equipment', 'texture_finish']
          },
          title: { type: 'string' },
          whatChanged: { type: 'string' },
          whyItWorks: { type: 'string' },
          techniqueId: { type: 'string' },
          pantryMatch: { type: 'boolean' }
        },
        required: ['category', 'title', 'whatChanged', 'whyItWorks']
      },
      description: '2 to 4 concrete upgrades made to flavor, technique, equipment, or texture'
    }
  },
  required: ['name', 'description', 'ingredients', 'instructions', 'prepTime', 'cookTime', 'totalTime', 'servings', 'difficulty']
};

function asCleanString(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function asStringArray(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }
  return [];
}

function normalizeElevationChanges(rawChanges, retrievalContext) {
  if (!Array.isArray(rawChanges)) return [];
  const validTechIds = new Set((retrievalContext?.techniqueCards || []).map((t) => t.id));
  return rawChanges
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const rawCategory = typeof entry.category === 'string' ? entry.category.trim().toLowerCase() : 'technique';
      const category = ELEVATION_CHANGE_CATEGORIES.has(rawCategory) ? rawCategory : 'technique';
      const title = asCleanString(entry.title);
      const whatChanged = asCleanString(entry.whatChanged || entry.what_changed || entry.change);
      const whyItWorks = asCleanString(entry.whyItWorks || entry.why_it_works || entry.why);
      if (!title || !whatChanged) return null;
      const techniqueId = typeof entry.techniqueId === 'string' && validTechIds.has(entry.techniqueId.trim())
        ? entry.techniqueId.trim()
        : undefined;
      return {
        category,
        title,
        whatChanged,
        whyItWorks: whyItWorks || 'Deepens flavor and improves consistency.',
        ...(techniqueId ? { techniqueId } : {}),
        ...(entry.pantryMatch === true ? { pantryMatch: true } : {})
      };
    })
    .filter(Boolean)
    .slice(0, 5);
}

function buildMockElevationChanges(retrievalContext) {
  const changes = [];
  const topTech = retrievalContext?.techniqueCards?.[0];
  if (topTech) {
    changes.push({
      category: topTech.category === 'modern' ? 'modern_equipment' : 'technique',
      title: topTech.name,
      whatChanged: topTech.parameters,
      whyItWorks: topTech.whyItWorks,
      techniqueId: topTech.id
    });
  }
  const topFlavor = retrievalContext?.flavorCards?.[0]?.suggestions?.[0];
  if (topFlavor) {
    changes.push({
      category: topFlavor.role === 'texture_finish' ? 'texture_finish' : 'flavor_pairing',
      title: `Flavor boost with ${topFlavor.item}`,
      whatChanged: `Incorporate ${topFlavor.item} to strengthen ${topFlavor.role} balance.`,
      whyItWorks: topFlavor.note,
      ...(topFlavor.pantryMatch ? { pantryMatch: true } : {})
    });
  }
  return changes;
}

function buildElevationUserPrompt(recipe, retrievalContext, promptOptions = {}) {
  const {
    hardAllergens = [],
    elevationFocus = '',
    servings = null,
    cuisine = '',
    spiceLevel = null,
    dietary = [],
    excludeIngredients = [],
    softAvoids = [],
    maxCookTimeMin = null,
    skillLevel = ''
  } = promptOptions;

  const safeIngredients = asStringArray(recipe.ingredients);
  const safeInstructions = asStringArray(recipe.instructions);
  const safeName = asCleanString(recipe.name, 'Unnamed Recipe');
  const safeDescription = asCleanString(recipe.description, 'No description available');
  const safePrepTime = asCleanString(recipe.prepTime || recipe.prep_time, 'Not specified');
  const safeCookTime = asCleanString(recipe.cookTime || recipe.cook_time, 'Not specified');
  const safeTotalTime = asCleanString(recipe.totalTime || recipe.total_time, 'Not specified');
  const safeServings = asCleanString(
    typeof recipe.servings === 'number' ? `${recipe.servings} servings` : (recipe.servings || recipe.recipe_yield),
    'Not specified'
  );
  const safeDifficulty = asCleanString(recipe.difficulty, 'Not specified');
  const safeCuisine = asCleanString(recipe.cuisine, 'Not specified');
  const safeDietary = Array.isArray(recipe.dietary) && recipe.dietary.length > 0
    ? recipe.dietary.join(', ')
    : (typeof recipe.dietary === 'string' && recipe.dietary.trim() ? recipe.dietary.trim() : 'None specified');
  const safeTips = Array.isArray(recipe.tips) && recipe.tips.length > 0
    ? recipe.tips.join(', ')
    : (typeof recipe.tips === 'string' && recipe.tips.trim() ? recipe.tips.trim() : 'None provided');

  const contextBlock = formatElevationContextForPrompt(retrievalContext);
  const constraintLines = [];
  if (servings) {
    constraintLines.push(
      `- Target servings: ${servings} (scale ingredient quantities proportionally to yield ${servings} servings and set servings to "${servings} servings")`
    );
  }
  if (cuisine) {
    constraintLines.push(
      `- Target cuisine style: ${cuisine} (keep the dish recognizable while leaning into ${cuisine} aromatics and techniques)`
    );
  }
  if (spiceLevel !== null && spiceLevel !== undefined) {
    constraintLines.push(`- Target spice level: ${spiceLevel}/5 (${SPICE_LEVEL_LABELS[spiceLevel] || 'medium'})`);
  }
  if (Array.isArray(dietary) && dietary.length > 0) {
    constraintLines.push(`- Dietary requirements (strict): ${dietary.join(', ')}`);
  }
  if (Array.isArray(excludeIngredients) && excludeIngredients.length > 0) {
    constraintLines.push(`- Exclude ingredients (do not include): ${excludeIngredients.join(', ')}`);
  }
  if (Array.isArray(softAvoids) && softAvoids.length > 0) {
    constraintLines.push(`- Avoid if possible: ${softAvoids.join(', ')}`);
  }
  if (maxCookTimeMin) {
    constraintLines.push(`- Maximum total cooking time: ${maxCookTimeMin} minutes`);
  }
  if (skillLevel) {
    constraintLines.push(`- Cook skill level: ${skillLevel}`);
  }
  const constraintsInstruction = constraintLines.length > 0
    ? `\n\n### Target Constraints (MUST honor in the elevated recipe):\n${constraintLines.join('\n')}`
    : '';
  const focusInstruction = typeof elevationFocus === 'string' && elevationFocus.trim()
    ? `\n\n### User Elevation Focus:\n${elevationFocus.trim().slice(0, 300)}`
    : '';
  const safetyInstruction = hardAllergens.length > 0
    ? `\n\nHARD SAFETY REQUIREMENT: do not add or retain these allergens: ${hardAllergens.join(', ')}. If a substitution is needed, choose an ingredient that is verifiably free of them.`
    : '';

  return `Please elevate this recipe with your professional culinary expertise:

**Original Recipe:**
name: ${safeName}
description: ${safeDescription}

ingredients:
${safeIngredients.map((ing) => `- ${ing}`).join('\n')}

instructions:
${safeInstructions.map((inst, i) => `${i + 1}. ${inst}`).join('\n')}

additionalDetails:
- prepTime: ${safePrepTime}
- cookTime: ${safeCookTime}
- totalTime: ${safeTotalTime}
- servings: ${safeServings}
- difficulty: ${safeDifficulty}
- cuisine: ${safeCuisine}
- dietary: ${safeDietary}
- tips: ${safeTips}

${contextBlock}${constraintsInstruction}${focusInstruction}

Please provide the elevated version following the JSON schema, including \`elevationSummary\` and \`elevationChanges\` explaining the 2-4 concrete upgrades made and why each works.${safetyInstruction}`;
}

function resolveOptionsFromContext(recipe, options = {}) {
  const rawProfile = options.culinaryProfile && typeof options.culinaryProfile === 'object'
    ? options.culinaryProfile
    : null;
  const profile = rawProfile
    ? normalizeCulinaryProfile(rawProfile)
    : null;
  const applied = options.appliedConstraints || recipe?.appliedConstraints || {};
  const requested = options.requestedConstraints || {};
  const fallbackToApplied = Boolean(options.appliedConstraints) && !rawProfile && !options.requestedConstraints;

  const hardAllergens = Array.from(new Set([
    ...(Array.isArray(applied.hardAllergens) ? applied.hardAllergens : []),
    ...(Array.isArray(recipe?.hardAllergens) ? recipe.hardAllergens : []),
    ...(Array.isArray(profile?.hard_allergens) ? profile.hard_allergens : [])
  ]));

  const dietary = Array.from(new Set([
    ...(Array.isArray(applied.dietary) ? applied.dietary : []),
    ...(Array.isArray(recipe?.dietary) ? recipe.dietary : []),
    ...(Array.isArray(profile?.diet_tags) ? profile.diet_tags : [])
  ]));

  const equipment = Array.isArray(options.equipment) && options.equipment.length > 0
    ? options.equipment
    : (Array.isArray(applied.equipment) && applied.equipment.length > 0
      ? applied.equipment
      : (Array.isArray(profile?.equipment) ? profile.equipment : []));

  const softAvoids = Array.from(new Set([
    ...(Array.isArray(applied.softAvoids) ? applied.softAvoids : []),
    ...(Array.isArray(profile?.soft_avoids) ? profile.soft_avoids : [])
  ]));

  const excludeIngredients = Array.from(new Set([
    ...(Array.isArray(applied.excludeIngredients) ? applied.excludeIngredients : []),
    ...(Array.isArray(profile?.exclude_ingredients) ? profile.exclude_ingredients : [])
  ]));

  const rawServings = options.servings
    ?? requested.servings
    ?? rawProfile?.default_servings
    ?? (fallbackToApplied ? applied.servings : null);
  const servingsNum = rawServings !== null && rawServings !== undefined && rawServings !== ''
    ? Math.round(Number(rawServings))
    : NaN;
  const servings = Number.isFinite(servingsNum) && servingsNum > 0 ? servingsNum : null;

  const cuisine = asCleanString(options.cuisine || requested.cuisine || applied.cuisine || '');

  const rawSpice = options.spiceLevel
    ?? requested.spiceLevel
    ?? rawProfile?.spice_level
    ?? (fallbackToApplied ? applied.spiceLevel : null);
  const spiceNum = rawSpice !== null && rawSpice !== undefined && rawSpice !== ''
    ? Math.round(Number(rawSpice))
    : NaN;
  const spiceLevel = Number.isFinite(spiceNum)
    ? Math.min(5, Math.max(0, spiceNum))
    : null;

  const rawMaxCookTime = options.maxCookTime
    ?? requested.maxCookTime
    ?? rawProfile?.max_cook_time_min
    ?? (fallbackToApplied ? applied.maxCookTime : null);
  const maxCookNum = rawMaxCookTime !== null && rawMaxCookTime !== undefined && rawMaxCookTime !== ''
    ? Math.round(Number(rawMaxCookTime))
    : NaN;
  const maxCookTimeMin = Number.isFinite(maxCookNum) && maxCookNum > 0 ? maxCookNum : null;

  const skillLevel = options.skillLevel || requested.skillLevel || applied.skillLevel || rawProfile?.skill_level || 'intermediate';
  const style = normalizeElevationStyle(options.elevationStyle || options.style);
  const elevationFocus = asCleanString(options.elevationFocus || options.focus);
  const pantryIngredients = Array.isArray(options.pantryIngredients) ? options.pantryIngredients : [];

  return {
    style,
    equipment,
    skillLevel,
    servings,
    cuisine,
    spiceLevel,
    maxCookTimeMin,
    hardAllergens,
    softAvoids,
    excludeIngredients,
    dietary,
    pantryIngredients,
    elevationFocus
  };
}

/**
 * Core culinary elevation engine shared by POST /elevate and POST /generate (elevate: true).
 */
export async function elevateRecipeWithKnowledge(recipe, env = {}, options = {}) {
  const ctx = options.ctx || null;
  const resolved = resolveOptionsFromContext(recipe, options);
  const retrievalContextPromise = retrieveElevationContextWithD1(
    recipe,
    resolved,
    env?.CULINARY_KB_DB || null
  );
  const promptResolutionPromise = env?.AI
    ? resolveElevationSystemPrompt(env, options.promptVariant || null)
    : null;
  const [retrievalContext, promptResolution] = promptResolutionPromise
    ? await Promise.all([retrievalContextPromise, promptResolutionPromise])
    : [await retrievalContextPromise, null];

  const annotateElevated = (value) => applyProcessSafetyGates(
    resolved.hardAllergens.length > 0 ? enforceAllergenSafety(value, resolved.hardAllergens) : value,
    env,
    { 'process_safety.surface': 'elevate' }
  );

  // Local development / mock mode when AI binding is absent
  if (!env?.AI) {
    const safeIngredients = asStringArray(recipe.ingredients);
    const safeInstructions = asStringArray(recipe.instructions);
    const safeTips = asStringArray(recipe.tips);
    const mockChanges = buildMockElevationChanges(retrievalContext);

    return annotateElevated({
      ...recipe,
      name: `Elevated ${recipe.name || 'Recipe'}`,
      description: `${recipe.description || 'Enhanced recipe'} (Enhanced with professional culinary techniques)`,
      ...(resolved.servings ? { servings: `${resolved.servings} servings` } : {}),
      ...(resolved.cuisine ? { cuisine: resolved.cuisine } : {}),
      ingredients: safeIngredients.map((ingredient) =>
        ingredient.includes('(') ? ingredient : `${ingredient} (preferably fresh, high-quality)`
      ),
      instructions: safeInstructions.map((instruction, index) =>
        `${instruction}${index === 0 ? ' (Pro tip: This step is crucial for building flavor layers)' : ''}`
      ),
      tips: [
        ...safeTips,
        'Use high-quality, fresh ingredients for best results',
        'Taste and adjust seasoning throughout the cooking process',
        'Let the dish rest for a few minutes before serving to allow flavors to meld'
      ],
      elevationStyle: retrievalContext.style,
      elevationSummary: mockChanges.length > 0
        ? `Elevated with ${mockChanges.map((c) => c.title).join(' and ')}.`
        : 'Enhanced with culinary technique and balanced seasoning.',
      elevationChanges: mockChanges,
      elevationMetadata: {
        promptVersion: 'mock-ai',
        style: retrievalContext.style,
        equipment: retrievalContext.equipment,
        archetypes: retrievalContext.archetypes,
        kbSource: retrievalContext.kbSource || 'bundled',
        knowledgeCardsUsed: retrievalContext.cardIds
      },
      elevatedAt: new Date().toISOString(),
      elevationMethod: 'mock-ai',
      mockMode: true
    });
  }

  const model = getRecipeModel(env);
  const userPrompt = buildElevationUserPrompt(recipe, retrievalContext, {
    hardAllergens: resolved.hardAllergens,
    elevationFocus: resolved.elevationFocus,
    servings: resolved.servings,
    cuisine: resolved.cuisine,
    spiceLevel: resolved.spiceLevel,
    dietary: resolved.dietary,
    excludeIngredients: resolved.excludeIngredients,
    softAvoids: resolved.softAvoids,
    maxCookTimeMin: resolved.maxCookTimeMin,
    skillLevel: resolved.skillLevel
  });

  // Optional Opik tracing (never breaks elevation on failure)
  let opikClient = null;
  let trace = null;
  let traceId = null;
  if (env.OPIK_API_KEY) {
    try {
      opikClient = new OpikClient(env.OPIK_API_KEY, env.OPIK_WORKSPACE || 'recipe-generation');
      if (opikClient.isHealthy()) {
        trace = opikClient.createTrace(
          'recipe_elevation',
          {
            recipeName: recipe?.name || 'Unnamed Recipe',
            elevationStyle: retrievalContext.style,
            equipment: retrievalContext.equipment,
            archetypes: retrievalContext.archetypes,
            knowledgeCardsUsed: retrievalContext.cardIds,
            elevationFocus: resolved.elevationFocus || null
          },
          null,
          {
            promptVersion: promptResolution.version,
            promptSource: promptResolution.source,
            model
          }
        );
        traceId = opikClient.getTraceId(trace);
      }
    } catch (opikErr) {
      console.warn('Opik elevation trace initialization failed:', opikErr?.message || opikErr);
    }
  }

  let response;
  try {
    response = await runRecipeModelJson(env.AI, model, {
      messages: [
        { role: 'system', content: promptResolution.systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'recipe_elevation',
          schema: ELEVATION_SCHEMA
        }
      },
      max_tokens: RECIPE_MAX_TOKENS,
      temperature: 0.65
    });
  } catch (aiError) {
    if (opikClient && trace) {
      opikClient.endTrace(trace, aiError);
      await runBackgroundWork(ctx, () => opikClient.flush());
    }
    throw new Error(`AI elevation failed: ${aiError.message || aiError.toString()}`);
  }

  if (!response || !response.response) {
    const err = new Error('Invalid response from LLaMA model for recipe elevation');
    if (opikClient && trace) {
      opikClient.endTrace(trace, err);
      await runBackgroundWork(ctx, () => opikClient.flush());
    }
    throw err;
  }

  let elevatedRecipe = response.response;
  if (!elevatedRecipe || typeof elevatedRecipe !== 'object') {
    throw new Error(`AI returned invalid response type: ${typeof elevatedRecipe}. Expected object.`);
  }
  if (elevatedRecipe.recipe && typeof elevatedRecipe.recipe === 'object') {
    elevatedRecipe = elevatedRecipe.recipe;
  }
  if (!elevatedRecipe || typeof elevatedRecipe !== 'object') {
    throw new Error('AI returned invalid nested recipe object for elevation');
  }

  // Normalize capitalized field variants
  if (elevatedRecipe.Ingredients && !elevatedRecipe.ingredients) {
    elevatedRecipe.ingredients = elevatedRecipe.Ingredients;
    delete elevatedRecipe.Ingredients;
  }
  if (elevatedRecipe.Instructions && !elevatedRecipe.instructions) {
    elevatedRecipe.instructions = elevatedRecipe.Instructions;
    delete elevatedRecipe.Instructions;
  }
  if (elevatedRecipe.Name && !elevatedRecipe.name) {
    elevatedRecipe.name = elevatedRecipe.Name;
    delete elevatedRecipe.Name;
  }
  if (elevatedRecipe.Description && !elevatedRecipe.description) {
    elevatedRecipe.description = elevatedRecipe.Description;
    delete elevatedRecipe.Description;
  }

  if (elevatedRecipe.ingredients && typeof elevatedRecipe.ingredients === 'object' && !Array.isArray(elevatedRecipe.ingredients)) {
    elevatedRecipe.ingredients = Object.entries(elevatedRecipe.ingredients)
      .map(([key, value]) => (typeof value === 'string' ? value : `${key}: ${value}`));
  }
  if (elevatedRecipe.instructions && typeof elevatedRecipe.instructions === 'object' && !Array.isArray(elevatedRecipe.instructions)) {
    elevatedRecipe.instructions = Object.values(elevatedRecipe.instructions).filter((item) => typeof item === 'string');
  }

  if (!elevatedRecipe.name) elevatedRecipe.name = `Elevated ${recipe.name || 'Recipe'}`;
  if (!elevatedRecipe.servings) {
    elevatedRecipe.servings = resolved.servings
      ? `${resolved.servings} servings`
      : (recipe.servings || recipe.recipe_yield || '4 servings');
  }
  if (typeof elevatedRecipe.servings === 'number') elevatedRecipe.servings = `${elevatedRecipe.servings} servings`;
  if (!elevatedRecipe.cuisine) elevatedRecipe.cuisine = resolved.cuisine || recipe.cuisine || '';
  if (!elevatedRecipe.dietary) elevatedRecipe.dietary = recipe.dietary || [];
  if (elevatedRecipe.dietaryConsiderations) {
    elevatedRecipe.dietary = Array.isArray(elevatedRecipe.dietaryConsiderations)
      ? elevatedRecipe.dietaryConsiderations
      : [elevatedRecipe.dietaryConsiderations];
    delete elevatedRecipe.dietaryConsiderations;
  }

  // Preserve original recipe photo & source URL when elevating an existing recipe
  const preservedImage = recipe.image_url || recipe.image || null;
  if (preservedImage && !elevatedRecipe.image_url) {
    elevatedRecipe.image_url = preservedImage;
  }
  if (recipe.source_url && !elevatedRecipe.source_url) {
    elevatedRecipe.source_url = recipe.source_url;
  }

  const normalizedChanges = normalizeElevationChanges(elevatedRecipe.elevationChanges, retrievalContext);
  elevatedRecipe.elevationStyle = retrievalContext.style;
  elevatedRecipe.elevationSummary = asCleanString(
    elevatedRecipe.elevationSummary,
    normalizedChanges.length > 0
      ? `Elevated with ${normalizedChanges.map((c) => c.title).join(', ')}.`
      : 'Elevated with refined technique and balanced flavor.'
  );
  elevatedRecipe.elevationChanges = normalizedChanges;
  elevatedRecipe.elevationMetadata = {
    promptVersion: promptResolution.version,
    promptSource: promptResolution.source,
    style: retrievalContext.style,
    equipment: retrievalContext.equipment,
    archetypes: retrievalContext.archetypes,
    kbSource: retrievalContext.kbSource || 'bundled',
    knowledgeCardsUsed: retrievalContext.cardIds,
    ...(traceId ? { traceId } : {})
  };
  elevatedRecipe.elevatedAt = new Date().toISOString();
  elevatedRecipe.elevationMethod = 'llama-ai-culinary-expert';
  if (traceId) elevatedRecipe.traceId = traceId;

  const safeResult = annotateElevated(elevatedRecipe);

  // Record deterministic Opik evaluation scores
  if (opikClient && trace) {
    await runBackgroundWork(ctx, async () => {
      try {
        const scores = scoreElevationOutput(recipe, safeResult, retrievalContext);
        opikClient.endTrace(trace);
        if (traceId) {
          await opikClient.logTraceFeedbackBatch(traceId, scores);
        } else {
          await opikClient.flush();
        }
      } catch (scoreErr) {
        console.warn('Failed to log Opik elevation scores:', scoreErr?.message || scoreErr);
      }
    });
  }

  return safeResult;
}

/**
 * HTTP handler for POST /elevate — elevates an existing recipe directly in one
 * pass using Structured Culinary Knowledge, equipment gating, and safety gates.
 */
export async function handleElevate(request, env, corsHeaders, ctx = null) {
  let requestBody;
  try {
    requestBody = await request.json();
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: 'Invalid JSON in request body' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const baseRecipe = requestBody?.baseRecipe || requestBody?.recipe || null;
  if (!baseRecipe || typeof baseRecipe !== 'object' || Array.isArray(baseRecipe)) {
    return new Response(
      JSON.stringify({ success: false, error: 'baseRecipe object is required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const name = asCleanString(baseRecipe.name);
  const ingredients = asStringArray(baseRecipe.ingredients);
  const instructions = asStringArray(baseRecipe.instructions);
  if (!name || (ingredients.length === 0 && instructions.length === 0)) {
    return new Response(
      JSON.stringify({ success: false, error: 'baseRecipe must include a name and at least one ingredient or instruction' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const profile = requestBody.culinaryProfile
    ? normalizeCulinaryProfile(requestBody.culinaryProfile)
    : null;
  const rawConstraints = {
    ...(requestBody.constraints || {}),
    ...(Array.isArray(requestBody.equipment) ? { equipment: requestBody.equipment } : {}),
    ...(Array.isArray(requestBody.hardAllergens) ? { hardAllergens: requestBody.hardAllergens } : {}),
    ...(Array.isArray(requestBody.dietary) ? { dietary: requestBody.dietary } : {}),
    ...(Array.isArray(requestBody.excludeIngredients) ? { excludeIngredients: requestBody.excludeIngredients } : {}),
    ...(requestBody.servings !== undefined ? { servings: requestBody.servings } : {}),
    ...(typeof requestBody.cuisine === 'string' && requestBody.cuisine.trim() ? { cuisine: requestBody.cuisine } : {}),
    ...(requestBody.maxCookTime !== undefined ? { maxCookTime: requestBody.maxCookTime } : {}),
    ...(typeof requestBody.skillLevel === 'string' && requestBody.skillLevel.trim() ? { skillLevel: requestBody.skillLevel } : {}),
    ...(requestBody.spiceLevel !== undefined ? { spiceLevel: requestBody.spiceLevel } : {})
  };
  const appliedConstraints = buildGenerationConstraints(profile, rawConstraints);

  try {
    const elevated = await elevateRecipeWithKnowledge(baseRecipe, env, {
      elevationStyle: requestBody.elevationStyle || requestBody.style,
      elevationFocus: requestBody.elevationFocus || requestBody.focus,
      culinaryProfile: requestBody.culinaryProfile || profile,
      requestedConstraints: rawConstraints,
      appliedConstraints,
      equipment: appliedConstraints.equipment,
      pantryIngredients: requestBody.pantryIngredients || [],
      promptVariant: requestBody.promptVariant || null,
      ctx
    });

    const verified = enforceRecipeSafety(
      elevated,
      appliedConstraints.hardAllergens,
      env,
      { 'process_safety.surface': 'elevate' }
    );
    verified.appliedConstraints = appliedConstraints;

    return new Response(
      JSON.stringify({
        success: true,
        recipe: verified,
        source: 'elevated',
        appliedConstraints,
        elevationMetadata: verified.elevationMetadata || null,
        traceId: verified.traceId || null
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    if (error instanceof AllergenSafetyError || error instanceof ProcessSafetyError) {
      return new Response(
        JSON.stringify({
          success: false,
          error: error.message,
          code: error instanceof AllergenSafetyError ? 'allergen_safety_violation' : 'process_safety_violation',
          summary: error.summary || null
        }),
        { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.error('Error in POST /elevate:', error);
    return new Response(
      JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Recipe elevation failed'
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
}
