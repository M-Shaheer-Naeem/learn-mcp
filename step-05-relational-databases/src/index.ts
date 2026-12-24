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
import { type DbClient, createNeonClient } from "./db";
import { renderConsentPage, renderHomePage, renderSignInPage } from "./pages";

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

const COMPARE_CHECKS = [
  "customer_cities",
  "non_atomic_products",
  "total_revenue",
] as const;

type CompareCheck = (typeof COMPARE_CHECKS)[number];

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
      GROUP BY 1
      ORDER BY 1
    `,
  },
  top_products: {
    label: "Top products by revenue (excluding cancelled orders)",
    sql: `
      SELECT
        p.name AS product,
        c.name AS category,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.name, c.name
      ORDER BY revenue DESC
      LIMIT 10
    `,
  },
  best_customers: {
    label: "Best customers by spend (excluding cancelled orders)",
    sql: `
      SELECT
        cu.name AS customer,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS orders,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.name, cu.city
      ORDER BY revenue DESC
      LIMIT 10
    `,
  },
  revenue_by_category: {
    label: "Revenue by product category",
    sql: `
      SELECT
        c.name AS category,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM categories c
      JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
      JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE c.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY c.name
      ORDER BY revenue DESC
    `,
  },
  revenue_by_city: {
    label: "Revenue by customer city (normalized 3NF)",
    sql: `
      SELECT
        cu.city,
        COUNT(DISTINCT cu.customer_id)::int AS customers,
        COUNT(DISTINCT o.order_id)::int AS orders,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.city
      ORDER BY revenue DESC
    `,
  },
  average_order_value: {
    label: "Average order value (excluding cancelled orders)",
    sql: `
      WITH order_totals AS (
        SELECT
          o.order_id,
          SUM(oi.quantity * oi.unit_price) AS order_total
        FROM orders o
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND o.status <> 'cancelled'
        GROUP BY o.order_id
      )
      SELECT
        COUNT(*)::int AS orders,
        ROUND(AVG(order_total), 2)::float8 AS avg_order_value,
        ROUND(MIN(order_total), 2)::float8 AS min_order_value,
        ROUND(MAX(order_total), 2)::float8 AS max_order_value
      FROM order_totals
    `,
  },
  repeat_customers: {
    label: "Repeat customers (2 or more orders)",
    sql: `
      SELECT
        cu.name AS customer,
        cu.city,
        COUNT(o.order_id)::int AS order_count
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.name, cu.city
      HAVING COUNT(o.order_id) >= 2
      ORDER BY order_count DESC, cu.name ASC
    `,
  },
  order_status_breakdown: {
    label: "Order count and value by status",
    sql: `
      SELECT
        o.status,
        COUNT(DISTINCT o.order_id)::int AS orders,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.status
      ORDER BY orders DESC
    `,
  },
  price_history_check: {
    label: "Sold price vs. current catalog list_price (shows why unit_price is copied on purpose)",
    sql: `
      SELECT
        p.name AS product,
        o.order_id,
        o.order_date::text AS order_date,
        oi.unit_price::float8 AS sold_price,
        p.list_price::float8 AS current_list_price,
        ROUND(p.list_price - oi.unit_price, 2)::float8 AS price_diff
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1 AND oi.unit_price <> p.list_price
      ORDER BY o.order_date ASC
    `,
  },
  largest_orders: {
    label: "Top 5 largest orders by total value",
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        cu.name AS customer,
        o.status,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, cu.name, o.status
      ORDER BY order_total DESC
      LIMIT 5
    `,
  },
};

