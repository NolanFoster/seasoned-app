import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { RecipeApi, UserApi } from './backend';
import type { Env } from './env';
import type { ToolContext } from './tools/context';
import { registerGroceryTools } from './tools/grocery';
import { registerMealPlanTools } from './tools/meal-plan';
import { registerPantryTools } from './tools/pantry';
import { registerRecipeTools } from './tools/recipes';

export const SERVER_INFO = { name: 'seasoned', version: '0.1.0' };

/** Sent to clients at initialize; tells the model how the tools fit together. */
export const INSTRUCTIONS = `Seasoned manages one person's kitchen: their pantry, meal plan, grocery list and recipe notes, plus a shared recipe catalog.

- Read before writing: list tools return the ids that write tools take.
- The grocery list and meal plan carry a revision. Pass expected_revision on a write when your change depends on what you read; if it moved, nothing is applied and you get the current state to retry from.
- pantry_record_usage is two-step: preview with confirm: false, show the user the changes, then confirm with the proposal_id. Use pantry_delete_item only to remove mistakes without recording a cook/waste ledger event.
- meal_plan_add does not modify the grocery list; call grocery_build_from_plan (confirm: false to preview, confirm: true to apply) to populate the grocery list from planned meals.
- When the user has bought groceries, use grocery_mark_purchased so the pantry is restocked too.
- Recipes in the catalog are shared by everyone and cannot be edited here; record a user's changes with recipe_note_add, recipe_note_update, and recipe_note_delete.
- Dates are YYYY-MM-DD. Quantities are in the unit stored with the item.`;

/**
 * Builds a server for one request. The worker is stateless (no MCP session),
 * so each request gets a fresh server bound to the caller's identity.
 */
export function createServer(env: Env, token: string, now: () => Date = () => new Date()): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions: INSTRUCTIONS,
    // Workers forbid runtime code generation, which the default (Ajv) validator uses.
    jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
  });
  const ctx: ToolContext = { user: new UserApi(env, token), recipes: new RecipeApi(env), now };
  registerPantryTools(server, ctx);
  registerGroceryTools(server, ctx);
  registerMealPlanTools(server, ctx);
  registerRecipeTools(server, ctx);
  return server;
}
