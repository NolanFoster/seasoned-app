import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RecipeApi, UserApi } from '../backend';
import type { Env } from '../env';

/** What every tool handler gets for the authenticated request it serves. */
export interface ToolContext {
  env: Env;
  userId: string;
  user: UserApi;
  recipes: RecipeApi;
  now: () => Date;
  /** The user's IANA time zone; decides which calendar day "today" is. */
  timeZone: string;
  /** Today's date in the user's time zone (YYYY-MM-DD), plus `days`. */
  localDate: (days?: number) => string;
  /** The OAuth grant's scopes, or null for a full-access Seasoned session token. */
  grantedScopes: readonly string[] | null;
}

export type RegisterTools = (server: McpServer, ctx: ToolContext) => void;

/** Annotation presets (MCP tool hints that clients use for approval and parallelism). */
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
export const IDEMPOTENT_WRITE = { ...WRITE, idempotentHint: true } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