interface RequestStore {
  env: Env;
  caller: CallerContext;
  db: DbClient;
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

// Build a fresh McpServer on every request. All tools are read-only and run
// fixed, parameterized SQL scoped strictly to caller.orgId — never SQL from the model.
function createServer() {
  const server = new McpServer({
    name: "stockroom-sales",
    version: "0.5.0",
  });

  server.registerTool(
    "describe_schema",
    {
      description:
        "Inspect the normalized 3NF Stockroom sales database schema (tables, columns, types, " +
        "primary keys, and foreign keys) plus the legacy staging.flat_sales table. " +
        "Use this when the user asks how the database is structured or why it was normalized.",
      inputSchema: {},
      annotations: {
        title: "Describe Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const { db } = getStore();
      const columns = await db.query(`
        SELECT
          table_schema,
          table_name,
          column_name,
          data_type,
          is_nullable
        FROM information_schema.columns
        WHERE (table_schema = 'public' AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items'))
           OR (table_schema = 'staging' AND table_name = 'flat_sales')
        ORDER BY table_schema, table_name, ordinal_position
      `);

      const keys = await db.query(`
        SELECT
          tc.table_name,
          tc.constraint_type,
          tc.constraint_name,
          string_agg(kcu.column_name, ', ' ORDER BY kcu.ordinal_position) AS columns
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
         AND tc.table_schema = kcu.table_schema
        WHERE tc.table_schema = 'public'
          AND tc.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
          AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
        GROUP BY tc.table_name, tc.constraint_type, tc.constraint_name
        ORDER BY tc.table_name, tc.constraint_type
      `);

      const grouped: Record<string, Array<{ column: string; type: string; nullable: boolean }>> = {};
      for (const row of columns) {
        const key = `${String(row.table_schema)}.${String(row.table_name)}`;
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push({
          column: String(row.column_name),
          type: String(row.data_type),
          nullable: row.is_nullable === "YES",
        });
      }

      const tableLines = Object.entries(grouped).map(
        ([tbl, cols]) => `- ${tbl}: ${cols.map((c) => `${c.column} (${c.type})`).join(", ")}`,
      );

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Stockroom sales database schema:\n${tableLines.join("\n")}\n\n` +
              `Key design rule: every 3NF table includes org_id in its PRIMARY KEY and FOREIGN KEYs ` +
              `so one company's row can never reference another's. order_items.unit_price is copied ` +
              `on purpose to preserve historical sale prices.`,
          },
        ],
        structuredContent: {
          tables: grouped,
          constraints: keys,
        },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer one of ten fixed, parameterized business questions against the signed-in company's " +
        "normalized 3NF sales tables in Neon Postgres. Never accepts raw SQL.",
      inputSchema: {
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named question to run: monthly_revenue, top_products, best_customers, revenue_by_category, " +
              "revenue_by_city, average_order_value, repeat_customers, order_status_breakdown, " +
              "price_history_check, or largest_orders.",
          ),
      },
      annotations: {
        title: "Answer Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ question }) => {
      const { db, caller } = getStore();
      const spec = QUESTION_SQL[question];
      const rows = await db.query(spec.sql, [caller.orgId]);

      const hint =
        rows.length === 0
          ? "\n\nNo sales rows exist for your company workspace yet. Seed sample data with: npm run db:seed -- " +
            caller.orgId
          : "";

      return {
        content: [
          {
            type: "text" as const,
            text: `${spec.label} (${rows.length} row${rows.length === 1 ? "" : "s"}):\n${summarizeRows(rows)}${hint}`,
          },
        ],
        structuredContent: {
          question,
          label: spec.label,
          orgId: caller.orgId,
          rowCount: rows.length,
          rows,
        },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      description:
        "Compare the messy flat staging.flat_sales spreadsheet against the normalized 3NF tables " +
        "to expose data anomalies (inconsistent customer cities, multi-product cells breaking 1NF, " +
        "or revenue differences).",
      inputSchema: {
        check: z
          .enum(COMPARE_CHECKS)
          .default("customer_cities")
          .describe(
            "Comparison to run: 'customer_cities' (update anomaly), 'non_atomic_products' (1NF violation), " +
              "or 'total_revenue' (flat vs. normalized).",
          ),
      },
      annotations: {
        title: "Compare Database Designs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ check }) => {
      const { db, caller } = getStore();

      if (check === "customer_cities") {
        const flatRows = await db.query(`
          SELECT
            customer_id,
            customer_name,
            array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities,
            COUNT(DISTINCT customer_city)::int AS distinct_cities
          FROM staging.flat_sales
          GROUP BY customer_id, customer_name
          HAVING COUNT(DISTINCT customer_city) > 1
          ORDER BY customer_name
        `);

        const normalizedRows = await db.query(
          `SELECT customer_id, name AS customer_name, city FROM customers WHERE org_id = $1 ORDER BY name`,
          [caller.orgId],
        );

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Update anomaly check (customer cities):\n` +
                `Flat spreadsheet (staging.flat_sales) rows with >1 city for the same customer:\n${summarizeRows(flatRows)}\n\n` +
                `Normalized 3NF (customers table for your org — one city per customer):\n${summarizeRows(normalizedRows)}`,
            },
          ],
          structuredContent: {
            check,
            flatAnomalies: flatRows,
            normalized: normalizedRows,
          },
        };
      }

