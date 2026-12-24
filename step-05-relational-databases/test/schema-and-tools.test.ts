import { SELF, env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import authSchemaSql from "../migrations/0001_init_auth.sql?raw";

const mockQuery = vi.fn(async (sql: string, _params?: unknown[]) => {
  if (sql.includes("information_schema.columns")) {
    return [
      { table_schema: "public", table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO" },
      { table_schema: "public", table_name: "customers", column_name: "customer_id", data_type: "text", is_nullable: "NO" },
      { table_schema: "public", table_name: "customers", column_name: "city", data_type: "text", is_nullable: "NO" },
    ];
  }
  if (sql.includes("information_schema.table_constraints")) {
    return [
      { table_name: "customers", constraint_type: "PRIMARY KEY", constraint_name: "customers_pkey", columns: "org_id, customer_id" },
    ];
  }
  if (sql.includes("staging.flat_sales") && sql.includes("DISTINCT customer_city")) {
    return [
      { customer_id: "cust_01", customer_name: "Karachi Foods", cities: ["Karachi", "Karachi South"], distinct_cities: 2 },
    ];
  }
  if (sql.includes("FROM customers WHERE org_id = $1")) {
    return [{ customer_id: "cust_01", customer_name: "Karachi Foods", city: "Karachi" }];
  }
  if (sql.includes("to_char(date_trunc('month'")) {
    return [{ month: "2026-01", orders: 1, revenue: 30500 }];
  }
  return [];
});

vi.mock("../src/db", () => ({
  createNeonClient: () => ({ query: mockQuery }),
}));

const ORIGIN = "http://localhost";
const RESOURCE = `${ORIGIN}/mcp`;
const KID = "test-key-step-05";
let privateKey: CryptoKey;

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function execSqlScript(db: D1Database, sql: string) {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  for (const stmt of withoutComments.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

async function mintToken(sub: string, orgId: string, email: string): Promise<string> {
  return new SignJWT({
    sub,
    org_id: orgId,
    email,
    azp: "test-mcp-client",
    scope: "openid profile email offline_access",
  })
    .setProtectedHeader({ alg: "ES256", kid: KID })
    .setIssuedAt()
    .setIssuer(`${ORIGIN}/api/auth`)
    .setAudience(RESOURCE)
    .setExpirationTime("1h")
    .sign(privateKey);
}

async function callMcp(token: string, body: Record<string, unknown>) {
  const response = await SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    return { status: response.status, payload: { jsonrpc: "2.0", id: 0, error: { code: response.status, message: raw } } as JsonRpcResponse };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw.split(/\r?\n/).filter((l: string) => l.startsWith("data:")).map((l: string) => l.slice(5).trim()).filter(Boolean).at(-1);
    return { status: response.status, payload: JSON.parse(dataLine ?? "{}") as JsonRpcResponse };
  }
  return { status: response.status, payload: JSON.parse(raw) as JsonRpcResponse };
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
    env.AUTH_DB.prepare(
      'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
    ).bind("org_a", "Karachi Foods", "karachi-foods", now),
    env.AUTH_DB.prepare(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    ).bind("usr_alice", "Alice", "alice@karachi.example", 1, now, now),
    env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("mem_a1", "org_a", "usr_alice", "owner", now),
  ]);
});

describe("learn-mcp-step-05 relational schema and read-only tools", () => {
  it("requires authentication on /mcp (401 with WWW-Authenticate)", async () => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").toContain("oauth-protected-resource");
  });

  it("lists the three read-only Neon tools", async () => {
    const token = await mintToken("usr_alice", "org_a", "alice@karachi.example");
    const { status, payload } = await callMcp(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(status).toBe(200);
    const tools = payload.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("passes caller orgId strictly as a bound parameter to answer_business_question", async () => {
    mockQuery.mockClear();
    const token = await mintToken("usr_alice", "org_a", "alice@karachi.example");
    const { status, payload } = await callMcp(token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "answer_business_question",
        arguments: { question: "monthly_revenue" },
      },
    });
    expect(status).toBe(200);
    expect(payload.result?.structuredContent?.orgId).toBe("org_a");
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [, params] = mockQuery.mock.calls[0];
    expect(params).toEqual(["org_a"]);
  });

  it("surfaces the customer city update anomaly in compare_designs", async () => {
    const token = await mintToken("usr_alice", "org_a", "alice@karachi.example");
    const { status, payload } = await callMcp(token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "compare_designs",
        arguments: { check: "customer_cities" },
      },
    });
    expect(status).toBe(200);
    expect(payload.result?.content?.[0]?.text).toContain("Karachi South");
    expect(payload.result?.structuredContent?.flatAnomalies).toHaveLength(1);
  });
});
