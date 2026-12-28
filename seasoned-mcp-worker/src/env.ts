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
  ENVIRONMENT?: string;
}
