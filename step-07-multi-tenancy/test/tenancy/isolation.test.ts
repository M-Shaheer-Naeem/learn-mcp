import { SELF, env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import authSchemaSql from "../../migrations/0001_init_auth.sql?raw";
import { createTenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant";

const mockSharedOrders = [
  { org_id: "org_a", order_id: "ord_a1", order_date: "2026-03-01", status: "delivered", customer_id: "cust_01", customer_name: "Karachi Foods", item_count: 1, order_total: 1950 },
];
const mockEnterpriseOrders = [
  { org_id: "org_ent", order_id: "ord_ent_secret", order_date: "2026-03-05", status: "delivered", customer_id: "cust_ent", customer_name: "Enterprise Co", item_count: 2, order_total: 99000 },
];

const settingsStore = new Map<string, { currency: string; fiscal_year_start_month: number; sales_threshold: number; updated_at: string }>([
  ["org_a", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000, updated_at: "2026-01-01T00:00:00Z" }],
  ["org_ent", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 250000, updated_at: "2026-01-01T00:00:00Z" }],
]);

const routerCalls: Array<{ orgId: string; tier: string }> = [];

vi.mock("../../src/db", () => ({
  seedOrgFromDemo: vi.fn(async () => {}),
  lookupTenantTier: async (_env: unknown, orgId: string) =>
    orgId === "org_ent" ? "enterprise" : "shared",
  forTenantRouted: async (
    _env: unknown,
    ctx: { orgId: string; tier: string },
    fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> }) => Promise<unknown>,
  ) => {
    routerCalls.push({ orgId: ctx.orgId, tier: ctx.tier });
    const pool = ctx.tier === "enterprise" ? mockEnterpriseOrders : mockSharedOrders;
    return fn({
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("FROM company_settings")) {
          const s = settingsStore.get(ctx.orgId);
          return s ? [s] : [];
        }
        if (sql.includes("INSERT INTO company_settings")) {
          const updated = {
            currency: String(params[1]),
            fiscal_year_start_month: Number(params[2]),
            sales_threshold: Number(params[3]),
            updated_at: new Date().toISOString(),
          };
          settingsStore.set(ctx.orgId, updated);
          return [updated];
        }
        if (sql.includes("AND o.order_id = $2")) {
          const orderId = String(params[1]);
          return pool.filter((o) => o.org_id === ctx.orgId && o.order_id === orderId);
        }
        // Even if WHERE were removed, RLS returns only ctx.orgId rows.
        return pool.filter((o) => o.org_id === ctx.orgId);
      },
    });
  },
}));

const ORIGIN = "http://localhost";
const RESOURCE = `${ORIGIN}/mcp`;
const KID = "test-key-step-07";
let privateKey: CryptoKey;

interface JsonRpcResponse {
  result?: {
    tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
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
  if (!res.ok) return { status: res.status, payload: {} as JsonRpcResponse };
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
    env.AUTH_DB.prepare('INSERT INTO "jwks" ("id","publicKey","privateKey","createdAt","alg","crv") VALUES (?,?,?,?,?,?)')
      .bind(KID, JSON.stringify({ ...pubJwk, kid: KID, alg: "ES256" }), JSON.stringify(privJwk), now, "ES256", "P-256"),
    env.AUTH_DB.prepare('INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)').bind("org_a", "Shared Co", "shared-co", now),
    env.AUTH_DB.prepare('INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)').bind("org_ent", "Enterprise Co", "enterprise-co", now),
    env.AUTH_DB.prepare('INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)').bind("usr_admin", "Alice", "alice@shared.example", 1, now, now),
    env.AUTH_DB.prepare('INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)').bind("usr_member", "Bob", "bob@shared.example", 1, now, now),
    env.AUTH_DB.prepare('INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)').bind("usr_ent", "Carol", "carol@ent.example", 1, now, now),
    env.AUTH_DB.prepare('INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)').bind("m1", "org_a", "usr_admin", "owner", now),
    env.AUTH_DB.prepare('INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)').bind("m2", "org_a", "usr_member", "member", now),
    env.AUTH_DB.prepare('INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)').bind("m3", "org_ent", "usr_ent", "owner", now),
  ]);
});

