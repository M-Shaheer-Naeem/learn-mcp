Live URL: https://learn-mcp-step-07.lean-mcp-shaheer.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases — NOTES

Upgrades the Step 06 server to full multi-tenancy by design: a single `TenantContext` module (`src/tenant.ts`), a shared/enterprise tenant router (`src/db.ts`), per-company settings cached in Workers KV (`org:<orgId>:settings`), admin-only member management, [`TENANCY.md`](TENANCY.md), and the cross-tenant suite in `test/tenancy/isolation.test.ts`.

## Key additions

- **`src/tenant.ts`:** `TenantContext`, `TenantEnvelope`, `tenantKey(ctx, ...parts)`, and `tenantObjectName(ctx, scope, ...parts)`.
- **`db/migrations/0006_tenants_and_settings.sql`:** `tenants` registry + `company_settings` with forced RLS.
- **`scripts/migrate-all.mjs`:** Applies pending migrations across every configured tenant database (`NEON_URL`, plus `NEON_ENTERPRISE_URL` when set).
- **Tools:** `list_my_companies` (no `switch_company` tool — reconnect to switch), `get_company_settings`, `update_company_settings` (admin-only, clears KV cache), `invite_member` (admin-only), `remove_member` (admin-only), `list_orders`, and `get_order`.

## Test prompts for Claude and ChatGPT

1. *"List my companies and show my company settings."*
2. *"Update our company currency to USD, fiscal year start month to 1, and sales threshold to 75000."* *(succeeds as owner/admin, refused with 403 as member)*
3. *"Try to fetch order `ord_other_company_999`."* *(returns identical `"not found"` error)*
4. *"List my 3 most recent orders."*

## Reflection

- **What I learned:** How to resolve one `TenantContext` from a verified token once per request, route shared vs. dedicated databases behind one router, and scope KV keys, object names, and background envelopes to `org:<orgId>`.
- **What was hard and how I got past it:** Keeping the tenant router tier-agnostic while verifying both shared and enterprise paths without duplicating tool code; moving all DB selection into `resolveTenantDatabase()` and proving it with `test/tenancy/isolation.test.ts` solved it cleanly.
- **What I will learn next on my own:** How Better Auth's `@better-auth/sso` plugin maps an enterprise customer's OIDC identity provider directly to their organization and handles users who belong to multiple companies.
