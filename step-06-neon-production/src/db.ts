import { Client } from "pg";

export type SqlRow = Record<string, unknown>;

export interface DbTx {
  query(text: string, params?: unknown[]): Promise<SqlRow[]>;
}

export function resolveDbConnectionString(env: Env): string {
  const conn = env.HYPERDRIVE?.connectionString ?? env.NEON_APP_URL ?? env.NEON_URL;
  if (!conn) {
    throw new Error("No database connection configured (HYPERDRIVE, NEON_APP_URL, or NEON_URL).");
  }
  return conn;
}

/**
 * Execute `fn` inside a single Postgres transaction scoped strictly to `orgId`.
 *
 * Uses `set_config('app.tenant_id', $1, true)` (third argument `true` = LOCAL
 * to this transaction only), so a pooled Hyperdrive connection can never carry
 * one company's tenant ID into the next request (book lesson 19.9).
 */
export async function forTenant<T>(
  env: Env,
  orgId: string,
  fn: (tx: DbTx) => Promise<T>,
): Promise<T> {
  if (!orgId) {
    throw new Error("forTenant requires a non-empty verified orgId.");
  }

  const client = new Client({
    connectionString: resolveDbConnectionString(env),
  });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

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
      // Ignore rollback errors so the original error propagates cleanly.
    }
    throw err;
  } finally {
    await client.end().catch(() => {
      // Ignore close errors.
    });
  }
}

/**
 * Copy canonical org_demo sample data into a new company using owner credentials
 * (used once on sign-up or via scripts/seed-org.mjs).
 */
export async function seedOrgFromDemo(env: Env, targetOrgId: string): Promise<void> {
  const ownerUrl = env.NEON_URL;
  if (!ownerUrl || !targetOrgId) return;

  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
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
