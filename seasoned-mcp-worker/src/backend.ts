import type { Env } from './env';

/** A backend answered with a non-2xx status. `body` is its parsed JSON, when any. */
export class BackendError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    readonly body: Record<string, unknown> | null,
    message: string,
  ) {
    super(message);
    this.name = 'BackendError';
  }

  /** The document a 409 carries (stale writes return the current version). */
  get current(): unknown {
    return this.body?.data;
  }
}

type Json = Record<string, unknown>;

/** Under the 60 s default request timeout of MCP clients. */
export const GENERATION_TIMEOUT_MS = 50_000;

async function call(binding: Fetcher, service: string, path: string, init: RequestInit = {}): Promise<Json> {
  // Service bindings ignore the host; it only has to be a valid URL.
  const response = await binding.fetch(new Request(`https://${service}.internal${path}`, init));
  const text = await response.text();
  let body: Json | null = null;
  try {
    const parsed = text ? JSON.parse(text) : null;
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = body?.errors && Array.isArray(body.errors) ? `: ${body.errors.join('; ')}` : '';
    const message = String(body?.message ?? body?.error ?? `${service} answered ${response.status}`);
    throw new BackendError(service, response.status, body, `${message}${detail}`);
  }
  return body ?? {};
}

/** Typed access to the user's data on user-management-worker, as the token's subject. */
export class UserApi {
  constructor(private readonly env: Env, private readonly token: string) {}

  private request(path: string, method = 'GET', body?: unknown): Promise<Json> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return call(this.env.USER_MGMT, 'user-management', path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async listPantry(): Promise<PantryItem[]> {
    return ((await this.request('/me/pantry-items')).data as PantryItem[]) ?? [];
  }

  async createPantryItem(item: PantryItemInput): Promise<PantryItem> {
    return (await this.request('/me/pantry-items', 'POST', item)).data as PantryItem;
  }

  async updatePantryItem(id: number, fields: Partial<PantryItemInput>): Promise<PantryItem> {
    return (await this.request(`/me/pantry-items/${id}`, 'PATCH', fields)).data as PantryItem;
  }

  /** One entry per requested update, in order; entries succeed or fail independently. */
  async batchUpdatePantryItems(updates: PantryBatchUpdate[]): Promise<PantryBatchUpdateOutcome> {
    return (await this.request('/me/pantry-items', 'PATCH', { updates })).data as PantryBatchUpdateOutcome;
  }

  async deletePantryItem(id: number): Promise<void> {
    await this.request(`/me/pantry-items/${id}`, 'DELETE');
  }

  async proposeLedger(event: LedgerEvent): Promise<Json> {
    return (await this.request('/me/pantry-ledger/propose', 'POST', event)).data as Json;
  }

  /** Cook debits go to /confirm, waste to /waste; both are idempotent on cookSessionId. */
  async confirmLedger(event: LedgerEvent): Promise<{ event: Json; items: PantryItem[]; alreadyApplied?: boolean }> {
    const path = event.type === 'debit_waste' ? '/me/pantry-ledger/waste' : '/me/pantry-ledger/confirm';
    return (await this.request(path, 'POST', event)).data as { event: Json; items: PantryItem[]; alreadyApplied?: boolean };
  }

  async ledgerHistory(limit: number): Promise<Json[]> {
    return ((await this.request(`/me/pantry-ledger?limit=${limit}`)).data as Json[]) ?? [];
  }

  async getGroceryList(): Promise<GroceryListDocument> {
    return (await this.request('/me/grocery-list')).data as GroceryListDocument;
  }

  async patchGroceryList(ops: unknown[], expectedRevision?: number): Promise<PatchResult<GroceryListDocument>> {
    const body = await this.request('/me/grocery-list', 'PATCH', { ops, source: 'agent', ...revision(expectedRevision) });
    return { document: body.data as GroceryListDocument, results: body.results as OpResult[] };
  }

  async getMealPlan(): Promise<MealPlanDocument> {
    return (await this.request('/me/meal-plan')).data as MealPlanDocument;
  }

  async patchMealPlan(ops: unknown[], expectedRevision?: number): Promise<PatchResult<MealPlanDocument>> {
    const body = await this.request('/me/meal-plan', 'PATCH', { ops, source: 'agent', ...revision(expectedRevision) });
    return { document: body.data as MealPlanDocument, results: body.results as OpResult[] };
  }

  async listRecipeNotes(recipeId?: string): Promise<Json[]> {
    const query = recipeId ? `?recipeId=${encodeURIComponent(recipeId)}` : '';
    return ((await this.request(`/me/recipe-notes${query}`)).data as Json[]) ?? [];
  }

  async addRecipeNote(note: { recipe_id: string; body: string; recipe_title?: string }): Promise<Json> {
    return (await this.request('/me/recipe-notes', 'POST', note)).data as Json;
  }

  async updateRecipeNote(id: number, fields: { body?: string; recipe_title?: string }): Promise<Json> {
    return (await this.request(`/me/recipe-notes/${id}`, 'PATCH', fields)).data as Json;
  }

  async deleteRecipeNote(id: number): Promise<void> {
    await this.request(`/me/recipe-notes/${id}`, 'DELETE');
  }

  /** The user's saved culinary profile (diet tags, hard allergens, equipment, ...). Needs profile:read. */
  async getCulinaryProfile(): Promise<Json> {
    return ((await this.request('/me/culinary-profile')).data as Json | undefined) ?? {};
  }
}

function revision(expectedRevision?: number): { expectedRevision?: number } {
  return expectedRevision === undefined ? {} : { expectedRevision };
}

/** The shared recipe catalog, search index, and generation service. */
export class RecipeApi {
  constructor(private readonly env: Env, private readonly token: string) {}

