import { Hono } from 'hono';
import { jwtVerify } from 'jose';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { Bindings } from './types/env';
import { UserDatabaseService } from './services/user-database';
import { DEFAULT_PROFILE, validateCulinaryProfileInput } from './services/culinary-profile';
import { PantryService, normalizePantryItemInput, validatePantryBatchEnvelope, validatePantryItemInput } from './services/pantry';
import { PantryLedgerConflictError, PantryLedgerService, validatePantryLedgerEventInput } from './services/pantry-ledger';
import { detectPantryItems, MAX_PANTRY_PHOTO_BYTES, normalizeScanMode, validatePantryPhoto } from './services/pantry-scan';
import type { PantryScanFile } from './services/pantry-scan';
import { BarcodeLookupUpstreamError, lookupBarcodeProduct, normalizeBarcode } from './services/pantry-barcode';
import { RecipeNotesService, validateRecipeNoteInput } from './services/recipe-notes';
import { CulinaryEventsService, validateCulinaryEventInput } from './services/culinary-events';
import {
  EMPTY_GROCERY_LIST,
  EMPTY_MEAL_PLAN,
  MealPlanService,
  isStaleWrite,
  parseExpectedRevision,
  validateGroceryListInput,
  validateMealPlanInput,
} from './services/meal-plan';
import type { PatchOutcome } from './services/meal-plan';
import { ITEM_SOURCES, parseGroceryOps, parseMealPlanOps } from './services/document-ops';
import type { ItemSource } from './services/document-ops';

const app = new Hono<{ Bindings: Bindings; Variables: { userId: string; actor?: string | null; scopes?: string[] | null } }>();

const JWT_ISSUER = 'auth-worker.nolanfoster.workers.dev';
const JWT_AUDIENCE = 'seasoned-app';

// A missing JWT_SECRET is a deployment fault, not a caller fault: without it no
// token can ever verify, so every request would look like a rejected sign-in.
// It is reported separately so the failure is diagnosable from the response and
// the logs, while genuine token problems stay indistinguishable from each other.
type AuthOutcome =
  | { status: 'authenticated'; userId: string; actor: string | null; scopes: string[] | null }
  | { status: 'unauthenticated' }
  | { status: 'unconfigured' };

async function authenticateRequest(c: { env: Bindings; req: { header(name: string): string | undefined } }): Promise<AuthOutcome> {
  const secret = c.env.JWT_SECRET;
  if (!secret) {
    console.error('JWT_SECRET is not configured on this deployment; authenticated /me routes cannot verify tokens issued by auth-worker');
    return { status: 'unconfigured' };
  }

  const authorization = c.req.header('Authorization');
  if (!authorization?.startsWith('Bearer ')) return { status: 'unauthenticated' };
  const token = authorization.slice('Bearer '.length).trim();
  if (!token || token.length > 4096) return { status: 'unauthenticated' };

  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ['HS256'],
    });
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) return { status: 'unauthenticated' };
    const act = payload.act && typeof payload.act === 'object' && !Array.isArray(payload.act)
      ? (payload.act as Record<string, unknown>).sub
      : undefined;
    const actor = typeof act === 'string' && act.trim().length > 0 ? act.trim() : null;
    const scopes = typeof payload.scope === 'string'
      ? payload.scope.split(/\s+/).filter(Boolean)
      : null;
    return { status: 'authenticated', userId: payload.sub, actor, scopes };
  } catch {
    // Invalid tokens are intentionally indistinguishable from missing tokens.
    return { status: 'unauthenticated' };
  }
}

function requiredScopeForRoute(method: string, path: string): string | null {
  const isRead = method === 'GET' || method === 'HEAD';
  if (isPantryPath(path)) return isRead ? 'pantry:read' : 'pantry:write';
  if (path === '/me/meal-plan') return isRead ? 'plan:read' : 'plan:write';
  if (path === '/me/grocery-list') return isRead ? 'grocery:read' : 'grocery:write';
  if (isRecipeNotesPath(path)) return isRead ? 'recipes:read' : 'recipes:write';
  if (path === '/me/culinary-profile' || isCulinaryEventsPath(path)) return isRead ? 'profile:read' : 'profile:write';
  return null;
}

function culinaryProfileEnabled(env: Bindings): boolean {
  return env.CULINARY_PROFILE_ENABLED !== 'false';
}

function pantryEnabled(env: Bindings): boolean {
  return env.PANTRY_ENABLED !== 'false';
}

function pantryScanEnabled(env: Bindings): boolean {
  return env.PANTRY_SCAN_ENABLED !== 'false';
}

function pantryLedgerEnabled(env: Bindings): boolean {
  return env.PANTRY_LEDGER_ENABLED !== 'false';
}

function isPantryPath(path: string): boolean {
  return path === '/me/pantry-items' || path.startsWith('/me/pantry-items/') || path === '/me/pantry-scan'
    || path.startsWith('/me/pantry-barcode/')
    || path === '/me/pantry-ledger' || path.startsWith('/me/pantry-ledger/');
}

function isPantryLedgerPath(path: string): boolean {
  return path === '/me/pantry-ledger' || path.startsWith('/me/pantry-ledger/');
}

function recipeNotesEnabled(env: Bindings): boolean {
  return env.RECIPE_NOTES_ENABLED !== 'false';
}

function isRecipeNotesPath(path: string): boolean {
  return path === '/me/recipe-notes' || path.startsWith('/me/recipe-notes/');
}

function mealPlanSyncEnabled(env: Bindings): boolean {
  return env.MEAL_PLAN_SYNC_ENABLED !== 'false';
}

