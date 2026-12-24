# Tenancy Decision Record (`step-07-multi-tenancy`)

## Isolation model comparison

| Criterion | Shared schema + RLS *(Pool)* | Schema per tenant *(Bridge)* | Database / Neon project per tenant *(Silo)* |
| --- | --- | --- | --- |
| **Isolation strength** | Logical (Postgres RLS + composite `org_id` keys) | Logical (separate namespace, shared catalog) | Strongest (separate database & credentials) |
| **Cost (100s of small tenants)** | Lowest | Medium (catalog bloat) | Highest |
| **Migrations** | Run once per DB | Run N times (catalog grows) | Scripted across each DB (`db:migrate:all`) |
| **Noisy neighbours** | Shared CPU/IO; needs per-tenant limits | Shared CPU/IO | Isolated compute per tenant |
| **Backups & compliance** | Whole-DB restore; logical export per tenant | Schema-level restore | Per-tenant PITR & residency |

## Decision

1. **Shared schema with forced RLS (`tier: 'shared'`)** for small/standard distributors (`HYPERDRIVE`, query caching disabled).
2. **Dedicated Neon database (`tier: 'enterprise'`)** for large retailers requiring separate databases (`ENTERPRISE_HYPERDRIVE`), running the exact same migrations via `npm run db:migrate:all`.
3. **One tenant router (`forTenantRouted`):** Tools never branch on `tier`. The router selects the database binding and opens a transaction with `set_config('app.tenant_id', $1, true)`.

## Every data touchpoint

| Surface | How tenant isolation is enforced |
| --- | --- |
| **OAuth token & `/mcp`** | `orgId` and `userId` come only from verified JWT claims; `member` table is re-checked in D1 on **every** request (`403` immediately if removed). |
| **All tools** | No tool accepts `org_id`, `orgId`, `user_id`, or `userId`. |
| **Neon Postgres** | Forced RLS (`USING` + `WITH CHECK` on `current_setting('app.tenant_id', true)`) + `org_id` in every PK/FK. |
| **Workers KV (`SETTINGS_KV`)** | Every key uses `tenantKey(ctx, "settings")` → `org:<orgId>:settings`; invalidated only for that company on update. |
| **Durable Objects (Step 11+)** | Named via `tenantObjectName(ctx, scope, ...parts)`. |
| **Background work (Steps 12–15)** | Every message/run/task/event carries `TenantEnvelope` (`{ orgId, userId, requestId }`). |

## Known limitation: invitations without email sending

This server sends no email. `invite_member` records a pending row in D1 `invitation` scoped to `ctx.orgId`. An invitee should only be accepted when signed in with a verified email matching the invitation.

## Cross-tenant test results (`test/tenancy/isolation.test.ts`)

Verified inside the real Cloudflare Workers runtime (`npm test`):
- `tenantKey`, `tenantObjectName`, and `TenantEnvelope` unit tests pass.
- **No tool** exposes `org_id`, `orgId`, `user_id`, or `userId` in its `inputSchema`.
- Company A (`shared`) cannot read Company B's (`enterprise`) order by guessed ID (`get_order` returns identical `"not found"` error).
- `company_settings` KV cache keys (`org:org_a:settings` vs `org:org_b:settings`) never collide.
- Demoted/member role calling `update_company_settings`, `invite_member`, or `remove_member` receives `403 Forbidden`.
- Removed member's still-valid token receives `403` on the very next call.
- Tenant router sends `shared` tenants to `HYPERDRIVE` and `enterprise` tenants to `ENTERPRISE_HYPERDRIVE`.
