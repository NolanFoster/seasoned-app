# Seasoned MCP: agent access to pantry, recipes, meal plan and grocery list

Status: Phases 0–1 and the v1 tool server are implemented; see
[Implementation status](#implementation-status). Written 2026-12-09.

This document has two parts:

1. **Audit:** what the app can do today for pantry, recipes and the grocery
   list, checked against the code and tests, including the gaps that matter
   once an agent rather than a person drives these APIs.
2. **Design:** an MCP server (`seasoned-mcp-worker`) that lets agents such as
   Claude read and change a signed-in user's kitchen state safely, plus the
   backend changes it depends on.

## Implementation status

**Done**

- **Phase 0 (user-management-worker):**
  - P1: ledger confirm is one guarded batch. Each row update requires the
    quantity observed at preview, and a mismatch is a 409 that writes nothing.
  - G2: stale-write check is atomic (`ON CONFLICT ... WHERE`).
  - P2: malformed JSON returns 400 `invalid_json`.
  - P3: an empty pantry PATCH returns 400.
- **Phase 1:**
  - Migration 008 adds `revision` to the meal plan and grocery list.
  - `PATCH /me/grocery-list` and `PATCH /me/meal-plan` apply ops on the server,
    with an optional `expectedRevision` (compare-and-swap, retried on races).
  - App focus-pull & revision conflict handling (Phase 1 #8): `recipe-app`
    sends `expectedRevision` on meal plan and grocery PUTs, pulls server state
    on `visibilitychange`/focus and every 60 s while visible, and refreshes
    pantry on focus.
  - Tests run against real SQLite (sql.js) with the real migrations.
- **Auth & scopes (§3):**
  - `seasoned-mcp-worker` acts as an OAuth 2.1 authorization server (PKCE, DCR,
    RFC 9728 / RFC 8414 metadata) backed by `OAUTH_KV` with a Seasoned email OTP
    + scope consent UI at `/authorize`.
  - On each OAuth tool call, `seasoned-mcp-worker` mints a short-lived (≤5 min)
    scoped downstream JWT via `AUTH_WORKER /internal/agent-token` carrying
    `scope` and `act: { sub: "mcp:<client_id>" }`.
  - `user-management-worker` enforces `scope` per route whenever `act` is
    present, while leaving app tokens unchanged. Legacy Seasoned session JWTs
    remain supported on `/mcp` via `resolveExternalToken`.
- **Recipe write security (R1/R3):**
  - `recipe-save-worker` enforces valid Seasoned JWTs (with `recipes:write`
    scope check when `act` is present) or `X-Internal-Auth` (`INTERNAL_API_TOKEN`)
    on `POST /recipe/save`, `PUT /recipe/update`, `DELETE /recipe/delete`, and
    `POST /batch`, while keeping recipe reads public.
  - `recipe-search-db` enforces `X-Internal-Auth` (`SEARCH_DB_INTERNAL_TOKEN`)
    on all write and admin/debug routes (`/api/nodes` writes, `/api/edges`
    writes, `/api/migrate-kv`, `/api/cleanup`, `/api/debug*`).
  - `recipe-app` and `clipper` forward auth headers on save/update/clip writes.
- **`seasoned-mcp-worker`:** 31 tools (pantry, grocery, meal plan, recipes —
  including `recipes_cookable`, `pantry_plan_for_recipe`, `recipe_save`,
  `recipe_share_link`), stateless Streamable HTTP, scope-filtered tool
  discovery, and two-step pantry debits with idempotent confirms.
- **Recipe AI tools:** `recipe_generate`, `recipe_adapt`, `recipe_pairings` and
  `meal_plan_generate` (two-step preview/apply via a KV-stored proposal) over
  recipe-generation-worker. They share a 30-recipe hourly budget, always
  apply the user's saved allergies through the new `profile:read` scope (also
  added to auth-worker's agent scopes, so deploy auth-worker first), refuse to
  generate when those can't be read unless the agent passes allergens the user
  confirmed, accept only allergens the safety gate verifies, and report safety
  blocks as `safety_blocked`. Elevating a recipe is `recipe_adapt` with
  `elevate: true` rather than a separate tool, to keep the catalog small.
  `recipe_generate` only uses the pantry by default when no dish or
  ingredients are named. `recipe_generate` now sends the
  time limit as `maxCookTime`; it used to send `maxTimeMinutes`, which the worker
  ignored.
  - Unit tests run against fake bindings.
  - Contract tests run against the real user-management-worker (including
    end-to-end scope enforcement).
  - Live at `https://mcp.seasonedapp.com/mcp`.
  - See [`seasoned-mcp-worker/README.md`](../seasoned-mcp-worker/README.md).

**Deviations from the design below**

- **Proposals (§7) are a nonce plus a content hash, not an HMAC with expiry.**
  - Applying something other than what was previewed is still impossible: the
    hash covers the lines and the quantities they were computed from, and the
    backend rechecks each quantity.
  - A preview does not expire, but it is refused once the pantry has moved.
- **Attribution:**
  - Grocery and plan ops record `source: 'agent'`.
  - Ledger events are marked by their `mcp-` session id.
  - There is no `actor` column yet (Phase 2 #9).
- `grocery_mark_purchased` runs in the MCP layer as two steps (check off, then
  restock), not as the atomic backend route of Phase 2 #11. If the restock
  fails partway, the items stay checked off and the tool names the items that
  were not restocked, telling the agent to add only those rather than repeat
  the call.
- **Not built:** resources and prompts (§5); the per-call audit log line (§7);
  a shared zod schema in `shared/` (Phase 1 #7).

**Still open, in priority order**

1. **MCP resources, prompts, and audit log line (§5, §7).**
2. **Phase 2:** batch pantry adds with an actor column, server-side grocery
   build, and an atomic purchase route.
3. **Per-user recipe library (R2).**

---

## Part 1: Audit

### How the pieces fit today

| Domain | Owner | Storage | Auth |
|---|---|---|---|
| Pantry items (CRUD) | `user-management-worker` `/me/pantry-items` | D1 `pantry_items`, one row per item | JWT (auth-worker, HS256) |
| Pantry outflow ledger (cook/waste) | `user-management-worker` `/me/pantry-ledger/*` | D1 `pantry_ledger_events`, append-only | JWT |
| Pantry photo scan | `user-management-worker` `/me/pantry-scan` | none (Workers AI, ephemeral) | JWT |
| Meal plan + Up Next | `user-management-worker` `/me/meal-plan` | D1 `meal_plans`, one JSON document per user | JWT |
| Grocery list (storage) | `user-management-worker` `/me/grocery-list` | D1 `grocery_lists`, one JSON document per user | JWT |
| Grocery list (generation) | `recipe-generation-worker` `POST /grocery-list` | stateless (LLM + deterministic pantry gap-fill) | **none** |
| Recipes (save/get/update/delete) | `recipe-save-worker` `/recipe/*`, `/api/recipes/:id` | KV via one **global** Durable Object | **none** |
| Recipe search | `recipe-search-db` `/api/search` | D1 graph | **none** |
| Private recipe notes | `user-management-worker` `/me/recipe-notes` | D1 `recipe_notes` | JWT |

### Verification performed

- `user-management-worker`: `vitest run` passes (10 files, 108 tests).
- `recipe-generation-worker`: `grocery-list-handler.test.js` passes (24 tests).
- `shared`: `pantry-planning`, `pantry-ledger`, `grocery-reconciliation` tests pass (16 tests).
- I wrote a temporary probe test that called the real Hono routes with a signed
  JWT and a fake D1. It confirmed findings P2, P3, G1 and G2 below, and was then
  deleted.

### What works well

- **Per-user isolation on `/me/*`.** Every query binds the verified JWT `sub`,
  and the feature flags return 404 when a feature is turned off.
- **Pantry validation** is strict and consistent: bounded name, unit and tags,
  a location enum, real-calendar `YYYY-MM-DD` dates, non-negative quantity.
- **Ledger design** is sound: propose/confirm, append-only events,
  `cookSessionId` idempotency (`UNIQUE(user_id, cook_session_id)`), and the
  event insert plus snapshot updates are applied together in one D1 `batch`.
- **Grocery generation** never lets the LLM decide inventory state. Pantry
  classification (`buy` / `owned` / `optional_staple`) is the deterministic
  `classifyGroceryItems` pass in `shared/pantry-planning.js`, and ungrounded LLM
  items are filtered out.
- **Meal plan and grocery sync** reject stale writes (409 with the current
  document), so a reconnecting offline tab with an older timestamp cannot roll
  back newer data.

### Findings

Severity is judged for agent use: an agent calls more often, retries more
readily, and works alongside an open browser tab.

#### Recipes

| # | Severity | Finding | Where |
|---|---|---|---|
| R1 | **Critical** | `recipe-save-worker` has no authentication. Anyone can `PUT /recipe/update` or `DELETE /recipe/delete` any recipe by id. All recipes live in one global Durable Object (`idFromName('global-recipe-saver')`), so an edit changes the recipe for every user. The frontend sends no `Authorization` header. | `recipe-save-worker/src/index.js:239-247, 1596, 1612`; `recipe-app/src/App.jsx:1033, 1100` |
| R2 | High | There is no per-user recipe library. "Saved" means "present in the global catalog", so the app cannot answer "my recipes". Collections are client-side only (`shared/recipe-collections.js`). | `recipe-save-worker`, `CollectionsModal.jsx` |
| R3 | High | `recipe-search-db` exposes `PUT`/`DELETE /api/nodes/:id`, `/api/cleanup` and `/api/migrate-kv` with no auth. | `recipe-search-db/src/index.js:25-76` |
| R4 | Low | Field naming is inconsistent (`title`/`name`, `prepTime`/`prep_time`, `servings`/`recipe_yield`), and `App.jsx` normalizes it by hand. | `recipe-app/src/App.jsx` |

#### Pantry

| # | Severity | Finding | Where |
|---|---|---|---|
| P1 | High | **Lost update in ledger confirm.** Lines carry an *absolute* `remainingQuantity`, `expectedQuantity` is optional, and the `UPDATE` has no `AND quantity = ?` guard. The ownership and quantity checks run as separate reads before the batch. Two cooks that both start from 2 L milk and each use 1 L both write `remaining = 1`, so one debit is lost. | `pantry-ledger.ts:277-325` |
| P2 | Medium | **Malformed JSON returns 500, not 400**, on every `/me/*` write route. `c.req.json()` throws inside the `try` and lands in the generic 500 handler. In `/propose-debits` and `/confirm-debits` it sits outside the `try` entirely. Agents treat 5xx as retryable. | `index.ts:328-480, 601-650` |
| P3 | Low | `PATCH /me/pantry-items/:id` with `{}` returns 404 "not found or no fields", which reads as a missing item. | `index.ts:346-366` |
| P4 | Medium | No duplicate handling: adding "milk" twice creates two rows. There is no bulk create, so a photo scan or grocery restock is N requests. | `pantry.ts:createItem` |
| P5 | Medium | Only outflow goes through the ledger. Inflow (restock) and manual `PATCH` edits change the snapshot without a ledger event, so history cannot be rebuilt. The `adjust` event type is defined but no route uses it. | `pantry-ledger.ts:13`, migration 007 |
| P6 | Low | Concurrent confirms that share a `cookSessionId` both pass `findEvent`. The second batch then fails on the UNIQUE constraint and returns 500 instead of `alreadyApplied`. | `pantry-ledger.ts:confirm` |
| P7 | Low | `/propose` and `/propose-debits` (and the two confirm routes) are duplicates. | `index.ts:396-460` |

#### Meal plan and grocery list

| # | Severity | Finding | Where |
|---|---|---|---|
| G1 | **High** | **Whole-document last-writer-wins.** Every edit replaces the whole JSON document, and the conflict check compares client clocks. A write without `clientUpdatedAt` is stamped `Date.now()` on the server and always wins. The app pulls server state only at sign-in or on manual retry, not on focus or an interval. So an agent's edit is silently overwritten by the next local change in any tab that was already open. | `meal-plan.ts:174, 188, 252-300`; `MealPlanContext.jsx:~440` |
| G2 | Medium | The stale-write check is read-then-upsert, not atomic: two concurrent writers can both pass. Equal timestamps are accepted. | `meal-plan.ts:255, 288` |
| G3 | Medium | Grocery and meal-slot items are unvalidated `object`s. Any shape is stored, including fields the UI later reads, such as `inventoryStatus` and `pantryItemIds`. | `meal-plan.ts:validateGroceryListInput` |
| G4 | **High** | **Regenerating the list discards user work.** `handleGenerate` → `setGroceryList(normalizeApiResponse(...))` replaces the list, dropping custom (`isCustom`) items and checked-off state. | `MealPlannerDrawer.jsx:324`, `MealPlanContext.jsx:943` |
| G5 | Medium | **No purchase → pantry loop.** Checking items off, then "Clear checked items", deletes them without restocking the pantry. `ArrivalReconciliationModal.jsx` and `shared/grocery-reconciliation.js` exist but are imported nowhere in the app. | `MealPlanContext.jsx:1010`, `ArrivalReconciliationModal.jsx` |
| G6 | Medium | Generation is a client-side workflow: flatten plan ingredients → call `recipe-generation-worker` (unauthenticated, LLM cost) → client stores the result. There is no server endpoint for "build my list from my plan", and no rate limit on the LLM call. | `MealPlannerDrawer.jsx:280-330` |
| G7 | Low | Meal-slot entries embed a full recipe copy (`{...recipe, id: randomUUID()}`), so the slot `id` is not the recipe id, and edits to the recipe do not reach the plan. | `MealPlanContext.jsx:661-680` |

### Bottom line

Pantry CRUD and the ledger are solid for one person in one tab. The grocery list
and meal plan work as sync documents for one person, but are not safe to share
with a second writer, and an agent is a second writer. Recipe writes are not safe
to expose to anyone until they are authenticated. The MCP below is designed
around these limits, and Part 2 §6 lists the backend changes to make first.

---

## Part 2: MCP design

### 1. Goals and non-goals

**Goals**
- An agent acting for one signed-in user can answer "what's in my pantry", "what
  can I cook", "plan dinners this week", "make my grocery list", "I bought
  these", and "I cooked X".
- Every write is attributable (ledger `source`/`actor`), idempotent on retry,
  and cannot silently clobber an edit the user made in the app.
- Destructive or broad writes are previewable: propose first, then confirm.

**Non-goals (v1)**
- Editing or deleting shared catalog recipes (blocked by R1/R2).
- Pantry photo upload through MCP (binary upload is awkward over MCP; revisit later).
- Cross-user or household sharing (`shared/multi-home.js` is a later layer).

### 2. Architecture

```
MCP client (Claude, etc.)
   │  Streamable HTTP  /mcp   (OAuth 2.1 bearer)
   ▼
seasoned-mcp-worker  (Cloudflare Worker, new)
   ├─ OAuth provider (@cloudflare/workers-oauth-provider) ──► auth-worker (login UI: OTP / passkey)
   ├─ tool layer (zod schemas → typed clients)
   └─ service bindings (no public hop, no CORS)
        ├─ USER_MGMT   → user-management-worker   (/me/* with a downstream JWT)
        ├─ RECIPE_GEN  → recipe-generation-worker (/grocery-list, /generate)
        ├─ RECIPE_SAVE → recipe-save-worker       (/api/recipes/:id, /recipe/save)
        └─ SEARCH_DB   → recipe-search-db         (/api/search)
```

- **Transport:** Streamable HTTP, stateless (no Durable Object session needed;
  all state lives in the backend). Built with `@modelcontextprotocol/sdk`
  `McpServer` + `WebStandardStreamableHTTPServerTransport`, or Cloudflare's
  `createMcpHandler`.
- **Business logic stays in the existing workers.** The MCP worker is a thin
  adapter. Domain helpers it needs, such as name matching, depletion planning
  and arrival reconciliation, come from `shared/` (`pantry-planning.js`,
  `grocery-reconciliation.js`), which is already pure JS.
- **Service bindings** replace public URLs, so the unauthenticated workers (R1,
  R3, G6) can later be locked to bindings-only without breaking the MCP.

### 3. Authentication and authorization

1. The MCP worker is an OAuth 2.1 authorization server, per the MCP auth spec
   (PKCE, dynamic client registration). `/authorize` redirects to the existing
   auth-worker login, so there is no new credential store.
2. On consent, the user picks scopes and confirms their time zone (filled in from
   the browser). The grant stores `{ userId, scopes, clientName, timeZone }`; the
   time zone decides which calendar day tools treat as "today", so default date
   ranges line up with the web planner. Grants without one use UTC.
3. For each tool call, the MCP worker gets a **short-lived (≤5 min) downstream JWT**
   from auth-worker over a service binding (`POST /internal/agent-token`). The
   JWT carries `iss/aud` as today, `sub = userId`, `scope`, and
   `act: { sub: "mcp:<client_id>" }`. Only auth-worker holds `JWT_SECRET`.
4. `user-management-worker` keeps working unchanged for app tokens. For tokens
   with an `act` claim it also enforces `scope` per route, and records `act.sub`
   as the ledger/audit actor.

| Scope | Grants |
|---|---|
| `pantry:read` | list pantry, ledger history |
| `pantry:write` | add/update/remove items, record cook/waste/restock |
| `plan:read` / `plan:write` | meal plan and Up Next |
| `grocery:read` / `grocery:write` | grocery list |
| `recipes:read` | search, get, private notes |
| `recipes:write` | save new recipes, add private notes (no catalog edits in v1) |

### 4. Tools

Conventions:
- Names are `domain_verb`. Inputs are snake_case and validated with zod at the
  MCP layer before any backend call. Outputs are JSON with stable ids, plus a
  short human summary in `content[0].text`.
- Each tool sets the MCP annotations `readOnlyHint`, `destructiveHint` and
  `idempotentHint`.
- Every write takes an optional `idempotency_key` (the MCP derives one if it is
  absent). Repeating a key within 24 h returns the first result.
- Every write returns the post-write `revision` of what it touched, and accepts
  `expected_revision`, so an agent can do safe read-modify-write.
- Errors are typed: `invalid_input` (400), `not_found`, `conflict` (with the
  current state), `forbidden_scope`, `unavailable` (retryable). P2 must be fixed
  so a bad payload is never reported as retryable.

#### Pantry

| Tool | Hints | Input | Backed by |
|---|---|---|---|
| `pantry_list` | read-only | `location?` (`fridge\|freezer\|pantry\|other`), `query?`, `expiring_within_days?`, `include_expired?=true` | `GET /me/pantry-items` + `getExpiringPantryItems` |
| `pantry_add_items` | write, idempotent | `items[1..50]: {name, quantity?, unit?, location?, expires_on?, tags?}`, `merge: "auto"\|"never"="auto"` | new `POST /me/pantry-items/batch` (P4). With `auto`, an item matching an existing row by `pantryNamesMatch` + normalized unit + location adds to its quantity instead of creating a duplicate. Records an `adjust` ledger event (P5). |
| `pantry_update_item` | write | `id`, `expected_revision?`, `{name?, quantity?, unit?, location?, expires_on?, tags?}` (at least one field) | `PATCH /me/pantry-items/:id` (+ revision guard) |
| `pantry_remove_items` | **destructive** | `ids[1..50]`, `reason: "used_up"\|"discarded"\|"mistake"` | ledger `debit_waste` / `adjust` with `action: remove` (not raw DELETE, so history is kept) |
| `pantry_record_usage` | write, two-phase | `kind: "cooked"\|"wasted"`, `recipe_id?`, `lines[]: {pantry_item_id, used_quantity? \| remaining_quantity? \| remove?, unit?}`, `confirm: false\|true`, `proposal_token?` | `confirm:false` → `/me/pantry-ledger/propose`; returns a preview and a `proposal_token` binding each line to the `expectedQuantity` it saw. `confirm:true` requires the token → `/confirm` with `expectedQuantity` always set (fixes P1 for agent writes). `used_quantity` is converted to `remainingQuantity` from the snapshot. |
| `pantry_plan_for_recipe` | read-only | `recipe_id`, `servings?` | `buildPantryDepletionPlan` (shared) → lines ready for `pantry_record_usage` |
| `pantry_history` | read-only | `limit?=50`, `recipe_id?` | `GET /me/pantry-ledger` |

#### Recipes

| Tool | Hints | Input | Backed by |
|---|---|---|---|
| `recipes_search` | read-only | `query`, `limit?=10`, `max_total_minutes?` | `recipe-search-db /api/search` |
| `recipe_get` | read-only | `id` | `/api/recipes/:id`, normalized to one schema (R4). Includes `share_url` when the recipe is not archived and `RECIPE_VIEW_BASE_URL` is set. |
| `recipe_share_link` | read-only | `id` | Builds `${RECIPE_VIEW_BASE_URL}/recipe/:id` for the existing recipe-view page. Human-in-the-loop: agent gives the link to the user; the user reviews and shares. Refuses unknown/archived recipes. Not for meal plans or grocery lists. |
| `recipes_cookable` | read-only | `query?`, `max_missing?=2`, `prefer_expiring?=true` | search + `classifyGroceryItems` against the pantry; ranks by missing-ingredient count, boosts recipes that use expiring items |
| `recipe_save` | write, idempotent | normalized recipe; `source_url?` | `POST /recipe/save` with `overwrite:false` only. Returns `share_url` for the view page; the stored `url` may remain a seasoned.app/mcp/... id key. **Gated behind R1.** Until per-user libraries exist (R2) this only adds to the catalog. |
| `recipe_notes_list` / `recipe_note_add` | read / write | `recipe_id`, `body` | `/me/recipe-notes`: the per-user way for an agent to "edit" a recipe |
| `recipe_generate` (optional) | write (LLM cost) | `prompt`, `constraints?` | `recipe-generation-worker /generate`, rate-limited per user |

`recipe_update` and `recipe_delete` are **deliberately not exposed**: with a
global catalog they would change every user's recipe (R1/R2).

#### Meal plan

| Tool | Hints | Input | Backed by |
|---|---|---|---|
| `meal_plan_get` | read-only | `from`, `to` (≤ 31 days) | `GET /me/meal-plan`, sliced |
| `meal_plan_add` | write | `entries[1..28]: {date, meal_type, recipe_id, servings?}`, `expected_revision?` | new patch op (see §6, G1). Entries store `recipe_id` + display snapshot (G7). |
| `meal_plan_remove` | destructive | `entry_ids[]` | patch op |
| `meal_plan_move` | write | `entry_id`, `to_date`, `to_meal_type` | patch op |

#### Grocery list

| Tool | Hints | Input | Backed by |
|---|---|---|---|
| `grocery_list_get` | read-only | `include_completed?=true`, `status?` (`buy\|owned\|optional_staple`) | `GET /me/grocery-list` |
| `grocery_add_items` | write, idempotent | `items[1..100]: {name, quantity?, unit?, category?, notes?}` | patch op. Items matching an unchecked item by `normalizeIngredientName` merge into it. Stored with `source:"agent"`, `isCustom:true`. |
| `grocery_update_item` | write | `id`, `{name?, quantity?, unit?, category?, notes?}` | patch op |
| `grocery_set_checked` | write, idempotent | `ids[]`, `checked: bool` | patch op |
| `grocery_remove_items` | destructive | `ids[]` or `completed_only: true` | patch op |
| `grocery_build_from_plan` | write (LLM cost), two-phase | `from`, `to`, `use_pantry?=true`, `mode: "merge"\|"replace"="merge"`, `confirm` | Server-side flatten of plan ingredients → `/grocery-list` with pantry. `merge` keeps custom and checked items and adds new lines (fixes G4 for agents). `confirm:false` returns the diff. |
| `grocery_mark_purchased` | write, two-phase | `items[]: {id, quantity?, unit?, location?, expires_on?}`, `restock_pantry?=true`, `confirm` | Checks items off and, through `reconcileGroceryArrival` + `pantry_add_items(merge:auto)`, restocks the pantry in one call (fixes G5 for agents). |

### 5. Resources and prompts

**Resources** (read-only, subscribable once revisions exist):
- `seasoned://pantry`: current snapshot
- `seasoned://pantry/expiring`: items expiring in 7 days
- `seasoned://grocery-list`
- `seasoned://meal-plan/{YYYY-Www}`
- `seasoned://recipes/{id}`

**Prompts** (user-invoked templates):
- `plan_my_week`: read pantry + expiring items + profile → `recipes_cookable` →
  propose `meal_plan_add` → `grocery_build_from_plan(confirm:false)` → ask user.
- `use_it_up`: recipes that use expiring items first.
- `i_went_shopping`: walk the unchecked list → `grocery_mark_purchased`.
- `i_cooked`: `pantry_plan_for_recipe` → `pantry_record_usage(confirm:false)` → confirm.

### 6. Required backend changes (do these before enabling writes)

Ordered by what unblocks the MCP. Phase 0 is also worth doing for the app alone.

**Phase 0: safety fixes**
1. **R1/R3:** require auth on `recipe-save-worker` writes and on
   `recipe-search-db` mutating and admin routes (JWT, or service-binding-only).
   Send the JWT from `App.jsx` save/update.
2. **P1:** in ledger confirm, always require `expectedQuantity` and add
   `AND (quantity IS ? OR abs(quantity - ?) < 1e-4)` to the `UPDATE`. Check
   `changes` and turn a mismatch into 409.
3. **P2:** parse the body inside a helper that returns 400 `invalid_json`; route
   all `/me/*` writes through it. Drop the duplicate `*-debits` routes (P7) or
   alias them.
4. **G2:** make the stale-write check atomic:
   `ON CONFLICT DO UPDATE ... WHERE excluded.client_updated_at > meal_plans.client_updated_at`.
   Treat zero changed rows as stale.

**Phase 1: agent-grade sync for plan and grocery (G1, G3)**
5. Add a server-assigned integer `revision` to `meal_plans` and `grocery_lists`
   (migration 008). `GET` returns it, and a `PUT` with `If-Match: <revision>`
   is rejected with 409 on mismatch. Keep the timestamp path for existing clients.
6. Add `PATCH /me/grocery-list` and `PATCH /me/meal-plan` taking a list of ops
   (`add`, `update`, `remove`, `set_checked`, `move`) applied on the server
   against the current document. Agents never send the whole document, so they
   cannot clobber fields they did not touch.
7. Define and validate a `GroceryItem` and `MealEntry` schema (zod in
   `shared/`) used by both the app and the worker.
8. **App:** pull on `visibilitychange`/focus and every 60 s while visible, and
   use `revision` for conflict detection. Without this, any long-open tab still
   overwrites agent edits on its next local change.

**Phase 2: missing capabilities**
9. `POST /me/pantry-items/batch` with `merge` (P4). Record inflow and manual
   edits as `adjust` ledger events with an `actor` column (P5).
10. Server-side `POST /me/grocery-list/build` (flatten plan → generation worker
    via binding → merge). The app and the MCP share it (G4, G6).
11. `POST /me/grocery-list/purchase` wrapping `reconcileGroceryArrival` + pantry
    restock. Wire `ArrivalReconciliationModal` into the app (G5).
12. Per-user rate limits on LLM-backed routes.
13. (Later) per-user recipe library table `user_recipes(user_id, recipe_id, saved_at, overrides JSON)`
    to unlock `recipe_update` as a per-user override (R2).

### 7. Safety rules enforced by the MCP layer

- **Two-phase writes** for anything that removes stock, replaces a list, or
  touches more than 10 items. The `proposal_token` is an HMAC over
  `{userId, normalized payload, observed revisions/quantities, exp=10min}`, so a
  confirm cannot apply a different payload than the one previewed.
- **Bounded fan-out:** at most 50 pantry items, 100 grocery items, 28 plan
  entries and 31 days per call.
- **No inference of safety facts:** tools return allergen and food-safety
  fields from existing modules (`food-process-safety.js`, the allergen graph)
  verbatim. The MCP never asks the model to fill them in.
- **Attribution:** every ledger event and grocery/plan op records
  `actor = mcp:<client_id>`, so the user can see "added by Claude" in the app.
- **Audit log:** one structured log line per tool call (user id hash, tool,
  idempotency key, outcome). No item names in logs.

### 8. Testing plan

- Unit-test each tool's zod schema and its backend client (mocked bindings).
- Contract tests against `user-management-worker` via `app.fetch` with a signed
  agent JWT (the existing harness in `tests/unit/pantry-ledger.test.ts`):
  scope enforcement, `act` attribution, and 409 paths.
- Concurrency tests: two `pantry_record_usage` confirms on the same item
  (exactly one succeeds); an agent `grocery_add_items` racing an app `PUT`
  (neither edit lost once Phase 1 lands).
- End-to-end with MCP Inspector against `wrangler dev`, running the four
  prompts against a seeded user.

### 9. Open questions

1. Should agent-added grocery and plan entries show a visual "added by agent"
   marker in the app, or only appear in history?
2. Is `recipes:write` (adding to the global catalog) wanted at all before
   per-user libraries exist?
3. Household sharing: should MCP tokens be per user or per home
   (`multi-home.js`)?
4. Should the existing `/agent/turn` kitchen-workflow agent
   (`docs/KITCHEN_WORKFLOW_AGENT.md`) call these same tools, so there is one
   write path for both in-app and external agents?