  async get(id: string): Promise<Json> {
    const body = await call(this.env.RECIPE_SAVE, 'recipe-save', `/api/recipes/${encodeURIComponent(id)}`);
    return ((body.data as Json | undefined) ?? body) as Json;
  }

  async search(query: string, limit: number): Promise<Json[]> {
    const params = new URLSearchParams({ q: query, type: 'recipe', limit: String(limit) });
    const body = await call(this.env.SEARCH_DB, 'recipe-search', `/api/search?${params}`);
    return (body.results as Json[]) ?? [];
  }

  async list(limit: number, offset = 0): Promise<Json[]> {
    const params = new URLSearchParams({ type: 'recipe', limit: String(limit), offset: String(offset) });
    const body = await call(this.env.SEARCH_DB, 'recipe-search', `/api/nodes?${params}`);
    return (body.nodes as Json[]) ?? [];
  }

  /** Save a new recipe with overwrite:false (idempotent on 409 already exists). */
  async save(recipe: Json): Promise<{ id: string; alreadySaved: boolean; data?: Json }> {
    try {
      const body = await call(this.env.RECIPE_SAVE, 'recipe-save', '/recipe/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({ recipe, options: { overwrite: false } }),
      });
      return {
        id: String(body.id ?? (body.data as Json | undefined)?.id ?? ''),
        alreadySaved: false,
        data: (body.data as Json | undefined) ?? undefined,
      };
    } catch (error) {
      if (error instanceof BackendError && error.status === 409) {
        return {
          id: String(error.body?.id ?? (error.body?.data as Json | undefined)?.id ?? ''),
          alreadySaved: true,
          data: (error.body?.data as Json | undefined) ?? undefined,
        };
      }
      throw error;
    }
  }

