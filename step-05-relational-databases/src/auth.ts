import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { createD1Kysely } from "./d1-dialect";
import { createNeonClient } from "./db";

export type CompanyRole = "owner" | "admin" | "member";

export interface CallerContext {
  userId: string;
  orgId: string;
  role: CompanyRole;
  email?: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: CompanyRole;
  joinedAt: string;
}

export function getCanonicalResource(origin: string): string {
  return `${origin}/mcp`;
}

function slugifyEmail(email: string, userId: string): string {
  const local = email.split("@")[0] ?? "user";
  const clean = local.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${clean || "user"}-${userId.slice(0, 8).toLowerCase()}`;
}

/**
 * Create a personal company (tenant) for a newly registered user if they do
 * not already belong to one. The first user in their personal workspace is
 * assigned `owner` (treated as admin-level for company tools).
 */
async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name: string; email: string },
): Promise<string> {
  const existing = await db
    .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1')
    .bind(user.id)
    .first<{ organizationId: string }>();

  if (existing?.organizationId) {
    return existing.organizationId;
  }

  const orgId = `org_${crypto.randomUUID()}`;
  const memberId = `mem_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const orgName = `${user.name}'s Workspace`;
  const slug = slugifyEmail(user.email, user.id);

  await db.batch([
    db
      .prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      )
      .bind(orgId, orgName, slug, now),
    db
      .prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      )
      .bind(memberId, orgId, user.id, "owner", now),
  ]);

  return orgId;
}

/**
 * Copy canonical org_demo sample sales data into a newly created company so
 * first-time users immediately see real 3NF sales data in Claude & ChatGPT.
 */
async function seedOrgSalesData(neonUrl: string, orgId: string): Promise<void> {
  const db = createNeonClient(neonUrl);
  await db.query(
    `INSERT INTO customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'org_demo'
     ON CONFLICT (org_id, customer_id) DO NOTHING`,
    [orgId],
  );
  await db.query(
    `INSERT INTO categories (org_id, category_id, name)
     SELECT $1, category_id, name FROM categories WHERE org_id = 'org_demo'
     ON CONFLICT (org_id, category_id) DO NOTHING`,
    [orgId],
  );
  await db.query(
    `INSERT INTO products (org_id, product_id, category_id, name, list_price)
     SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = 'org_demo'
     ON CONFLICT (org_id, product_id) DO NOTHING`,
    [orgId],
  );
  await db.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
     SELECT $1, order_id, customer_id, order_date, status FROM orders WHERE org_id = 'org_demo'
     ON CONFLICT (org_id, order_id) DO NOTHING`,
    [orgId],
  );
  await db.query(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'org_demo'
     ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
    [orgId],
  );
}

/**
 * Look up the caller's first/default organization ID from D1.
 */
export async function getDefaultOrgForUser(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      'SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
    )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/**
 * Re-check current membership and role in D1 on every request so removal or
 * demotion takes effect immediately on the next tool call.
 */
export async function getMembership(
  db: D1Database,
  userId: string,
  orgId: string,
): Promise<{ role: CompanyRole } | null> {
  const row = await db
    .prepare(
      'SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1',
    )
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!row) return null;
  if (row.role === "owner" || row.role === "admin" || row.role === "member") {
    return { role: row.role };
  }
  return { role: "member" };
}

/**
 * List members of one company (tenant) from D1.
 */
export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMember[]> {
  const res = await db
    .prepare(
      'SELECT m."userId", u."name", u."email", m."role", m."createdAt" AS "joinedAt" ' +
        'FROM "member" m ' +
        'JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ? ' +
        'ORDER BY m."createdAt" ASC',
    )
    .bind(orgId)
    .all<{
      userId: string;
      name: string;
      email: string;
      role: string;
      joinedAt: string;
    }>();

  return (res.results ?? []).map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    role:
      row.role === "owner" || row.role === "admin" ? row.role : "member",
    joinedAt: row.joinedAt,
  }));
}

/**
 * Build a request-scoped Better Auth instance bound to `env.AUTH_DB` and the
 * current Worker origin. Never cache the instance at module scope because
 * Cloudflare Workers isolate I/O bindings per request.
 */
export function createAuth(env: Env, origin: string) {
  const resource = getCanonicalResource(origin);

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: origin,
    database: {
      db: createD1Kysely(env.AUTH_DB),
      type: "sqlite",
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
    },
    advanced: {
      ipAddress: {
        // Cloudflare Workers exposes the client IP on cf-connecting-ip.
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            const orgId = await ensurePersonalOrganization(env.AUTH_DB, {
              id: user.id,
              name: user.name,
              email: user.email,
            });
            try {
              await seedOrgSalesData(env.NEON_URL, orgId);
            } catch {
              // Non-fatal: user can also run `npm run db:seed -- <orgId>` manually.
            }
          },
        },
      },
    },
    plugins: [
      organization({
        creatorRole: "owner",
      }),
      // Required by @better-auth/mcp to sign access tokens and publish /jwks.
      jwt({
        disableSettingJwtHeader: true,
      }),
      // Acts as the OAuth 2.1 authorization server and serves RFC 9728 metadata.
      // Uses Dynamic Client Registration (DCR) because @better-auth/cimd requires
      // a custom DNS-pinning socket transport that standard Workers fetch lacks.
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: ["openid", "profile", "email", "offline_access"],
        customAccessTokenClaims: async ({ user }) => {
          if (!user) return {};
          const orgId = await getDefaultOrgForUser(env.AUTH_DB, user.id);
          return orgId ? { org_id: orgId } : {};
        },
      }),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
