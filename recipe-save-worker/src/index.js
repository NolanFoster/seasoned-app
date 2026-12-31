// Recipe Save Worker with Durable Object for atomic writes
// This worker handles saving recipes to KV storage and synchronizing with the search database

import { compressData, generateRecipeId, decompressData } from '../../shared/kv-storage.js';
import { calculateNutritionalFacts, extractServingsFromYield } from '../../shared/nutrition-calculator.js';
import { getHouseholdMeasureGramsMode } from '../../shared/household-measure-v1.js';
import { refreshUncertaintyNutrition } from '../../shared/uncertainty.js';
import {
  getIngredientEntityMode,
  prepareGroundingIngredients,
  withIngredientEntityFeature
} from '../../shared/ingredient-entity.js';
import {
  getCompositionGapFillMode,
  normalizeCompositionGapFillCacheKey
} from '../../shared/composition-gap-fill.js';
import { log as baseLog, generateRequestId } from '../../shared/utility-functions.js';
import { authorizeWriteRequest } from './auth.js';

function redactHeaders(headers) {
  const out = {};
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    out[key] = (lower === 'authorization' || lower === 'x-internal-auth') ? '[REDACTED]' : value;
  }
  return out;
}

// Wrapper to automatically add worker context
function log(level, message, data = {}, context = {}) {
  return baseLog(level, message, data, { worker: 'recipe-save-worker', ...context });
}

// Key prefix the AI image generation worker writes under in its own bucket.
// Images there are transient, so saving a recipe copies them into the
// permanent recipe image bucket rather than linking to them.
const GENERATED_IMAGE_PREFIX = 'ai-generated/';
// Where the AI image worker serves that bucket when AI_IMAGE_BASE_URL is unset.
const DEFAULT_AI_IMAGE_BASE_URL = 'https://ai-image-generation-worker.nolanfoster.workers.dev/images';

function isNutritionGroundingEnabled(env) {
  const value = env?.NUTRITION_DB_GROUNDING_V1 ?? env?.nutrition_db_grounding_v1;
  return ['1', 'true', 'on', 'enabled'].includes(String(value ?? '').trim().toLowerCase());
}

function parseCompositionSample(response) {
  const raw = response?.response ?? response?.output ?? response;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    const value = typeof parsed === 'number' ? parsed : parsed?.value;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Construct opt-in Worker AI, KV, and review-queue ports. The module itself
 * remains deterministic and does not make a network call until invoked.
 */
function createCompositionGapFillPorts(env, mode, requestId) {
  const cache = env?.RECIPE_STORAGE;
  if (!['on', 'shadow'].includes(mode) || typeof env?.AI?.run !== 'function'
    || typeof cache?.get !== 'function' || typeof cache?.put !== 'function') return null;

  const sampleField = async (name, form, field, { sampleCount = 5, temperature = 0.7 } = {}) => {
    const fieldUnit = field === 'calories'
      ? 'kcal per 100 g'
      : field === 'sodiumContent'
        ? 'mg per 100 g'
        : 'g per 100 g';
    const samples = [];
    const count = Math.max(3, Math.min(7, Math.floor(Number(sampleCount) || 5)));
    for (let index = 0; index < count; index += 1) {
      const response = await env.AI.run('@cf/meta/llama-4-scout-17b-16e-instruct', {
        messages: [
          {
            role: 'system',
            content: 'Estimate exactly one food-composition field per 100 g for the named ingredient and form. Return only strict JSON with one numeric "value" property. Do not estimate any other nutrient, allergens, dietary suitability, food safety, or medical claims. Do not include prose or citations.'
          },
          {
            role: 'user',
            content: JSON.stringify({ ingredient: name, form, field, unit: fieldUnit, sample: index + 1 })
          }
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'single_nutrient_sample',
            schema: {
              type: 'object',
              properties: { value: { type: 'number' } },
              required: ['value'],
              additionalProperties: false
            }
          }
        },
        max_tokens: 64,
        temperature: Math.max(0.1, Math.min(1, Number(temperature) || 0.7))
      });
      const value = parseCompositionSample(response);
      if (value !== null) samples.push(value);
    }
    return samples;
  };

  const reviewQueue = {
    async enqueue(payload) {
      const key = normalizeCompositionGapFillCacheKey(payload?.input?.name, payload?.input?.form) || 'unknown';
      const queueKey = `composition-gap-fill-review:v1:${key}:${Date.now()}`;
      await cache.put(queueKey, JSON.stringify(payload), { expirationTtl: 30 * 24 * 60 * 60 });
    }
  };

  return {
    mode,
    sampleField,
    cache,
    reviewQueue,
    logEvent: (event) => log('info', 'Composition gap-fill telemetry', event, { requestId })
  };
}

// Parse recipe ingredients for nutrition calculation
export function parseIngredientsForNutrition(ingredients) {
  if (!Array.isArray(ingredients)) {
    return [];
  }

  return ingredients.map(ingredient => {
    // Handle string ingredients
    if (typeof ingredient === 'string') {
      // Try to parse quantity, unit, and name from string
      // Common patterns: "2 cups flour", "1 tablespoon olive oil", "3 large eggs", "1 1/2 cups sugar"
      
      // First try to match mixed numbers like "1 1/2"
      const mixedMatch = ingredient.match(/^(\d+)\s+(\d+\/\d+)\s*(\w+)?\s+(.+)$/);
      if (mixedMatch) {
        const [, whole, fraction, unit, name] = mixedMatch;
        const [num, denom] = fraction.split('/').map(n => parseFloat(n));
        const quantityValue = parseFloat(whole) + (num / denom);
        return {
          name: name.trim(),
          quantity: quantityValue,
          unit: unit || 'unit'
        };
      }
      
      // Then try regular patterns
      const match = ingredient.match(/^(\d+(?:\.\d+)?|\d+\/\d+)\s*(\w+)?\s+(.+)$/);
      
      if (match) {
        const [, quantity, unit, name] = match;
        // Handle fractions like "1/2"
        let quantityValue;
        if (quantity.includes('/')) {
          const [num, denom] = quantity.split('/').map(n => parseFloat(n));
          quantityValue = num / denom;
        } else {
          quantityValue = parseFloat(quantity);
        }
        return {
          name: name.trim(),
          quantity: quantityValue,
          unit: unit || 'unit'
        };
      }
      
      // Try to match patterns like "pinch of salt", "dash of pepper"
      const measureMatch = ingredient.match(/^(\w+)\s+of\s+(.+)$/i);
      if (measureMatch) {
        const [, measure, name] = measureMatch;
        return {
          name: name.trim(),
          quantity: 1,
          unit: measure.toLowerCase()
        };
      }
      
      // If no pattern matches, assume whole string is ingredient name with quantity 1
      return {
        name: ingredient.trim(),
        quantity: 1,
        unit: 'unit'
      };
    }
    
    // Handle object ingredients
    if (typeof ingredient === 'object' && ingredient !== null) {
      // If it already has the required structure
      if (ingredient.name && ingredient.quantity) {
        return {
          name: ingredient.name,
          quantity: parseFloat(ingredient.quantity) || 1,
          unit: ingredient.unit || 'unit'
        };
      }
      
      // If it has a different structure, try to extract what we can
      const name = ingredient.name || ingredient.ingredient || ingredient.item || JSON.stringify(ingredient);
      const quantity = parseFloat(ingredient.quantity || ingredient.amount || ingredient.value || 1);
      const unit = ingredient.unit || ingredient.measure || 'unit';
      
      return {
        name: name,
        quantity: quantity,
        unit: unit
      };
    }
    
    // Fallback for any other type
    return {
      name: String(ingredient),
      quantity: 1,
      unit: 'unit'
    };
  }).filter(ing => ing.name && ing.quantity > 0); // Filter out invalid ingredients
}

// The client stores the uncertainty summary it was shown, which was built
// before nutrition was calculated here. Re-assess its nutrition dimension so
// the stored record does not keep reporting "nutrition not calculated".
function withFreshNutritionUncertainty(recipe) {
  if (!recipe?.uncertaintySummary || !recipe.nutrition) return recipe;
  try {
    return {
      ...recipe,
      uncertaintySummary: refreshUncertaintyNutrition(recipe.uncertaintySummary, recipe)
    };
  } catch {
    return recipe;
  }
}

// --- Ownership and archive -------------------------------------------------
// The catalog is shared, so a recipe a user saved stays theirs to change. The
// worker verifies the caller and hands the Durable Object its identity in these
// headers (always overwritten, never taken from the client).
export const CALLER_USER_HEADER = 'X-Seasoned-User';
export const CALLER_MODE_HEADER = 'X-Seasoned-Auth-Mode';