describe("Step 07 multi-tenancy helpers and cross-tenant isolation suite", () => {
  it("builds tenant-scoped KV keys, DO names, and envelopes", () => {
    const ctx = { orgId: "org_a", userId: "usr_1", role: "admin" as const, tier: "shared" as const, requestId: "req_1" };
    expect(tenantKey(ctx, "settings")).toBe("org:org_a:settings");
    expect(tenantObjectName(ctx, "user", "draft")).toBe("org:org_a:user:usr_1:draft");
    expect(tenantObjectName(ctx, "company")).toBe("org:org_a");
    expect(createTenantEnvelope(ctx)).toEqual({ orgId: "org_a", userId: "usr_1", requestId: "req_1" });
  });

  it("ensures no tool accepts org_id or user_id as input", async () => {
    const token = await mintToken("usr_admin", "org_a", "alice@shared.example");
    const res = await callMcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = res.payload.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(6);
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId", "tenantId", "tenant_id"]) {
        expect(props).not.toContain(forbidden);
      }
    }
  });

  it("blocks cross-tenant guessed order IDs and routes shared vs enterprise tiers", async () => {
    routerCalls.length = 0;
    const aliceToken = await mintToken("usr_admin", "org_a", "alice@shared.example");
    const carolToken = await mintToken("usr_ent", "org_ent", "carol@ent.example");

    const guess = await callMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_order", arguments: { orderId: "ord_ent_secret" } },
    });
    expect(guess.payload.result?.isError).toBe(true);
    expect(guess.payload.result?.content?.[0]?.text).toBe('Order "ord_ent_secret" was not found.');

    const entRead = await callMcp(carolToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_order", arguments: { orderId: "ord_ent_secret" } },
    });
    expect(entRead.payload.result?.isError).not.toBe(true);
    expect(routerCalls.some((c) => c.orgId === "org_a" && c.tier === "shared")).toBe(true);
    expect(routerCalls.some((c) => c.orgId === "org_ent" && c.tier === "enterprise")).toBe(true);
  });

  it("isolates KV settings cache per company and blocks member writes", async () => {
    const aliceToken = await mintToken("usr_admin", "org_a", "alice@shared.example");
    const bobToken = await mintToken("usr_member", "org_a", "bob@shared.example");
    const carolToken = await mintToken("usr_ent", "org_ent", "carol@ent.example");

    const bobWrite = await callMcp(bobToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "update_company_settings", arguments: { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 100 } },
    });
    expect(bobWrite.payload.result?.isError).toBe(true);
    expect(bobWrite.payload.result?.content?.[0]?.text).toContain("403 Forbidden");

    const aliceSettings = await callMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_company_settings", arguments: {} },
    });
    const carolSettings = await callMcp(carolToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_company_settings", arguments: {} },
    });
    expect((aliceSettings.payload.result?.structuredContent?.settings as { currency: string }).currency).toBe("PKR");
    expect((carolSettings.payload.result?.structuredContent?.settings as { currency: string }).currency).toBe("USD");
  });

  it("blocks a removed member on their very next call with a still-valid token", async () => {
    const bobToken = await mintToken("usr_member", "org_a", "bob@shared.example");
    const aliceToken = await mintToken("usr_admin", "org_a", "alice@shared.example");

    const remove = await callMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "remove_member", arguments: { email: "bob@shared.example" } },
    });
    expect(remove.payload.result?.isError).not.toBe(true);

    const bobAfter = await callMcp(bobToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "list_orders", arguments: {} },
    });
    expect(bobAfter.status).toBe(403);
  });
});
