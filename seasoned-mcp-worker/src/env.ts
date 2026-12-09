/** Bindings and secrets the worker runs with (see wrangler.toml). */
export interface Env {
  /** user-management-worker: pantry, ledger, meal plan, grocery list, recipe notes. */
  USER_MGMT: Fetcher;
  /** recipe-save-worker: the recipe catalog. */
  RECIPE_SAVE: Fetcher;
  /** recipe-search-db: full-text recipe search. */
  SEARCH_DB: Fetcher;
  /** Same HS256 secret user-management-worker uses to verify auth-worker tokens. */
  JWT_SECRET?: string;
  ENVIRONMENT?: string;
}