function isMealPlanSyncPath(path: string): boolean {
  return path === '/me/meal-plan' || path === '/me/grocery-list';
}

function isCulinaryEventsPath(path: string): boolean {
  return path === '/me/culinary-events' || path === '/me/inferred-preferences';
}

function expectsJsonBody(method: string, path: string): boolean {
  if (path === '/me/pantry-scan') return false; // multipart photo upload
  return method === 'POST' || method === 'PUT' || method === 'PATCH';
}

function hasPasskeyServiceAccess(c: { env: Bindings; req: { header(name: string): string | undefined } }): boolean {
  const configuredToken = c.env.PASSKEY_SERVICE_TOKEN;
  if (c.env.ENVIRONMENT === 'development') return true;
  return typeof configuredToken === 'string' && configuredToken.length > 0 && c.req.header('X-Internal-Auth') === configuredToken;
}

// Middleware
app.use('*', logger());
app.use('*', cors({ origin: '*', allowHeaders: ['Content-Type', 'Authorization'], allowMethods: ['GET', 'PUT', 'POST', 'PATCH', 'DELETE', 'OPTIONS'] }));

// User data and audit routes are worker-internal. Development keeps the
// existing local workflow convenient; deployed environments require the shared
// PASSKEY_SERVICE_TOKEN secret configured on both workers.
app.use('*', async (c, next) => {
  if (c.req.path === '/me/culinary-profile' || isPantryPath(c.req.path) || isRecipeNotesPath(c.req.path) || isMealPlanSyncPath(c.req.path) || isCulinaryEventsPath(c.req.path)) {
    if ((c.req.path === '/me/culinary-profile' || isCulinaryEventsPath(c.req.path)) && !culinaryProfileEnabled(c.env)) {
      return c.json({ success: false, message: 'Not Found' }, 404);
    }
    if (isPantryPath(c.req.path) && !pantryEnabled(c.env)) {
      return c.json({ success: false, message: 'Not Found' }, 404);
    }
    if (c.req.path === '/me/pantry-scan' && !pantryScanEnabled(c.env)) {
      return c.json({ success: false, message: 'Not Found' }, 404);
    }
    if (isPantryLedgerPath(c.req.path) && !pantryLedgerEnabled(c.env)) {
      return c.json({ success: false, message: 'Not Found' }, 404);
    }
    if (isRecipeNotesPath(c.req.path) && !recipeNotesEnabled(c.env)) {
      return c.json({ success: false, message: 'Not Found' }, 404);
    }
    if (isMealPlanSyncPath(c.req.path) && !mealPlanSyncEnabled(c.env)) {
      return c.json({ success: false, message: 'Not Found' }, 404);
    }
    const auth = await authenticateRequest(c);
    if (auth.status === 'unconfigured') {
      return c.json({ success: false, message: 'Authentication is not configured on this deployment' }, 503);
    }
    if (auth.status === 'unauthenticated') {
      return c.json({ success: false, message: 'Authentication required' }, 401);
    }
    if (auth.actor) {
      const requiredScope = requiredScopeForRoute(c.req.method, c.req.path);
      if (!requiredScope || !auth.scopes?.includes(requiredScope)) {
        return c.json({
          success: false,
          code: 'forbidden_scope',
          requiredScope,
          message: `Token is missing required scope: ${requiredScope ?? 'unknown'}`,
        }, 403);
      }
    }
    c.set('userId', auth.userId);
    c.set('actor', auth.actor);
    c.set('scopes', auth.scopes);
    // A body that is not JSON is the caller's mistake, so it is a 400, never
    // the generic 500 each route's catch-all would otherwise report. Agents
    // treat 5xx as retryable, and retrying a malformed body never succeeds.
    // Hono caches the parsed body, so routes reuse this parse.
    if (expectsJsonBody(c.req.method, c.req.path)) {
      try {
        await c.req.json();
      } catch {
        return c.json({ success: false, code: 'invalid_json', message: 'Request body must be valid JSON' }, 400);
      }
    }
    await next();
    return;
  }

  if (c.req.path === '/' || c.req.path === '/health' || hasPasskeyServiceAccess(c)) {
    await next();
    return;
  }
  return c.json({ success: false, message: 'Unauthorized' }, 401);
});

// Health check endpoint
app.get('/health', async (c) => {
  const env = c.env;
  const health = {
    status: 'healthy',
    timestamp: new Date().toISOString(),
    environment: env.ENVIRONMENT,
    services: {
      d1: 'unknown'
    }
  };

  try {
    // Test D1 access
    const result = await env.USER_DB.prepare('SELECT 1 as test').first();
    if (result?.test === 1) {
      health.services.d1 = 'healthy';
    }
  } catch (error) {
    // If table doesn't exist, try to check if D1 is accessible
    try {
      await env.USER_DB.prepare("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1").first();
      health.services.d1 = 'healthy';
    } catch (innerError) {
      health.services.d1 = 'unhealthy';
      health.status = 'degraded';
      console.error('D1 health check failed:', error);
    }
  }

  // Determine overall health
  const unhealthyServices = Object.values(health.services).filter(status => status === 'unhealthy');
  if (unhealthyServices.length === Object.keys(health.services).length) {
    health.status = 'unhealthy';
  }

  const statusCode = health.status === 'healthy' ? 200 : 
                     health.status === 'degraded' ? 503 : 500;

  return c.json(health, statusCode);
});

