import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { createD1Kysely } from "./d1-dialect";
import { seedOrgFromDemo } from "./db";
import type { CompanyRole } from "./tenant";

export function getCanonicalResource(origin: string): string {
  return `${origin}/mcp`;
}

function slugifyEmail(email: string, userId: string): string {
  const local = email.split("@")[0] ?? "user";
  const clean = local.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${clean || "user"}-${userId.slice(0, 8).toLowerCase()}`;
}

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
      .prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(orgId, orgName, slug, now),
    db
      .prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      )
      .bind(memberId, orgId, user.id, "owner", now),
  ]);

  return orgId;
}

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

export async function listUserCompanies(
  db: D1Database,
  userId: string,
): Promise<Array<{ orgId: string; name: string; slug: string; role: CompanyRole }>> {
  const res = await db
    .prepare(
      'SELECT o."id" AS "orgId", o."name", o."slug", m."role" ' +
        'FROM "member" m ' +
        'JOIN "organization" o ON o."id" = m."organizationId" ' +
        'WHERE m."userId" = ? ' +
        'ORDER BY m."createdAt" ASC',
    )
    .bind(userId)
    .all<{ orgId: string; name: string; slug: string; role: string }>();

  return (res.results ?? []).map((row) => ({
    orgId: row.orgId,
    name: row.name,
    slug: row.slug,
    role: row.role === "owner" || row.role === "admin" ? row.role : "member",
  }));
}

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
              await seedOrgFromDemo(env, orgId);
            } catch {
              // Non-fatal: user can also run `npm run db:seed -- <orgId>` manually.
            }
          },
        },
      },
    },
    plugins: [
      organization({ creatorRole: "owner" }),
      jwt({ disableSettingJwtHeader: true }),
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
