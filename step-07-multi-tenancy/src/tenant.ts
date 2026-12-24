export type CompanyRole = "owner" | "admin" | "member";
export type IsolationTier = "shared" | "enterprise";

/**
 * Resolved once per request from the verified OAuth token + live D1 membership check.
 * Passed into every tool, resource, and prompt handler — never read from tool input.
 */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: CompanyRole;
  tier: IsolationTier;
  requestId: string;
  email?: string;
}

/**
 * Carried on every queue message, Workflow param, MCP task, and event in later steps.
 * Handlers re-check the user's current membership and role in D1 before consequential writes.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function createTenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  };
}

/**
 * Build a tenant-scoped Workers KV key, e.g. `org:<orgId>:settings`.
 * Guarantees two companies can never collide in the same KV namespace.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId) throw new Error("tenantKey requires a non-empty orgId.");
  const cleaned = parts.map((p) => p.trim()).filter(Boolean);
  return [`org:${ctx.orgId}`, ...cleaned].join(":");
}

/**
 * Build a tenant- and user-scoped Durable Object name for Step 11+.
 * Uses verified IDs from TenantContext, never tool arguments.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
  ...parts: string[]
): string {
  if (!ctx.orgId) throw new Error("tenantObjectName requires a non-empty orgId.");
  const base =
    scope === "company"
      ? `org:${ctx.orgId}`
      : `org:${ctx.orgId}:user:${ctx.userId}`;
  const cleaned = parts.map((p) => p.trim()).filter(Boolean);
  return [base, ...cleaned].join(":");
}