/** Fields only the worker sets; an edit can never write them. */
const PROTECTED_RECIPE_FIELDS = ['id', 'ownerId', 'createdAt', 'updatedAt', 'version', 'archivedAt', 'archivedBy'];
/** Fields that are internal bookkeeping and not returned to readers. */
const PRIVATE_RECIPE_FIELDS = ['ownerId', 'archivedBy'];
const MAX_TITLE_LENGTH = 300;

/** Copies a request with the verified caller's identity (and nothing client-supplied). */
export function withCallerIdentity(request, auth) {
  const headers = new Headers(request.headers);
  headers.delete(CALLER_USER_HEADER);
  headers.delete(CALLER_MODE_HEADER);
  if (auth?.ok) {
    headers.set(CALLER_MODE_HEADER, auth.mode || 'unknown');
    if (auth.userId) headers.set(CALLER_USER_HEADER, auth.userId);
  }
  return new Request(request, { headers });
}

function callerOf(request) {
  return {
    mode: request.headers.get(CALLER_MODE_HEADER) || null,
    userId: request.headers.get(CALLER_USER_HEADER) || null
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * Null when `caller` may change `recipe`, otherwise the failure to return.
 * Recipes saved before ownership was recorded have no owner and stay open to
 * any authenticated writer, exactly as before; the internal service token
 * (clipper) may always write.
 */
function ownershipFailure(recipe, caller) {
  if (!recipe?.ownerId) return null;
  if (caller.mode === 'internal') return null;
  if (caller.userId && caller.userId === recipe.ownerId) return null;
  return { success: false, status: 403, code: 'not_owner', error: 'Only the person who saved this recipe can change it' };
}

/** Durable Object storage prefix for the recipes one user has saved. */
function savedRecipePrefix(userId) {
  return `saved:${encodeURIComponent(userId)}:`;
}

const DEFAULT_SAVED_PAGE_SIZE = 24;
const MAX_SAVED_PAGE_SIZE = 50;

/** A DO result as a response: failures carry their own `status` (default 400). */
function resultResponse(result) {
  const { status, ...body } = result;
  return jsonResponse(body, result.success ? 200 : (status ?? 400));
}

function withoutPrivateFields(recipe) {
  if (!recipe || typeof recipe !== 'object') return recipe;
  const copy = { ...recipe };
  for (const field of PRIVATE_RECIPE_FIELDS) delete copy[field];
  return copy;
}

/** Strips what an edit may not write, and checks the fields it may. */
function cleanRecipeUpdates(updates) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return { error: 'Updates must be an object of recipe fields' };
  }
  const cleaned = { ...updates };
  for (const field of PROTECTED_RECIPE_FIELDS) delete cleaned[field];
  for (const [field, value] of Object.entries(cleaned)) {
    if (value === undefined) delete cleaned[field];
  }
  if (Object.keys(cleaned).length === 0) return { error: 'No editable fields were provided' };
  if ('title' in cleaned
    && (typeof cleaned.title !== 'string' || !cleaned.title.trim() || cleaned.title.length > MAX_TITLE_LENGTH)) {
    return { error: `Title must be 1-${MAX_TITLE_LENGTH} characters` };
  }
  for (const field of ['ingredients', 'instructions']) {
    if (field in cleaned && !Array.isArray(cleaned[field])) return { error: `${field} must be a list` };
  }
  if ('title' in cleaned) cleaned.title = cleaned.title.trim();
  return { updates: cleaned };
}

