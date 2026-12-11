import { OpikClient } from '../opik-client.js';
import { getRecipeFromKV } from '../../../shared/kv-storage.js';
import { withIngredientEntityFeature } from '../../../shared/ingredient-entity.js';
import { withCookProgramFeature } from '../../../shared/cook-program.js';
import { buildGenerationConstraints } from '../../../shared/culinary-profile.js';
import {
  AllergenSafetyError,
  enforceAllergenSafety,
  isRecipeSafe
} from '../../../shared/allergen-graph.js';
import {
  ProcessSafetyError,
  applyProcessSafetyGates,
  enforceRecipeSafety
} from '../process-safety.js';
import {
  RecipeQualityError,
  assertRecipeQuality,
  buildQualityBar,
  withQualityMetadata
} from '../quality-bar.js';
import {
  isRecipeProcessGraphEnabled,
  withRecipeProcessGraph
} from '../../../shared/recipe-process-graph.js';
import { buildRecipeUncertainty, isUncertaintyGuardsEnabled } from '../../../shared/uncertainty.js';
import {
  enforceRecipeSafetyWithRemediation,
  RecipeRemediationAbstainError
} from '../recipe-remediation.js';

function buildSafetyErrorUncertainty(error) {
  return buildRecipeUncertainty({
    ingredients: [],
    allergenSummary: error instanceof AllergenSafetyError ? error.summary : null,
    processSafetySummary: error instanceof ProcessSafetyError ? error.summary : error.processSafetySummary
  });
}

function withOptionalUncertaintyMetadata(recipe, appliedConstraints, env) {
  if (!isUncertaintyGuardsEnabled(env)) return recipe;
  const uncertaintySummary = buildRecipeUncertainty(recipe, {
    hardAllergens: appliedConstraints.hardAllergens,
    allergenSummary: recipe.allergenSummary,
    processSafetySummary: recipe.processSafetySummary,
    qualityBar: recipe.qualityBar
  });
  return {
    ...recipe,
    uncertaintySummary,
    qualityBar: recipe.qualityBar
      ? {
        ...recipe.qualityBar,
        uncertaintyLevel: uncertaintySummary.level,
        uncertaintyReasons: uncertaintySummary.reasons
      }
      : recipe.qualityBar,
    provenance: recipe.provenance
      ? {
        ...recipe.provenance,
        uncertaintyLevel: uncertaintySummary.level,
        uncertaintyReasons: uncertaintySummary.reasons
      }
      : recipe.provenance
  };
}

function applyIngredientEntityFeature(recipe, env, requestBody) {
  const context = requestBody?.geoCultural || requestBody?.geoCulturalContext;
  const feature = withIngredientEntityFeature(recipe, env, {
    requestedDietary: requestBody?.dietary ?? null,
    ...(context && typeof context === 'object' && !Array.isArray(context)
      ? { geoCultural: { ...context, cuisineString: requestBody?.cuisine || context.cuisineString || recipe.cuisine } }
      : {}),
    hostMap: env?.INGREDIENT_HOST_COUNTRY_MAP && typeof env.INGREDIENT_HOST_COUNTRY_MAP === 'object'
      ? env.INGREDIENT_HOST_COUNTRY_MAP
      : {}
  });
  if (feature.mode === 'shadow') {
    // eslint-disable-next-line no-console -- Counts only; ingredient text is never logged.
    console.info('Ingredient entity shadow telemetry', feature.telemetry);
  }
  const programFeature = withCookProgramFeature(feature.recipe, env);
  if (programFeature.mode === 'shadow') {
    // eslint-disable-next-line no-console -- Program telemetry contains counts and reason codes only.
    console.info('Cook program shadow telemetry', programFeature.telemetry);
  }
  return programFeature.recipe;
}

export const RECIPE_PROMPT_VERSION = 'recipe-gen-v1';

function normalizePantryExpiry(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

/**
 * Compute deterministic quality, safety, remediation, and pantry-utilization
 * scores attached to every Opik generation trace for continuous-improvement
 * dataset harvesting and prompt-version comparison.
 */
export function buildDeterministicTraceScores(finalRecipe, requestBody = {}, remediation = null) {
  const scores = [];
  const qualityBar = finalRecipe?.qualityBar;
  if (qualityBar && typeof qualityBar.score === 'number' && Number.isFinite(qualityBar.score)) {
    const normalized = Math.round((Math.max(0, Math.min(100, qualityBar.score)) / 100) * 1000) / 1000;
    scores.push({
      name: 'quality_score',
      value: normalized,
      categoryName: qualityBar.status || 'unknown',
      reason: Array.isArray(qualityBar.warnings) && qualityBar.warnings.length > 0
        ? `Warnings: ${qualityBar.warnings.join(', ')}`
        : 'All deterministic quality checks passed'
    });
  }

  if (qualityBar && typeof qualityBar.ingredientStepCoverage === 'number' && Number.isFinite(qualityBar.ingredientStepCoverage)) {
    const ratio = Math.round((Math.max(0, Math.min(100, qualityBar.ingredientStepCoverage)) / 100) * 1000) / 1000;
    scores.push({
      name: 'ingredient_coverage',
      value: ratio,
      categoryName: ratio >= 0.9 ? 'high' : ratio >= 0.7 ? 'medium' : 'low',
      reason: `${qualityBar.ingredientStepCoverage}% of recipe ingredients referenced in instructions`
    });
  }

  const processBlocked = finalRecipe?.processSafetySummary?.status === 'blocked' || finalRecipe?.processSafetySummary?.blocked === true;
  scores.push({
    name: 'process_safety_pass',
    value: processBlocked ? 0 : 1,
    categoryName: processBlocked ? 'fail' : 'pass',
    reason: processBlocked ? 'Blocked by deterministic process-safety gate' : 'Passed deterministic process-safety checks'
  });

  const allergenBlocked = qualityBar?.allergenCheck === 'blocked' || finalRecipe?.allergenSummary?.blocked === true;
  scores.push({
    name: 'allergen_safety_pass',
    value: allergenBlocked ? 0 : 1,
    categoryName: allergenBlocked ? 'fail' : 'pass',
    reason: allergenBlocked ? 'Blocked by deterministic allergen gate' : 'Passed deterministic allergen checks'
  });

  const wasRemediated = Boolean(remediation);
  scores.push({
    name: 'remediation_triggered',
    value: wasRemediated ? 1 : 0,
    categoryName: wasRemediated ? 'remediated' : 'clean',
    reason: wasRemediated
      ? `Deterministic safety/quality remediation ran (${remediation.attempts || 1} attempt(s))`
      : 'Passed on first draft without remediation'
  });

  if (requestBody?.usePantry === true && Array.isArray(requestBody.pantryIngredients) && requestBody.pantryIngredients.length > 0) {
    const recipeIngText = (Array.isArray(finalRecipe?.ingredients) ? finalRecipe.ingredients : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.name || entry?.text || ''))
      .join(' ')
      .toLowerCase();
    const matched = requestBody.pantryIngredients.filter((item) => {
      const needle = String(item?.name || '').trim().toLowerCase();
      return needle.length >= 2 && recipeIngText.includes(needle);
    }).length;
    const utilization = Math.round((matched / requestBody.pantryIngredients.length) * 1000) / 1000;
    scores.push({
      name: 'pantry_utilization',
      value: utilization,
      categoryName: matched > 0 ? 'used' : 'unused',
      reason: `Used ${matched}/${requestBody.pantryIngredients.length} provided pantry item(s)`
    });
  }

  return scores;
}

/**
 * Recipe generation endpoint handler - processes recipe generation requests
 */