  /**
   * Edits fields of a catalog recipe, as the token's user. Passing
   * `expectedVersion` makes the write fail with 409 if the recipe changed since
   * that version was read. Answers with the stored recipe.
   */
  async update(id: string, updates: Json, expectedVersion?: number): Promise<Json> {
    const body = await call(this.env.RECIPE_SAVE, 'recipe-save', '/recipe/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({
        recipeId: id,
        updates,
        ...(expectedVersion === undefined ? {} : { options: { expectedVersion } }),
      }),
    });
    return (body.recipe as Json | undefined) ?? {};
  }

  /** Archives (hides, reversibly) or restores a recipe. Both are idempotent. */
  async setArchived(id: string, archived: boolean): Promise<RecipeArchiveOutcome> {
    const body = await call(this.env.RECIPE_SAVE, 'recipe-save', `/recipe/${archived ? 'archive' : 'restore'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ recipeId: id }),
    });
    return body as unknown as RecipeArchiveOutcome;
  }

  generate(payload: Json): Promise<Json> {
    return this.generation('/generate', payload);
  }

  adapt(payload: Json): Promise<Json> {
    return this.generation('/adapt', payload);
  }

  elevate(payload: Json): Promise<Json> {
    return this.generation('/elevate', payload);
  }

  pairings(payload: Json): Promise<Json> {
    return this.generation('/pairings', payload);
  }

  fillMealPlan(payload: Json): Promise<Json> {
    return this.generation('/meal-plan-fill', payload);
  }

  /** Records that the user saved a generated recipe against its generation trace. */
  feedback(payload: Json): Promise<Json> {
    return this.generation('/feedback', payload);
  }

  /**
   * The generation worker never receives the user's token. It does receive
   * what a generation needs (profile without user id, pantry items), as it
   * does from the app, and may record requests in its tracing.
   *
   * Calls are cut off before the 60 s most MCP clients wait for a tool, so the
   * agent gets an answer it can act on instead of a client-side timeout.
   */
  private async generation(path: string, payload: Json): Promise<Json> {
    if (!this.env.RECIPE_GEN) {
      throw new BackendError('recipe-generation', 503, null, 'Recipe generation is not configured on this deployment.');
    }
    try {
      return await call(this.env.RECIPE_GEN, 'recipe-generation', path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(GENERATION_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new BackendError('recipe-generation', 504, null, `Recipe generation took longer than ${GENERATION_TIMEOUT_MS / 1000} s`);
      }
      throw error;
    }
  }
}

export interface RecipeArchiveOutcome {
  success: boolean;
  id: string;
  archived: boolean;
  archivedAt?: string;
  /** True when the recipe was already in the requested state. */
  alreadyInState: boolean;
  version: number;
  /** False when the search index could not be updated; repeating the call repairs it. */
  searchSynced: boolean;
}

export interface PantryItem {
  id: number;
  name: string;
  quantity: number | null;
  unit: string | null;
  location: 'fridge' | 'freezer' | 'pantry' | 'other';
  expires_on: string | null;
  tags: string[];
}

export interface PantryItemInput {
  name: string;
  quantity?: number | null;
  unit?: string | null;
  location?: PantryItem['location'];
  expires_on?: string | null;
  tags?: string[];
}

export type PantryBatchUpdate = Partial<PantryItemInput> & { id: number };

export type PantryBatchUpdateResult =
  | { index: number; id: number; status: 'updated'; item: PantryItem }
  | { index: number; id: number | null; status: 'failed'; code: 'invalid' | 'duplicate_id' | 'not_found' | 'update_failed'; errors: string[] };

export interface PantryBatchUpdateOutcome {
  results: PantryBatchUpdateResult[];
  summary: { requested: number; updated: number; failed: number };
}

export interface LedgerLine {
  pantryItemId: number;
  nameNorm: string;
  qty: number | null;
  unit: string | null;
  action: 'update' | 'remove';
  remainingQuantity?: number | null;
  expectedQuantity: number | null;
}

export interface LedgerEvent {
  type: 'debit_cook' | 'debit_waste';
  source: 'workflow' | 'pantry';
  recipeId?: string;
  cookSessionId: string;
  lines: LedgerLine[];
}

export interface GroceryItem {
  id: string;
  name: string;
  quantity?: string;
  unit?: string;
  category?: string;
  completed?: boolean;
  notes?: string;
  source?: string;
  inventoryStatus?: string;
  [key: string]: unknown;
}

export interface GroceryListDocument {
  items: GroceryItem[];
  lastGeneratedAt: number | null;
  revision: number;
  updatedAt: string | null;
}

export interface MealPlanDocument {
  mealPlan: Record<string, Record<string, Array<Record<string, unknown>>>>;
  upNext: Array<Record<string, unknown>>;
  revision: number;
  updatedAt: string | null;
}

export interface OpResult {
  op: string;
  index: number;
  ids?: string[];
  merged?: boolean;
  notFound?: string[];
  removed?: number;
}

export interface PatchResult<T> {
  document: T;
  results: OpResult[];
}
