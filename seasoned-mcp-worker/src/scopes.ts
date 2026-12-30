export const MCP_SCOPES = [
  'pantry:read',
  'pantry:write',
  'plan:read',
  'plan:write',
  'grocery:read',
  'grocery:write',
  'recipes:read',
  'recipes:write',
  'profile:read',
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

const SCOPE_SET = new Set<string>(MCP_SCOPES);

export const SCOPE_DESCRIPTIONS: Record<McpScope, { label: string; detail: string }> = {
  'pantry:read': { label: 'Read pantry', detail: 'View pantry items, expiry dates, and cooking/waste history' },
  'pantry:write': { label: 'Edit pantry', detail: 'Add, update, delete items, and record cooking/waste usage' },
  'plan:read': { label: 'Read meal plan', detail: 'View scheduled meals and Up Next recipes' },
  'plan:write': { label: 'Edit meal plan', detail: 'Add, move, and remove planned meals' },
  'grocery:read': { label: 'Read grocery list', detail: 'View grocery items and live pantry coverage' },
  'grocery:write': { label: 'Edit grocery list', detail: 'Add, build from plan, edit, check off, remove, and mark purchased' },
  'recipes:read': { label: 'Read recipes & notes', detail: 'Search or browse recipes, find cookable recipes, read full recipes, get human-review share links, and list private notes' },
  'recipes:write': { label: 'Save/generate recipes & notes', detail: 'Generate, adapt, and pair recipes, auto-fill meal plans, save recipes to the catalog, edit or archive recipes you saved, and edit your private recipe notes' },
  'profile:read': { label: 'Read culinary profile', detail: 'Apply your saved allergies, diet, and kitchen preferences when generating recipes' },
};

/** Every MCP tool's required OAuth scope(s). */
export const TOOL_SCOPES: Record<string, McpScope[]> = {
  pantry_list: ['pantry:read'],
  pantry_add_items: ['pantry:write'],
  pantry_update_item: ['pantry:write'],
  pantry_batch_update_items: ['pantry:write'],
  pantry_delete_item: ['pantry:write'],
  pantry_plan_for_recipe: ['pantry:read', 'recipes:read'],
  pantry_record_usage: ['pantry:read', 'pantry:write'],
  pantry_history: ['pantry:read'],

  grocery_list_get: ['grocery:read'],
  grocery_add_items: ['grocery:write'],
  grocery_build_from_plan: ['plan:read', 'grocery:write'],
  grocery_update_item: ['grocery:write'],
  grocery_set_checked: ['grocery:write'],
  grocery_remove_items: ['grocery:write'],
  grocery_mark_purchased: ['grocery:read', 'grocery:write'],

  meal_plan_get: ['plan:read'],
  meal_plan_add: ['plan:write'],
  meal_plan_move: ['plan:write'],
  meal_plan_remove: ['plan:write'],
  meal_plan_generate: ['plan:read', 'plan:write', 'recipes:write'],

  recipes_search: ['recipes:read'],
  recipes_cookable: ['pantry:read', 'recipes:read'],
  recipe_get: ['recipes:read'],
  recipe_share_link: ['recipes:read'],
  recipe_update: ['recipes:read', 'recipes:write'],
  recipe_archive: ['recipes:write'],
  recipe_restore: ['recipes:write'],
  recipe_save: ['recipes:write'],
  recipe_generate: ['recipes:write'],
  recipe_adapt: ['recipes:read', 'recipes:write'],
  recipe_pairings: ['recipes:read', 'recipes:write'],
  recipe_notes_list: ['recipes:read'],
  recipe_note_add: ['recipes:write'],
  recipe_note_update: ['recipes:write'],
  recipe_note_delete: ['recipes:write'],
};

export function normalizeScopes(scopes: readonly string[]): McpScope[] {
  return [...new Set(scopes.filter((scope): scope is McpScope => SCOPE_SET.has(scope)))];
}

export function isToolAllowed(toolName: string, grantedScopes: readonly string[] | null | undefined): boolean {
  if (grantedScopes === null || grantedScopes === undefined) return true;
  const required = TOOL_SCOPES[toolName];
  if (!required) return false;
  return required.every((scope) => grantedScopes.includes(scope));
}
