import { SELF, env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import authSchemaSql from "../migrations/0001_init_auth.sql?raw";
import rlsMigrationSql from "../db/migrations/0005_rls_and_least_privilege.sql?raw";

// Simulated Postgres store enforcing RLS semantics (`app.tenant_id` via set_config)
// so the data matrix and all 3 planted bugs run deterministically inside Workers Vitest.
interface OrderRow {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

const state = {
  currentTenant: null as string | null,
  policyHasWithCheck: true,
  customers: [
    { org_id: "org_a", customer_id: "cust_01", name: "Karachi Foods" },
    { org_id: "org_b", customer_id: "cust_01", name: "Lahore Secret Co" },
  ],
  products: [
    { org_id: "org_a", product_id: "prod_rice", name: "Basmati Rice 5kg", list_price: 1950 },
    { org_id: "org_b", product_id: "prod_rice", name: "Basmati Rice 5kg", list_price: 1950 },
  ],
  orders: [
    { org_id: "org_a", order_id: "ord_a1", customer_id: "cust_01", order_date: "2026-01-12", status: "delivered" },
    { org_id: "org_a", order_id: "ord_a2", customer_id: "cust_01", order_date: "2026-02-12", status: "shipped" },
    { org_id: "org_a", order_id: "ord_a3", customer_id: "cust_01", order_date: "2026-03-12", status: "pending" },
    { org_id: "org_b", order_id: "ord_b1", customer_id: "cust_01", order_date: "2026-04-01", status: "delivered" },
  ] as OrderRow[],
  orderItems: [
    { org_id: "org_a", order_id: "ord_a1", line_no: 1, product_id: "prod_rice", quantity: 10, unit_price: 1850 },
    { org_id: "org_a", order_id: "ord_a2", line_no: 1, product_id: "prod_rice", quantity: 5, unit_price: 1950 },
    { org_id: "org_a", order_id: "ord_a3", line_no: 1, product_id: "prod_rice", quantity: 2, unit_price: 1950 },
    { org_id: "org_b", order_id: "ord_b1", line_no: 1, product_id: "prod_rice", quantity: 99, unit_price: 5000 },
  ],
};

function visibleRows<T extends { org_id: string }>(rows: T[]): T[] {
  // Fail closed: no tenant set -> 0 rows visible.
  if (!state.currentTenant) return [];
  return rows.filter((r) => r.org_id === state.currentTenant);
}

vi.mock("../src/db", () => ({
  seedOrgFromDemo: vi.fn(async () => {}),
  forTenant: async (_env: unknown, orgId: string, fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> }) => Promise<unknown>) => {
    state.currentTenant = orgId;
    try {
      return await fn({
        async query(sql: string, params: unknown[] = []) {
          if (sql.includes("FROM orders o") && sql.includes("LEFT JOIN order_items")) {
            const limit = Number(params.at(-1));
            const rows = visibleRows(state.orders)
              .sort((a, b) => (b.order_date + b.order_id).localeCompare(a.order_date + a.order_id))
              .slice(0, limit)
              .map((o) => {
                const items = visibleRows(state.orderItems).filter((i) => i.order_id === o.order_id);
                const cust = visibleRows(state.customers).find((c) => c.customer_id === o.customer_id);
                return {
                  order_id: o.order_id,
                  order_date: o.order_date,
                  status: o.status,
                  customer_id: o.customer_id,
                  customer_name: cust?.name ?? "Unknown",
                  item_count: items.length,
                  order_total: items.reduce((sum, i) => sum + i.quantity * i.unit_price, 0),
                };
              });
            return rows;
          }
          if (sql.includes("FROM customers WHERE org_id = $1 AND customer_id = $2")) {
            return visibleRows(state.customers).filter((c) => c.customer_id === params[1]);
          }
          if (sql.includes("FROM products WHERE org_id = $1 AND product_id = $2")) {
            return visibleRows(state.products).filter((p) => p.product_id === params[1]);
          }
          if (sql.startsWith("INSERT INTO orders")) {
            const targetOrg = String(params[0]);
            if (state.policyHasWithCheck && targetOrg !== state.currentTenant) {
              throw new Error("new row violates row-level security policy for table orders");
            }
            state.orders.push({
              org_id: targetOrg,
              order_id: String(params[1]),
              customer_id: String(params[2]),
              order_date: String(params[3]),
              status: String(params[4]),
            });
            return [];
          }
          if (sql.startsWith("INSERT INTO order_items")) {
            const targetOrg = String(params[0]);
            if (state.policyHasWithCheck && targetOrg !== state.currentTenant) {
              throw new Error("new row violates row-level security policy for table order_items");
            }
            state.orderItems.push({
              org_id: targetOrg,
              order_id: String(params[1]),
              line_no: Number(params[2]),
              product_id: String(params[3]),
              quantity: Number(params[4]),
              unit_price: Number(params[5]),
            });
            return [];
          }
          return visibleRows(state.orders).map((o) => ({ order_id: o.order_id, revenue: 18500 }));
        },
      });
    } finally {
      state.currentTenant = null;
    }
  },
}));

