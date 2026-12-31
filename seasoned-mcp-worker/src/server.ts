import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { RecipeApi, UserApi } from './backend';
import type { Env } from './env';
import { DEFAULT_TIME_ZONE, isoDate } from './text';
import { isToolAllowed } from './scopes';
import type { ToolContext } from './tools/context';
import { registerGenerationTools } from './tools/generation';
import { registerGroceryTools } from './tools/grocery';
import { registerMealPlanTools } from './tools/meal-plan';
import { registerPantryTools } from './tools/pantry';
import { registerRecipeTools } from './tools/recipes';

export const SERVER_INFO = { name: 'seasoned', version: '0.1.0' };

/** Sent to clients at initialize; tells the model how the tools fit together. */
export const INSTRUCTIONS = `Seasoned manages one person's kitchen: their pantry, meal plan, grocery list and recipe notes, plus a shared recipe catalog.

- Read before writing: list tools return the ids that write tools take.
- The grocery list and meal plan carry a revision. Pass expected_revision on a write when your change depends on what you read; if it moved, nothing is applied and you get the current state to retry from.
- pantry_plan_for_recipe turns a recipe's ingredients into ready-to-confirm depletion lines for pantry_record_usage.
- pantry_record_usage is two-step: preview with confirm: false, show the user the changes, then confirm with the proposal_id. Use pantry_delete_item only to remove mistakes without recording a cook/waste ledger event.
- To correct several pantry items at once (unit cleanups, expiry passes), use pantry_batch_update_items instead of repeated pantry_update_item calls; check each entry of its results, since some updates can fail while others apply.
- meal_plan_add does not modify the grocery list by default; set add_to_grocery_list: true or call grocery_build_from_plan (confirm: false to preview, confirm: true to apply) to populate the grocery list from planned meals.
- When the user has bought groceries, use grocery_mark_purchased so the pantry is restocked too.
- Use recipes_cookable to find catalog recipes matching the user's pantry (prioritizing expiring items) and recipe_save to add a new recipe to Seasoned without overwriting existing ones. Record personal tweaks to a recipe with recipe_note_add, recipe_note_update, and recipe_note_delete. To correct the recipe itself (a typo, a wrong quantity) use recipe_update, which edits the shared record for everyone and only for recipes the user saved; read it with recipe_get first and pass its version as expected_version. Duplicate or test recipes are removed with recipe_archive, which hides them from search without deleting anything and can be undone with recipe_restore; there is no permanent delete.
- Sharing recipes is human-in-the-loop: call recipe_share_link (or use share_url from recipe_get / recipe_save) and give that link to the user. They open it in a browser, review the page, and share it themselves. Never open, post, email, or otherwise distribute the link for them. Do not present seasoned.app/mcp/... identifiers as links to open — those are storage keys used for recipe ids, not public pages. Meal plans and grocery lists are private per-user data and have no share links.
- Recipe AI: recipe_generate creates a recipe, recipe_adapt reworks one (constraints to adapt it for a diet, allergy, servings or time limit; elevate: true (or elevation_style) to upgrade it in place like a chef; pass a returned recipe as-is), recipe_pairings suggests sides, and meal_plan_generate fills empty plan slots (preview, then apply with proposal_id). None of them save to the catalog; pass trace_id to recipe_save as generation_trace_id when saving a generated recipe. They share an hourly budget of generated recipes.
- Allergies: generation always applies the allergies saved in the user's profile. If a generation tool says this connection lacks profile:read, ask the user about food allergies and pass them in allergens ([] if none); never guess. If it says the saved allergies could not be read or verified, tell the user; passing allergens does not get around that. A safety_blocked error means a recipe was withheld for safety; change the request rather than retrying it unchanged.
- Dates are YYYY-MM-DD calendar days. "Today" (the default start of date ranges) is the user's local date in the time zone they chose when connecting; meal_plan_get returns it as today and time_zone. Quantities are in the unit stored with the item.`;

/**
 * Builds a server for one request. The worker is stateless (no MCP session),
 * so each request gets a fresh server bound to the caller's identity and
 * granted OAuth scopes (null = full access for legacy session JWTs).
 */
export function createServer(
  env: Env,
  token: string,
  now: () => Date = () => new Date(),
  grantedScopes: readonly string[] | null = null,
  userId = 'anonymous',
  timeZone = DEFAULT_TIME_ZONE,
): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions: INSTRUCTIONS,
    // Workers forbid runtime code generation, which the default (Ajv) validator uses.
    jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
  });
  const target: McpServer = grantedScopes === null
    ? server
    : new Proxy(server, {
        get(obj, prop, receiver) {
          if (prop === 'registerTool') {
            return (name: string, ...rest: unknown[]) => {
              if (!isToolAllowed(name, grantedScopes)) return undefined;
              return (obj.registerTool as (...args: unknown[]) => unknown)(name, ...rest);
            };
          }
          const value = Reflect.get(obj, prop, receiver);
          return typeof value === 'function' ? value.bind(obj) : value;
        },
      });

  const localDate = (days = 0) => isoDate(days, now(), timeZone);
  const ctx: ToolContext = {
    env, userId, user: new UserApi(env, token), recipes: new RecipeApi(env, token), now, timeZone, localDate, grantedScopes,
  };
  registerPantryTools(target, ctx);
  registerGroceryTools(target, ctx);
  registerMealPlanTools(target, ctx);
  registerRecipeTools(target, ctx);
  registerGenerationTools(target, ctx);
  return server;
}