// Authenticated culinary profile endpoints. The user id always comes from a
// verified JWT subject; clients cannot choose another user's profile id.
app.get('/me/culinary-profile', async (c) => {
  try {
    const userId = c.get('userId');
    const result = await new UserDatabaseService(c.env.USER_DB).getCulinaryProfile(userId);
    if (!result.success) return c.json({ success: false, message: result.error }, 500);

    return c.json({
      success: true,
      exists: Boolean(result.data),
      data: result.data || { user_id: userId, ...DEFAULT_PROFILE, created_at: null, updated_at: null },
    });
  } catch (error) {
    console.error('Error getting culinary profile:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.put('/me/culinary-profile', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.profile && typeof body.profile === 'object'
      ? body.profile
      : body;
    const errors = validateCulinaryProfileInput(input);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid culinary profile', errors }, 400);

    const userId = c.get('userId');
    const result = await new UserDatabaseService(c.env.USER_DB).upsertCulinaryProfile(userId, input);
    if (!result.success) return c.json({ success: false, message: result.error }, 400);
    return c.json({ success: true, data: result.data });
  } catch (error) {
    console.error('Error saving culinary profile:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Authenticated culinary event stream and inferred preference learning endpoints.
app.get('/me/culinary-events', async (c) => {
  try {
    const userId = c.get('userId');
    const limit = Number(c.req.query('limit') || 50);
    const events = await new CulinaryEventsService(c.env.USER_DB).listEvents(userId, limit);
    return c.json({ success: true, data: events });
  } catch (error) {
    console.error('Error listing culinary events:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/me/culinary-events', async (c) => {
  try {
    const userId = c.get('userId');
    // Check if user has opted into learning from activity
    const profileResult = await new UserDatabaseService(c.env.USER_DB).getCulinaryProfile(userId);
    const consent = profileResult.data?.consent_flags?.learn_from_activity;
    if (consent === false) {
      return c.json({ success: true, recorded: false, message: 'Learning from activity is disabled in profile' });
    }

    const body = await c.req.json();
    const errors = validateCulinaryEventInput(body);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid culinary event', errors }, 400);

    const event = await new CulinaryEventsService(c.env.USER_DB).recordEvent(userId, body);
    return c.json({ success: true, recorded: true, data: event }, 201);
  } catch (error) {
    console.error('Error recording culinary event:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.delete('/me/culinary-events', async (c) => {
  try {
    const userId = c.get('userId');
    const changes = await new CulinaryEventsService(c.env.USER_DB).deleteEvents(userId);
    return c.json({ success: true, deleted: changes });
  } catch (error) {
    console.error('Error deleting culinary events:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.get('/me/inferred-preferences', async (c) => {
  try {
    const userId = c.get('userId');
    const profileResult = await new UserDatabaseService(c.env.USER_DB).getCulinaryProfile(userId);
    const consent = profileResult.data?.consent_flags?.learn_from_activity;
    if (consent === false) {
      return c.json({
        success: true,
        data: {
          top_cuisines: [],
          top_ingredients: [],
          top_cooking_methods: [],
          avg_prep_time_min: null,
          avg_cook_time_min: null,
          feedback_summary: { average_rating: null, tags_count: {} },
          total_events: 0,
          recent_events_count: 0,
        },
      });
    }

    const preferences = await new CulinaryEventsService(c.env.USER_DB).computeInferredPreferences(userId);
    return c.json({ success: true, data: preferences });
  } catch (error) {
    console.error('Error computing inferred preferences:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Authenticated pantry inventory endpoints. Every query is scoped to the
// verified JWT subject so a caller cannot read or mutate another user's items.
app.get('/me/pantry-items', async (c) => {
  try {
    const items = await new PantryService(c.env.USER_DB).listItems(c.get('userId'));
    return c.json({ success: true, data: items });
  } catch (error) {
    console.error('Error listing pantry items:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/me/pantry-items', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.item && typeof body.item === 'object'
      ? body.item
      : body;
    const errors = validatePantryItemInput(input);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry item', errors }, 400);

    const item = await new PantryService(c.env.USER_DB).createItem(c.get('userId'), input);
    if (!item) return c.json({ success: false, message: 'Failed to create pantry item' }, 500);
    return c.json({ success: true, data: item }, 201);
  } catch (error) {
    console.error('Error creating pantry item:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.patch('/me/pantry-items/:item_id', async (c) => {
  try {
    const itemId = Number(c.req.param('item_id'));
    if (!Number.isSafeInteger(itemId) || itemId < 1) {
      return c.json({ success: false, message: 'Invalid pantry item id' }, 400);
    }
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.item && typeof body.item === 'object'
      ? body.item
      : body;
    const errors = validatePantryItemInput(input, { partial: true });
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry item', errors }, 400);
    if (Object.keys(normalizePantryItemInput(input, { partial: true })).length === 0) {
      return c.json({ success: false, message: 'Invalid pantry item', errors: ['Provide at least one field to update'] }, 400);
    }

    const item = await new PantryService(c.env.USER_DB).updateItem(c.get('userId'), itemId, input);
    if (!item) return c.json({ success: false, message: 'Pantry item not found or no fields to update' }, 404);
    return c.json({ success: true, data: item });
  } catch (error) {
    console.error('Error updating pantry item:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Batch update: PATCH on the collection with `{ updates: [{ id, ...fields }] }`. The request is
// rejected (400) only when the envelope is malformed; otherwise it answers 200 with one result
// per entry, in order, because entries succeed or fail independently (not atomic).
app.patch('/me/pantry-items', async (c) => {
  try {
    const body = await c.req.json();
    const updates = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).updates : undefined;
    const errors = validatePantryBatchEnvelope(updates);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry batch update', errors }, 400);

    const outcome = await new PantryService(c.env.USER_DB).batchUpdateItems(c.get('userId'), updates as unknown[]);
    return c.json({ success: true, data: outcome });
  } catch (error) {
    console.error('Error batch updating pantry items:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.delete('/me/pantry-items/:item_id', async (c) => {
  try {
    const itemId = Number(c.req.param('item_id'));
    if (!Number.isSafeInteger(itemId) || itemId < 1) {
      return c.json({ success: false, message: 'Invalid pantry item id' }, 400);
    }
    const affectedRows = await new PantryService(c.env.USER_DB).deleteItem(c.get('userId'), itemId);
    if (affectedRows === 0) return c.json({ success: false, message: 'Pantry item not found' }, 404);
    return c.json({ success: true, affectedRows });
  } catch (error) {
    console.error('Error deleting pantry item:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Pantry outflow is an explicit, append-only event. Proposal requests only
// validate current ownership; confirmation batches the event append and the
// materialized pantry updates so a partial write cannot silently lose stock.
app.get('/me/pantry-ledger', async (c) => {
  try {
    const events = await new PantryLedgerService(c.env.USER_DB).listEvents(c.get('userId'), Number(c.req.query('limit') || 100));
    return c.json({ success: true, data: events });
  } catch (error) {
    console.error('Error listing pantry ledger events:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/me/pantry-ledger/propose', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.event && typeof body.event === 'object'
      ? body.event
      : body;
    const errors = validatePantryLedgerEventInput(input, ['debit_cook', 'debit_waste']);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry ledger proposal', errors }, 400);
    const proposal = await new PantryLedgerService(c.env.USER_DB).propose(c.get('userId'), input);
    return c.json({ success: true, data: proposal });
  } catch (error) {
    if (error instanceof PantryLedgerConflictError) return c.json({ success: false, message: error.message }, 409);
    console.error('Error proposing pantry debit:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});


app.post('/me/pantry-ledger/propose-debits', async (c) => {
  const body = await c.req.json();
  const input = body && typeof body === 'object' && !Array.isArray(body) && body.event && typeof body.event === 'object' ? body.event : body;
  const errors = validatePantryLedgerEventInput(input, ['debit_cook', 'debit_waste']);
  if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry ledger proposal', errors }, 400);
  try {
    const proposal = await new PantryLedgerService(c.env.USER_DB).propose(c.get('userId'), input);
    return c.json({ success: true, data: proposal });
  } catch (error) {
    if (error instanceof PantryLedgerConflictError) return c.json({ success: false, message: error.message }, 409);
    console.error('Error proposing pantry debit:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/me/pantry-ledger/confirm', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.event && typeof body.event === 'object'
      ? body.event
      : body;
    const errors = validatePantryLedgerEventInput(input, 'debit_cook');
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry ledger event', errors }, 400);
    const result = await new PantryLedgerService(c.env.USER_DB).confirm(c.get('userId'), input);
    return c.json({ success: true, data: result }, result.alreadyApplied ? 200 : 201);
  } catch (error) {
    if (error instanceof PantryLedgerConflictError) return c.json({ success: false, message: error.message }, 409);
    console.error('Error confirming pantry debit:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});


app.post('/me/pantry-ledger/confirm-debits', async (c) => {
  const body = await c.req.json();
  const input = body && typeof body === 'object' && !Array.isArray(body) && body.event && typeof body.event === 'object' ? body.event : body;
  const errors = validatePantryLedgerEventInput(input, 'debit_cook');
  if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry ledger event', errors }, 400);
  try {
    const result = await new PantryLedgerService(c.env.USER_DB).confirm(c.get('userId'), input);
    return c.json({ success: true, data: result }, result.alreadyApplied ? 200 : 201);
  } catch (error) {
    if (error instanceof PantryLedgerConflictError) return c.json({ success: false, message: error.message }, 409);
    console.error('Error confirming pantry debit:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/me/pantry-ledger/waste', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.event && typeof body.event === 'object'
      ? body.event
      : body;
    const errors = validatePantryLedgerEventInput(input, 'debit_waste');
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid pantry waste event', errors }, 400);
    const result = await new PantryLedgerService(c.env.USER_DB).confirm(c.get('userId'), input);
    return c.json({ success: true, data: result }, result.alreadyApplied ? 200 : 201);
  } catch (error) {
    if (error instanceof PantryLedgerConflictError) return c.json({ success: false, message: error.message }, 409);
    console.error('Error recording pantry waste:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Pantry photos are sent directly to Workers AI and are never persisted by this
// worker. The client must review the returned candidates before creating pantry
// rows through the normal CRUD endpoint.
app.post('/me/pantry-scan', async (c) => {
  const ai = c.env.AI;
  if (!ai) return c.json({ success: false, message: 'Pantry photo scan is not configured' }, 503);

  const contentLength = Number(c.req.header('Content-Length') || 0);
  if (contentLength > MAX_PANTRY_PHOTO_BYTES + 64 * 1024) {
    return c.json({ success: false, message: 'Pantry photos must be 10 MB or smaller' }, 413);
  }
  const contentType = (c.req.header('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) {
    return c.json({ success: false, message: 'Upload a pantry photo as multipart form data' }, 400);
  }

  try {
    const body = await c.req.parseBody();
    const file = body.image || body.photo;
    if (!file) return c.json({ success: false, message: 'Upload a pantry photo in the image form field' }, 400);
    const errors = validatePantryPhoto(file);
    if (errors.length > 0) return c.json({ success: false, message: errors[0] }, 400);

    const mode = normalizeScanMode(body.mode);
    const items = await detectPantryItems(file as PantryScanFile, ai, { mode });
    return c.json({
      success: true,
      data: {
        items,
        mode,
        processedEphemerally: true,
        message: items.length
          ? 'Review these estimates before adding them to your pantry.'
          : mode === 'receipt'
            ? 'No food items were detected on that receipt.'
            : 'No food items were detected.',
      },
    });
  } catch (error) {
    console.error('Error scanning pantry photo:', error);
    return c.json({ success: false, message: 'Could not scan that pantry photo. Try another image.' }, 502);
  }
});

// Look up packaged food metadata by UPC/EAN barcode via Open Food Facts.
// Returns editable product details; never creates pantry rows automatically.
app.get('/me/pantry-barcode/:code', async (c) => {
  const code = normalizeBarcode(c.req.param('code'));
  if (!code) {
    return c.json({ success: false, code: 'invalid_barcode', message: 'Barcode must be 8 to 14 digits' }, 400);
  }
  try {
    const result = await lookupBarcodeProduct(code);
    if (!result.found) {
      return c.json({
        success: false,
        code: 'barcode_not_found',
        message: 'No product found for that barcode. You can still add it manually.',
      }, 404);
    }
    return c.json({ success: true, data: result.product });
  } catch (error) {
    if (error instanceof BarcodeLookupUpstreamError) {
      console.error('Error looking up barcode:', error.message);
      return c.json({ success: false, code: 'barcode_lookup_unavailable', message: 'Barcode lookup is temporarily unavailable. Try again or add manually.' }, 502);
    }
    console.error('Unexpected error looking up barcode:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Authenticated private recipe notes. Notes are scoped to the verified JWT
// subject and stored beside the user's other data, so a note never mutates the
// shared recipe record and is never visible to another user.
app.get('/me/recipe-notes', async (c) => {
  try {
    const recipeId = c.req.query('recipeId') ?? c.req.query('recipe_id') ?? null;
    const notes = await new RecipeNotesService(c.env.USER_DB).listNotes(c.get('userId'), recipeId);
    return c.json({ success: true, data: notes });
  } catch (error) {
    console.error('Error listing recipe notes:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/me/recipe-notes', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.note && typeof body.note === 'object'
      ? body.note
      : body;
    const errors = validateRecipeNoteInput(input);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid recipe note', errors }, 400);

    const note = await new RecipeNotesService(c.env.USER_DB).createNote(c.get('userId'), input);
    if (!note) return c.json({ success: false, message: 'Failed to create recipe note' }, 500);
    return c.json({ success: true, data: note }, 201);
  } catch (error) {
    console.error('Error creating recipe note:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.patch('/me/recipe-notes/:note_id', async (c) => {
  try {
    const noteId = Number(c.req.param('note_id'));
    if (!Number.isSafeInteger(noteId) || noteId < 1) {
      return c.json({ success: false, message: 'Invalid recipe note id' }, 400);
    }
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.note && typeof body.note === 'object'
      ? body.note
      : body;
    const errors = validateRecipeNoteInput(input, { partial: true });
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid recipe note', errors }, 400);

    const note = await new RecipeNotesService(c.env.USER_DB).updateNote(c.get('userId'), noteId, input);
    if (!note) return c.json({ success: false, message: 'Recipe note not found or no fields to update' }, 404);
    return c.json({ success: true, data: note });
  } catch (error) {
    console.error('Error updating recipe note:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.delete('/me/recipe-notes/:note_id', async (c) => {
  try {
    const noteId = Number(c.req.param('note_id'));
    if (!Number.isSafeInteger(noteId) || noteId < 1) {
      return c.json({ success: false, message: 'Invalid recipe note id' }, 400);
    }
    const affectedRows = await new RecipeNotesService(c.env.USER_DB).deleteNote(c.get('userId'), noteId);
    if (affectedRows === 0) return c.json({ success: false, message: 'Recipe note not found' }, 404);
    return c.json({ success: true, affectedRows });
  } catch (error) {
    console.error('Error deleting recipe note:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Authenticated meal plan and grocery list sync. Both documents are stored per
// user so a plan built on one device is the same plan after a sign-out, a
// reinstall, or a sign-in from another browser. The JWT subject is the only
// key; a caller cannot read or write another person's plan.
app.get('/me/meal-plan', async (c) => {
  try {
    const userId = c.get('userId');
    const document = await new MealPlanService(c.env.USER_DB).getMealPlan(userId);
    return c.json({ success: true, exists: Boolean(document), data: document || EMPTY_MEAL_PLAN });
  } catch (error) {
    console.error('Error getting meal plan:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.put('/me/meal-plan', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.plan && typeof body.plan === 'object'
      ? body.plan
      : body;
    const errors = validateMealPlanInput(input);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid meal plan', errors }, 400);

    const result = await new MealPlanService(c.env.USER_DB).saveMealPlan(c.get('userId'), input);
    // A save older than the stored one is refused rather than applied, so a
    // stale tab cannot roll back an edit made on another device.
    if (isStaleWrite(result)) {
      return c.json({ success: false, stale: true, message: 'A newer meal plan is already stored', data: result.current }, 409);
    }
    return c.json({ success: true, data: result });
  } catch (error) {
    console.error('Error saving meal plan:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.get('/me/grocery-list', async (c) => {
  try {
    const document = await new MealPlanService(c.env.USER_DB).getGroceryList(c.get('userId'));
    return c.json({ success: true, exists: Boolean(document), data: document || EMPTY_GROCERY_LIST });
  } catch (error) {
    console.error('Error getting grocery list:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.put('/me/grocery-list', async (c) => {
  try {
    const body = await c.req.json();
    const input = body && typeof body === 'object' && !Array.isArray(body) && body.list && typeof body.list === 'object'
      ? body.list
      : body;
    const errors = validateGroceryListInput(input);
    if (errors.length > 0) return c.json({ success: false, message: 'Invalid grocery list', errors }, 400);

    const result = await new MealPlanService(c.env.USER_DB).saveGroceryList(c.get('userId'), input);
    if (isStaleWrite(result)) {
      return c.json({ success: false, stale: true, message: 'A newer grocery list is already stored', data: result.current }, 409);
    }
    return c.json({ success: true, data: result });
  } catch (error) {
    console.error('Error saving grocery list:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Item-level edits. Unlike PUT, a PATCH names only what changes, and the
// worker applies it to the stored document with compare-and-swap, so a second
// writer (another tab, or an agent) cannot overwrite edits it never saw.
type PatchBody = { ops?: unknown; source?: unknown } & Record<string, unknown>;

function parsePatchEnvelope(body: unknown): { body: PatchBody; source: ItemSource; errors: string[] } {
  const envelope = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as PatchBody;
  const errors: string[] = [];
  const source = envelope.source ?? 'user-added';
  if (!ITEM_SOURCES.includes(source as ItemSource)) errors.push(`source must be one of ${ITEM_SOURCES.join(', ')}`);
  const rawRevision = envelope.expectedRevision ?? envelope.expected_revision;
  if (rawRevision !== undefined && rawRevision !== null && parseExpectedRevision(envelope) === null) {
    errors.push('expectedRevision must be a non-negative integer');
  }
  return { body: envelope, source: source as ItemSource, errors };
}

function patchResponse<T>(c: { json: (body: unknown, status?: number) => Response }, outcome: PatchOutcome<T>, label: string): Response {
  switch (outcome.status) {
    case 'ok':
      return c.json({ success: true, data: outcome.document, results: outcome.results });
    case 'stale':
      return c.json({ success: false, stale: true, message: `The ${label} changed; re-read it and retry`, data: outcome.current }, 409);
    case 'invalid':
      return c.json({ success: false, message: `Invalid ${label}`, errors: outcome.errors }, 400);
    case 'busy':
      return c.json({ success: false, code: 'conflict_retry', message: `The ${label} is being edited elsewhere; retry shortly` }, 409);
  }
}

app.patch('/me/grocery-list', async (c) => {
  try {
    const { body, source, errors } = parsePatchEnvelope(await c.req.json());
    const parsed = parseGroceryOps(body.ops);
    errors.push(...parsed.errors);
    if (errors.length > 0 || !parsed.ops) return c.json({ success: false, message: 'Invalid grocery list patch', errors }, 400);
    const outcome = await new MealPlanService(c.env.USER_DB).patchGroceryList(c.get('userId'), parsed.ops, {
      expectedRevision: parseExpectedRevision(body),
      source,
    });
    return patchResponse(c, outcome, 'grocery list');
  } catch (error) {
    console.error('Error patching grocery list:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.patch('/me/meal-plan', async (c) => {
  try {
    const { body, source, errors } = parsePatchEnvelope(await c.req.json());
    const parsed = parseMealPlanOps(body.ops);
    errors.push(...parsed.errors);
    if (errors.length > 0 || !parsed.ops) return c.json({ success: false, message: 'Invalid meal plan patch', errors }, 400);
    const outcome = await new MealPlanService(c.env.USER_DB).patchMealPlan(c.get('userId'), parsed.ops, {
      expectedRevision: parseExpectedRevision(body),
      source,
    });
    return patchResponse(c, outcome, 'meal plan');
  } catch (error) {
    console.error('Error patching meal plan:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// User Management Endpoints

// Create new user
app.post('/users', async (c) => {
  try {
    const body = await c.req.json();
    const { email_hash, email_encrypted, status, account_type, email_verified, two_factor_enabled } = body;

    if (!email_hash || typeof email_hash !== 'string') {
      return c.json({
        success: false,
        message: 'Email hash is required and must be a string'
      }, 400);
    }

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.createUser({
      email_hash,
      email_encrypted,
      status,
      account_type,
      email_verified,
      two_factor_enabled
    });

    if (result.success) {
      return c.json({
        success: true,
        message: 'User created successfully',
        data: result.data
      }, 201);
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error creating user:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Get user by ID
app.get('/users/:user_id', async (c) => {
  try {
    const user_id = c.req.param('user_id');
    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.getUserById(user_id);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 404);
    }
  } catch (error) {
    console.error('Error getting user:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Get user by email hash
app.get('/users/email/:email_hash', async (c) => {
  try {
    const email_hash = c.req.param('email_hash');
    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.getUserByEmailHash(email_hash);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 404);
    }
  } catch (error) {
    console.error('Error getting user by email hash:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Update user
app.put('/users/:user_id', async (c) => {
  try {
    const user_id = c.req.param('user_id');
    const body = await c.req.json();
    const { email_encrypted, status, account_type, email_verified, two_factor_enabled } = body;

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.updateUser(user_id, {
      email_encrypted,
      status,
      account_type,
      email_verified,
      two_factor_enabled
    });

    if (result.success) {
      return c.json({
        success: true,
        message: 'User updated successfully',
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error updating user:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Delete user
app.delete('/users/:user_id', async (c) => {
  try {
    const user_id = c.req.param('user_id');
    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.deleteUser(user_id);

    if (result.success) {
      return c.json({
        success: true,
        message: 'User deleted successfully',
        affectedRows: result.data?.affectedRows
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error deleting user:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Get users with pagination
app.get('/users', async (c) => {
  try {
    const page = parseInt(c.req.query('page') || '1');
    const limit = parseInt(c.req.query('limit') || '20');

    if (page < 1 || limit < 1 || limit > 100) {
      return c.json({
        success: false,
        message: 'Invalid pagination parameters'
      }, 400);
    }

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.getUsersWithPagination(page, limit);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error getting users:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Search users
app.get('/users/search/:query', async (c) => {
  try {
    const query = c.req.param('query');
    const limit = parseInt(c.req.query('limit') || '20');

    if (!query || query.length < 2) {
      return c.json({
        success: false,
        message: 'Search query must be at least 2 characters'
      }, 400);
    }

    if (limit < 1 || limit > 100) {
      return c.json({
        success: false,
        message: 'Invalid limit parameter'
      }, 400);
    }

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.searchUsers(query, limit);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error searching users:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Get users by status
app.get('/users/status/:status', async (c) => {
  try {
    const status = c.req.param('status') as 'ACTIVE' | 'SUSPENDED' | 'DELETED';
    
    if (!['ACTIVE', 'SUSPENDED', 'DELETED'].includes(status)) {
      return c.json({
        success: false,
        message: 'Invalid status parameter'
      }, 400);
    }

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.getUsersByStatus(status);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error getting users by status:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Login History Endpoints

// Create login history record
app.post('/login-history', async (c) => {
  try {
    const body = await c.req.json();
    const { user_id, ip_address, user_agent, location_data, country, region, city, latitude, longitude, timezone, login_method, success, failure_reason, device_fingerprint, risk_score } = body;

    if (!user_id || !login_method || success === undefined) {
      return c.json({
        success: false,
        message: 'user_id, login_method, and success are required'
      }, 400);
    }

    if (!['OTP', 'MAGIC_LINK', 'PASSKEY'].includes(login_method)) {
      return c.json({
        success: false,
        message: 'Invalid login method'
      }, 400);
    }

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.createLoginHistory({
      user_id,
      ip_address,
      user_agent,
      location_data,
      country,
      region,
      city,
      latitude,
      longitude,
      timezone,
      login_method,
      success,
      failure_reason,
      device_fingerprint,
      risk_score
    });

    if (result.success) {
      return c.json({
        success: true,
        message: 'Login history created successfully',
        data: result.data
      }, 201);
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error creating login history:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Passkey credential endpoints. These are intended for the Auth Worker and
// can be protected with PASSKEY_SERVICE_TOKEN in deployed environments.
app.get('/passkey-credentials/user/:user_id', async (c) => {
  if (!hasPasskeyServiceAccess(c)) {
    return c.json({ success: false, message: 'Unauthorized' }, 401);
  }

  try {
    const userId = c.req.param('user_id');
    const result = await new UserDatabaseService(c.env.USER_DB).getPasskeyCredentialsByUserId(userId);
    return result.success
      ? c.json({ success: true, data: result.data })
      : c.json({ success: false, message: result.error }, 500);
  } catch (error) {
    console.error('Error getting passkey credentials:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.get('/passkey-credentials/:credential_id', async (c) => {
  if (!hasPasskeyServiceAccess(c)) {
    return c.json({ success: false, message: 'Unauthorized' }, 401);
  }

  try {
    const credentialId = c.req.param('credential_id');
    const result = await new UserDatabaseService(c.env.USER_DB).getPasskeyCredential(credentialId);
    return result.success
      ? c.json({ success: true, data: result.data })
      : c.json({ success: false, message: result.error }, 404);
  } catch (error) {
    console.error('Error getting passkey credential:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.post('/passkey-credentials', async (c) => {
  if (!hasPasskeyServiceAccess(c)) {
    return c.json({ success: false, message: 'Unauthorized' }, 401);
  }

  try {
    const body = await c.req.json();
    const { credential_id, user_id, public_key, counter, device_type, backed_up, transports } = body;

    if (typeof credential_id !== 'string' || !credential_id ||
        typeof user_id !== 'string' || !user_id ||
        typeof public_key !== 'string' || !public_key ||
        !Number.isInteger(counter) || counter < 0 ||
        !['singleDevice', 'multiDevice'].includes(device_type)) {
      return c.json({ success: false, message: 'Invalid passkey credential' }, 400);
    }

    if (transports !== undefined && (!Array.isArray(transports) || transports.some((item) => typeof item !== 'string'))) {
      return c.json({ success: false, message: 'Invalid passkey transports' }, 400);
    }

    const result = await new UserDatabaseService(c.env.USER_DB).createPasskeyCredential({
      credential_id,
      user_id,
      public_key,
      counter,
      device_type,
      backed_up: backed_up === true || backed_up === 1,
      transports
    });
    return result.success
      ? c.json({ success: true, data: result.data }, 201)
      : c.json({ success: false, message: result.error }, 409);
  } catch (error) {
    console.error('Error creating passkey credential:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.patch('/passkey-credentials/:credential_id/counter', async (c) => {
  if (!hasPasskeyServiceAccess(c)) {
    return c.json({ success: false, message: 'Unauthorized' }, 401);
  }

  try {
    const credentialId = c.req.param('credential_id');
    const body = await c.req.json();
    const { previous_counter, counter } = body;
    if (!Number.isInteger(previous_counter) || previous_counter < 0 ||
        !Number.isInteger(counter) || counter < 0 || counter < previous_counter) {
      return c.json({ success: false, message: 'Invalid passkey counter' }, 400);
    }

    const result = await new UserDatabaseService(c.env.USER_DB).updatePasskeyCounter(credentialId, previous_counter, counter);
    return result.success
      ? c.json({ success: true, data: result.data })
      : c.json({ success: false, message: result.error }, 409);
  } catch (error) {
    console.error('Error updating passkey counter:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

app.delete('/passkey-credentials/:credential_id', async (c) => {
  if (!hasPasskeyServiceAccess(c)) {
    return c.json({ success: false, message: 'Unauthorized' }, 401);
  }

  try {
    const credentialId = c.req.param('credential_id');
    const userId = c.req.query('user_id');
    const result = await new UserDatabaseService(c.env.USER_DB).deletePasskeyCredential(credentialId, userId);
    return result.success
      ? c.json({ success: true, affectedRows: result.affectedRows })
      : c.json({ success: false, message: result.error }, 500);
  } catch (error) {
    console.error('Error deleting passkey credential:', error);
    return c.json({ success: false, message: 'Internal server error' }, 500);
  }
});

// Get recent login activity
app.get('/login-history/recent', async (c) => {
  try {
    const limit = parseInt(c.req.query('limit') || '50');

    if (limit < 1 || limit > 100) {
      return c.json({
        success: false,
        message: 'Invalid limit parameter'
      }, 400);
    }

    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.getRecentLoginActivity(limit);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 400);
    }
  } catch (error) {
    console.error('Error getting recent login activity:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Get user statistics
app.get('/users/:user_id/statistics', async (c) => {
  try {
    const user_id = c.req.param('user_id');
    const userDB = new UserDatabaseService(c.env.USER_DB);
    const result = await userDB.getUserStatistics(user_id);

    if (result.success) {
      return c.json({
        success: true,
        data: result.data
      });
    } else {
      return c.json({
        success: false,
        message: result.error
      }, 404);
    }
  } catch (error) {
    console.error('Error getting user statistics:', error);
    return c.json({
      success: false,
      message: 'Internal server error'
    }, 500);
  }
});

// Root endpoint
app.get('/', (c) => {
  return c.json({
    name: 'user-management-worker',
    version: '1.0.0',
    description: 'User management and database operations worker',
    endpoints: [
      {
        path: '/health',
        method: 'GET',
        description: 'Health check endpoint'
      },
      {
        path: '/users',
        method: 'POST',
        description: 'Create new user',
        body: { email_hash: 'string', email_encrypted: 'string?', status: 'string?', account_type: 'string?', email_verified: 'boolean?', two_factor_enabled: 'boolean?' }
      },
      {
        path: '/users/:user_id',
        method: 'GET',
        description: 'Get user by ID'
      },
      {
        path: '/users/email/:email_hash',
        method: 'GET',
        description: 'Get user by email hash'
      },
      {
        path: '/users/:user_id',
        method: 'PUT',
        description: 'Update user',
        body: { email_encrypted: 'string?', status: 'string?', account_type: 'string?', email_verified: 'boolean?', two_factor_enabled: 'boolean?' }
      },
      {
        path: '/users/:user_id',
        method: 'DELETE',
        description: 'Delete user'
      },
      {
        path: '/users',
        method: 'GET',
        description: 'Get users with pagination',
        query: { page: 'number?', limit: 'number?' }
      },
      {
        path: '/users/search/:query',
        method: 'GET',
        description: 'Search users',
        query: { limit: 'number?' }
      },
      {
        path: '/users/status/:status',
        method: 'GET',
        description: 'Get users by status'
      },
      {
        path: '/users/:user_id/statistics',
        method: 'GET',
        description: 'Get user statistics'
      },
      {
        path: '/login-history',
        method: 'POST',
        description: 'Create login history record',
        body: { user_id: 'string', login_method: 'OTP|MAGIC_LINK|PASSKEY', success: 'boolean' }
      },
      {
        path: '/login-history/recent',
        method: 'GET',
        description: 'Get recent login activity',
        query: { limit: 'number?' }
      },
      {
        path: '/me/culinary-profile',
        method: 'GET|PUT',
        description: 'Read or update the authenticated user culinary profile (Bearer JWT required)'
      },
      {
        path: '/me/pantry-items',
        method: 'GET|POST|PATCH|DELETE',
        description: 'Manage authenticated user pantry inventory (Bearer JWT required)'
      },
      {
        path: '/me/pantry-scan',
        method: 'POST',
        description: 'Identify food candidates in an ephemeral pantry photo (Bearer JWT required)'
      },
        {
          path: '/me/pantry-ledger',
          method: 'GET/POST',
          description: 'Propose, confirm, and audit consent-based pantry outflow events (Bearer JWT required)'
        },
      {
        path: '/me/recipe-notes',
        method: 'GET|POST|PATCH|DELETE',
        description: 'Manage the authenticated user private recipe notes (Bearer JWT required)',
        query: { recipeId: 'string? — narrow the listing to one recipe' }
      },
      {
        path: '/passkey-credentials/*',
        method: 'GET|POST|PATCH|DELETE',
        description: 'Internal passkey credential storage routes'
      }
    ]
  });
});

// 404 handler
app.notFound((c) => {
  return c.json({
    error: 'Not Found',
    message: `The requested endpoint ${c.req.path} does not exist`
  }, 404);
});

// Error handler
app.onError((err, c) => {
  console.error(`Error handling request: ${err}`);
  return c.json({
    error: 'Internal Server Error',
    message: err.message || 'An unexpected error occurred'
  }, 500);
});

export default app;
