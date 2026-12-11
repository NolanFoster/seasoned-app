# seasoned-mcp-worker

An [MCP](https://modelcontextprotocol.io) server that lets agents such as Claude
read and manage one Seasoned user's pantry, meal plan, grocery list and recipe
notes, and search the shared recipe catalog. The design and the reasoning behind
it are in [`docs/AGENT_MCP.md`](../docs/AGENT_MCP.md).

It is a thin, stateless layer. It holds no data: every tool call becomes requests
to the existing workers over service bindings.

```
agent ──Streamable HTTP──▶ seasoned-mcp-worker ──AUTH_WORKER─▶ auth-worker-production  (OTP login + 5-min scoped JWT)
                                               ──USER_MGMT──▶ user-management-worker   (pantry, ledger, plan, grocery, notes)
                                               ──RECIPE_SAVE─▶ recipe-save-worker      (recipe details)
                                               ──SEARCH_DB───▶ recipe-search-db        (catalog search)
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

**OAuth 2.1 (recommended):** Clients discover the authorization server automatically from the `401 WWW-Authenticate` challenge on `/mcp`, send the user to `/authorize` to verify via Seasoned email OTP and choose scopes (`pantry:read|write`, `plan:read|write`, `grocery:read|write`, `recipes:read|write`), and receive an OAuth token. On each tool call, `seasoned-mcp-worker` exchanges the grant for a short-lived (5-minute) downstream JWT via `AUTH_WORKER /internal/agent-token` carrying `scope` and `act: { sub: "mcp:<client_id>" }`, which `user-management-worker` enforces on every route.

**Legacy Bearer fallback:** Existing Seasoned session JWTs from `auth-worker` remain accepted via `resolveExternalToken` for clients that don't support OAuth 2.1 yet.

The user's downstream token is sent only to `user-management-worker`. Recipe and search calls go out without it.

## Tools

| Area | Tool | Notes |
|---|---|---|
| Pantry | `pantry_list` | Filter by location, name, or expiring within N days |
| | `pantry_add_items` | Merges into a matching item (same name, unit, location) unless `merge: false` |
| | `pantry_update_item` | Edit fields or clear nullable fields with `clear_fields` |
| | `pantry_delete_item` | Remove an item added by mistake without writing a ledger event |
| | `pantry_plan_for_recipe` | Match recipe ingredients to pantry (with unit conversion & scaling) into ready-to-confirm usage lines |
| | `pantry_record_usage` | Cooked or wasted. **Two-step:** preview, then confirm with `proposal_id` |
| | `pantry_history` | Ledger events, newest first (normalized `snake_case`) |
| Grocery | `grocery_list_get` | Includes `revision` and live `pantry_status` (`buy` / `owned` / `optional_staple`) |
| | `grocery_add_items` | Merges duplicates into unchecked items by default |
| | `grocery_build_from_plan` | Extract ingredients from planned meals into the grocery list (`confirm: false` previews) |
| | `grocery_update_item`, `grocery_set_checked`, `grocery_remove_items` | |
| | `grocery_mark_purchased` | Checks items off, parses `"<qty> <unit>"` strings, and restocks the pantry |
| Meal plan | `meal_plan_get` | Default: next 7 days, at most 31 days (`include_empty_days` optional) |
| | `meal_plan_add` | Snapshots recipe ingredients on the plan; call `grocery_build_from_plan` to add them to the grocery list |
| | `meal_plan_move`, `meal_plan_remove` | |
| Recipes | `recipes_search`, `recipes_cookable`, `recipe_get` | Search/browse catalog, rank cookable recipes against pantry/expiring items, read full recipes |
| | `recipe_generate`, `recipe_save` | Generate custom recipes (10/hr per-user rate limit, verbatim safety summaries) and save idempotently (`overwrite: false`) |
| | `recipe_notes_list`, `recipe_note_add`, `recipe_note_update`, `recipe_note_delete` | The user's private notes |

Each result returns a concise one-line summary in `content[0].text` and the
structured JSON payload once in `structuredContent` (no duplicated JSON). Tools
carry `readOnlyHint` / `destructiveHint` / `idempotentHint` annotations.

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

Each environment pairs with the user-management-worker of the same
environment (see `wrangler.toml`). The deployed app talks to the **top-level**
`user-management-worker`, so `deploy:live` is the MCP server for real users.
`--env production` pairs with `user-management-worker-production`, which the
app does not call.

1. **Bring the backend's database up to date first**:
   `npm run migrate:live` in `user-management-worker` (see its README). The
   PATCH routes and `revision` column that these tools need come from
   migration 008.
2. Set the secret. It must be the same `JWT_SECRET` that auth-worker signs with:
   ```bash
   wrangler secret put JWT_SECRET            # live; add --env <name> for the others
   ```
3. `npm run deploy:live` (or `deploy:<preview|staging|production>`).