// Durable Object class for handling atomic recipe saves
export class RecipeSaver {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    log('info', 'RecipeSaver Durable Object initialized', { 
      objectId: this.state.id ? this.state.id.toString() : 'test',
      env: Object.keys(env)
    });
  }

  async fetch(request) {
    const requestId = generateRequestId();
    const startTime = Date.now();
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    log('info', 'Durable Object request received', {
      requestId,
      method,
      path,
      url: request.url,
      headers: redactHeaders(request.headers)
    });

    try {
      let response;
      
      if (path === '/save' && method === 'POST') {
        response = await this.handleSave(request, requestId);
      } else if (path === '/update' && method === 'PUT') {
        response = await this.handleUpdate(request, requestId);
      } else if (path === '/delete' && method === 'DELETE') {
        response = await this.handleDelete(request, requestId);
      } else if (path === '/archive' && method === 'POST') {
        response = await this.handleArchive(request, requestId, true);
      } else if (path === '/restore' && method === 'POST') {
        response = await this.handleArchive(request, requestId, false);
      } else if (path === '/status' && method === 'GET') {
        response = await this.handleStatus(request, requestId);
      } else if (path === '/mine' && method === 'GET') {
        response = await this.handleListSaved(request, requestId);
      } else if (path === '/get' && method === 'GET') {
        response = await this.handleGet(request, requestId);
      } else {
        log('warn', 'Unknown endpoint requested', { requestId, path, method });
        response = new Response(JSON.stringify({ error: 'Not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const duration = Date.now() - startTime;
      log('info', 'Durable Object request completed', {
        requestId,
        method,
        path,
        status: response.status,
        duration: `${duration}ms`
      });

      return response;
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Durable Object request failed', {
        requestId,
        method,
        path,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });

      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  async handleSave(request, requestId) {
    log('info', 'Starting save operation', { requestId });
    const startTime = Date.now();

    try {
      const requestBody = await request.json();
      log('debug', 'Save request body received', { 
        requestId, 
        hasRecipe: !!requestBody.recipe,
        hasOptions: !!requestBody.options,
        recipeUrl: requestBody.recipe?.url
      });

      const { recipe, options = {} } = requestBody;
      
      if (!recipe || !recipe.url) {
        log('warn', 'Save request validation failed', { 
          requestId, 
          hasRecipe: !!recipe, 
          hasUrl: !!recipe?.url 
        });
        return new Response(JSON.stringify({ error: 'Recipe URL is required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      log('info', 'Generating recipe ID', { requestId, url: recipe.url });
      const recipeId = await generateRecipeId(recipe.url);
      log('info', 'Recipe ID generated', { requestId, recipeId });

      // Use Durable Object transaction for atomic operations
      const result = await this.state.blockConcurrencyWhile(async () => {
        log('debug', 'Starting atomic save transaction', { requestId, recipeId });
        
        try {
          // Check if recipe already exists
          log('debug', 'Checking for existing recipe', { requestId, recipeId });
          const existing = await this.env.RECIPE_STORAGE.get(recipeId);
          if (existing && !options.overwrite) {
            log('info', 'Recipe already exists, overwrite not allowed', { 
              requestId, 
              recipeId, 
              overwrite: options.overwrite 
            });
            // The catalog is shared, so someone else may have stored this recipe
            // first. It still belongs in the caller's own list.
            await this.recordSavedRecipe(request, recipeId, requestId);
            return {
              success: false,
              error: 'Recipe already exists',
              id: recipeId
            };
          }

          let priorRecord = null;
          if (existing) {
            log('info', 'Overwriting existing recipe', { requestId, recipeId });
            // An overwrite replaces the whole record, so it is a change like any other.
            priorRecord = await decompressData(existing);
            const denied = ownershipFailure(priorRecord, callerOf(request));
            if (denied) return denied;
          }

          // Process and download images
          log('info', 'Processing recipe images', { requestId, recipeId });
          const processedRecipe = await this.processRecipeImages(recipe, recipeId, null, requestId);

          // Calculate nutrition if missing
          log('info', 'Checking for nutrition information', { requestId, recipeId });
          const recipeWithNutrition = withFreshNutritionUncertainty(
            await this.calculateAndAddNutrition(processedRecipe, requestId)
          );

          // Create recipe record with metadata
          // Ownership and archive state come from the worker, never from the payload.
          const {
            ownerId: _clientOwner,
            archivedAt: _clientArchivedAt,
            archivedBy: _clientArchivedBy,
            ...clientFields
          } = recipeWithNutrition;
          const ownerId = priorRecord?.ownerId || callerOf(request).userId || null;
          const recipeRecord = {
            ...clientFields,
            id: recipeId,
            ...(ownerId ? { ownerId } : {}),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            version: 1
          };

          log('debug', 'Recipe record created', { 
            requestId, 
            recipeId, 
            title: recipeRecord.title,
            hasImageUrl: !!recipeRecord.imageUrl,
            imageCount: recipeRecord.images?.length || 0
          });

          // Compress and save to KV
          log('debug', 'Compressing recipe data', { requestId, recipeId });
          const compressedData = await compressData(recipeRecord);
          log('debug', 'Recipe data compressed', { 
            requestId, 
            recipeId, 
            originalSize: JSON.stringify(recipeRecord).length,
            compressedSize: compressedData.length,
            compressionRatio: (compressedData.length / JSON.stringify(recipeRecord).length * 100).toFixed(2) + '%'
          });

          log('info', 'Saving recipe to KV storage', { requestId, recipeId });
          await this.env.RECIPE_STORAGE.put(recipeId, compressedData);
          log('info', 'Recipe saved to KV storage', { requestId, recipeId });
          await this.recordSavedRecipe(request, recipeId, requestId);

          // Sync with search database
          log('info', 'Syncing with search database', { requestId, recipeId });
          await this.syncWithSearchDB(recipeRecord, 'create', requestId);

          // Add recipe to embedding queue
          log('info', 'Adding recipe to embedding queue', { requestId, recipeId });
          try {
            await this.env.EMBEDDING_QUEUE.sendBatch([{ body: recipeId }]);
            log('info', 'Recipe added to embedding queue successfully', { requestId, recipeId });
          } catch (queueError) {
            log('warn', 'Failed to add recipe to embedding queue', { 
              requestId, 
              recipeId, 
              error: queueError.message 
            });
            // Don't fail the save operation if queue fails
            // The recipe can be queued for embedding later through other means
          }

          // Store operation status
          const operationStatus = {
            status: 'completed',
            timestamp: new Date().toISOString(),
            operation: 'create',
            requestId
          };
          await this.state.storage.put(`operation:${recipeId}`, operationStatus);
          log('info', 'Operation status stored', { requestId, recipeId, status: 'completed' });

          const duration = Date.now() - startTime;
          log('info', 'Save operation completed successfully', {
            requestId,
            recipeId,
            duration: `${duration}ms`,
            title: recipeRecord.title
          });

          return {
            success: true,
            id: recipeId,
            recipe: withoutPrivateFields(recipeRecord)
          };
        } catch (error) {
          const duration = Date.now() - startTime;
          log('error', 'Save operation failed during transaction', {
            requestId,
            recipeId,
            error: error.message,
            stack: error.stack,
            duration: `${duration}ms`
          });
          
          // Store failure status
          const failureStatus = {
            status: 'failed',
            timestamp: new Date().toISOString(),
            operation: 'create',
            error: error.message,
            requestId
          };
          await this.state.storage.put(`operation:${recipeId}`, failureStatus);
          log('info', 'Failure status stored', { requestId, recipeId, status: 'failed' });

          throw error;
        }
      });

      return resultResponse(result);
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Save operation failed', {
        requestId,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      throw error;
    }
  }

  async handleUpdate(request, requestId) {
    log('info', 'Starting update operation', { requestId });
    const startTime = Date.now();

    try {
      const requestBody = await request.json();
      log('debug', 'Update request body received', { 
        requestId, 
        hasRecipeId: !!requestBody.recipeId,
        hasUpdates: !!requestBody.updates,
        hasOptions: !!requestBody.options
      });

      const { recipeId, updates, options = {} } = requestBody;
      
      if (!recipeId) {
        log('warn', 'Update request validation failed', { requestId, hasRecipeId: !!recipeId });
        return new Response(JSON.stringify({ error: 'Recipe ID is required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const cleaned = cleanRecipeUpdates(updates);
      if (cleaned.error) {
        log('warn', 'Update request validation failed', { requestId, recipeId, error: cleaned.error });
        return jsonResponse({ success: false, code: 'invalid', error: cleaned.error }, 400);
      }
      const safeUpdates = cleaned.updates;

      log('info', 'Processing update for recipe', { requestId, recipeId });

      const result = await this.state.blockConcurrencyWhile(async () => {
        log('debug', 'Starting atomic update transaction', { requestId, recipeId });
        
        try {
          // Get existing recipe
          log('debug', 'Fetching existing recipe from KV', { requestId, recipeId });
          const compressedData = await this.env.RECIPE_STORAGE.get(recipeId);
          if (!compressedData) {
            log('warn', 'Recipe not found for update', { requestId, recipeId });
            return {
              success: false,
              error: 'Recipe not found'
            };
          }

          // Decompress existing recipe
          log('debug', 'Decompressing existing recipe', { requestId, recipeId });
          const existingRecipe = await decompressData(compressedData);
          log('debug', 'Existing recipe decompressed', { 
            requestId, 
            recipeId, 
            version: existingRecipe.version,
            title: existingRecipe.title
          });

          const denied = ownershipFailure(existingRecipe, callerOf(request));
          if (denied) return denied;

          // An archived recipe is out of the search index; an edit would put it back.
          if (existingRecipe.archivedAt) {
            return {
              success: false,
              status: 409,
              code: 'archived',
              error: 'This recipe is archived. Restore it before editing.'
            };
          }

          // Optimistic concurrency for callers that edit from a copy they read earlier.
          const expectedVersion = options.expectedVersion;
          if (expectedVersion !== undefined && expectedVersion !== null
            && Number(expectedVersion) !== (existingRecipe.version || 1)) {
            return {
              success: false,
              status: 409,
              code: 'version_conflict',
              error: 'The recipe changed since it was read. Read it again and retry.',
              currentVersion: existingRecipe.version || 1
            };
          }

          // Process images in updates if any
          log('info', 'Processing images in updates', { requestId, recipeId });
          const processedUpdates = await this.processRecipeImages(safeUpdates, recipeId, existingRecipe, requestId);

          // Apply updates
          let updatedRecipe = {
            ...existingRecipe,
            ...processedUpdates,
            id: recipeId, // Ensure ID doesn't change
            updatedAt: new Date().toISOString(),
            version: (existingRecipe.version || 1) + 1
          };

          // Calculate nutrition if missing or ingredients changed
          if (!updatedRecipe.nutrition || 
              (safeUpdates.ingredients && JSON.stringify(safeUpdates.ingredients) !== JSON.stringify(existingRecipe.ingredients))) {
            log('info', 'Recalculating nutrition due to missing data or ingredient changes', { requestId, recipeId });
            updatedRecipe = withFreshNutritionUncertainty(
              await this.calculateAndAddNutrition(updatedRecipe, requestId)
            );
          } else {
            const feature = withIngredientEntityFeature(updatedRecipe, this.env, {
              requestedDietary: updatedRecipe.dietaryComparison?.requestedDietary ?? updatedRecipe.requestedDietary ?? null,
              geoCultural: updatedRecipe.geoCultural,
              hostMap: this.env?.INGREDIENT_HOST_COUNTRY_MAP && typeof this.env.INGREDIENT_HOST_COUNTRY_MAP === 'object'
                ? this.env.INGREDIENT_HOST_COUNTRY_MAP
                : {}
            });
            updatedRecipe = feature.recipe;
            if (feature.mode === 'shadow') {
              log('info', 'Ingredient entity shadow telemetry', feature.telemetry, { requestId });
            }
          }

          log('debug', 'Recipe updated with new data', { 
            requestId, 
            recipeId, 
            oldVersion: existingRecipe.version,
            newVersion: updatedRecipe.version,
            updatedFields: Object.keys(processedUpdates)
          });

          // Compress and save updated recipe
          log('debug', 'Compressing updated recipe data', { requestId, recipeId });
          const updatedCompressed = await compressData(updatedRecipe);
          log('debug', 'Updated recipe data compressed', { 
            requestId, 
            recipeId, 
            originalSize: JSON.stringify(updatedRecipe).length,
            compressedSize: updatedCompressed.length
          });

          log('info', 'Saving updated recipe to KV storage', { requestId, recipeId });
          await this.env.RECIPE_STORAGE.put(recipeId, updatedCompressed);
          log('info', 'Updated recipe saved to KV storage', { requestId, recipeId });

          // Sync with search database
          log('info', 'Syncing updated recipe with search database', { requestId, recipeId });
          await this.syncWithSearchDB(updatedRecipe, 'update', requestId);

          // Add updated recipe to embedding queue for re-embedding
          log('info', 'Adding updated recipe to embedding queue', { requestId, recipeId });
          try {
            await this.env.EMBEDDING_QUEUE.sendBatch([{ body: recipeId }]);
            log('info', 'Updated recipe added to embedding queue successfully', { requestId, recipeId });
          } catch (queueError) {
            log('warn', 'Failed to add updated recipe to embedding queue', { 
              requestId, 
              recipeId, 
              error: queueError.message 
            });
            // Don't fail the update operation if queue fails
            // The recipe can be queued for embedding later through other means
          }

          // Store operation status
          const operationStatus = {
            status: 'completed',
            timestamp: new Date().toISOString(),
            operation: 'update',
            requestId
          };
          await this.state.storage.put(`operation:${recipeId}`, operationStatus);
          log('info', 'Update operation status stored', { requestId, recipeId, status: 'completed' });

          const duration = Date.now() - startTime;
          log('info', 'Update operation completed successfully', {
            requestId,
            recipeId,
            duration: `${duration}ms`,
            title: updatedRecipe.title,
            version: updatedRecipe.version
          });

          return {
            success: true,
            id: recipeId,
            recipe: withoutPrivateFields(updatedRecipe)
          };
        } catch (error) {
          const duration = Date.now() - startTime;
          log('error', 'Update operation failed during transaction', {
            requestId,
            recipeId,
            error: error.message,
            stack: error.stack,
            duration: `${duration}ms`
          });
          
          await this.state.storage.put(`operation:${recipeId}`, {
            status: 'failed',
            timestamp: new Date().toISOString(),
            operation: 'update',
            error: error.message,
            requestId
          });
          log('info', 'Update failure status stored', { requestId, recipeId, status: 'failed' });

          throw error;
        }
      });

      return resultResponse(result);
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Update operation failed', {
        requestId,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      throw error;
    }
  }

  async handleDelete(request, requestId) {
    log('info', 'Starting delete operation', { requestId });
    const startTime = Date.now();

    try {
      const requestBody = await request.json();
      log('debug', 'Delete request body received', { 
        requestId, 
        hasRecipeId: !!requestBody.recipeId
      });

      const { recipeId } = requestBody;
      
      if (!recipeId) {
        log('warn', 'Delete request validation failed', { requestId, hasRecipeId: !!recipeId });
        return new Response(JSON.stringify({ error: 'Recipe ID is required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      log('info', 'Processing delete for recipe', { requestId, recipeId });

      const result = await this.state.blockConcurrencyWhile(async () => {
        log('debug', 'Starting atomic delete transaction', { requestId, recipeId });
        
        try {
          // Check if recipe exists
          log('debug', 'Checking if recipe exists in KV', { requestId, recipeId });
          const compressedData = await this.env.RECIPE_STORAGE.get(recipeId);
          if (!compressedData) {
            log('warn', 'Recipe not found for deletion', { requestId, recipeId });
            return {
              success: false,
              error: 'Recipe not found'
            };
          }

          // Decompress to get image URLs for cleanup
          log('debug', 'Decompressing recipe for image cleanup', { requestId, recipeId });
          const recipe = await decompressData(compressedData);
          const denied = ownershipFailure(recipe, callerOf(request));
          if (denied) return denied;
          log('debug', 'Recipe decompressed for deletion', { 
            requestId, 
            recipeId, 
            title: recipe.title,
            hasImageUrl: !!recipe.imageUrl,
            imageCount: recipe.images?.length || 0
          });

          // Delete images from R2 if they exist
          log('info', 'Deleting recipe images from R2', { requestId, recipeId });
          await this.deleteRecipeImages(recipe, requestId);

          // Delete from KV
          log('info', 'Deleting recipe from KV storage', { requestId, recipeId });
          await this.env.RECIPE_STORAGE.delete(recipeId);
          log('info', 'Recipe deleted from KV storage', { requestId, recipeId });

          // Delete from search database
          log('info', 'Deleting recipe from search database', { requestId, recipeId });
          await this.syncWithSearchDB({ id: recipeId }, 'delete', requestId);

          // Store operation status
          const operationStatus = {
            status: 'completed',
            timestamp: new Date().toISOString(),
            operation: 'delete',
            requestId
          };
          await this.state.storage.put(`operation:${recipeId}`, operationStatus);
          log('info', 'Delete operation status stored', { requestId, recipeId, status: 'completed' });

          const duration = Date.now() - startTime;
          log('info', 'Delete operation completed successfully', {
            requestId,
            recipeId,
            duration: `${duration}ms`,
            title: recipe.title
          });

          return {
            success: true,
            id: recipeId
          };
        } catch (error) {
          const duration = Date.now() - startTime;
          log('error', 'Delete operation failed during transaction', {
            requestId,
            recipeId,
            error: error.message,
            stack: error.stack,
            duration: `${duration}ms`
          });
          
          await this.state.storage.put(`operation:${recipeId}`, {
            status: 'failed',
            timestamp: new Date().toISOString(),
            operation: 'delete',
            error: error.message,
            requestId
          });
          log('info', 'Delete failure status stored', { requestId, recipeId, status: 'failed' });

          throw error;
        }
      });

      return resultResponse(result);
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Delete operation failed', {
        requestId,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      throw error;
    }
  }

  /**
   * Archive hides a recipe from search and browsing without destroying it: the
   * record, its images and its id stay, so meal plans that reference it keep
   * working and restore brings it straight back. Both directions are
   * idempotent, and the search index is re-synced even when the state already
   * matches so that a retry repairs an earlier partial failure.
   */
  async handleArchive(request, requestId, archive) {
    const operation = archive ? 'archive' : 'restore';
    const requestBody = await request.json().catch(() => ({}));
    const recipeId = typeof requestBody?.recipeId === 'string' ? requestBody.recipeId.trim() : '';
    if (!recipeId) {
      return jsonResponse({ success: false, error: 'Recipe ID is required' }, 400);
    }

    const result = await this.state.blockConcurrencyWhile(async () => {
      const compressed = await this.env.RECIPE_STORAGE.get(recipeId);
      if (!compressed) return { success: false, status: 404, error: 'Recipe not found' };

      const existing = await decompressData(compressed);
      const caller = callerOf(request);
      const denied = ownershipFailure(existing, caller);
      if (denied) return denied;

      const alreadyInState = archive ? Boolean(existing.archivedAt) : !existing.archivedAt;
      let record = existing;
      if (!alreadyInState) {
        const now = new Date().toISOString();
        record = { ...existing, updatedAt: now, version: (existing.version || 1) + 1 };
        if (archive) {
          record.archivedAt = now;
          if (caller.userId) record.archivedBy = caller.userId;
        } else {
          delete record.archivedAt;
          delete record.archivedBy;
        }
        await this.env.RECIPE_STORAGE.put(recipeId, await compressData(record));
      }

      const searchSynced = (await this.syncWithSearchDB(record, archive ? 'delete' : 'create', requestId)) !== false;
      if (!archive && !alreadyInState) {
        try {
          await this.env.EMBEDDING_QUEUE.sendBatch([{ body: recipeId }]);
        } catch (queueError) {
          log('warn', 'Failed to queue restored recipe for embedding', { requestId, recipeId, error: queueError.message });
        }
      }

      await this.state.storage.put(`operation:${recipeId}`, {
        status: 'completed',
        timestamp: new Date().toISOString(),
        operation,
        requestId
      });
      log('info', `Recipe ${operation}d`, { requestId, recipeId, alreadyInState, searchSynced });

      return {
        success: true,
        id: recipeId,
        archived: Boolean(record.archivedAt),
        ...(record.archivedAt ? { archivedAt: record.archivedAt } : {}),
        alreadyInState,
        version: record.version || 1,
        searchSynced
      };
    });

    return resultResponse(result);
  }

  /**
   * Remember that the caller saved this recipe, keeping the first save time.
   * The recipe itself is already stored, so a failure here only costs the list
   * entry and must not fail the save.
   */
  async recordSavedRecipe(request, recipeId, requestId) {
    const { userId } = callerOf(request);
    if (!userId) return;
    const key = `${savedRecipePrefix(userId)}${recipeId}`;
    try {
      if (await this.state.storage.get(key)) return;
      await this.state.storage.put(key, { recipeId, savedAt: new Date().toISOString() });
    } catch (error) {
      log('warn', 'Failed to index saved recipe', { requestId, recipeId, error: error.message });
    }
  }

  /**
   * One page of the caller's saved recipes, newest first. Archived and deleted
   * recipes are left out, so a page can be shorter than `limit`; `nextOffset`
   * (null at the end) says whether there is more.
   */
  async handleListSaved(request, requestId) {
    const { userId } = callerOf(request);
    if (!userId) {
      return jsonResponse({ success: false, error: 'Authentication required', code: 'authentication_required' }, 401);
    }

    const params = new URL(request.url).searchParams;
    const limit = Math.min(Math.max(Number.parseInt(params.get('limit'), 10) || DEFAULT_SAVED_PAGE_SIZE, 1), MAX_SAVED_PAGE_SIZE);
    const offset = Math.max(Number.parseInt(params.get('offset'), 10) || 0, 0);

    const entries = [...(await this.state.storage.list({ prefix: savedRecipePrefix(userId) })).values()]
      .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));

    const recipes = (await Promise.all(entries.slice(offset, offset + limit).map(async ({ recipeId, savedAt }) => {
      try {
        const compressed = await this.env.RECIPE_STORAGE.get(recipeId);
        if (!compressed) return null;
        const stored = await decompressData(compressed);
        if (stored.archivedAt) return null;
        const recipe = getIngredientEntityMode(this.env) === 'on'
          ? stored
          : withIngredientEntityFeature(stored, 'off').recipe;
        return { ...withoutPrivateFields(recipe), id: recipeId, savedAt };
      } catch (error) {
        log('warn', 'Skipping unreadable saved recipe', { requestId, recipeId, error: error.message });
        return null;
      }
    }))).filter(Boolean);

    return jsonResponse({
      success: true,
      recipes,
      nextOffset: offset + limit < entries.length ? offset + limit : null
    });
  }

  async handleStatus(request, requestId) {
    log('info', 'Starting status check', { requestId });
    const startTime = Date.now();

    try {
      const url = new URL(request.url);
      const recipeId = url.searchParams.get('id');

      if (!recipeId) {
        log('warn', 'Status request validation failed', { requestId, hasRecipeId: !!recipeId });
        return new Response(JSON.stringify({ error: 'Recipe ID is required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      log('debug', 'Fetching operation status', { requestId, recipeId });
      const status = await this.state.storage.get(`operation:${recipeId}`);
      
      if (!status) {
        log('warn', 'No operation status found', { requestId, recipeId });
        return new Response(JSON.stringify({ error: 'No operation status found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const duration = Date.now() - startTime;
      log('info', 'Status check completed', {
        requestId,
        recipeId,
        status: status.status,
        operation: status.operation,
        duration: `${duration}ms`
      });

      return new Response(JSON.stringify(status), {
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Status check failed', {
        requestId,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      throw error;
    }
  }

  async handleGet(request, requestId) {
    log('info', 'Starting get operation', { requestId });
    const startTime = Date.now();

    try {
      const url = new URL(request.url);
      const recipeId = url.searchParams.get('id');

      if (!recipeId) {
        log('warn', 'Get request validation failed', { requestId, hasRecipeId: !!recipeId });
        return new Response(JSON.stringify({ error: 'Recipe ID is required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      log('debug', 'Fetching recipe from KV', { requestId, recipeId });
      const compressedData = await this.env.RECIPE_STORAGE.get(recipeId);

      if (!compressedData) {
        log('warn', 'Recipe not found', { requestId, recipeId });
        return new Response(JSON.stringify({ error: 'Recipe not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      log('debug', 'Decompressing recipe', { requestId, recipeId });
      const storedRecipe = await decompressData(compressedData);
      const recipe = getIngredientEntityMode(this.env) === 'on'
        ? storedRecipe
        : withIngredientEntityFeature(storedRecipe, 'off').recipe;
      log('debug', 'Recipe decompressed', { 
        requestId, 
        recipeId, 
        title: recipe.title,
        hasImageUrl: !!recipe.imageUrl,
        imageCount: recipe.images?.length || 0
      });

      const duration = Date.now() - startTime;
      log('info', 'Get operation completed successfully', {
        requestId,
        recipeId,
        duration: `${duration}ms`,
        title: recipe.title
      });

      return new Response(JSON.stringify(withoutPrivateFields(recipe)), {
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Get operation failed', {
        requestId,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      throw error;
    }
  }

  async processRecipeImages(recipe, recipeId, existingRecipe = null, requestId = null) {
    log('info', 'Starting image processing', { requestId, recipeId });
    const startTime = Date.now();

    const processedRecipe = { ...recipe };
    const imagesToProcess = [];

    // Collect all image URLs that need processing
    if (recipe.imageUrl && this.needsPermanentCopy(recipe.imageUrl)) {
      imagesToProcess.push({ field: 'imageUrl', url: recipe.imageUrl });
      log('debug', 'Found main image to process', { requestId, recipeId, url: recipe.imageUrl });
    }

    // Check for images in recipe steps/instructions if they exist
    if (recipe.images && Array.isArray(recipe.images)) {
      recipe.images.forEach((img, index) => {
        if (this.needsPermanentCopy(img)) {
          imagesToProcess.push({ field: 'images', index, url: img });
          log('debug', 'Found step image to process', { requestId, recipeId, index, url: img });
        }
      });
    }

    log('info', 'Image processing summary', { 
      requestId, 
      recipeId, 
      totalImages: imagesToProcess.length,
      mainImage: !!recipe.imageUrl,
      stepImages: recipe.images?.length || 0
    });

    if (imagesToProcess.length === 0) {
      log('info', 'No images to process', { requestId, recipeId });
      return processedRecipe;
    }

    // Process images in parallel
    log('info', 'Processing images in parallel', { requestId, recipeId, imageCount: imagesToProcess.length });
    const processedImages = await Promise.all(
      imagesToProcess.map(async (img) => {
        try {
          log('debug', 'Processing individual image', { 
            requestId, 
            recipeId, 
            field: img.field, 
            index: img.index, 
            url: img.url 
          });
          
          const r2Url = await this.downloadAndStoreImage(img.url, recipeId, img.field, img.index, requestId);
          
          log('debug', 'Image processed successfully', { 
            requestId, 
            recipeId, 
            field: img.field, 
            index: img.index, 
            originalUrl: img.url,
            r2Url 
          });
          
          return { ...img, r2Url };
        } catch (error) {
          log('error', 'Failed to process image', { 
            requestId, 
            recipeId, 
            field: img.field, 
            index: img.index, 
            url: img.url,
            error: error.message 
          });
          
          // Return original URL if download fails
          return { ...img, r2Url: img.url };
        }
      })
    );

    // Update recipe with R2 URLs
    processedImages.forEach(({ field, index, r2Url }) => {
      if (field === 'imageUrl') {
        processedRecipe.imageUrl = r2Url;
      } else if (field === 'images' && index !== undefined) {
        if (!processedRecipe.images) processedRecipe.images = [...recipe.images];
        processedRecipe.images[index] = r2Url;
      }
    });

    // Keep track of original URLs for potential cleanup
    processedRecipe._originalImageUrls = imagesToProcess.map(img => img.url);

    const duration = Date.now() - startTime;
    log('info', 'Image processing completed', {
      requestId,
      recipeId,
      duration: `${duration}ms`,
      processedImages: processedImages.length,
      successCount: processedImages.filter(img => img.r2Url !== img.url).length
    });

    return processedRecipe;
  }

  /**
   * Read the bytes of a source image.
   *
   * AI-generated images are published to the `ai-generated-recipe-images`
   * bucket under the same public hostname the permanent recipe bucket uses,
   * so the public URL is not a reliable way to reach them. When the bucket is
   * bound to this worker the object is read directly; the HTTP fetch stays as
   * a fallback for every other source (and for local/dev without the binding).
   */
  async readSourceImage(imageUrl, recipeId, requestId = null) {
    const generatedKey = this.getGeneratedImageKey(imageUrl);

    if (generatedKey && this.env.AI_GENERATED_RECIPE_IMAGES) {
      log('debug', 'Reading AI-generated image from R2 bucket', { requestId, recipeId, key: generatedKey });
      const object = await this.env.AI_GENERATED_RECIPE_IMAGES.get(generatedKey);

      if (object) {
        return {
          imageData: await object.arrayBuffer(),
          contentType: object.httpMetadata?.contentType || 'image/png'
        };
      }

      log('warn', 'AI-generated image not found in R2 bucket, falling back to HTTP', {
        requestId,
        recipeId,
        key: generatedKey
      });
    }

    log('debug', 'Downloading image', { requestId, recipeId, url: imageUrl });
    const response = await fetch(imageUrl);

    if (!response.ok) {
      throw new Error(`Failed to download image: ${response.status}`);
    }

    return {
      imageData: await response.arrayBuffer(),
      contentType: response.headers.get('content-type') || 'image/jpeg'
    };
  }

  async downloadAndStoreImage(imageUrl, recipeId, field, index, requestId = null) {
    const startTime = Date.now();
    log('info', 'Starting image download and storage', { 
      requestId, 
      recipeId, 
      field, 
      index, 
      url: imageUrl 
    });

    try {
      // Fetch the source bytes. AI-generated images live in a separate,
      // short-lived bucket, so they are copied bucket-to-bucket when the
      // binding is available instead of round-tripping over the public domain.
      const { imageData, contentType } = await this.readSourceImage(imageUrl, recipeId, requestId);
      const extension = this.getExtensionFromContentType(contentType);

      log('debug', 'Image source read', {
        requestId,
        recipeId,
        contentType,
        extension,
        size: imageData.byteLength
      });

      // Generate unique filename
      const timestamp = Date.now();
      const filename = index !== undefined
        ? `${recipeId}/${field}_${index}_${timestamp}.${extension}`
        : `${recipeId}/${field}_${timestamp}.${extension}`;

      log('debug', 'Generated filename', { requestId, recipeId, filename });

      // Store in R2
      log('info', 'Storing image in R2', { requestId, recipeId, filename });
      await this.env.RECIPE_IMAGES.put(filename, imageData, {
        httpMetadata: {
          contentType: contentType,
          cacheControl: 'public, max-age=31536000' // Cache for 1 year
        },
        customMetadata: {
          recipeId: recipeId,
          originalUrl: imageUrl,
          field: field,
          uploadedAt: new Date().toISOString()
        }
      });
      log('info', 'Image stored in R2 successfully', { requestId, recipeId, filename });

      // Return the R2 URL
      const imageDomain = this.env.IMAGE_DOMAIN || 'https://images.seasonedapp.com';
      const r2Url = `${imageDomain}/${filename}`;
      
      const duration = Date.now() - startTime;
      log('info', 'Image download and storage completed', {
        requestId,
        recipeId,
        field,
        index,
        originalUrl: imageUrl,
        r2Url,
        duration: `${duration}ms`,
        size: imageData.byteLength
      });

      return r2Url;
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Image download and storage failed', {
        requestId,
        recipeId,
        field,
        index,
        url: imageUrl,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      throw error;
    }
  }

  async deleteRecipeImages(recipe, requestId = null) {
    log('info', 'Starting recipe image deletion', { requestId, recipeId: recipe.id });
    const startTime = Date.now();

    try {
      const imagesToDelete = [];

      // Collect R2 URLs from the recipe
      if (recipe.imageUrl && recipe.imageUrl.includes(this.env.IMAGE_DOMAIN)) {
        const key = this.getR2KeyFromUrl(recipe.imageUrl);
        if (key) {
          imagesToDelete.push(key);
          log('debug', 'Found main image to delete', { requestId, recipeId: recipe.id, key });
        }
      }

      if (recipe.images && Array.isArray(recipe.images)) {
        recipe.images.forEach((img, index) => {
          if (img && img.includes(this.env.IMAGE_DOMAIN)) {
            const key = this.getR2KeyFromUrl(img);
            if (key) {
              imagesToDelete.push(key);
              log('debug', 'Found step image to delete', { requestId, recipeId: recipe.id, index, key });
            }
          }
        });
      }

      log('info', 'Image deletion summary', { 
        requestId, 
        recipeId: recipe.id, 
        imagesToDelete: imagesToDelete.length 
      });

      if (imagesToDelete.length === 0) {
        log('info', 'No images to delete', { requestId, recipeId: recipe.id });
        return;
      }

      // Delete images from R2
      log('info', 'Deleting images from R2', { requestId, recipeId: recipe.id, count: imagesToDelete.length });
      const deleteResults = await Promise.all(
        imagesToDelete.map(async (key) => {
          try {
            await this.env.RECIPE_IMAGES.delete(key);
            log('debug', 'Image deleted successfully', { requestId, recipeId: recipe.id, key });
            return { key, success: true };
          } catch (err) {
            log('error', 'Failed to delete image', { requestId, recipeId: recipe.id, key, error: err.message });
            return { key, success: false, error: err.message };
          }
        })
      );

      const successCount = deleteResults.filter(r => r.success).length;
      const failureCount = deleteResults.filter(r => !r.success).length;

      const duration = Date.now() - startTime;
      log('info', 'Recipe image deletion completed', {
        requestId,
        recipeId: recipe.id,
        duration: `${duration}ms`,
        totalImages: imagesToDelete.length,
        successCount,
        failureCount
      });

      if (failureCount > 0) {
        log('warn', 'Some images failed to delete', { 
          requestId, 
          recipeId: recipe.id, 
          failures: deleteResults.filter(r => !r.success).map(r => ({ key: r.key, error: r.error }))
        });
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Recipe image deletion failed', {
        requestId,
        recipeId: recipe.id,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      // Don't fail the entire operation if image deletion fails
    }
  }

  isExternalUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      const imageDomain = this.env.IMAGE_DOMAIN || 'https://images.seasonedapp.com';
      return !url.startsWith(imageDomain) && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
    } catch {
      return false;
    }
  }

  /**
   * Key of an AI-generated image, or null when the URL is not one.
   *
   * The AI image worker writes to its own bucket under the `ai-generated/`
   * prefix and serves it from AI_IMAGE_BASE_URL (its own /images route).
   * Older generations were published on IMAGE_DOMAIN instead, which only
   * serves this worker's permanent bucket, so those URLs are still matched.
   */
  getGeneratedImageKey(url) {
    if (!url) return null;
    const bases = [
      this.env.AI_IMAGE_BASE_URL || DEFAULT_AI_IMAGE_BASE_URL,
      this.env.IMAGE_DOMAIN || 'https://images.seasonedapp.com'
    ];
    for (const base of bases) {
      const prefix = `${base}/${GENERATED_IMAGE_PREFIX}`;
      if (url.startsWith(prefix)) return url.substring(base.length + 1);
    }
    return null;
  }

  /**
   * True when an image must be copied into the permanent recipe bucket:
   * either it is hosted elsewhere, or it is an AI-generated image sitting in
   * the short-lived generation bucket, where it would expire out from under
   * the saved recipe.
   */
  needsPermanentCopy(url) {
    return this.isExternalUrl(url) || this.getGeneratedImageKey(url) !== null;
  }

  getExtensionFromContentType(contentType) {
    const typeMap = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/svg+xml': 'svg',
      'image/avif': 'avif'
    };
    return typeMap[contentType.toLowerCase()] || 'jpg';
  }

  getR2KeyFromUrl(url) {
    try {
      const imageDomain = this.env.IMAGE_DOMAIN || 'https://images.seasonedapp.com';
      if (url.startsWith(imageDomain)) {
        const key = url.substring(imageDomain.length + 1); // +1 for the trailing slash
        // Generated images live in the generation worker's bucket, not this
        // one, so they are never ours to delete.
        return key.startsWith(GENERATED_IMAGE_PREFIX) ? null : key;
      }
      return null;
    } catch {
      return null;
    }
  }

  async calculateAndAddNutrition(recipe, requestId = null) {
    const entityFeature = withIngredientEntityFeature(recipe, this.env, {
      requestedDietary: recipe.dietaryComparison?.requestedDietary ?? recipe.requestedDietary ?? null,
      geoCultural: recipe.geoCultural,
      hostMap: this.env?.INGREDIENT_HOST_COUNTRY_MAP && typeof this.env.INGREDIENT_HOST_COUNTRY_MAP === 'object'
        ? this.env.INGREDIENT_HOST_COUNTRY_MAP
        : {}
    });
    recipe = entityFeature.recipe;
    const ingredientEntityMode = entityFeature.mode;
    if (entityFeature.mode === 'shadow') {
      log('info', 'Ingredient entity shadow telemetry', entityFeature.telemetry, { requestId });
    }
    log('info', 'Starting nutrition calculation', { 
      requestId, 
      recipeId: recipe.id,
      hasIngredients: !!recipe.ingredients,
      ingredientCount: recipe.ingredients?.length || 0
    });
    const startTime = Date.now();

    try {
      // Preserve existing nutrition in the legacy path. When authoritative
      // grounding is explicitly enabled, replace model-only nutrition; avoid
      // repeating work for an already-grounded record.
      const groundingEnabled = isNutritionGroundingEnabled(this.env);
      const compositionGapFillMode = getCompositionGapFillMode(this.env);
      const householdMeasureMode = getHouseholdMeasureGramsMode(this.env);
      const hasNutrition = recipe.nutrition && Object.keys(recipe.nutrition).length > 0;
      const existingProvenance = recipe.nutritionProvenance;
      const alreadyGrounded = existingProvenance?.schemaVersion === 'NutritionGroundingV1'
        && (compositionGapFillMode === 'off'
          || Number.isFinite(existingProvenance.filled_count)
          || Number.isFinite(existingProvenance.abstained_count)
          || existingProvenance.coverage_pct === 100);
      if (hasNutrition && (!groundingEnabled || alreadyGrounded)) {
        log('info', 'Recipe already has nutrition information', {
          requestId,
          recipeId: recipe.id
        });
        return recipe;
      }

      // Check if we have ingredients to calculate from
      if (!recipe.ingredients || recipe.ingredients.length === 0) {
        log('warn', 'No ingredients found for nutrition calculation', { 
          requestId, 
          recipeId: recipe.id 
        });
        return recipe;
      }

      // Check if API key is available
      if (!this.env.FDC_API_KEY) {
        log('warn', 'USDA API key not configured, skipping nutrition calculation', { 
          requestId, 
          recipeId: recipe.id 
        });
        return recipe;
      }

      // Parse ingredients for nutrition calculation
      log('debug', 'Parsing ingredients for nutrition', { 
        requestId, 
        recipeId: recipe.id 
      });
      const parsedIngredients = parseIngredientsForNutrition(recipe.ingredients);
      
      if (parsedIngredients.length === 0) {
        log('warn', 'No valid ingredients parsed for nutrition calculation', { 
          requestId, 
          recipeId: recipe.id 
        });
        return recipe;
      }

      log('info', 'Parsed ingredients for nutrition', { 
        requestId, 
        recipeId: recipe.id,
        parsedCount: parsedIngredients.length,
        totalIngredients: recipe.ingredients.length
      });

      // Get servings count using robust extraction function
      const servings = extractServingsFromYield(recipe.servings || recipe.yield || recipe.recipeYield);

      // Calculate nutrition
      log('info', 'Calling nutrition calculator', {
        requestId,
        recipeId: recipe.id,
        servings,
        ingredientCount: parsedIngredients.length,
        groundingEnabled
      });

      let nutritionResult;
      if (groundingEnabled) {
        // Keep the rollout opt-in and load the provider lazily so the legacy
        // calculator remains the only path when the flag is absent.
        const {
          createUSDAFoodDataCentralProvider,
          groundRecipeNutrition
        } = await import('../../shared/nutrition-grounding.js');
        const compositionGapFill = createCompositionGapFillPorts(this.env, compositionGapFillMode, requestId);
        const groundingIngredients = ingredientEntityMode === 'on'
          ? prepareGroundingIngredients(recipe.ingredients, recipe.ingredientEntities)
          : recipe.ingredients;
        nutritionResult = await groundRecipeNutrition(groundingIngredients, {
          provider: createUSDAFoodDataCentralProvider(this.env.FDC_API_KEY, {
            dbVersion: this.env.FDC_DB_VERSION || 'live'
          }),
          servings,
          coverageThreshold: this.env.NUTRITION_DB_COVERAGE_THRESHOLD,
          compositionGapFillFlag: compositionGapFillMode,
          compositionGapFill,
          householdMeasureGramsFlag: householdMeasureMode,
          measureLogger: (event) => log(
            'info',
            'Household measure shadow decision',
            { requestId, recipeId: recipe.id, ...event }
          )
        });
        if (nutritionResult.success && nutritionResult.nutrition) {
          recipe.nutrition = nutritionResult.nutrition;
          recipe.nutritionProvenance = nutritionResult.nutritionProvenance;
          if (ingredientEntityMode === 'on') {
            recipe = withIngredientEntityFeature(recipe, this.env, {
              requestedDietary: recipe.dietaryComparison?.requestedDietary ?? recipe.requestedDietary ?? null,
              geoCultural: recipe.geoCultural,
              groundedIngredients: nutritionResult.groundedIngredients,
              hostMap: this.env?.INGREDIENT_HOST_COUNTRY_MAP && typeof this.env.INGREDIENT_HOST_COUNTRY_MAP === 'object'
                ? this.env.INGREDIENT_HOST_COUNTRY_MAP
                : {}
            }).recipe;
          }
        } else if (householdMeasureMode === 'on') {
          if (nutritionResult.nutritionProvenance) {
            recipe.nutritionProvenance = nutritionResult.nutritionProvenance;
          }
          delete recipe.nutrition;
        }
      } else {
        nutritionResult = await calculateNutritionalFacts(
          parsedIngredients,
          this.env.FDC_API_KEY,
          servings
        );
      }

      if (nutritionResult.success && nutritionResult.nutrition) {
        // Add nutrition to recipe
        recipe.nutrition = nutritionResult.nutrition;
        
        const duration = Date.now() - startTime;
        log('info', 'Nutrition calculation completed successfully', {
          requestId,
          recipeId: recipe.id,
          duration: `${duration}ms`,
          processedIngredients: nutritionResult.processedIngredients,
          totalIngredients: nutritionResult.totalIngredients
        });
      } else {
        log('warn', 'Nutrition calculation returned no data', { 
          requestId, 
          recipeId: recipe.id,
          error: nutritionResult.error
        });
      }

      return recipe;
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Nutrition calculation failed', {
        requestId,
        recipeId: recipe.id,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      
      // Return recipe without nutrition on error
      return recipe;
    }
  }

  async syncWithSearchDB(recipe, operation, requestId = null) {
    log('info', 'Starting search database sync', { 
      requestId, 
      recipeId: recipe.id, 
      operation 
    });
    const startTime = Date.now();

    try {
      const searchDbUrl = this.env.SEARCH_DB_URL;
      
      if (operation === 'create' || operation === 'update') {
        // Create or update node in search database
        const nodeData = {
          id: recipe.id,
          type: 'recipe',
          properties: {
            title: recipe.title || '',
            description: recipe.description || '',
            ingredients: recipe.ingredients || [],
            tags: recipe.tags || [],
            cuisine: recipe.cuisine || '',
            prepTime: recipe.prepTime || '',
            cookTime: recipe.cookTime || '',
            servings: recipe.servings || '',
            url: recipe.url,
            imageUrl: recipe.imageUrl || '',
            author: recipe.author || '',
            createdAt: recipe.createdAt,
            updatedAt: recipe.updatedAt
          }
        };

        log('debug', 'Preparing search DB node data', { 
          requestId, 
          recipeId: recipe.id, 
          operation,
          hasTitle: !!nodeData.properties.title,
          hasIngredients: !!nodeData.properties.ingredients.length,
          hasTags: !!nodeData.properties.tags.length
        });

        const searchHeaders = {
          'Content-Type': 'application/json',
          ...(this.env.SEARCH_DB_INTERNAL_TOKEN ? { 'X-Internal-Auth': this.env.SEARCH_DB_INTERNAL_TOKEN } : {})
        };
        const response = await fetch(`${searchDbUrl}/api/nodes`, {
          method: 'POST',
          headers: searchHeaders,
          body: JSON.stringify(nodeData)
        });

        if (!response.ok) {
          const error = await response.text();
          throw new Error(`Search DB sync failed: ${error}`);
        }

        const duration = Date.now() - startTime;
        log('info', 'Search database sync completed successfully', {
          requestId,
          recipeId: recipe.id,
          operation,
          duration: `${duration}ms`
        });
      } else if (operation === 'delete') {
        // Delete node from search database
        log('debug', 'Deleting from search database', { requestId, recipeId: recipe.id });
        
        const deleteInit = {
          method: 'DELETE',
          ...(this.env.SEARCH_DB_INTERNAL_TOKEN
            ? { headers: { 'X-Internal-Auth': this.env.SEARCH_DB_INTERNAL_TOKEN } }
            : {})
        };
        const response = await fetch(`${searchDbUrl}/api/nodes/${recipe.id}`, deleteInit);

        if (!response.ok && response.status !== 404) {
          const error = await response.text();
          throw new Error(`Search DB delete failed: ${error}`);
        }

        const duration = Date.now() - startTime;
        log('info', 'Search database deletion completed successfully', {
          requestId,
          recipeId: recipe.id,
          duration: `${duration}ms`
        });
      }
      return true;
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Search database sync error', {
        requestId,
        recipeId: recipe.id,
        operation,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });
      // Don't fail the entire operation if search sync fails
      // Log the error for monitoring
      if (this.env.SENTRY_DSN) {
        // Report to error tracking service if configured
      }

      return false;
    }
  }
}

// Main worker export
export default {
  async fetch(request, env, ctx) {
    const requestId = generateRequestId();
    const startTime = Date.now();
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    log('info', 'Worker request received', {
      requestId,
      method,
      path,
      url: request.url,
      headers: redactHeaders(request.headers)
    });

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    // Handle preflight requests
    if (method === 'OPTIONS') {
      log('debug', 'Handling CORS preflight request', { requestId });
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // Health check endpoint
      if (path === '/health' && method === 'GET') {
        log('debug', 'Health check requested', { requestId });
        const response = new Response(JSON.stringify({ 
          status: 'healthy',
          timestamp: new Date().toISOString(),
          version: '1.0.0'
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
        
        const duration = Date.now() - startTime;
        log('info', 'Health check completed', { requestId, duration: `${duration}ms` });
        return response;
      }

      // Support GET /api/recipes/:id for recipe-app frontend
      if (path.startsWith('/api/recipes/') && method === 'GET') {
        const recipeId = path.slice('/api/recipes/'.length);
        log('info', 'Routing /api/recipes/:id to Durable Object', { requestId, recipeId });
        const doId = env.RECIPE_SAVER.idFromName('global-recipe-saver');
        const stub = env.RECIPE_SAVER.get(doId);
        const doUrl = new URL(request.url);
        doUrl.pathname = '/get';
        doUrl.searchParams.set('id', recipeId);
        const doResponse = await stub.fetch(new Request(doUrl, withCallerIdentity(request, null)));
        const newHeaders = new Headers(doResponse.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));
        return new Response(doResponse.body, { status: doResponse.status, headers: newHeaders });
      }

      // The signed-in user's own saved recipes
      if (path === '/api/my-recipes' && method === 'GET') {
        const auth = await authorizeWriteRequest(request, env);
        const headers = { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
        if (!auth.ok) {
          return new Response(JSON.stringify(auth.body), { status: auth.status, headers });
        }
        const stub = env.RECIPE_SAVER.get(env.RECIPE_SAVER.idFromName('global-recipe-saver'));
        const doUrl = new URL(request.url);
        doUrl.pathname = '/mine';
        const doResponse = await stub.fetch(new Request(doUrl, withCallerIdentity(request, auth)));
        return new Response(doResponse.body, { status: doResponse.status, headers });
      }

      // Route to Durable Object for all recipe operations
      if (path.startsWith('/recipe')) {
        let auth = null;
        if (method !== 'GET') {
          auth = await authorizeWriteRequest(request, env);
          if (!auth.ok) {
            log('warn', 'Write authorization failed', {
              requestId,
              path,
              method,
              status: auth.status,
              reason: auth.reason || 'unknown',
              upstreamStatus: auth.upstreamStatus,
            });
            return new Response(JSON.stringify(auth.body), {
              status: auth.status,
              headers: {
                ...corsHeaders,
                'Content-Type': 'application/json',
                ...(auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="seasoned-recipes"' } : {}),
              },
            });
          }
        }
        log('info', 'Routing to Durable Object', { requestId, path });
        
        // Get or create Durable Object instance
        const id = env.RECIPE_SAVER.idFromName('global-recipe-saver');
        const stub = env.RECIPE_SAVER.get(id);

        // Forward request to Durable Object
        const doPath = path.replace('/recipe', '');
        const doUrl = new URL(request.url);
        doUrl.pathname = doPath;

        log('debug', 'Forwarding request to Durable Object', { 
          requestId, 
          originalPath: path, 
          doPath, 
          doUrl: doUrl.toString() 
        });

        const response = await stub.fetch(new Request(doUrl, withCallerIdentity(request, auth)));
        
        // Add CORS headers to response
        const newHeaders = new Headers(response.headers);
        Object.entries(corsHeaders).forEach(([key, value]) => {
          newHeaders.set(key, value);
        });

        const duration = Date.now() - startTime;
        log('info', 'Durable Object request completed', {
          requestId,
          path,
          status: response.status,
          duration: `${duration}ms`
        });

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: newHeaders
        });
      }

      // Batch operations endpoint
      if (path === '/batch' && method === 'POST') {
        const auth = await authorizeWriteRequest(request, env);
        if (!auth.ok) {
          log('warn', 'Write authorization failed', {
            requestId,
            path,
            method,
            status: auth.status,
            reason: auth.reason || 'unknown',
            upstreamStatus: auth.upstreamStatus,
          });
          return new Response(JSON.stringify(auth.body), {
            status: auth.status,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              ...(auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="seasoned-recipes"' } : {}),
            },
          });
        }
        log('info', 'Handling batch operations', { requestId });
        const response = await handleBatchOperations(request, env, corsHeaders, requestId, auth);
        
        const duration = Date.now() - startTime;
        log('info', 'Batch operations completed', { requestId, duration: `${duration}ms` });
        return response;
      }

      log('warn', 'Unknown endpoint requested', { requestId, path, method });
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Worker request failed', {
        requestId,
        method,
        path,
        error: error.message,
        stack: error.stack,
        duration: `${duration}ms`
      });

      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
  }
};

// Handle batch operations
async function handleBatchOperations(request, env, corsHeaders, requestId, auth = null) {
  log('info', 'Starting batch operations processing', { requestId });
  const startTime = Date.now();

  try {
    const requestBody = await request.json();
    log('debug', 'Batch operations request body received', { 
      requestId, 
      operationCount: requestBody.operations?.length || 0
    });

    const { operations } = requestBody;
    
    if (!Array.isArray(operations) || operations.length === 0) {
      log('warn', 'Batch operations validation failed', { 
        requestId, 
        hasOperations: !!operations, 
        isArray: Array.isArray(operations),
        length: operations?.length || 0
      });
      
      return new Response(JSON.stringify({ error: 'Operations array is required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    log('info', 'Processing batch operations', { requestId, operationCount: operations.length });

    const results = [];
    // Batched writes are changes like any other: the verified caller travels with each one.
    const doHeaders = withCallerIdentity(new Request('http://do/', { headers: { 'Content-Type': 'application/json' } }), auth).headers;
    const id = env.RECIPE_SAVER.idFromName('global-recipe-saver');
    const stub = env.RECIPE_SAVER.get(id);

    for (let i = 0; i < operations.length; i++) {
      const op = operations[i];
      const operationId = op.id || `op_${i}`;
      
      log('debug', 'Processing batch operation', { 
        requestId, 
        operationIndex: i, 
        operationId, 
        type: op.type 
      });

      try {
        let response;
        
        switch (op.type) {
          case 'save':
            log('debug', 'Executing save operation in batch', { requestId, operationId });
            response = await stub.fetch(new Request('http://do/save', {
              method: 'POST',
              headers: doHeaders,
              body: JSON.stringify(op.data)
            }));
            break;
          case 'update':
            log('debug', 'Executing update operation in batch', { requestId, operationId });
            response = await stub.fetch(new Request('http://do/update', {
              method: 'PUT',
              headers: doHeaders,
              body: JSON.stringify(op.data)
            }));
            break;
          case 'delete':
            log('debug', 'Executing delete operation in batch', { requestId, operationId });
            response = await stub.fetch(new Request('http://do/delete', {
              method: 'DELETE',
              headers: doHeaders,
              body: JSON.stringify(op.data)
            }));
            break;
          default:
            log('warn', 'Unknown operation type in batch', { requestId, operationId, type: op.type });
            throw new Error(`Unknown operation type: ${op.type}`);
        }

        const result = await response.json();
        results.push({
          ...result,
          operationId: operationId
        });

        log('debug', 'Batch operation completed', { 
          requestId, 
          operationId, 
          success: result.success,
          status: response.status
        });
      } catch (error) {
        log('error', 'Batch operation failed', { 
          requestId, 
          operationId, 
          type: op.type,
          error: error.message 
        });

        results.push({
          success: false,
          error: error.message,
          operationId: operationId
        });
      }
    }

    const successCount = results.filter(r => r.success).length;
    const failureCount = results.filter(r => !r.success).length;
    const duration = Date.now() - startTime;

    log('info', 'Batch operations processing completed', {
      requestId,
      totalOperations: operations.length,
      successCount,
      failureCount,
      duration: `${duration}ms`
    });

    return new Response(JSON.stringify({ results }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  } catch (error) {
    const duration = Date.now() - startTime;
    log('error', 'Batch operations processing failed', {
      requestId,
      error: error.message,
      stack: error.stack,
      duration: `${duration}ms`
    });
    throw error;
  }
}