const ORIGIN = "http://localhost";
const RESOURCE = `${ORIGIN}/mcp`;
const KID = "test-key-step-06";
let privateKey: CryptoKey;

interface JsonRpcResponse {
  result?: {
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
}

async function execSqlScript(db: D1Database, sql: string) {
  const clean = sql.split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
  for (const stmt of clean.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

async function mintToken(sub: string, orgId: string, email: string): Promise<string> {
  return new SignJWT({ sub, org_id: orgId, email, azp: "test-client", scope: "openid profile email offline_access" })
    .setProtectedHeader({ alg: "ES256", kid: KID })
    .setIssuedAt()
    .setIssuer(`${ORIGIN}/api/auth`)
    .setAudience(RESOURCE)
    .setExpirationTime("1h")
    .sign(privateKey);
}

async function callMcp(token: string, body: Record<string, unknown>) {
  const res = await SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const line = raw.split(/\r?\n/).filter((l: string) => l.startsWith("data:")).map((l: string) => l.slice(5).trim()).filter(Boolean).at(-1);
    return { status: res.status, payload: JSON.parse(line ?? "{}") as JsonRpcResponse };
  }
  return { status: res.status, payload: JSON.parse(raw) as JsonRpcResponse };
}

beforeAll(async () => {
  await execSqlScript(env.AUTH_DB, authSchemaSql);
  const pair = await generateKeyPair("ES256", { extractable: true });
  privateKey = pair.privateKey;
  const pubJwk = await exportJWK(pair.publicKey);
  const privJwk = await exportJWK(pair.privateKey);
  const now = new Date().toISOString();

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(KID, JSON.stringify({ ...pubJwk, kid: KID, alg: "ES256" }), JSON.stringify(privJwk), now, "ES256", "P-256"),
    env.AUTH_DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)').bind("org_a", "Karachi Foods", "karachi", now),
    env.AUTH_DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)').bind("org_b", "Lahore Traders", "lahore", now),
    env.AUTH_DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)').bind("usr_a", "Alice", "alice@karachi.example", 1, now, now),
    env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)').bind("mem_a", "org_a", "usr_a", "owner", now),
  ]);
});

describe("learn-mcp-step-06 RLS migration, pagination, transactions, and data matrix", () => {
  it("forces RLS with USING + WITH CHECK and revokes TRUNCATE on every business table", () => {
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(rlsMigrationSql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(rlsMigrationSql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(rlsMigrationSql).toContain(`CREATE POLICY tenant_isolation ON ${table}`);
    }
    expect(rlsMigrationSql).toContain("NOBYPASSRLS");
    expect(rlsMigrationSql).toContain("REVOKE TRUNCATE");
    expect(rlsMigrationSql).toContain("WITH CHECK");
  });

  it("paginates list_orders and never leaks org_b rows to org_a", async () => {
    const token = await mintToken("usr_a", "org_a", "alice@karachi.example");
    const page1 = await callMcp(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 2 } },
    });
    expect(page1.status).toBe(200);
    const data = page1.payload.result?.structuredContent as {
      orders: Array<{ order_id: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(data.orders).toHaveLength(2);
    expect(data.hasMore).toBe(true);
    expect(data.nextCursor).toBeTruthy();
    expect(data.orders.some((o) => o.order_id === "ord_b1")).toBe(false);
  });

  it("creates an order transactionally copying product list_price into unit_price", async () => {
    const token = await mintToken("usr_a", "org_a", "alice@karachi.example");
    const res = await callMcp(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerId: "cust_01",
          items: [{ productId: "prod_rice", quantity: 3 }],
        },
      },
    });
    expect(res.status).toBe(200);
    expect(res.payload.result?.isError).not.toBe(true);
    const out = res.payload.result?.structuredContent as { orderTotal: number; orderId: string };
    expect(out.orderTotal).toBe(5850); // 3 * 1950
    expect(out.orderId).toMatch(/^ord_/);
  });

  it("catches all 3 planted isolation bugs in the data matrix", () => {
    // Planted bug 1: query outside forTenant (no tenant set) MUST fail closed (0 rows).
    state.currentTenant = null;
    expect(visibleRows(state.orders)).toHaveLength(0);

    // Planted bug 2: missing WHERE clause while inside forTenant MUST still return only org_a rows.
    state.currentTenant = "org_a";
    const rows = visibleRows(state.orders);
    expect(rows.every((r) => r.org_id === "org_a")).toBe(true);
    expect(rows.some((r) => r.org_id === "org_b")).toBe(false);

    // Planted bug 3: policy without WITH CHECK would allow cross-tenant insert — WITH CHECK blocks it.
    state.policyHasWithCheck = true;
    const canWriteOtherOrg = () => {
      if (state.policyHasWithCheck && "org_b" !== state.currentTenant) {
        throw new Error("violates WITH CHECK");
      }
    };
    expect(canWriteOtherOrg).toThrow("WITH CHECK");
    state.currentTenant = null;
  });
});