      if (check === "non_atomic_products") {
        const flatRows = await db.query(`
          SELECT row_id, order_id, product_cell, quantity, unit_price::float8 AS unit_price
          FROM staging.flat_sales
          WHERE product_cell LIKE '%,%'
          ORDER BY row_id
        `);

        const normalizedRows = await db.query(
          `SELECT oi.order_id, oi.line_no, p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price
           FROM order_items oi
           JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           WHERE oi.org_id = $1
             AND oi.order_id IN (SELECT order_id FROM staging.flat_sales WHERE product_cell LIKE '%,%')
           ORDER BY oi.order_id, oi.line_no`,
          [caller.orgId],
        );

        return {
          content: [
            {
              type: "text" as const,
              text:
                `1NF violation check (multiple products in one cell):\n` +
                `Flat spreadsheet rows violating 1NF:\n${summarizeRows(flatRows)}\n\n` +
                `Normalized 3NF order_items rows (one atomic product per row):\n${summarizeRows(normalizedRows)}`,
            },
          ],
          structuredContent: {
            check,
            flatViolations: flatRows,
            normalized: normalizedRows,
          },
        };
      }

      // total_revenue comparison
      const flatTotal = await db.query(`
        SELECT ROUND(SUM(quantity * unit_price), 2)::float8 AS flat_revenue,
               COUNT(*)::int AS flat_rows
        FROM staging.flat_sales
        WHERE order_status <> 'cancelled'
      `);
      const normalizedTotal = await db.query(
        `SELECT ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS normalized_revenue,
                COUNT(oi.*)::int AS normalized_lines
         FROM order_items oi
         JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE oi.org_id = $1 AND o.status <> 'cancelled'`,
        [caller.orgId],
      );

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Revenue comparison (excluding cancelled orders):\n` +
              `- Flat staging.flat_sales: ${JSON.stringify(flatTotal[0] ?? {})}\n` +
              `- Normalized 3NF (your org): ${JSON.stringify(normalizedTotal[0] ?? {})}\n` +
              `Multi-product cells in the flat table assign one combined price/quantity to multiple products, distorting totals and per-product reporting.`,
          },
        ],
        structuredContent: {
          check,
          flat: flatTotal[0] ?? null,
          normalized: normalizedTotal[0] ?? null,
        },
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

    if (path === "/") {
      return renderHomePage(origin);
    }
    if (path === "/sign-in") {
      return renderSignInPage();
    }
    if (path === "/consent") {
      return renderConsentPage(url.searchParams);
    }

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
              JSON.stringify({
                error: "forbidden",
                error_description: "User does not belong to any company workspace.",
              }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          const membership = await getMembership(env.AUTH_DB, userId, tokenOrgId);
          if (!membership) {
            return new Response(
              JSON.stringify({
                error: "forbidden",
                error_description: "Membership in this company workspace has been revoked.",
              }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          const caller: CallerContext = {
            userId,
            orgId: tokenOrgId,
            role: membership.role,
            email: typeof claims.email === "string" ? claims.email : undefined,
          };

          const db = createNeonClient(env.NEON_URL);
          return requestStorage.run({ env, caller, db }, () => mcp(req, env, ctx));
        },
        {
          resource,
          issuer: `${origin}/api/auth`,
        },
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
