import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

export interface Env {
  USER_MGMT: Fetcher;
  RECIPE_SAVE: Fetcher;
  SEARCH_DB: Fetcher;
  RECIPE_GEN?: Fetcher;
  AUTH_WORKER?: Fetcher;
  OAUTH_KV?: KVNamespace;
  /** Injected onto env by @cloudflare/workers-oauth-provider at runtime. */
  OAUTH_PROVIDER?: OAuthHelpers;
  /** Legacy v1 session JWT secret (optional once all clients migrate to OAuth 2.1). */
  JWT_SECRET?: string;
  /** Shared secret for calling auth-worker POST /internal/agent-token. */
  MCP_INTERNAL_TOKEN?: string;
  /** Canonical MCP resource URL advertised in RFC 9728 metadata. */
  MCP_RESOURCE_URL?: string;
  /**
   * Public base URL of recipe-view-worker (no trailing slash), used to build
   * human-openable share links like `${RECIPE_VIEW_BASE_URL}/recipe/:id`.
   * Production uses https://recipe.seasonedapp.com; preview/staging must point
   * at their own view worker, not production.
   */
  RECIPE_VIEW_BASE_URL?: string;
  ENVIRONMENT?: string;
}
