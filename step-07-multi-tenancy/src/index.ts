import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  createAuth,
  getCanonicalResource,
  getDefaultOrgForUser,
  getMembership,
  listUserCompanies,
} from "./auth";
import { forTenantRouted, lookupTenantTier } from "./db";
import { renderConsentPage, renderHomePage, renderSignInPage } from "./pages";
import { type TenantContext, tenantKey } from "./tenant";

const ORDER_STATUSES = ["pending", "shipped", "delivered", "cancelled"] as const;
const MAX_PAGE_LIMIT = 50;

interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  updatedAt: string;
}

interface RequestStore {
  env: Env;
  ctx: TenantContext;
}

const requestStorage = new AsyncLocalStorage<RequestStore>();

function getStore(): RequestStore {
  const store = requestStorage.getStore();
  if (!store) {
    throw new Error("Request context is unavailable outside protected /mcp handler.");
  }
  return store;
}

function summarizeRows(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "No rows returned.";
  return rows
    .slice(0, 15)
    .map((r) => `- ${Object.entries(r).map(([k, v]) => `${k}: ${String(v)}`).join(", ")}`)
    .join("\n");
}

function isAdmin(ctx: TenantContext): boolean {
  return ctx.role === "admin" || ctx.role === "owner";
}

function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(`${orderDate}|${orderId}`);
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } | null {
  try {
    const decoded = atob(cursor);
    const sep = decoded.indexOf("|");
    if (sep <= 0) return null;
    const orderDate = decoded.slice(0, sep);
    const orderId = decoded.slice(sep + 1);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate) || !orderId) return null;
    return { orderDate, orderId };
  } catch {
    return null;
  }
}

