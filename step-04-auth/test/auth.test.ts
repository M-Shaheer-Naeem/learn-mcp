import { SELF, env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import schemaSql from "../migrations/0001_init_auth.sql?raw";

const ORIGIN = "http://localhost";
const RESOURCE = `${ORIGIN}/mcp`;

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{ name: string }>;
    resources?: Array<{ uri: string }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

let privateKey: CryptoKey;
const KID = "test-key-1";

async function execSqlScript(db: D1Database, sql: string) {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements = withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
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

async function callMcp(
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: JsonRpcResponse }> {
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
    return {
      status: response.status,
      payload: { jsonrpc: "2.0", id: 0, error: { code: response.status, message: raw } },
    };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .filter((line: string) => line.startsWith("data:"))
      .map((line: string) => line.slice(5).trim())
      .filter(Boolean)
      .at(-1);
    if (!dataLine) {
      throw new Error(`No data line in SSE response: ${raw}`);
    }
    return { status: response.status, payload: JSON.parse(dataLine) as JsonRpcResponse };
  }
  return { status: response.status, payload: JSON.parse(raw) as JsonRpcResponse };
}

beforeAll(async () => {
  await execSqlScript(env.AUTH_DB, schemaSql);

  const pair = await generateKeyPair("ES256", { extractable: true });
  privateKey = pair.privateKey;
  const pubJwk = await exportJWK(pair.publicKey);
  const privJwk = await exportJWK(pair.privateKey);
  const now = new Date().toISOString();

  await env.AUTH_DB.prepare(
    'INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(KID, JSON.stringify({ ...pubJwk, kid: KID, alg: "ES256" }), JSON.stringify(privJwk), now, "ES256", "P-256")
    .run();

  // Seed two companies and three users:
  // - Company A: Alice (owner) and Bob (member)
  // - Company B: Carol (owner)
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
    ).bind("org_a", "Karachi Foods", "karachi-foods", now),
    env.AUTH_DB.prepare(
      'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
    ).bind("org_b", "Lahore Traders", "lahore-traders", now),
    env.AUTH_DB.prepare(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    ).bind("usr_alice", "Alice", "alice@karachi.example", 1, now, now),
    env.AUTH_DB.prepare(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    ).bind("usr_bob", "Bob", "bob@karachi.example", 1, now, now),
    env.AUTH_DB.prepare(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    ).bind("usr_carol", "Carol", "carol@lahore.example", 1, now, now),
    env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("mem_a1", "org_a", "usr_alice", "owner", now),
    env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("mem_a2", "org_a", "usr_bob", "member", now),
    env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("mem_b1", "org_b", "usr_carol", "owner", now),
  ]);
});

describe("learn-mcp-step-04 auth, per-user notes, and roles", () => {
  it("returns 401 with RFC 9728 WWW-Authenticate header when no token is sent", async () => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("oauth-protected-resource");
  });

  it("serves RFC 9728 protected resource metadata and OAuth AS metadata", async () => {
    const prm = await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`, {
      headers: { Host: "localhost" },
    });
    expect(prm.status).toBe(200);
    const prmBody = (await prm.json()) as { resource?: string; authorization_servers?: string[] };
    expect(prmBody.resource).toBe(RESOURCE);
    expect(prmBody.authorization_servers?.length).toBeGreaterThan(0);

    const asMeta = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`, {
      headers: { Host: "localhost" },
    });
    expect(asMeta.status).toBe(200);
    const asBody = (await asMeta.json()) as {
      issuer?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
    };
    expect(asBody.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(asBody.authorization_endpoint).toBeDefined();
    expect(asBody.token_endpoint).toBeDefined();
    expect(asBody.registration_endpoint).toBeDefined();
  });

  it("isolates notes per user and per company (Alice cannot be read by Bob or Carol)", async () => {
    const aliceToken = await mintToken("usr_alice", "org_a", "alice@karachi.example");
    const bobToken = await mintToken("usr_bob", "org_a", "bob@karachi.example");
    const carolToken = await mintToken("usr_carol", "org_b", "carol@lahore.example");

    const created = await callMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Alice secret note",
          body: "Private Karachi Foods pricing.",
          category: "customer",
        },
      },
    });
    expect(created.status, JSON.stringify(created.payload)).toBe(200);
    const noteId = created.payload.result?.structuredContent?.id as string;
    expect(noteId).toMatch(/^note_/);

    // Bob (same company, different user) cannot list, read, or delete Alice's note.
    const bobList = await callMcp(bobToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "list_notes", arguments: {} },
    });
    expect((bobList.payload.result?.structuredContent?.count as number) ?? 0).toBe(0);

    const bobGet = await callMcp(bobToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(bobGet.payload.result?.isError).toBe(true);

    // Carol (different company) also cannot read Alice's note.
    const carolGet = await callMcp(carolToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(carolGet.payload.result?.isError).toBe(true);

    // Alice can still read her own note.
    const aliceGet = await callMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(aliceGet.payload.result?.structuredContent?.title).toBe("Alice secret note");
  });

  it("enforces admin/owner role on list_company_members and reflects live D1 revocation", async () => {
    const aliceToken = await mintToken("usr_alice", "org_a", "alice@karachi.example");
    const bobToken = await mintToken("usr_bob", "org_a", "bob@karachi.example");

    // Member (Bob) gets a 403-style recoverable error.
    const bobRes = await callMcp(bobToken, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(bobRes.status, JSON.stringify(bobRes.payload)).toBe(200);
    expect(bobRes.payload.result?.isError).toBe(true);
    expect(bobRes.payload.result?.content?.[0]?.text).toContain("403 Forbidden");

    // Owner (Alice) sees only Company A members (Alice + Bob, NOT Carol).
    const aliceRes = await callMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(aliceRes.status).toBe(200);
    expect(aliceRes.payload.result?.isError).not.toBe(true);
    const members = (aliceRes.payload.result?.structuredContent?.members as Array<{
      userId: string;
    }>) ?? [];
    expect(members.map((m) => m.userId).sort()).toEqual(["usr_alice", "usr_bob"]);

    // Revoke Bob's membership in D1: next request with his still-valid token is denied (403).
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind("mem_a2").run();
    const bobAfterRemoval = await callMcp(bobToken, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "list_notes", arguments: {} },
    });
    expect(bobAfterRemoval.status).toBe(403);
  });
});