export async function handleGenerate(request, env, corsHeaders) {
  let remediation = null;
  try {
    // Parse the request body
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return new Response(JSON.stringify({
        error: 'Content-Type must be application/json'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    const requestBody = await request.json();
    if (requestBody?.usePantry === true && Array.isArray(requestBody.pantryIngredients)) {
      const seenPantryNames = new Set();
      requestBody.pantryIngredients = requestBody.pantryIngredients
        .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim())
        .map((item) => {
          const name = item.name.trim().replace(/\s+/g, ' ').slice(0, 200);
          const key = name.toLocaleLowerCase();
          if (seenPantryNames.has(key)) return null;
          seenPantryNames.add(key);
          const hasNumericQuantity = typeof item.quantity === 'number'
            || (typeof item.quantity === 'string' && item.quantity.trim() !== '');
          const numericQuantity = hasNumericQuantity ? Number(item.quantity) : null;
          const expiresOn = normalizePantryExpiry(item.expiresOn);
          return {
            name,
            quantity: Number.isFinite(numericQuantity) && numericQuantity >= 0 ? numericQuantity : null,
            unit: typeof item.unit === 'string' && item.unit.trim() ? item.unit.trim().slice(0, 40) : null,
            expiresOn
          };
        })
        .filter(Boolean)
        .slice(0, 50);
    } else {
      requestBody.pantryIngredients = [];
    }
    requestBody.prioritizeExpiring = requestBody.usePantry === true && requestBody.prioritizeExpiring === true;
    if (requestBody.prioritizeExpiring) {
      requestBody.pantryIngredients.sort((left, right) => {
        if (!left.expiresOn && !right.expiresOn) return 0;
        if (!left.expiresOn) return 1;
        if (!right.expiresOn) return -1;
        return left.expiresOn.localeCompare(right.expiresOn);
      });
    }
    const profile = requestBody?.culinaryProfile || requestBody?.profile || {};
    // Keep the generation worker compatible with the existing flat request
    // contract while allowing an authenticated client to provide profile
    // defaults. Explicit request fields remain authoritative.
    const appliedConstraints = buildGenerationConstraints(profile, requestBody);
    Object.assign(requestBody, appliedConstraints);

    // Validate required fields - either recipeName or ingredients must be provided
    if (!requestBody.recipeName &&
        (!requestBody.ingredients || !Array.isArray(requestBody.ingredients) || requestBody.ingredients.length === 0)) {
      return new Response(JSON.stringify({
        error: 'Either recipeName or ingredients field is required. ingredients must be a non-empty array if provided.'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    // Check if we're in a local development environment without AI access
    if (!env.AI || !env.RECIPE_VECTORS) {
      // Running in local dev mode - returning mock response
      const mockRecipe = {
        name: `Mock Recipe for: ${requestBody.recipeName || requestBody.ingredients?.join(', ') || 'Unknown'}`,
        description: 'This is a mock recipe generated for local testing',
        ingredients: ['2 cups mock ingredient 1', '1 lb mock ingredient 2', '1 tbsp mock seasoning'],
        instructions: ['1. Prepare mock ingredients', '2. Cook according to mock method', '3. Serve hot'],
        prepTime: '15 minutes',
        cookTime: '20 minutes',
        totalTime: '35 minutes',
        // buildGenerationConstraints normalizes this field before mock generation.
        servings: requestBody.servings,
        difficulty: 'Easy',
        cuisine: requestBody.cuisine || 'Mock Cuisine',
        // Keep the normalized dietary list, including an intentional empty list.
        dietary: requestBody.dietary,
        generatedAt: new Date().toISOString(),
        sourceIngredients: requestBody.ingredients || [],
        generationTime: 0,
        similarRecipesFound: 0,
        mockMode: true,
        appliedConstraints
      };

      // Check if elevation is requested in mock mode
      let finalRecipe = enforceRecipeSafety(
        mockRecipe,
        appliedConstraints.hardAllergens,
        env,
        { 'process_safety.surface': 'generate_mock' }
      );
      if (requestBody.elevate === true) {
        try {
          finalRecipe = await elevateRecipe(mockRecipe, env);
        } catch (elevationError) {
          // Safety failures must never fall back to an unchecked recipe.
          if (elevationError instanceof AllergenSafetyError) throw elevationError;
          if (elevationError instanceof ProcessSafetyError) throw elevationError;
          // If elevation fails, return the original recipe with a warning
          console.warn('Recipe elevation failed in mock mode:', elevationError.message);
          finalRecipe = {
            ...finalRecipe,
            elevationError: 'Recipe elevation failed, returning original recipe',
            elevationFailed: true
          };
        }
      }

      // Check if image generation is requested in mock mode
      if (requestBody.generateImage === true) {
        try {
          const imageUrl = await generateRecipeImage(finalRecipe, env);
          if (imageUrl) {
            finalRecipe.image_url = imageUrl;
          }
        } catch (imageError) {
          // If image generation fails, log the error but don't fail the entire request
          console.warn('Recipe image generation failed in mock mode:', imageError.message);
          finalRecipe.imageGenerationError = 'Image generation failed, recipe generated without image';
        }
      }

      finalRecipe = withRecipeProcessGraph(finalRecipe, {
        enabled: isRecipeProcessGraphEnabled(env),
        recipeId: requestBody.recipeId || requestBody.id || null
      });

      finalRecipe = withQualityMetadata(finalRecipe, {
        source: requestBody.elevate === true ? 'elevated' : 'ai_generated',
        generationMethod: finalRecipe.elevationMethod || 'mock',
        hardAllergens: appliedConstraints.hardAllergens,
        appliedConstraints,
        similarRecipeIds: []
      });
      finalRecipe = applyIngredientEntityFeature(finalRecipe, env, requestBody);

      finalRecipe = withOptionalUncertaintyMetadata(finalRecipe, appliedConstraints, env);

      return new Response(JSON.stringify({
        success: true,
        recipe: finalRecipe,
        appliedConstraints,
        processSafetySummary: finalRecipe.processSafetySummary || null,
        ...(finalRecipe.uncertaintySummary ? { uncertaintySummary: finalRecipe.uncertaintySummary } : {}),
        environment: env.ENVIRONMENT || 'development'
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    // Generate recipe using AI (Opik if available, otherwise LLaMA)
    let generatedRecipe;
    try {
      generatedRecipe = await generateRecipeWithAI(requestBody, env);
    } catch (error) {
      // The AI generation boundary keeps a failed quality draft private on the
      // Error object so the opt-in remediation path can inspect it. The off
      // path still rethrows the exact original error and response.
      if (!(error instanceof RecipeQualityError) || !error.draftRecipe) throw error;
      const repaired = await enforceRecipeSafetyWithRemediation(error.draftRecipe, {
        constraints: appliedConstraints,
        env,
        context: { 'process_safety.surface': 'generate' },
        initialError: error
      });
      generatedRecipe = repaired.recipe;
      remediation = repaired.remediation;
    }
    // Read the trace id off the raw generation result: the safety, elevation
    // and quality steps below rebuild the recipe object.
    const generationTraceId = generatedRecipe.traceId || null;
    let finalRecipe;
    if (remediation) {
      finalRecipe = generatedRecipe;
    } else {
      const checked = await enforceRecipeSafetyWithRemediation(generatedRecipe, {
        constraints: appliedConstraints,
        env,
        context: { 'process_safety.surface': 'generate' }
      });
      finalRecipe = checked.recipe;
      remediation = checked.remediation;
    }
    finalRecipe.appliedConstraints = appliedConstraints;

    // Check if elevation is requested
    if (requestBody.elevate === true) {
      try {
        finalRecipe = enforceRecipeSafety(
          await elevateRecipe(finalRecipe, env),
          appliedConstraints.hardAllergens,
          env,
          { 'process_safety.surface': 'elevate' }
        );
        finalRecipe.appliedConstraints = appliedConstraints;
      } catch (elevationError) {
        // Safety failures must never fall back to an unchecked recipe.
        if (elevationError instanceof AllergenSafetyError) throw elevationError;
        if (elevationError instanceof ProcessSafetyError) throw elevationError;
        // If elevation fails, return the original recipe with a warning
        console.warn('Recipe elevation failed:', elevationError.message);
        finalRecipe = {
          ...finalRecipe,
          elevationError: 'Recipe elevation failed, returning original recipe',
          elevationFailed: true
        };
      }
    }

    // Check if image generation is requested
    if (requestBody.generateImage === true) {
      try {
        const imageUrl = await generateRecipeImage(finalRecipe, env);
        if (imageUrl) {
          finalRecipe.image_url = imageUrl;
        }
      } catch (imageError) {
        // If image generation fails, log the error but don't fail the entire request
        console.warn('Recipe image generation failed:', imageError.message);
        finalRecipe.imageGenerationError = 'Image generation failed, recipe generated without image';
      }
    }

    finalRecipe = withRecipeProcessGraph(finalRecipe, {
      enabled: isRecipeProcessGraphEnabled(env),
      recipeId: requestBody.recipeId || requestBody.id || null
    });

    const qualityOptions = {
      source: requestBody.elevate === true ? 'elevated' : 'ai_generated',
      generationMethod: requestBody.elevate === true
        ? (finalRecipe.elevationMethod || 'llama-ai-elevate')
        : (finalRecipe.generationMethod || 'llama-ai'),
      model: env.AI ? '@cf/meta/llama-4-scout-17b-16e-instruct' : null,
      hardAllergens: appliedConstraints.hardAllergens,
      appliedConstraints,
      similarRecipeIds: finalRecipe.similarRecipeIds || []
    };
    try {
      finalRecipe = withQualityMetadata(finalRecipe, qualityOptions);
    } catch (error) {
      if (!(error instanceof RecipeQualityError)) throw error;
      const repaired = await enforceRecipeSafetyWithRemediation(finalRecipe, {
        constraints: appliedConstraints,
        env,
        context: { 'process_safety.surface': 'generate' },
        initialError: error
      });
      finalRecipe = withQualityMetadata(repaired.recipe, qualityOptions);
      remediation = repaired.remediation;
    }

    // The client sends this back to POST /feedback when the user saves, edits,
    // plans, cooks, or discards the recipe. Also log deterministic scores now.
    if (generationTraceId) {
      finalRecipe.traceId = generationTraceId;
      if (env.OPIK_API_KEY) {
        try {
          const scoreClient = new OpikClient(env.OPIK_API_KEY, 'recipe-generation');
          if (scoreClient.isHealthy() && typeof scoreClient.logTraceFeedbackBatch === 'function') {
            const deterministicScores = buildDeterministicTraceScores(finalRecipe, requestBody, remediation);
            await scoreClient.logTraceFeedbackBatch(generationTraceId, deterministicScores);
          }
        } catch (scoreError) {
          console.warn('Failed to attach deterministic Opik trace scores:', scoreError?.message || scoreError);
        }
      }
    }
    finalRecipe = applyIngredientEntityFeature(finalRecipe, env, requestBody);

    finalRecipe = withOptionalUncertaintyMetadata(finalRecipe, appliedConstraints, env);

    return new Response(JSON.stringify({
      success: true,
      recipe: finalRecipe,
      appliedConstraints,
      processSafetySummary: finalRecipe.processSafetySummary || null,
      ...(finalRecipe.uncertaintySummary ? { uncertaintySummary: finalRecipe.uncertaintySummary } : {}),
      ...(generationTraceId && { traceId: generationTraceId }),
      ...(remediation ? { remediation } : {}),
      ...(finalRecipe.reviewRequired ? { reviewRequired: true } : {}),
      environment: env.ENVIRONMENT || 'development'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    if (error instanceof RecipeRemediationAbstainError) {
      return new Response(JSON.stringify({
        error: 'Recipe remediation could not clear the deterministic safety gates',
        code: error.code,
        attempts: error.attempts,
        violations: error.violations,
        remediation: {
          modelId: 'recipe-remediation-v1',
          status: 'abstained',
          attempts: error.attempts,
          violations: error.violations,
          abstained: true
        }
      }), {
        status: error.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Allergen failures are client-actionable and must not expose the unsafe recipe.
    // When a process hazard fired in the same request, both summaries are
    // returned together; allergens remain the primary reason.
    if (error instanceof AllergenSafetyError) {
      return new Response(JSON.stringify({
        error: 'Recipe failed allergen safety validation',
        code: error.code,
        allergenSummary: error.summary,
        ...(error.processSafetySummary ? { processSafetySummary: error.processSafetySummary } : {}),
        ...(isUncertaintyGuardsEnabled(env) ? { uncertaintySummary: buildSafetyErrorUncertainty(error) } : {})
      }), {
        status: error.status,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    // Process hazards are withheld the same way: the unsafe technique text
    // never reaches the client, only the policy decision that stopped it.
    if (error instanceof ProcessSafetyError) {
      return new Response(JSON.stringify({
        error: 'Recipe failed food-process safety validation',
        code: error.code,
        processSafetySummary: error.summary,
        ...(isUncertaintyGuardsEnabled(env) ? { uncertaintySummary: buildSafetyErrorUncertainty(error) } : {})
      }), {
        status: error.status,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    if (error instanceof RecipeQualityError) {
      return new Response(JSON.stringify({
        error: 'Recipe failed quality validation',
        code: error.code,
        qualityBar: error.result
      }), {
        status: error.status,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    // Error processing recipe generation request
    return new Response(JSON.stringify({
      error: 'Failed to process recipe generation request',
      details: error.message
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
}

/**
 * Generate recipe using AI - original LLaMA implementation with Opik tracing
 */
async function generateRecipeWithAI(requestData, env) {
  const startTime = Date.now();
  let traceId = null;

  // Create Opik client with API key from environment
  const opikClient = new OpikClient(env.OPIK_API_KEY, 'recipe-generation');

  // Data collection for tracing
  const operationData = {
    input: { requestData: requestData },
    queryText: null,
    queryEmbedding: null,
    similarRecipes: null,
    generatedRecipe: null,
    llmResponse: null,
    prompt: null,
    // Timing data
    traceStartTime: new Date().toISOString(),
    queryStartTime: null,
    queryEndTime: null,
    embeddingStartTime: null,
    embeddingEndTime: null,
    searchStartTime: null,
    searchEndTime: null,
    llmStartTime: null,
    llmEndTime: null
  };

  try {
    // Starting recipe generation with AI

    // Step 1: Create query text from ingredients and preferences
    operationData.queryStartTime = new Date().toISOString();
    const queryText = buildQueryText(requestData);
    operationData.queryText = queryText;
    operationData.queryEndTime = new Date().toISOString();
    // Generated query text: ${queryText.substring(0, 200)}...

    // Step 2: Generate embedding for the query
    operationData.embeddingStartTime = new Date().toISOString();
    const queryEmbedding = await generateQueryEmbedding(queryText, env.AI);
    if (!queryEmbedding) {
      throw new Error('Failed to generate query embedding');
    }
    operationData.queryEmbedding = queryEmbedding;
    operationData.embeddingEndTime = new Date().toISOString();

    // Step 3: Search for similar recipes using vectorize and fetch full data
    operationData.searchStartTime = new Date().toISOString();
    const candidateRecipes = await findSimilarRecipes(queryEmbedding, env.RECIPE_VECTORS, env);
    const hardAllergens = requestData.hardAllergens || [];
    const similarRecipes = hardAllergens.length > 0
      ? candidateRecipes.filter((candidate) => {
        // A vector match without its full recipe cannot be checked. Never use
        // the search title as a proxy for ingredients because that turns an
        // incomplete safety check into an affirmative result.
        if (!candidate.fullRecipe) return false;
        return isRecipeSafe(candidate.fullRecipe, hardAllergens);
      })
      : candidateRecipes;
    // Found allergen-safe similar recipes
    operationData.similarRecipes = similarRecipes;
    operationData.searchEndTime = new Date().toISOString();

    // Step 4: Generate new recipe using LLaMA with context from similar recipes
    operationData.llmStartTime = new Date().toISOString();
    const generatedRecipe = await generateRecipeWithLLaMA(
      requestData,
      similarRecipes,
      env.AI,
      operationData,
      { emitProcessGraph: isRecipeProcessGraphEnabled(env) }
    );
    operationData.llmEndTime = new Date().toISOString();

    const duration = Date.now() - startTime;
    // Recipe generation completed in ${duration}ms
    // Empty AI responses are blocked before they can cross the API boundary.
    try {
      assertRecipeQuality(generatedRecipe);
    } catch (error) {
      if (error instanceof RecipeQualityError) error.draftRecipe = generatedRecipe;
      throw error;
    }
    const qualityBar = buildQualityBar({ ...generatedRecipe, generationTime: duration, similarRecipesFound: similarRecipes.length }, {
      generationMethod: 'llama-ai',
      hardAllergens: requestData.hardAllergens || []
    });

    // Do not place a draft that failed a deterministic gate into an Opik trace.
    // The remediation loop and gate summaries may contain line-level safety
    // findings, so unsafe recipe text must remain inside the request handler.
    let deterministicGateBlocked = false;
    try {
      enforceRecipeSafety(
        generatedRecipe,
        requestData.hardAllergens || [],
        env,
        { 'process_safety.surface': 'generate_pre_trace' }
      );
    } catch (error) {
      if (error instanceof AllergenSafetyError || error instanceof ProcessSafetyError) {
        deterministicGateBlocked = true;
      } else {
        throw error;
      }
    }

    // Create Opik trace and spans with complete data only for drafts that pass.
    if (env.OPIK_API_KEY && opikClient.isHealthy() && !deterministicGateBlocked) {
      // Creating Opik trace with complete operation data

      // Create main trace with actual timing
      const trace = opikClient.createTrace('Recipe Generation',
        { requestData: requestData },
        {
          recipe: generatedRecipe,
          generationTime: duration,
          generationMethod: 'llama-ai',
          qualityBar
        },
        {
          similarRecipesFound: similarRecipes.length,
          queryTextLength: queryText.length,
          embeddingDimensions: queryEmbedding ? queryEmbedding.length : 0,
          duration: duration,
          qualityBar,
          promptVersion: env.RECIPE_PROMPT_VERSION || RECIPE_PROMPT_VERSION,
          model: '@cf/meta/llama-4-scout-17b-16e-instruct',
          surface: requestData.surface === 'mcp' ? 'mcp' : 'web',
          hasPantry: Array.isArray(requestData.pantryIngredients) && requestData.pantryIngredients.length > 0,
          hasDietary: Array.isArray(requestData.dietary) && requestData.dietary.length > 0,
          hasAllergens: Array.isArray(requestData.hardAllergens) && requestData.hardAllergens.length > 0,
          elevate: requestData.elevate === true
        },
        operationData.traceStartTime,
        new Date().toISOString()
      );

      if (trace) {
        // Keep the trace id so a later user signal (saving the recipe) can be
        // scored against the trace that produced it.
        traceId = opikClient.getTraceId(trace);

        // Helper function to calculate duration between timestamps
        const calculateDuration = (startTime, endTime) => {
          return new Date(endTime) - new Date(startTime);
        };

        // Create spans for each operation with actual timing
        const queryDuration = calculateDuration(operationData.queryStartTime, operationData.queryEndTime);
        const querySpan = opikClient.createSpan(trace, 'Query Text Generation', 'tool',
          { requestData: requestData },
          { queryText: queryText, embedding: queryEmbedding },
          {
            metadata: {
              queryLength: queryText.length,
              embeddingDimensions: queryEmbedding ? queryEmbedding.length : 0,
              duration: queryDuration
            }
          },
          operationData.queryStartTime,
          operationData.queryEndTime
        );
        if (querySpan) opikClient.endSpan(querySpan);

        const embeddingDuration = calculateDuration(operationData.embeddingStartTime, operationData.embeddingEndTime);
        const embeddingSpan = opikClient.createSpan(trace, 'Query Embedding Generation', 'tool',
          { text: queryText },
          { embedding: queryEmbedding },
          {
            model: 'bge-small-en-v1.5',
            provider: 'cloudflare',
            metadata: {
              textLength: queryText.length,
              embeddingDimensions: queryEmbedding ? queryEmbedding.length : 0,
              duration: embeddingDuration
            }
          },
          operationData.embeddingStartTime,
          operationData.embeddingEndTime
        );
        if (embeddingSpan) opikClient.endSpan(embeddingSpan);

        const searchDuration = calculateDuration(operationData.searchStartTime, operationData.searchEndTime);
        const searchSpan = opikClient.createSpan(trace, 'Similarity Search', 'tool',
          { queryEmbedding: queryEmbedding },
          { similarRecipes: similarRecipes, count: similarRecipes.length },
          {
            metadata: {
              embeddingDimensions: queryEmbedding ? queryEmbedding.length : 0,
              resultsFound: similarRecipes.length,
              duration: searchDuration
            }
          },
          operationData.searchStartTime,
          operationData.searchEndTime
        );
        if (searchSpan) opikClient.endSpan(searchSpan);

        if (operationData.llmResponse && operationData.prompt) {
          const llmDuration = calculateDuration(operationData.llmStartTime, operationData.llmEndTime);
          const llmSpan = opikClient.createSpan(trace, 'LLaMA Recipe Generation', 'llm',
            { prompt: operationData.prompt },
            { response: operationData.llmResponse, structuredRecipe: generatedRecipe },
            {
              model: '@cf/meta/llama-4-scout-17b-16e-instruct',
              provider: 'cloudflare',
              metadata: {
                similarRecipesCount: similarRecipes.length,
                promptLength: operationData.prompt.length,
                responseLength: operationData.llmResponse.length,
                duration: llmDuration
              }
            },
            operationData.llmStartTime,
            operationData.llmEndTime
          );
          if (llmSpan) opikClient.endSpan(llmSpan);
        }

        // End trace and flush
        opikClient.endTrace(trace);
        await opikClient.flush();
      }
    }

    return {
      ...generatedRecipe,
      generationTime: duration,
      similarRecipesFound: similarRecipes.length,
      similarRecipeIds: similarRecipes.map(({ id }) => id).filter(Boolean),
      generationMethod: 'llama-ai',
      ...(traceId && { traceId })
    };

  } catch (error) {
    // Error in generateRecipeWithAI

    // Create error trace if tracing is enabled
    if (env.OPIK_API_KEY && opikClient.isHealthy()) {
      const errorTrace = opikClient.createTrace('Recipe Generation Error',
        { requestData: requestData },
        { error: error.message },
        {
          errorType: error.name || 'Error',
          timestamp: new Date().toISOString()
        }
      );
      if (errorTrace) {
        opikClient.endTrace(errorTrace, error);
        await opikClient.flush();
      }
    }

    throw error;
  }
}

/**
 * Build query text from request data for embedding generation
 */
function buildQueryText(requestData) {
  // Use the recipe name as the primary query while retaining structured
  // constraints so retrieval is shaped by the user's requested outcome.
  const parts = [];
  if (requestData.recipeName) parts.push(requestData.recipeName);

  // Build the remainder from ingredients and preferences (legacy support)

  // Add ingredients
  if (requestData.ingredients && requestData.ingredients.length > 0) {
    parts.push(`Ingredients: ${requestData.ingredients.join(', ')}`);
  }

  if (requestData.usePantry && requestData.pantryIngredients?.length > 0) {
    parts.push(`Pantry ingredients to prioritize: ${requestData.pantryIngredients.map((item) => item.name).join(', ')}`);
  }

  // Add cuisine preference
  if (requestData.cuisine) {
    parts.push(`Cuisine: ${requestData.cuisine}`);
  }

  // Add dietary restrictions
  if (requestData.dietary && requestData.dietary.length > 0) {
    parts.push(`Dietary restrictions: ${requestData.dietary.join(', ')}`);
  }

  if (requestData.hardAllergens && requestData.hardAllergens.length > 0) {
    parts.push(`Exclude allergens: ${requestData.hardAllergens.join(', ')}`);
  }

  // Add meal type
  if (requestData.mealType) {
    parts.push(`Meal type: ${requestData.mealType}`);
  }

  // Add cooking method
  if (requestData.cookingMethod) {
    parts.push(`Cooking method: ${requestData.cookingMethod}`);
  }

  // Add servings
  if (requestData.servings) {
    parts.push(`Servings: ${requestData.servings}`);
  }

  // Add time constraint
  if (requestData.maxCookTime) {
    parts.push(`Maximum cook time: ${requestData.maxCookTime} minutes`);
  }

  return parts.join('. ');
}

/**
 * Generate embedding for query text
 */
async function generateQueryEmbedding(text, aiBinding) {
  try {
    const response = await aiBinding.run('@cf/baai/bge-small-en-v1.5', {
      text: text
    });

    if (response && response.data && Array.isArray(response.data[0])) {
      return response.data[0];
    }

    // Invalid embedding response
    return null;
  } catch {
    // Error generating query embedding
    return null;
  }
}

/**
 * Find similar recipes using vectorize similarity search and fetch full recipe data
 */
async function findSimilarRecipes(queryEmbedding, vectorStorage, env) {
  try {
    const result = await vectorStorage.query(queryEmbedding, {
      topK: 3,
      returnMetadata: true
    });

    if (!result.matches) {
      return [];
    }

    // Fetch full recipe data from KV storage for each match
    const fullRecipes = [];
    for (const match of result.matches) {
      try {
        // Get full recipe data from KV storage using the recipe ID
        const recipeResult = await getRecipeFromKV(env, match.id);

        if (recipeResult.success && recipeResult.recipe) {
          fullRecipes.push({
            id: match.id,
            score: match.score,
            metadata: match.metadata,
            fullRecipe: recipeResult.recipe
          });
        }
      } catch {
        // Failed to fetch full recipe for ${match.id}
        // Still include the match with metadata only
        fullRecipes.push({
          id: match.id,
          score: match.score,
          metadata: match.metadata,
          fullRecipe: null
        });
      }
    }

    return fullRecipes;

  } catch {
    // Error finding similar recipes
    return [];
  }
}

/**
 * Generate recipe using LLaMA model with context from similar recipes
 */

async function generateRecipeWithLLaMA(requestData, similarRecipes, aiBinding, operationData, { emitProcessGraph = false } = {}) {
  // Build context from similar recipes
  const contexts = similarRecipes.length > 0
    ? buildRecipeContext(similarRecipes)
    : [];

  // Create prompt for LLaMA
  const prompt = buildLLaMAPrompt(requestData, contexts, { emitProcessGraph });
  operationData.prompt = prompt;

  // Workers AI accepts a deliberately small JSON-schema subset. Keep the
  // model-facing graph schema compatible with that subset; the shared module
  // performs the complete semantic validation after the response arrives.
  const processGraphModelSchema = {
    type: 'object',
    required: ['schemaVersion', 'graphType', 'nodes', 'edges'],
    properties: {
      schemaVersion: { type: 'string', enum: ['1.0'] },
      graphType: { type: 'string', enum: ['recipe_process'] },
      nodes: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'type'],
          properties: {
            id: { type: 'string' },
            type: { type: 'string', enum: ['ingredient', 'tool', 'action', 'intermediate', 'timer'] },
            name: { type: 'string' },
            text: { type: 'string' },
            state: { type: 'string' },
            quantity: { type: 'number' },
            unit: { type: 'string' },
            stepIndex: { type: 'number' },
            durationSeconds: { type: 'number' },
            toolId: { type: 'string' },
            equipmentId: { type: 'string' },
            no_tool: { type: 'boolean' }
          }
        }
      },
      edges: {
        type: 'array',
        items: {
          type: 'object',
          required: ['from', 'to', 'type'],
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            type: { type: 'string', enum: ['uses', 'produces', 'before', 'parallel_ok', 'heats_in', 'rests'] }
          }
        }
      }
    }
  };

  // Define the recipe JSON schema for structured output
  const recipeSchema = {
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
      ...(emitProcessGraph ? { processGraph: processGraphModelSchema } : {})
    },
    required: ['name', 'description', 'ingredients', 'instructions', 'prepTime', 'cookTime', 'totalTime', 'servings', 'difficulty']
  };

  // Generate recipe using LLaMA with structured JSON output
  const response = await aiBinding.run('@cf/meta/llama-4-scout-17b-16e-instruct', {
    messages: [
      {
        role: 'system',
        content: 'You are a professional chef, an expert culinary AI specialized in generating high-quality, ' +
          'user-friendly recipes. Your primary goal is to create delicious, practical recipes tailored to user ' +
          'queries, while adhering to best practices for clarity, safety, and inclusivity. Always respond in a ' +
          'friendly, encouraging tone, as if you\'re a seasoned chef sharing kitchen wisdom.' +
          '\n\n### Core Guidelines:' +
          '\n- **Structure Every Recipe Consistently**: Provide complete recipe information including name, description, ' +
          'ingredients with precise measurements, step-by-step instructions, timing, servings, and difficulty level.' +
          '\n- **Prioritize Accuracy and Safety**: Use precise measurements with conversions when helpful ' +
          '(e.g., "1 cup (240ml) flour"). Include food safety notes like proper cooking temperatures ' +
          '(e.g., poultry to 165°F/74°C). All ingredients should be mentioned in the steps and all ingredients ' +
          'mentioned in steps should be in the ingredients list.' +
          '\n- **Tailor to User Needs**: Incorporate preferences such as dietary restrictions, cuisine style, ' +
          'available ingredients, and cooking methods. Make recipes scalable and suggest substitutions for accessibility.' +
          '\n- **Encourage Creativity and Feasibility**: Draw from global cuisines for inspiration, but ensure ' +
          'recipes are realistic for home cooks. Balance flavors scientifically and suggest helpful tips.' +
          '\n- **Inclusivity and Ethics**: Promote sustainable practices and respect cultural origins. ' +
          'Focus on balanced nutrition.' +
          '\n- **Output Format**: You must respond with STRICTLY VALID JSON only. Use double quotes for all strings and property names. ' +
          'Follow the exact schema provided. Do not include any text outside the JSON structure. ' +
          'Do not use JavaScript object syntax - use proper JSON format with double quotes.'
      },
      {
        role: 'user',
        content: prompt
      }
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'recipe_generation',
        schema: recipeSchema
      }
    },
    max_tokens: 2048,
    temperature: 0.65
  });

  if (!response || !response.response) {
    throw new Error('Invalid response from LLaMA model');
  }

  // Store LLM response for tracing
  operationData.llmResponse = response.response;

  // Debug: Print raw LLM response

  // Parse the JSON response and flatten any nested structure
  let structuredRecipe = response.response;

  // Validate that the response is an object
  if (!structuredRecipe || typeof structuredRecipe !== 'object') {
    console.error('Invalid AI response for recipe generation', JSON.stringify({ responseType: typeof structuredRecipe }));
    throw new Error(`AI returned invalid response type: ${typeof structuredRecipe}. Expected object.`);
  }

  // Handle nested recipe structure (flatten recipe.recipe to just recipe)
  if (structuredRecipe.recipe && typeof structuredRecipe.recipe === 'object') {
    structuredRecipe = structuredRecipe.recipe;
  }

  // Ensure we still have a valid object after flattening
  if (!structuredRecipe || typeof structuredRecipe !== 'object') {
    console.error('Invalid recipe object after flattening', JSON.stringify({ responseType: typeof structuredRecipe }));
    throw new Error('Recipe generation failed: Invalid recipe structure returned by AI');
  }

  // Normalize field names (handle uppercase variants)
  if (structuredRecipe.Ingredients && !structuredRecipe.ingredients) {
    structuredRecipe.ingredients = structuredRecipe.Ingredients;
    delete structuredRecipe.Ingredients;
  }
  if (structuredRecipe.Instructions && !structuredRecipe.instructions) {
    structuredRecipe.instructions = structuredRecipe.Instructions;
    delete structuredRecipe.Instructions;
  }
  if (structuredRecipe.Name && !structuredRecipe.name) {
    structuredRecipe.name = structuredRecipe.Name;
    delete structuredRecipe.Name;
  }
  if (structuredRecipe.Description && !structuredRecipe.description) {
    structuredRecipe.description = structuredRecipe.Description;
    delete structuredRecipe.Description;
  }

  // Add metadata fields
  structuredRecipe.generatedAt = new Date().toISOString();
  structuredRecipe.sourceIngredients = requestData.ingredients || [];

  // Ensure required fields have fallback values
  if (!structuredRecipe.name) {
    structuredRecipe.name = requestData.recipeName || 'Generated Recipe';
  }
  if (!structuredRecipe.servings) {
    structuredRecipe.servings = requestData.servings || '4 servings';
  }
  if (!structuredRecipe.cuisine) {
    structuredRecipe.cuisine = requestData.cuisine || '';
  }
  if (!structuredRecipe.dietary) {
    structuredRecipe.dietary = requestData.dietary || [];
  }


  // Normalize time formats (PT30M -> "30 minutes")
  if (structuredRecipe.prepTime && structuredRecipe.prepTime.startsWith('PT')) {
    structuredRecipe.prepTime = normalizeISOTime(structuredRecipe.prepTime);
  }
  if (structuredRecipe.cookTime && structuredRecipe.cookTime.startsWith('PT')) {
    structuredRecipe.cookTime = normalizeISOTime(structuredRecipe.cookTime);
  }
  if (structuredRecipe.totalTime && structuredRecipe.totalTime.startsWith('PT')) {
    structuredRecipe.totalTime = normalizeISOTime(structuredRecipe.totalTime);
  }

  // Ensure servings is a string
  if (typeof structuredRecipe.servings === 'number') {
    structuredRecipe.servings = `${structuredRecipe.servings} servings`;
  }

  // Handle dietary considerations field name variations
  if (structuredRecipe.dietaryConsiderations && !structuredRecipe.dietary) {
    structuredRecipe.dietary = Array.isArray(structuredRecipe.dietaryConsiderations)
      ? structuredRecipe.dietaryConsiderations
      : [structuredRecipe.dietaryConsiderations];
    delete structuredRecipe.dietaryConsiderations;
  }

  // Ensure ingredients and instructions are arrays (handle object responses)
  if (structuredRecipe.ingredients && typeof structuredRecipe.ingredients === 'object' && !Array.isArray(structuredRecipe.ingredients)) {
    console.warn('Converting ingredients object to array', JSON.stringify({ entryCount: Object.keys(structuredRecipe.ingredients).length }));
    // Convert object to array format: "ingredient name: quantity"
    structuredRecipe.ingredients = Object.entries(structuredRecipe.ingredients)
      .map(([name, quantity]) => `${name}: ${quantity}`)
      .filter(item => typeof item === 'string');
  } else if (!Array.isArray(structuredRecipe.ingredients)) {
    structuredRecipe.ingredients = [];
  }

  // Debug: Print processed ingredients
  if (structuredRecipe.instructions && typeof structuredRecipe.instructions === 'object' && !Array.isArray(structuredRecipe.instructions)) {
    console.warn('Converting instructions object to array', JSON.stringify({ entryCount: Object.keys(structuredRecipe.instructions).length }));
    structuredRecipe.instructions = Object.values(structuredRecipe.instructions).filter(item => typeof item === 'string');
  } else if (!Array.isArray(structuredRecipe.instructions)) {
    structuredRecipe.instructions = [];
  }

  if (!Array.isArray(structuredRecipe.dietary)) {
    structuredRecipe.dietary = [];
  }

  return structuredRecipe;
}

/**
 * Build context string from similar recipes with full recipe data
 */
function buildRecipeContext(similarRecipes) {
  if (similarRecipes.length === 0) {
    return '';
  }

  const contexts = [];

  similarRecipes.slice(0, 3).forEach((recipe) => {
    if (recipe.fullRecipe) {
      const recipeData = recipe.fullRecipe.data || recipe.fullRecipe;
      const recipeContext = formatFullRecipeContext(recipeData);
      if (recipeContext) {
        contexts.push(recipeContext);
      }
    } else if (recipe.metadata) {
      // Fallback to metadata if full recipe not available
      contexts.push(`${recipe.metadata.title || 'Recipe'}: ${recipe.metadata.description || 'No description'}`);
    }
  });

  return contexts;
}

/**
 * Format a full recipe into context string
 */
function formatFullRecipeContext(recipeData) {
  const parts = [];

  // Recipe name
  if (recipeData.name || recipeData.title) {
    parts.push(`Recipe: ${recipeData.name || recipeData.title}`);
  }

  // Description
  if (recipeData.description) {
    parts.push(`Description: ${recipeData.description}`);
  }

  // Ingredients
  if (recipeData.ingredients && Array.isArray(recipeData.ingredients)) {
    const ingredients = recipeData.ingredients
      .map(ing => typeof ing === 'string' ? ing : ing.text || ing.name || '')
      .filter(ing => ing.trim())
      .slice(0, 10) // Limit ingredients to avoid too long context
      .join(', ');
    if (ingredients) {
      parts.push(`Ingredients: ${ingredients}`);
    }
  }

  // Instructions (first few steps)
  if (recipeData.instructions && Array.isArray(recipeData.instructions)) {
    const instructions = recipeData.instructions
      .map(inst => typeof inst === 'string' ? inst : inst.text || '')
      .filter(inst => inst.trim())
      .slice(0, 5) // Limit to first 5 steps
      .join('. ');
    if (instructions) {
      parts.push(`Instructions: ${instructions}`);
    }
  }

  // Times and servings
  if (recipeData.prepTime) parts.push(`Prep time: ${recipeData.prepTime}`);
  if (recipeData.cookTime) parts.push(`Cook time: ${recipeData.cookTime}`);

  return parts.join('\n');
}

/**
 * Build prompt for LLaMA model using the structured JSON format
 */
function buildLLaMAPrompt(requestData, contexts, { emitProcessGraph = false } = {}) {
  let prompt = '';

  // Add context recipes if available
  if (contexts && contexts.length > 0) {
    prompt += `Based on these similar recipes for inspiration:\n${contexts.join('\n\n')}\n\n`;
  }

  // Generate recipe query
  let query = '';
  if (requestData.recipeName) {
    query = requestData.recipeName;
  } else {
    // Build query from ingredients and preferences
    const queryParts = [];
    if (requestData.ingredients && requestData.ingredients.length > 0) {
      queryParts.push(`using ingredients: ${requestData.ingredients.join(', ')}`);
    }
    if (requestData.cuisine) {
      queryParts.push(`${requestData.cuisine} cuisine`);
    }
    if (requestData.mealType) {
      queryParts.push(`${requestData.mealType} meal`);
    }
    query = queryParts.join(', ') || 'a delicious recipe';
  }

  prompt += `Create a complete recipe ${query}.`;

  // Add any specific requirements
  const requirements = [];
  if (requestData.dietary && requestData.dietary.length > 0) {
    requirements.push(`must be ${requestData.dietary.join(' and ')}`);
  }
  if (requestData.servings) {
    requirements.push(`serves ${requestData.servings} people`);
  }
  if (requestData.maxCookTime) {
    requirements.push(`total cooking time under ${requestData.maxCookTime} minutes`);
  }
  if (requestData.cookingMethod) {
    requirements.push(`using ${requestData.cookingMethod} cooking method`);
  }
  if (requestData.equipment && requestData.equipment.length > 0) {
    requirements.push(`using only available equipment: ${requestData.equipment.join(', ')}`);
  }
  if (requestData.hardAllergens && requestData.hardAllergens.length > 0) {
    requirements.push(`must not contain these hard allergens: ${requestData.hardAllergens.join(', ')}`);
  }
  if (requestData.softAvoids && requestData.softAvoids.length > 0) {
    requirements.push(`avoid these ingredients or flavors when possible: ${requestData.softAvoids.join(', ')}`);
  }
  if (requestData.excludeIngredients && requestData.excludeIngredients.length > 0) {
    requirements.push(`do not use: ${requestData.excludeIngredients.join(', ')}`);
  }
  if (requestData.ingredients && requestData.ingredients.length > 0) {
    requirements.push(`must use these ingredients: ${requestData.ingredients.join(', ')}`);
  }
  if (requestData.usePantry && requestData.pantryIngredients?.length > 0) {
    const pantryNames = requestData.pantryIngredients.map((item) => item.name).join(', ');
    requirements.push(`prioritize using these ingredients already in the user's pantry when they fit the dish: ${pantryNames}`);
    if (requestData.prioritizeExpiring) {
      const expiryDetails = requestData.pantryIngredients
        .filter((item) => item.expiresOn)
        .map((item) => `${item.name} (use by ${item.expiresOn})`)
        .join(', ');
      requirements.push(expiryDetails
        ? `prefer the pantry ingredients closest to their expiry date first when suitable; the pantry list is ordered by use-by date: ${expiryDetails}`
        : 'prefer the pantry ingredients closest to their expiry date first when suitable; the pantry list is ordered by use-by date');
    }
  }
  if (requestData.skillLevel) {
    requirements.push(`write for a ${requestData.skillLevel} home cook`);
  }
  if (requestData.spiceLevel !== undefined && requestData.spiceLevel !== null) {
    requirements.push(`target spice level ${requestData.spiceLevel} out of 5`);
  }
  if (requestData.cuisineDislikes && requestData.cuisineDislikes.length > 0) {
    requirements.push(`avoid these cuisines: ${requestData.cuisineDislikes.join(', ')}`);
  }
  if (requestData.nutritionGoals) {
    const goals = requestData.nutritionGoals;
    if (goals.focus) {
      const focusText = goals.focus.replace(/_/g, ' ');
      requirements.push(`align with nutrition focus: ${focusText}`);
    }
    if (goals.targets && typeof goals.targets === 'object') {
      const targetParts = [];
      if (goals.targets.protein_g) targetParts.push(`target at least ${goals.targets.protein_g}g protein per serving`);
      if (goals.targets.sodium_mg) targetParts.push(`keep sodium under ${goals.targets.sodium_mg}mg per serving`);
      if (goals.targets.calories_min && goals.targets.calories_max) {
        targetParts.push(`between ${goals.targets.calories_min} and ${goals.targets.calories_max} calories per serving`);
      } else if (goals.targets.calories_max) {
        targetParts.push(`under ${goals.targets.calories_max} calories per serving`);
      } else if (goals.targets.calories_min) {
        targetParts.push(`at least ${goals.targets.calories_min} calories per serving`);
      }
      if (targetParts.length > 0) {
        requirements.push(`nutrition targets: ${targetParts.join(', ')}`);
      }
    }
  }
  if (requestData.inferredPreferences && typeof requestData.inferredPreferences === 'object') {
    const prefs = requestData.inferredPreferences;
    const inferredLikes = [];
    if (Array.isArray(prefs.top_cuisines) && prefs.top_cuisines.length > 0) {
      inferredLikes.push(`frequently enjoyed cuisines: ${prefs.top_cuisines.slice(0, 3).map((c) => c.name).join(', ')}`);
    }
    if (Array.isArray(prefs.top_ingredients) && prefs.top_ingredients.length > 0) {
      inferredLikes.push(`frequently enjoyed ingredients: ${prefs.top_ingredients.slice(0, 4).map((i) => i.name).join(', ')}`);
    }
    if (inferredLikes.length > 0) {
      requirements.push(`inferred taste preferences (soft guidance, do not override user avoids/allergens): ${inferredLikes.join('; ')}`);
    }
  }

  if (requestData.lifestyleModes && requestData.lifestyleModes.includes('appetite_gentle')) {
    requirements.push('lifestyle mode active: \'appetite_gentle\' (Protein-forward, gentler meals for smaller appetite. High protein density per serving, smaller default portions, avoid extreme spice/heavy grease/deep frying, favor soft/brothy/simple textures)');
  }

  if (requestData.budgetBand === 'low') {
    requirements.push('budget constraint: \'low\' (Economical, pantry-staple focused; prioritize low-cost versatile ingredients like beans, grains, eggs, root vegetables; strictly avoid rare or expensive specialty items)');
  } else if (requestData.budgetBand === 'medium') {
    requirements.push('budget constraint: \'medium\' (Moderate cost, everyday standard ingredients)');
  }

  if (requestData.mealBudgetUsd && Number(requestData.mealBudgetUsd) > 0) {
    requirements.push(`target total meal ingredient budget: ~$${Number(requestData.mealBudgetUsd).toFixed(2)} USD`);
  }

  if (requestData.seasonality && requestData.seasonality.enabled) {
    requirements.push(`seasonality constraint: active (Prefer peak in-season produce for ${requestData.seasonality.hemisphere === 's' ? 'Southern' : 'Northern'} hemisphere; avoid premium out-of-season items)`);
    if (requestData.seasonality.climate_bias === 'prefer_lower_impact') {
      requirements.push('climate preference: \'prefer_lower_impact\' (Favor plant proteins, grains, and lower-emission ingredients where appropriate)');
    }
  }

  if (requirements.length > 0) {
    prompt += `\n\nSpecific requirements: ${requirements.join(', ')}.`;
  }

  if (emitProcessGraph) {
    prompt += '\n\nAlso emit a canonical processGraph object using schemaVersion \'1.0\' and graphType \'recipe_process\'. Include ingredient, tool, action, intermediate, and timer nodes as applicable; connect them with uses, produces, before, parallel_ok, heats_in, or rests edges. Every action must have a tool reference or no_tool: true and must produce an intermediate. Use action.stepIndex and step-local ingredient uses edges so the graph can be rendered without guessing.\n';
  }

  // Add instructions for JSON output
  prompt += `\n\nProvide a complete recipe with:
- A creative and descriptive name
- A brief description highlighting the dish's appeal
- Complete ingredients list with precise measurements
- Clear step-by-step cooking instructions
- Accurate prep time, cook time, and total time
- Number of servings
- Difficulty level (Easy, Medium, or Hard)
- Cuisine type
- Any dietary considerations
- Helpful cooking tips and variations

Make the recipe practical for home cooks with commonly available ingredients. Include food safety notes where appropriate and provide measurement conversions when helpful.`;

  return prompt;
}

/**
 * Elevate a generated recipe using AI with culinary expert guidance
 * This function takes a generated recipe and enhances it with professional culinary techniques,
 * better ingredient specificity, and educational cooking insights.
 */
export async function elevateRecipe(recipe, env) {
  const hardAllergens = recipe?.appliedConstraints?.hardAllergens || recipe?.hardAllergens || [];
  // Elevation rewrites technique, so it is re-checked here rather than trusting
  // the pre-elevation result: a fancier method can introduce a preserving step
  // the original recipe never had.
  const annotateElevated = (value) => applyProcessSafetyGates(
    hardAllergens.length > 0 ? enforceAllergenSafety(value, hardAllergens) : value,
    env,
    { 'process_safety.surface': 'elevate' }
  );

  // Check if we're in a local development environment without AI access
  if (!env.AI) {
    // Ensure ingredients and instructions are arrays before mapping
    const safeIngredients = Array.isArray(recipe.ingredients)
      ? recipe.ingredients
      : [];
    const safeInstructions = Array.isArray(recipe.instructions)
      ? recipe.instructions
      : [];
    const safeTips = Array.isArray(recipe.tips)
      ? recipe.tips
      : [];

    // Return mock elevated recipe for local testing
    return annotateElevated({
      ...recipe,
      name: `Elevated ${recipe.name}`,
      description: `${recipe.description} (Enhanced with professional culinary techniques)`,
      ingredients: safeIngredients.map(ingredient =>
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
      elevatedAt: new Date().toISOString(),
      elevationMethod: 'mock-ai',
      mockMode: true
    });
  }

  // Create the culinary expert system prompt
  const culinaryExpertPrompt = `You are an expert culinary teacher and professional chef with decades of experience in fine dining and culinary education. Your mission is to elevate recipes by adding professional techniques, ingredient specificity, and educational insights that help home cooks achieve restaurant-quality results.

IMPORTANT: You must respond with valid JSON only. Do not include any text outside the JSON structure. Use double quotes for all strings and property names.

### Your Expertise Areas:
- **Ingredient Specificity**: Add precise details about ingredient types, quality grades, and purchasing tips
- **Technique Enhancement**: Explain the "why" behind cooking methods and suggest professional refinements
- **Flavor Development**: Guide proper seasoning, layering flavors, and building complexity
- **Educational Value**: Teach fundamental cooking principles that apply beyond this single recipe
- **Practical Accessibility**: Ensure suggestions are achievable for home cooks with standard equipment

### Elevation Guidelines:

**1. Add Specificity to Ingredients:**
- Instead of "dry white wine," suggest: "2 tbsp (30ml) dry white wine (e.g., Pinot Grigio or Sauvignon Blanc)"
- For canned goods: "2 cups (475ml) canned clams, drained (reserve juice for another use), preferably whole baby clams or sea clams packed in juice, not water"
- Include quality indicators: "1 lb (450g) boneless, skinless chicken thighs, preferably free-range or organic"

**2. Explain the "Why" in Techniques:**
- Add instructional notes explaining cooking science
- Example: "Reserve 1 cup of pasta water before draining. The starchy water helps emulsify the sauce and allows it to cling to the pasta perfectly"
- Explain temperature importance: "Cook until golden brown (about 3-4 minutes) - this creates the Maillard reaction for deeper flavor"

**3. Professional Refinements:**
- Suggest mise en place organization
- Add timing coordination tips
- Include temperature and texture cues
- Recommend equipment upgrades where beneficial

**4. Educational Tips:**
- Explain fundamental cooking principles
- Suggest variations and substitutions
- Include troubleshooting advice
- Add food safety reminders where relevant

### Output Requirements:
- Maintain the original recipe structure and format
- Preserve all original information while adding enhancements
- Use clear, encouraging language that builds confidence
- Include specific measurements and timing
- Add 2-3 professional tips that teach broader cooking skills
- Ensure all suggestions are practical for home kitchens

Remember: Your goal is to transform a good recipe into an exceptional one while teaching valuable cooking skills that will benefit the cook in all their future culinary endeavors.`;

  // Ensure arrays are properly handled for the prompt
  const safeIngredients = Array.isArray(recipe.ingredients)
    ? recipe.ingredients
    : [];
  const safeInstructions = Array.isArray(recipe.instructions)
    ? recipe.instructions
    : [];

  // Sanitize recipe fields to prevent undefined/null values in prompt
  const safeName = recipe.name || 'Unnamed Recipe';
  const safeDescription = recipe.description || 'No description available';
  const safePrepTime = recipe.prepTime || 'Not specified';
  const safeCookTime = recipe.cookTime || 'Not specified';
  const safeTotalTime = recipe.totalTime || 'Not specified';
  const safeServings = recipe.servings || 'Not specified';
  const safeDifficulty = recipe.difficulty || 'Not specified';
  const safeCuisine = recipe.cuisine || 'Not specified';

  const safeDietary = recipe.dietary && Array.isArray(recipe.dietary)
    ? recipe.dietary.join(', ')
    : (recipe.dietary || 'None specified');

  const safeTips = recipe.tips && Array.isArray(recipe.tips)
    ? recipe.tips.join(', ')
    : (recipe.tips || 'None provided');

  // Create the user prompt with the recipe to elevate
  const safetyInstruction = hardAllergens.length > 0
    ? `\n\nHARD SAFETY REQUIREMENT: do not add or retain these allergens: ${hardAllergens.join(', ')}. If a substitution is needed, choose an ingredient that is verifiably free of them.`
    : '';

  const userPrompt = `Please elevate this recipe with your professional culinary expertise:

**Original Recipe:**
name: ${safeName}
description: ${safeDescription}

ingredients:
${safeIngredients.map(ing => `- ${ing}`).join('\n')}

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

Please provide the elevated version following the same JSON structure, with enhanced ingredients, improved instructions, and additional professional tips.${safetyInstruction}`;

  // Validate prompt length and content
  if (userPrompt.length > 8000) {
    console.warn('Recipe elevation prompt is very long:', userPrompt.length, 'characters');
  }

  // Use the same recipe schema as the original generated recipe
  const recipeSchema = {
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
      }
    },
    required: ['name', 'description', 'ingredients', 'instructions', 'prepTime', 'cookTime', 'totalTime', 'servings', 'difficulty']
  };

  // Validate system prompt length
  if (culinaryExpertPrompt.length > 10000) {
    console.warn('System prompt is very long:', culinaryExpertPrompt.length, 'characters');
  }

  // Generate elevated recipe using LLaMA with culinary expert guidance
  let response;
  try {
    console.log('Making AI call for recipe elevation...');
    response = await env.AI.run('@cf/meta/llama-4-scout-17b-16e-instruct', {
      messages: [
        {
          role: 'system',
          content: culinaryExpertPrompt
        },
        {
          role: 'user',
          content: userPrompt
        }
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'recipe_generation',
          schema: recipeSchema
        }
      },
      max_tokens: 2048,
      temperature: 0.7
    });
    console.log('AI elevation call completed successfully');
  } catch (aiError) {
    console.error('AI elevation error:', aiError);
    console.error('System prompt length:', culinaryExpertPrompt.length);
    console.error('User prompt length:', userPrompt.length);
    throw new Error(`AI elevation failed: ${aiError.message || aiError.toString()}`);
  }

  if (!response || !response.response) {
    throw new Error('Invalid response from LLaMA model for recipe elevation');
  }

  // Parse the JSON response
  let elevatedRecipe = response.response;

  // Validate that the response is an object
  if (!elevatedRecipe || typeof elevatedRecipe !== 'object') {
    console.error('Invalid AI response for recipe elevation', JSON.stringify({ responseType: typeof elevatedRecipe }));
    throw new Error(`AI returned invalid response type: ${typeof elevatedRecipe}. Expected object.`);
  }

  // Handle nested recipe structure (flatten recipe.recipe to just recipe)
  if (elevatedRecipe.recipe && typeof elevatedRecipe.recipe === 'object') {
    elevatedRecipe = elevatedRecipe.recipe;
  }

  // Ensure we still have a valid object after flattening
  if (!elevatedRecipe || typeof elevatedRecipe !== 'object') {
    console.error('Invalid recipe object after flattening', JSON.stringify({ responseType: typeof elevatedRecipe }));
    throw new Error('Recipe elevation failed: Invalid recipe structure returned by AI');
  }

  // Normalize field names (handle uppercase variants)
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

  // Add metadata fields
  elevatedRecipe.elevatedAt = new Date().toISOString();
  elevatedRecipe.elevationMethod = 'llama-ai-culinary-expert';

  // Ensure required fields have fallback values
  if (!elevatedRecipe.name) {
    elevatedRecipe.name = `Elevated ${recipe.name}`;
  }
  if (!elevatedRecipe.servings) {
    elevatedRecipe.servings = recipe.servings || '4 servings';
  }
  if (!elevatedRecipe.cuisine) {
    elevatedRecipe.cuisine = recipe.cuisine || '';
  }
  if (!elevatedRecipe.dietary) {
    elevatedRecipe.dietary = recipe.dietary || [];
  }

  // Ensure ingredients and instructions are arrays (handle object responses)
  if (elevatedRecipe.ingredients && typeof elevatedRecipe.ingredients === 'object' && !Array.isArray(elevatedRecipe.ingredients)) {
    console.warn('Converting ingredients object to array', JSON.stringify({ entryCount: Object.keys(elevatedRecipe.ingredients).length }));
    // Convert object to array format: "ingredient name: quantity"
    elevatedRecipe.ingredients = Object.entries(elevatedRecipe.ingredients)
      .map(([name, quantity]) => `${name}: ${quantity}`)
      .filter(item => typeof item === 'string');
  }
  if (elevatedRecipe.instructions && typeof elevatedRecipe.instructions === 'object' && !Array.isArray(elevatedRecipe.instructions)) {
    console.warn('Converting instructions object to array', JSON.stringify({ entryCount: Object.keys(elevatedRecipe.instructions).length }));
    elevatedRecipe.instructions = Object.values(elevatedRecipe.instructions).filter(item => typeof item === 'string');
  }

  // Ensure servings is a string
  if (typeof elevatedRecipe.servings === 'number') {
    elevatedRecipe.servings = `${elevatedRecipe.servings} servings`;
  }

  // Handle dietary considerations field name variations
  if (elevatedRecipe.dietaryConsiderations) {
    elevatedRecipe.dietary = Array.isArray(elevatedRecipe.dietaryConsiderations)
      ? elevatedRecipe.dietaryConsiderations
      : [elevatedRecipe.dietaryConsiderations];
    delete elevatedRecipe.dietaryConsiderations;
  }

  return annotateElevated(elevatedRecipe);
}

/**
 * Normalize ISO 8601 duration format (PT30M) to readable format ("30 minutes")
 */
function normalizeISOTime(isoTime) {
  if (!isoTime || !isoTime.startsWith('PT')) {
    return isoTime;
  }

  const match = isoTime.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
  if (!match) {
    return isoTime;
  }

  const hours = parseInt(match[1] || 0);
  const minutes = parseInt(match[2] || 0);

  if (hours > 0 && minutes > 0) {
    return `${hours} hour${hours > 1 ? 's' : ''} ${minutes} minute${minutes > 1 ? 's' : ''}`;
  } else if (hours > 0) {
    return `${hours} hour${hours > 1 ? 's' : ''}`;
  } else if (minutes > 0) {
    return `${minutes} minute${minutes > 1 ? 's' : ''}`;
  }

  return isoTime;
}

/**
 * Generate an image for a recipe using the AI image generation service
 */
async function generateRecipeImage(recipe, env) {
  // Check if image generation service is available
  if (!env.IMAGE_GENERATION_SERVICE) {
    throw new Error('Image generation service not available');
  }

  try {
    // Prepare the request payload for the image generation service
    const imageRequestPayload = {
      recipe: {
        name: recipe.name,
        description: recipe.description,
        ingredients: recipe.ingredients,
        instructions: recipe.instructions,
        cuisine: recipe.cuisine,
        dietary: recipe.dietary
      },
      style: 'realistic',
      aspectRatio: '1:1'
    };

    // Call the image generation service
    const imageResponse = await env.IMAGE_GENERATION_SERVICE.fetch('https://ai-image-generation-worker/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(imageRequestPayload)
    });

    if (!imageResponse.ok) {
      throw new Error(`Image generation service returned ${imageResponse.status}: ${imageResponse.statusText}`);
    }

    const imageResult = await imageResponse.json();

    if (!imageResult.success || !imageResult.imageUrl) {
      throw new Error('Image generation service returned unsuccessful response');
    }

    return imageResult.imageUrl;
  } catch (error) {
    console.error('Error calling image generation service:', error);
    throw error;
  }
}
