# seasoned-mcp-worker

An [MCP](https://modelcontextprotocol.io) server that lets agents such as Claude
read and manage one Seasoned user's pantry, meal plan, grocery list and recipe
notes, and search the shared recipe catalog. The design and the reasoning behind
it are in [`docs/AGENT_MCP.md`](../docs/AGENT_MCP.md).

It is a thin, stateless layer. It holds no data: every tool call becomes requests
to the existing workers over service bindings.

```
agent ──Streamable HTTP──▶ seasoned-mcp-worker ──AUTH_WORKER─▶ auth-worker  (OTP login + 5-min scoped JWT; Workers Builds script)
                                               ──USER_MGMT──▶ user-management-worker   (pantry, ledger, plan, grocery, notes)
                                               ──RECIPE_SAVE─▶ recipe-save-worker      (recipe details)
                                               ──SEARCH_DB───▶ recipe-search-db        (catalog search)
                                               ──RECIPE_GEN──▶ recipe-generation-worker (generate, adapt, pairings, meal plan fill)
```

## Endpoint and auth

- Live URL: `https://mcp.seasonedapp.com/mcp`
- `POST /mcp`: MCP over Streamable HTTP, stateless (no `Mcp-Session-Id`), with JSON responses.
- `GET /health`: liveness.
- OAuth 2.1 endpoints (via `@cloudflare/workers-oauth-provider` + `OAUTH_KV`):
  - `GET /.well-known/oauth-protected-resource/mcp` (RFC 9728)
  - `GET /.well-known/oauth-authorization-server` (RFC 8414)
  - `POST /register` (Dynamic Client Registration)
  - `GET /authorize` (Seasoned email OTP sign-in & scope consent UI)
  - `POST /token` (PKCE code exchange & refresh)

**OAuth 2.1 (recommended):** Clients discover the authorization server automatically from the `401 WWW-Authenticate` challenge on `/mcp`, send the user to `/authorize` to verify via Seasoned email OTP and choose scopes (`pantry:read|write`, `plan:read|write`, `grocery:read|write`, `recipes:read|write`, `profile:read`), and receive an OAuth token. On each tool call, `seasoned-mcp-worker` exchanges the grant for a short-lived (5-minute) downstream JWT via `AUTH_WORKER /internal/agent-token` carrying `scope` and `act: { sub: "mcp:<client_id>" }`, which `user-management-worker` enforces on every route.

**Time zone:** the consent page also asks for the user's time zone, filled in from
the browser, and stores it on the grant. Every tool that defaults to "today"
(`meal_plan_get`, `meal_plan_generate`, `grocery_build_from_plan`, pantry expiry)
uses the calendar date in that zone, so the agent's week matches the web
planner's. To change it, reconnect. Grants made before the setting existed, and
legacy session JWTs, use UTC.

**Legacy Bearer fallback:** Existing Seasoned session JWTs from `auth-worker` remain accepted via `resolveExternalToken` for clients that don't support OAuth 2.1 yet.

The user's downstream token is sent only to `user-management-worker`. Recipe and search calls go out without it.

## Tools

| Area | Tool | Notes |
|---|---|---|
| Pantry | `pantry_list` | Filter by location, name, or expiring within N days |
| | `pantry_add_items` | Merges into a matching item (same name, unit, location) unless `merge: false`. Names, unit spelling and the default location are normalized exactly as in the app (shared `user-management-worker/src/services/pantry-normalize.ts`). New perishables added without `expires_on` get an estimated date from their category and storage location (shared `shared/pantry-expiry.js`; milk in the fridge ≈ 7 days, shelf-stable food gets none) and are flagged `expiry: "estimated"`; an explicit date is always kept, and merging into existing stock never changes its date |
| | `pantry_update_item` | Edit fields or clear nullable fields with `clear_fields` |
| | `pantry_batch_update_items` | Edit up to 50 items in one call (`updates: [{ id, ...fields, clear_fields? }]`, same fields and normalization as `pantry_update_item`). Not all-or-nothing: `results` has one entry per update, in order, with `status` `updated` (and the new `item`) or `failed` (with `code` `invalid` / `duplicate_id` / `not_found` / `update_failed` and `errors`); a partial failure is a normal result, not a tool error. Backed by `PATCH /me/pantry-items` with `{ updates }` |
| | `pantry_delete_item` | Remove an item added by mistake without writing a ledger event |
| | `pantry_plan_for_recipe` | Match recipe ingredients to pantry (with unit conversion & scaling) into ready-to-confirm usage lines |
| | `pantry_record_usage` | Cooked or wasted. **Two-step:** preview, then confirm with `proposal_id` |
| | `pantry_history` | Ledger events, newest first (normalized `snake_case`) |
| Grocery | `grocery_list_get` | Includes `revision` and live `pantry_status` (`buy` / `owned` / `optional_staple`) |
| | `grocery_add_items` | Merges duplicates into unchecked items by default |
| | `grocery_build_from_plan` | Extract ingredients from planned meals into the grocery list (`confirm: false` previews) |
| | `grocery_update_item`, `grocery_set_checked`, `grocery_remove_items` | |
| | `grocery_mark_purchased` | Checks items off, parses `"<qty> <unit>"` strings, and restocks the pantry; newly created perishables get the same estimated `expires_on` as `pantry_add_items` unless the item carries an explicit date |
| Meal plan | `meal_plan_get` | Default: next 7 days from the user's local today, at most 31 days (`include_empty_days` optional). Returns `today` and `time_zone` |
| | `meal_plan_add` | Snapshots recipe ingredients on the plan; call `grocery_build_from_plan` to add them to the grocery list |
| | `meal_plan_move`, `meal_plan_remove` | |
| Recipes | `recipes_search`, `recipes_cookable`, `recipe_get` | Search/browse catalog, rank cookable recipes against pantry/expiring items, read full recipes (with `version`, and `archived` when set; `share_url` when shareable) |
| | `recipe_share_link` | Human-in-the-loop share URL for a saved recipe (`${RECIPE_VIEW_BASE_URL}/recipe/:id`). Give the link to the user; they review and share. Refuses unknown/archived recipes. Meal plans and grocery lists are not shareable |
| | `recipe_save` | Save idempotently (`overwrite: false`); returns `share_url` for the view page; `generation_trace_id` reports a saved generated recipe as positive feedback. The stored `url` may still be a seasoned.app/mcp/... identifier for id stability — not a page to open |
| | `recipe_update` | Fix fields of a recipe you saved (`name`, `description`, times, `recipe_yield`, whole `ingredients` / `instructions` lists). Needs `recipes:read` + `recipes:write`. Pass `expected_version` (from `recipe_get`) to fail instead of overwriting a newer edit; archived recipes must be restored first. Meals already planned keep their ingredient snapshot |
| | `recipe_archive`, `recipe_restore` | Reversibly hide a recipe (duplicate, test) from search, browsing and `recipes_cookable` without deleting it; `recipe_get` and planned meals still work. Idempotent; the result says if the search index could not be updated, and repeating the call repairs it. There is deliberately no permanent delete tool |
| Recipe AI | `recipe_generate` | Generate a recipe from a dish idea, ingredients, or the pantry (expiring first), with diet, allergen, time, servings, equipment, skill and spice constraints. Uses the pantry by default only when no dish or ingredients are named |
| | `recipe_adapt` | Rewrite a catalog or inline recipe (a recipe another tool returned can be passed as-is) for a diet, allergy, servings, time limit or equipment, returning each substitution and why; or with `elevate: true`, make a more refined version of it with chef's tips |
| | `recipe_pairings` | A vegetable side, a starch and a sauce suited to a dish, excluding the user's allergens |
| | `meal_plan_generate` | Fill empty plan slots with generated recipes (≤4 per call, one round of generation, so it stays inside client timeouts). **Two-step:** preview returns a `proposal_id`; applying it places the same recipes without generating again, skips slots filled since, and is safe to retry |
| | `recipe_notes_list`, `recipe_note_add`, `recipe_note_update`, `recipe_note_delete` | The user's private notes |

Each result returns a concise one-line summary in `content[0].text` and the
structured JSON payload once in `structuredContent` (no duplicated JSON). Tools
carry `readOnlyHint` / `destructiveHint` / `idempotentHint` annotations.

### Recipe AI safety

- **Saved allergies always apply.** Generation tools load the user's saved hard
  allergens and merge them with any the agent passes. The worker would otherwise
  let an explicit list replace the profile's. `use_profile: false` only drops
  diet, equipment, exclusions and defaults, never allergies.
  - **Grant lacks `profile:read`:** the tool refuses until the agent passes
    `allergens` (`[]` counts as the user's answer "none").
  - **Grant has the scope but the read fails** (including a 403, which then
    means a misconfigured backend): generation stops.
  - **Saved allergy the safety gate can't verify:** the tool refuses up front.
    The worker would withhold every recipe for it, so generating would only
    spend budget.
  - Saved exclusions are merged with explicit `exclude_ingredients`.
    `dietary` and `equipment` replace the saved values for that request.
- **Only checkable allergens are accepted.** `allergens` is canonicalized to the
  nine the safety gate verifies (milk, eggs, fish, shellfish, tree_nuts, peanuts,
  wheat, soy, sesame); common names map onto them (`dairy`→milk, `nuts`→tree_nuts
  and peanuts, `seafood`→fish and shellfish). Anything else is refused and pointed
  at `exclude_ingredients`, which is best effort.
- **Safety blocks are explained.** A recipe the worker withholds (allergen,
  food-process, quality) is a `safety_blocked` error with the gate's summaries.
- **Shared budget.** All generation tools draw on 30 generated recipes per user
  per hour (`meal_plan_generate` costs one per requested meal, charged before
  generating), tracked in `OAUTH_KV`.
- **Timeouts.** Generation calls are cut off at 50 s, below the 60 s most MCP
  clients wait, and reported as a retryable 504.
- **What the generation worker receives.** It never gets the user's token. As
  with the app, it does get the profile (without the user's id) and pantry
  items, and it may record requests in its tracing.

### Safety properties

- **No whole-document writes.** Grocery and meal plan edits are PATCH ops applied
  on the server to the current document, so agent and app edits to different
  items don't overwrite each other.
- **Optimistic concurrency.** Write tools take an optional `expected_revision`.
  If the document has moved, nothing is applied and the error carries the
  current document.
- **Pantry debits apply exactly what was previewed.** `proposal_id` is a nonce
  plus a hash of the lines and the quantities they were computed from. If the
  pantry changes between preview and confirm, the confirm is refused with a new
  preview. user-management-worker also guards each row against the quantity
  observed at preview time.
- **Confirms are idempotent.** The proposal becomes the ledger session id
  (`mcp-<proposal_id>`), so a retried confirm is reported as already applied.
  Each preview gets a fresh nonce, so cooking the same dish twice records two
  events.
- **Attribution.** Grocery and plan edits are marked `source: 'agent'`.

## Development

```bash
npm install
npm test                 # unit tests: tools against fake service bindings
npm run test:coverage    # thresholds come from .github/coverage-thresholds.json
npm run test:contract    # tools against the real user-management-worker on SQLite
                         # (run `npm ci` in ../user-management-worker first)
npm run typecheck
npm run build            # wrangler dry-run bundle (needs Node 22.12+)
```

To run it locally, put `JWT_SECRET=...` in `.dev.vars` (gitignored) and run
`npm run dev`. Service bindings only resolve if the other workers are also
running under `wrangler dev`; otherwise backend calls fail with a clear tool
error. [MCP Inspector](https://github.com/modelcontextprotocol/inspector) can
connect to `http://localhost:8787/mcp` with a bearer token.

## Deploying

**Deploy auth-worker before this worker** whenever `MCP_SCOPES` gains a scope
(e.g. `profile:read`). auth-worker silently drops scopes it doesn't know, so a
grant that includes the new scope gets a token without it. Generation tools
would then refuse, because they can't read the saved allergies.

Live `AUTH_WORKER` must bind `auth-worker-production` (the script behind
`auth.seasonedapp.com`), because that is where `MCP_INTERNAL_TOKEN` is set. It
and the top-level `auth-worker` are different Cloudflare scripts; Workers Builds
deploys both on every push to `main`.

Each environment pairs with the user-management-worker of the same
environment (see `wrangler.toml`). The deployed app talks to the **top-level**
`user-management-worker`, so `deploy:live` is the MCP server for real users.
`--env production` pairs with `user-management-worker-production`, which the
app does not call.

`RECIPE_VIEW_BASE_URL` (a wrangler var, not a secret) is the public recipe-view
host used by `recipe_share_link` / `share_url`. Production is
`https://recipe.seasonedapp.com` (same as `recipe-app`'s `VITE_RECIPE_VIEW_URL`).
Preview and staging point at their own `*-recipe-view-worker` hosts so they do
not hand out production links by accident. Anyone who has a recipe share URL can
open that catalog recipe; personal notes, pantry, and identity are not on the
page.

1. **Bring the backend's database up to date first**:
   `npm run migrate:live` in `user-management-worker` (see its README). The
   PATCH routes and `revision` column that these tools need come from
   migration 008.
2. Set the secret. It must be the same `JWT_SECRET` that auth-worker signs with:
   ```bash
   wrangler secret put JWT_SECRET            # live; add --env <name> for the others
   ```
3. `npm run deploy:live` (or `deploy:<preview|staging|production>`).
