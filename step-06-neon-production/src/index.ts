import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  type CallerContext,
  createAuth,
  getCanonicalResource,
  getDefaultOrgForUser,
  getMembership,
} from "./auth";
import { forTenant } from "./db";
import { renderConsentPage, renderHomePage, renderSignInPage } from "./pages";

const ORDER_STATUSES = ["pending", "shipped", "delivered", "cancelled"] as const;
const SUMMARY_GROUPINGS = ["month", "product", "customer"] as const;
const MAX_PAGE_LIMIT = 50;

const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "order_status_breakdown",
  "price_history_check",
  "largest_orders",
] as const;

type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

const QUESTION_SQL: Record<BusinessQuestion, { label: string; sql: string }> = {
  monthly_revenue: {
    label: "Monthly revenue (excluding cancelled orders)",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS orders,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY 1 ORDER BY 1
    `,
  },
  top_products: {
    label: "Top products by revenue (excluding cancelled orders)",
    sql: `
      SELECT p.name AS product, c.name AS category,
             SUM(oi.quantity)::int AS units_sold,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.name, c.name ORDER BY revenue DESC LIMIT 10
    `,
  },
  best_customers: {
    label: "Best customers by spend (excluding cancelled orders)",
    sql: `
      SELECT cu.name AS customer, cu.city,
             COUNT(DISTINCT o.order_id)::int AS orders,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.name, cu.city ORDER BY revenue DESC LIMIT 10
    `,
  },
  revenue_by_category: {
    label: "Revenue by product category",
    sql: `
      SELECT c.name AS category, SUM(oi.quantity)::int AS units_sold,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM categories c
      JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
      JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      JOIN orders o ON o.org_id = oi.org_id AND oi.order_id = oi.order_id
      WHERE c.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY c.name ORDER BY revenue DESC
    `,
  },
  revenue_by_city: {
    label: "Revenue by customer city",
    sql: `
      SELECT cu.city, COUNT(DISTINCT cu.customer_id)::int AS customers,
             COUNT(DISTINCT o.order_id)::int AS orders,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.city ORDER BY revenue DESC
    `,
  },
  average_order_value: {
    label: "Average order value",
    sql: `
      WITH totals AS (
        SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS total
        FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND o.status <> 'cancelled' GROUP BY o.order_id
      )
      SELECT COUNT(*)::int AS orders, ROUND(AVG(total), 2)::float8 AS avg_order_value,
             ROUND(MIN(total), 2)::float8 AS min_order_value, ROUND(MAX(total), 2)::float8 AS max_order_value
      FROM totals
    `,
  },
  repeat_customers: {
    label: "Repeat customers (2+ orders)",
    sql: `
      SELECT cu.name AS customer, cu.city, COUNT(o.order_id)::int AS order_count
      FROM customers cu JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.name, cu.city HAVING COUNT(o.order_id) >= 2 ORDER BY order_count DESC, cu.name ASC
    `,
  },
  order_status_breakdown: {
    label: "Order count and value by status",
    sql: `
      SELECT o.status, COUNT(DISTINCT o.order_id)::int AS orders,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 GROUP BY o.status ORDER BY orders DESC
    `,
  },
  price_history_check: {
    label: "Sold price vs. current catalog list_price",
    sql: `
      SELECT p.name AS product, o.order_id, o.order_date::text AS order_date,
             oi.unit_price::float8 AS sold_price, p.list_price::float8 AS current_list_price,
             ROUND(p.list_price - oi.unit_price, 2)::float8 AS price_diff
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1 AND oi.unit_price <> p.list_price ORDER BY o.order_date ASC
    `,
  },
  largest_orders: {
    label: "Top 5 largest orders",
    sql: `
      SELECT o.order_id, o.order_date::text AS order_date, cu.name AS customer, o.status,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, cu.name, o.status ORDER BY order_total DESC LIMIT 5
    `,
  },
};

interface RequestStore {
  env: Env;
  caller: CallerContext;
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
    name: "stockroom-sales",
    version: "0.6.0",
  });

  server.registerTool(
    "list_orders",
    {
      description:
        "List the signed-in company's orders with optional filters (date range, customerId, productId, status) " +
        "and cursor pagination. Returns compact summaries (up to 50 per page) plus nextCursor when more exist.",
      inputSchema: {
        fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date inclusive (YYYY-MM-DD)."),
        toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date inclusive (YYYY-MM-DD)."),
        customerId: z.string().trim().min(1).max(64).optional().describe("Filter by customer_id (e.g. 'cust_01')."),
        productId: z.string().trim().min(1).max(64).optional().describe("Filter to orders containing this product_id."),
        status: z.enum(ORDER_STATUSES).optional().describe("Filter by order status."),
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
    async ({ fromDate, toDate, customerId, productId, status, limit, cursor }) => {
      const { env, caller } = getStore();
      const parsedCursor = cursor ? decodeCursor(cursor) : null;
      if (cursor && !parsedCursor) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: "Invalid cursor. Omit cursor to start from page 1." }],
        };
      }

      const result = await forTenant(env, caller.orgId, async (tx) => {
        const params: unknown[] = [caller.orgId];
        const where: string[] = ["o.org_id = $1"];

        if (fromDate) {
          params.push(fromDate);
          where.push(`o.order_date >= $${params.length}::date`);
        }
        if (toDate) {
          params.push(toDate);
          where.push(`o.order_date <= $${params.length}::date`);
        }
        if (customerId) {
          params.push(customerId);
          where.push(`o.customer_id = $${params.length}`);
        }
        if (status) {
          params.push(status);
          where.push(`o.status = $${params.length}`);
        }
        if (productId) {
          params.push(productId);
          where.push(
            `EXISTS (SELECT 1 FROM order_items pcheck WHERE pcheck.org_id = o.org_id AND pcheck.order_id = o.order_id AND pcheck.product_id = $${params.length})`,
          );
        }
        if (parsedCursor) {
          params.push(parsedCursor.orderDate, parsedCursor.orderId);
          where.push(
            `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`,
          );
        }

        params.push(limit + 1);
        const rows = await tx.query(
          `SELECT
             o.order_id,
             o.order_date::text AS order_date,
             o.status,
             cu.customer_id,
             cu.name AS customer_name,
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
          ? "No orders matched those filters."
          : `Showing ${result.orders.length} order(s)${result.hasMore ? ` (more available; nextCursor: ${result.nextCursor})` : " (end of list)"}:\n${summarizeRows(result.orders)}`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Summarize the signed-in company's sales revenue grouped by month, product, or customer " +
        "(excluding cancelled orders). Compact alternative to paging through all orders.",
      inputSchema: {
        groupBy: z
          .enum(SUMMARY_GROUPINGS)
          .default("month")
          .describe("Grouping dimension: 'month', 'product', or 'customer'."),
      },
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ groupBy }) => {
      const { env, caller } = getStore();
      const map: Record<(typeof SUMMARY_GROUPINGS)[number], BusinessQuestion> = {
        month: "monthly_revenue",
        product: "top_products",
        customer: "best_customers",
      };
      const spec = QUESTION_SQL[map[groupBy]];
      const rows = await forTenant(env, caller.orgId, (tx) => tx.query(spec.sql, [caller.orgId]));

      return {
        content: [
          {
            type: "text" as const,
            text: `${spec.label}:\n${summarizeRows(rows)}`,
          },
        ],
        structuredContent: { groupBy, label: spec.label, rows },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      description:
        "Create a new order with one or more line items in a single database transaction. " +
        "Copies each product's current catalog list_price into order_items.unit_price to preserve " +
        "historical pricing. Scoped strictly to the signed-in company.",
      inputSchema: {
        customerId: z.string().trim().min(1).max(64).describe("Existing customer_id in your company (e.g. 'cust_01')."),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Optional order date (YYYY-MM-DD). Defaults to today (UTC)."),
        status: z
          .enum(["pending", "shipped", "delivered"])
          .default("pending")
          .describe("Initial order status (default 'pending')."),
        items: z
          .array(
            z.object({
              productId: z.string().trim().min(1).max(64).describe("Existing product_id (e.g. 'prod_rice')."),
              quantity: z.number().int().min(1).max(10000).describe("Positive whole quantity (1–10000)."),
            }),
          )
          .min(1)
          .max(20)
          .describe("1 to 20 order line items."),
      },
      annotations: {
        title: "Create Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      const { env, caller } = getStore();
      const dateStr = orderDate ?? new Date().toISOString().slice(0, 10);
      const orderId = `ord_${crypto.randomUUID().slice(0, 8)}`;

      const outcome = await forTenant(env, caller.orgId, async (tx) => {
        // Identical "not found" error whether the row is missing or belongs to another company (lesson 19.10).
        const custRows = await tx.query(
          `SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2`,
          [caller.orgId, customerId],
        );
        if (custRows.length === 0) {
          return { ok: false as const, message: `Customer "${customerId}" was not found.` };
        }

        const resolvedLines: Array<{
          lineNo: number;
          productId: string;
          productName: string;
          quantity: number;
          unitPrice: number;
        }> = [];

        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const prodRows = await tx.query(
            `SELECT product_id, name, list_price::float8 AS list_price
             FROM products WHERE org_id = $1 AND product_id = $2`,
            [caller.orgId, item.productId],
          );
          if (prodRows.length === 0) {
            return { ok: false as const, message: `Product "${item.productId}" was not found.` };
          }
          resolvedLines.push({
            lineNo: i + 1,
            productId: String(prodRows[0].product_id),
            productName: String(prodRows[0].name),
            quantity: item.quantity,
            unitPrice: Number(prodRows[0].list_price),
          });
        }

        await tx.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4::date, $5)`,
          [caller.orgId, orderId, customerId, dateStr, status],
        );

        let orderTotal = 0;
        for (const line of resolvedLines) {
          orderTotal += line.quantity * line.unitPrice;
          await tx.query(
            `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [caller.orgId, orderId, line.lineNo, line.productId, line.quantity, line.unitPrice],
          );
        }

        return {
          ok: true as const,
          orderId,
          customerId,
          customerName: String(custRows[0].name),
          orderDate: dateStr,
          status,
          items: resolvedLines,
          orderTotal: Math.round(orderTotal * 100) / 100,
        };
      });

      if (!outcome.ok) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: outcome.message }],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Created order ${outcome.orderId} for ${outcome.customerName} on ${outcome.orderDate} ` +
              `(${outcome.items.length} item(s), total: ${outcome.orderTotal}, status: ${outcome.status}).`,
          },
        ],
        structuredContent: outcome,
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer one of ten fixed, parameterized business questions against the signed-in company's " +
        "normalized 3NF sales tables. Never accepts raw SQL.",
      inputSchema: {
        question: z.enum(BUSINESS_QUESTIONS).describe("Named business question to run."),
      },
      annotations: {
        title: "Answer Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ question }) => {
      const { env, caller } = getStore();
      const spec = QUESTION_SQL[question];
      const rows = await forTenant(env, caller.orgId, (tx) => tx.query(spec.sql, [caller.orgId]));

      return {
        content: [
          {
            type: "text" as const,
            text: `${spec.label} (${rows.length} row(s)):\n${summarizeRows(rows)}`,
          },
        ],
        structuredContent: { question, label: spec.label, rowCount: rows.length, rows },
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

          const tokenOrgId =
            typeof claims.org_id === "string" && claims.org_id.length > 0
              ? claims.org_id
              : await getDefaultOrgForUser(env.AUTH_DB, userId);

          if (!tokenOrgId) {
            return new Response(
              JSON.stringify({ error: "forbidden", error_description: "No company workspace assigned." }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          const membership = await getMembership(env.AUTH_DB, userId, tokenOrgId);
          if (!membership) {
            return new Response(
              JSON.stringify({ error: "forbidden", error_description: "Membership revoked." }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          const caller: CallerContext = {
            userId,
            orgId: tokenOrgId,
            role: membership.role,
            email: typeof claims.email === "string" ? claims.email : undefined,
          };

          return requestStorage.run({ env, caller }, () => mcp(req, env, ctx));
        },
        { resource, issuer: `${origin}/api/auth` },
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
