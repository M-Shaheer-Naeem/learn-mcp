import { Client } from "pg";
import type { IsolationTier, TenantContext } from "./tenant";

export type SqlRow = Record<string, unknown>;

export interface DbTx {
  query(text: string, params?: unknown[]): Promise<SqlRow[]>;
}

export interface RoutedTarget {
  tier: IsolationTier;
  bindingName: "HYPERDRIVE" | "ENTERPRISE_HYPERDRIVE" | "NEON_APP_URL" | "NEON_URL";
  connectionString: string;
}

/**
 * Tenant router: selects the shared Hyperdrive config for shared-tier companies
 * or the dedicated enterprise Hyperdrive config for enterprise companies.
 * Tools never inspect the tier directly.
 */
export function resolveTenantDatabase(env: Env, ctx: Pick<TenantContext, "orgId" | "tier">): RoutedTarget {
  if (ctx.tier === "enterprise" && env.ENTERPRISE_HYPERDRIVE?.connectionString) {
    return {
      tier: "enterprise",
      bindingName: "ENTERPRISE_HYPERDRIVE",
      connectionString: env.ENTERPRISE_HYPERDRIVE.connectionString,
    };
  }
  if (env.HYPERDRIVE?.connectionString) {
    return {
      tier: ctx.tier,
      bindingName: "HYPERDRIVE",
      connectionString: env.HYPERDRIVE.connectionString,
    };
  }
  if (env.NEON_APP_URL) {
    return {
      tier: ctx.tier,
      bindingName: "NEON_APP_URL",
      connectionString: env.NEON_APP_URL,
    };
  }
  if (env.NEON_URL) {
    return {
      tier: ctx.tier,
      bindingName: "NEON_URL",
      connectionString: env.NEON_URL,
    };
  }
  throw new Error("No database connection configured.");
}

/**
 * Execute `fn` inside a single Postgres transaction on the tenant's routed database,
 * with `set_config('app.tenant_id', $1, true)` scoped strictly to this transaction.
 */
export async function forTenantRouted<T>(
  env: Env,
  ctx: Pick<TenantContext, "orgId" | "tier">,
  fn: (tx: DbTx) => Promise<T>,
): Promise<T> {
  if (!ctx.orgId) {
    throw new Error("forTenantRouted requires a non-empty verified orgId.");
  }

  const target = resolveTenantDatabase(env, ctx);
  const client = new Client({ connectionString: target.connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);

    const tx: DbTx = {
      async query(text: string, params: unknown[] = []): Promise<SqlRow[]> {
        const res = await client.query(text, params);
        return res.rows as SqlRow[];
      },
    };

    const result = await fn(tx);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Look up a company's isolation tier from the `tenants` table in the shared DB.
 * Defaults to 'shared' if not yet registered.
 */
export async function lookupTenantTier(env: Env, orgId: string): Promise<IsolationTier> {
  const conn = env.HYPERDRIVE?.connectionString ?? env.NEON_APP_URL ?? env.NEON_URL;
  if (!conn) return "shared";

  const client = new Client({ connectionString: conn });
  await client.connect();
  try {
    const res = await client.query(
      "SELECT tier FROM tenants WHERE org_id = $1 LIMIT 1",
      [orgId],
    );
    return res.rows[0]?.tier === "enterprise" ? "enterprise" : "shared";
  } catch {
    return "shared";
  } finally {
    await client.end().catch(() => {});
  }
}

export async function seedOrgFromDemo(env: Env, targetOrgId: string): Promise<void> {
  const ownerUrl = env.NEON_URL;
  if (!ownerUrl || !targetOrgId) return;

  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'shared', 'HYPERDRIVE')
       ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
       VALUES ($1, 'PKR', 7, 50000.00)
       ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO categories (org_id, category_id, name)
       SELECT $1, category_id, name FROM categories WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price)
       SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status FROM orders WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [targetOrgId],
    );
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK").catch(() => {});
  } finally {
    await client.end().catch(() => {});
  }
}