function createServer() {
  const server = new McpServer({
    name: "stockroom-multitenant",
    version: "0.7.0",
  });

  // --- Company & Membership Tools (never accept org_id / user_id as input) ---

  server.registerTool(
    "list_my_companies",
    {
      description:
        "List the companies you belong to and show which company this connection's token is bound to. " +
        "To work in a different company, reconnect and choose that company during sign-in.",
      inputSchema: {},
      annotations: {
        title: "List My Companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const { env, ctx } = getStore();
      const companies = await listUserCompanies(env.AUTH_DB, ctx.userId);
      const lines = companies.map(
        (c) => `- ${c.name} (role: ${c.role})${c.orgId === ctx.orgId ? " [active token]" : ""}`,
      );
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Your companies (${companies.length}):\n${lines.join("\n")}\n\n` +
              `Each token speaks for one company. To work in another company, reconnect.`,
          },
        ],
        structuredContent: {
          activeOrgId: ctx.orgId,
          activeRole: ctx.role,
          companies,
        },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      description:
        "Read the active company's settings (currency, fiscal year start month, sales threshold). " +
        "Cached in Workers KV under the company-scoped key org:<orgId>:settings.",
      inputSchema: {},
      annotations: {
        title: "Get Company Settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const { env, ctx } = getStore();
      const cacheKey = tenantKey(ctx, "settings");
      const cached = await env.SETTINGS_KV.get(cacheKey, "json").catch(() => null);

      if (cached && typeof cached === "object") {
        const s = cached as CompanySettings;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Company settings (from cache): currency=${s.currency}, ` +
                `fiscalYearStartMonth=${s.fiscalYearStartMonth}, salesThreshold=${s.salesThreshold}.`,
            },
          ],
          structuredContent: { source: "kv_cache", settings: s },
        };
      }

      const settings = await forTenantRouted(env, ctx, async (tx) => {
        const rows = await tx.query(
          `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at::text AS updated_at
           FROM company_settings WHERE org_id = $1 LIMIT 1`,
          [ctx.orgId],
        );
        if (rows.length === 0) {
          return {
            currency: "PKR",
            fiscalYearStartMonth: 7,
            salesThreshold: 50000,
            updatedAt: new Date().toISOString(),
          };
        }
        const row = rows[0];
        return {
          currency: String(row.currency),
          fiscalYearStartMonth: Number(row.fiscal_year_start_month),
          salesThreshold: Number(row.sales_threshold),
          updatedAt: String(row.updated_at),
        };
      });

      await env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings), { expirationTtl: 300 }).catch(
        () => {},
      );

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Company settings: currency=${settings.currency}, ` +
              `fiscalYearStartMonth=${settings.fiscalYearStartMonth}, salesThreshold=${settings.salesThreshold}.`,
          },
        ],
        structuredContent: { source: "database", settings },
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      description:
        "Admin-only tool to update the active company's currency, fiscal year start month, or sales threshold. " +
        "Clears the company's KV cache entry immediately after saving.",
      inputSchema: {
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .describe("3-letter uppercase ISO currency code (e.g. 'PKR', 'USD', 'EUR')."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .describe("Month number the fiscal year begins (1–12)."),
        salesThreshold: z
          .number()
          .min(0)
          .max(100000000)
          .describe("Sales alert threshold in the company's currency."),
      },
      annotations: {
        title: "Update Company Settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
      const { env, ctx } = getStore();
      if (!isAdmin(ctx)) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `403 Forbidden: update_company_settings requires the 'admin' or 'owner' role. Your current role is '${ctx.role}'.`,
            },
          ],
        };
      }

      const saved = await forTenantRouted(env, ctx, async (tx) => {
        const rows = await tx.query(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (org_id) DO UPDATE SET
             currency = EXCLUDED.currency,
             fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = now()
           RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at::text AS updated_at`,
          [ctx.orgId, currency, fiscalYearStartMonth, salesThreshold],
        );
        const row = rows[0];
        return {
          currency: String(row.currency),
          fiscalYearStartMonth: Number(row.fiscal_year_start_month),
          salesThreshold: Number(row.sales_threshold),
          updatedAt: String(row.updated_at),
        };
      });

      // Invalidate this company's KV cache key only.
      await env.SETTINGS_KV.delete(tenantKey(ctx, "settings")).catch(() => {});

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Updated settings: currency=${saved.currency}, ` +
              `fiscalYearStartMonth=${saved.fiscalYearStartMonth}, salesThreshold=${saved.salesThreshold}.`,
          },
        ],
        structuredContent: { settings: saved },
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      description:
        "Admin-only tool to create an invitation for a colleague to join the active company with role 'member' or 'admin'. " +
        "No email is sent; the invitee accepts on /accept-invite after signing in with the matching email.",
      inputSchema: {
        email: z.string().trim().email().max(254).describe("Email address of the person to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("Role to assign upon acceptance."),
      },
      annotations: {
        title: "Invite Member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ email, role }) => {
      const { env, ctx } = getStore();
      if (!isAdmin(ctx)) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `403 Forbidden: invite_member requires the 'admin' or 'owner' role. Your current role is '${ctx.role}'.`,
            },
          ],
        };
      }

      const id = `inv_${crypto.randomUUID()}`;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

      await env.AUTH_DB.prepare(
        'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") ' +
          "VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
      )
        .bind(id, ctx.orgId, email.toLowerCase(), role, expiresAt.toISOString(), now.toISOString(), ctx.userId)
        .run();

      return {
        content: [
          {
            type: "text" as const,
            text: `Created invitation ${id} for ${email.toLowerCase()} with role '${role}'. They can accept at /accept-invite after signing in with that email.`,
          },
        ],
        structuredContent: { invitationId: id, email: email.toLowerCase(), role, status: "pending" },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      description:
        "Admin-only tool to remove a member from the active company by their email address. " +
        "The removed member loses access on their very next tool call.",
      inputSchema: {
        email: z.string().trim().email().max(254).describe("Email address of the member to remove."),
      },
      annotations: {
        title: "Remove Member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ email }) => {
      const { env, ctx } = getStore();
      if (!isAdmin(ctx)) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `403 Forbidden: remove_member requires the 'admin' or 'owner' role. Your current role is '${ctx.role}'.`,
            },
          ],
        };
      }

      const target = await env.AUTH_DB.prepare(
        'SELECT m."id", m."role", u."email" FROM "member" m ' +
          'JOIN "user" u ON u."id" = m."userId" ' +
          'WHERE m."organizationId" = ? AND lower(u."email") = ? LIMIT 1',
      )
        .bind(ctx.orgId, email.toLowerCase())
        .first<{ id: string; role: string; email: string }>();

      if (!target) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: `Member "${email}" was not found in this company.` }],
        };
      }

      if (target.role === "owner") {
        const owners = await env.AUTH_DB.prepare(
          'SELECT COUNT(*) AS cnt FROM "member" WHERE "organizationId" = ? AND "role" = \'owner\'',
        )
          .bind(ctx.orgId)
          .first<{ cnt: number }>();
        if ((owners?.cnt ?? 0) <= 1) {
          return {
            isError: true as const,
            content: [{ type: "text" as const, text: "Cannot remove the last owner of the company." }],
          };
        }
      }

      await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ?')
        .bind(target.id, ctx.orgId)
        .run();

      return {
        content: [
          {
            type: "text" as const,
            text: `Removed ${target.email} from this company. Their access is revoked immediately.`,
          },
        ],
        structuredContent: { removed: true, email: target.email },
      };
    },
  );

  // --- Sales Tools (tier-agnostic: routed via forTenantRouted) ---

  server.registerTool(
    "list_orders",
    {
      description:
        "List the active company's orders with optional filters and cursor pagination (up to 50 per page).",
      inputSchema: {
        status: z.enum(ORDER_STATUSES).optional().describe("Filter by order status."),
        customerId: z.string().trim().min(1).max(64).optional().describe("Filter by customer_id."),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).default(5).describe("Page size (1–50, default 5)."),
        cursor: z.string().max(256).optional().describe("Opaque nextCursor from a previous list_orders call."),
      },
      annotations: {
        title: "List Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ status, customerId, limit, cursor }) => {
      const { env, ctx } = getStore();
      const parsedCursor = cursor ? decodeCursor(cursor) : null;
      if (cursor && !parsedCursor) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: "Invalid cursor. Omit cursor to start from page 1." }],
        };
      }

      const result = await forTenantRouted(env, ctx, async (tx) => {
        const params: unknown[] = [ctx.orgId];
        const where: string[] = ["o.org_id = $1"];
        if (status) {
          params.push(status);
          where.push(`o.status = $${params.length}`);
        }
        if (customerId) {
          params.push(customerId);
          where.push(`o.customer_id = $${params.length}`);
        }
        if (parsedCursor) {
          params.push(parsedCursor.orderDate, parsedCursor.orderId);
          where.push(`(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`);
        }
        params.push(limit + 1);
        const rows = await tx.query(
          `SELECT o.order_id, o.order_date::text AS order_date, o.status,
                  cu.customer_id, cu.name AS customer_name,
                  COUNT(oi.line_no)::int AS item_count,
                  ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
           FROM orders o
           JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE ${where.join(" AND ")}
           GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name
           ORDER BY o.order_date DESC, o.order_id DESC
           LIMIT $${params.length}`,
          params,
        );
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const last = page.at(-1);
        const nextCursor =
          hasMore && last ? encodeCursor(String(last.order_date), String(last.order_id)) : null;
        return { orders: page, hasMore, nextCursor };
      });

      const text =
        result.orders.length === 0
          ? "No orders found."
          : `Showing ${result.orders.length} order(s)${result.hasMore ? ` (nextCursor: ${result.nextCursor})` : ""}:\n${summarizeRows(result.orders)}`;

      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );

  server.registerTool(
    "get_order",
    {
      description:
        "Fetch one order by its order_id within the active company. Returns an identical 'not found' " +
        "error whether the order does not exist or belongs to another company.",
      inputSchema: {
        orderId: z.string().trim().min(1).max(64).describe("Order ID (e.g. 'ord_1001')."),
      },
      annotations: {
        title: "Get Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ orderId }) => {
      const { env, ctx } = getStore();
      const rows = await forTenantRouted(env, ctx, (tx) =>
        tx.query(
          `SELECT o.order_id, o.order_date::text AS order_date, o.status,
                  cu.customer_id, cu.name AS customer_name,
                  ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
           FROM orders o
           JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1 AND o.order_id = $2
           GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name`,
          [ctx.orgId, orderId],
        ),
      );

      if (rows.length === 0) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: `Order "${orderId}" was not found.` }],
        };
      }

      return {
        content: [{ type: "text" as const, text: summarizeRows(rows) }],
        structuredContent: { order: rows[0] },
      };
    },
  );

  return server;
}

const mcp = createMcpHandler(createServer);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname;

    if (path === "/") return renderHomePage(origin);
    if (path === "/sign-in") return renderSignInPage();
    if (path === "/consent") return renderConsentPage(url.searchParams);

    const auth = createAuth(env, origin);

    if (path === "/.well-known/oauth-authorization-server") {
      const rewritten = new URL("/api/auth/.well-known/oauth-authorization-server", origin);
      return auth.handler(new Request(rewritten.toString(), request));
    }

    if (
      path.startsWith("/api/auth/") ||
      path.startsWith("/.well-known/") ||
      path === "/jwks"
    ) {
      return auth.handler(request);
    }

    if (path === "/mcp") {
      const resource = getCanonicalResource(origin);
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          if (!userId) {
            return new Response(
              JSON.stringify({ error: "invalid_token", error_description: "Missing subject claim." }),
              { status: 401, headers: { "content-type": "application/json" } },
            );
          }

          const orgId =
            typeof claims.org_id === "string" && claims.org_id.length > 0
              ? claims.org_id
              : await getDefaultOrgForUser(env.AUTH_DB, userId);

          if (!orgId) {
            return new Response(
              JSON.stringify({ error: "forbidden", error_description: "No company workspace assigned." }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          // Re-check membership and current role in D1 on EVERY request.
          const membership = await getMembership(env.AUTH_DB, userId, orgId);
          if (!membership) {
            return new Response(
              JSON.stringify({ error: "forbidden", error_description: "Membership revoked." }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          const tier = await lookupTenantTier(env, orgId);
          const tenantCtx: TenantContext = {
            orgId,
            userId,
            role: membership.role,
            tier,
            requestId: crypto.randomUUID(),
            email: typeof claims.email === "string" ? claims.email : undefined,
          };

          return requestStorage.run({ env, ctx: tenantCtx }, () => mcp(req, env, ctx));
        },
        { resource, issuer: `${origin}/api/auth` },
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
