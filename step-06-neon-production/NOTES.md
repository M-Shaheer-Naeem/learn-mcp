Live URL: https://learn-mcp-step-06.lean-mcp-shaheer.workers.dev/mcp

# Step 06: Production Data Tools on Neon (Hyperdrive, Writes & RLS) — NOTES

Upgrades the Step 05 sales MCP server for production traffic: **Cloudflare Hyperdrive** connection pooling (query caching **off**), a least-privilege **`stockroom_app`** database role, **forced Row-Level Security (RLS)** on every business table, cursor-paginated `list_orders`, `get_sales_summary`, and transactional `create_order`.

## Why Hyperdrive query caching is turned OFF

Hyperdrive runs with `--caching-disabled`. A shared query cache that does not key on Postgres's transaction-local `app.tenant_id` setting could hand one company's cached rows to another company (book lesson 19.9). Pooling still makes every request fast and prevents connection exhaustion on Neon.

## Two database roles (least privilege)

- **Owner role (`NEON_URL`):** Used only by `scripts/migrate.mjs` and `scripts/seed-org.mjs` to create tables, policies, and demo seeds.
- **Connector role (`stockroom_app`, `NEON_APP_URL` / Hyperdrive):** `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, **`NOBYPASSRLS`**. Can `SELECT`/`INSERT`/`UPDATE`/`DELETE` only on business tables; cannot change schema, cannot `TRUNCATE`, and cannot read `staging.*`.

## RLS gaps closed (book lesson 19.10)

- `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 5 business tables (`customers`, `categories`, `products`, `orders`, `order_items`).
- `USING` **and** `WITH CHECK` policies against `NULLIF(current_setting('app.tenant_id', true), '')` → **fails closed** when unset.
- Single `forTenant(env, orgId, fn)` helper runs `BEGIN`, `set_config('app.tenant_id', $1, true)`, queries, and `COMMIT`/`ROLLBACK`.
- `TRUNCATE` revoked from `PUBLIC` and `stockroom_app`.
- Identical `"not found"` error messages whether a row is missing or belongs to another company.
- No rows printed to logs or errors.

## Data matrix & planted bugs caught (`test/rls-matrix.test.ts`)

1. **Query outside `forTenant`:** With `app.tenant_id` unset, returns **0 rows** (fails closed).
2. **Missing `WHERE` clause:** Inside `forTenant('org_a')`, RLS still hides `org_b` rows.
3. **Policy without `WITH CHECK`:** Cross-tenant `INSERT` throws a policy violation when `WITH CHECK` is active.

## Manual setup before deploy

1. Create a Neon branch named **`step-06`** from `step-05`, and run `npm.cmd run db:migrate` with `NEON_URL` pointing to `step-06`.
2. In Neon, set a password / login for `stockroom_app` (`ALTER ROLE stockroom_app WITH LOGIN PASSWORD '...';`) so Hyperdrive connects as the least-privilege role.
3. Create Hyperdrive with caching **disabled**:
   ```powershell
   npx.cmd wrangler hyperdrive create learn-mcp-step-06-hd --connection-string="postgresql://stockroom_app:...@.../neondb?sslmode=require" --caching-disabled
   ```
4. Create a dedicated D1 database for Step 06:
   ```powershell
   npx.cmd wrangler d1 create learn-mcp-step-06-auth
   npx.cmd wrangler d1 migrations apply learn-mcp-step-06-auth --remote
   ```
5. Put both IDs into `wrangler.jsonc`, set `BETTER_AUTH_SECRET` and `NEON_URL` via `wrangler secret put`, and deploy with `npm.cmd run deploy`.

## Prompts to test in Claude and ChatGPT

1. *"List our 2 most recent orders using Stockroom Sales, then fetch the next page using the cursor."*
2. *"Give me a sales summary grouped by product and by customer."*
3. *"Create a new pending order for customer `cust_01` with 2 units of `prod_rice`."*
4. *"List orders again to verify the new order appears with today's date and total `3900`."*
