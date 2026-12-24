Live URL: https://learn-mcp-step-05.lean-mcp-shaheer.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon — NOTES

Moves Stockroom's business data from Workers KV notes into **Neon serverless Postgres** while keeping **Cloudflare D1** strictly for Better Auth sign-in data (using a dedicated `learn-mcp-step-05-auth` D1 database so its encrypted `jwks` always matches Step 05's `BETTER_AUTH_SECRET`). New sign-ups automatically receive a copy of `org_demo`'s 3NF sales data in their personal workspace.

## 1NF → 2NF → 3NF Walkthrough

### Starting point: `staging.flat_sales` (`db/migrations/0001_staging_flat_sales.sql`)
A flat spreadsheet with one row per order line that repeats customer name/email/city and product details on every row. It suffers from all three classic anomalies:
- **Update anomaly:** Karachi Foods appears as `"Karachi"` on some rows and `"Karachi South"` on others.
- **Insert anomaly:** You cannot add a new product or customer until they have an order.
- **Delete anomaly:** Deleting a customer's only order erases their name, email, and city completely.

### First Normal Form (1NF) — `db/migrations/0002_1nf_sales_lines.sql`
- **Rule:** Every cell holds one atomic value; no repeating groups.
- **Violation fixed:** `product_cell` contained comma-separated lists like `"Cooking Oil 5L, Sugar 2kg"` and `"Black Tea 900g, Milk 1L"`.
- **Result:** `staging.sales_lines_1nf` splits those into one row per product with primary key `(order_id, line_no)`.

### Second Normal Form (2NF) — `db/migrations/0003_2nf_split_orders.sql`
- **Rule:** In a table with a composite key, every non-key column must depend on the **whole** key `(order_id, line_no)`.
- **Violation fixed:** `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, and `customer_city` depend only on `order_id`.
- **Result:** Split into `staging.orders_2nf` and `staging.order_lines_2nf`.

### Third Normal Form (3NF) + Multi-Tenancy — `db/migrations/0004_3nf_normalized_schema.sql`
- **Rule:** No non-key column depends on another non-key column (each fact lives once).
- **Violations fixed:** Customer facts move to `customers`; category names move to `categories`; product names/list prices move to `products`.
- **Deliberate copy:** `order_items.unit_price` stores the price **at the time of sale**. Changing `products.list_price` later never rewrites historical revenue (verified by the `price_history_check` business question).
- **Multi-tenant keys:** Every table carries `org_id`, and every PRIMARY KEY and FOREIGN KEY includes `org_id` so one company's row can never reference another's.

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
  customers ||--o{ orders : places
  categories ||--o{ products : groups
  orders ||--o{ order_items : contains
  products ||--o{ order_items : sold_in

  customers {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }
  categories {
    text org_id PK
    text category_id PK
    text name
  }
  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name
    numeric list_price
  }
  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
  }
  order_items {
    text org_id PK
    text order_id PK,FK
    int line_no PK
    text product_id FK
    int quantity
    numeric unit_price
  }
```

## Read-only MCP tools (no raw SQL accepted from the model)

1. **`describe_schema`** — Lists normalized 3NF tables, columns, and PK/FK/UNIQUE constraints plus `staging.flat_sales`.
2. **`answer_business_question`** — Runs one of 10 fixed, parameterized queries strictly filtered by `WHERE org_id = $1` (caller's verified company): `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `order_status_breakdown`, `price_history_check`, `largest_orders`.
3. **`compare_designs`** — Compares `staging.flat_sales` against the 3NF tables (`customer_cities`, `non_atomic_products`, `total_revenue`).

## Manual Neon setup

1. Create a free project in the [Neon Console](https://console.neon.tech/) and create a branch named **`step-05`**.
2. Copy the branch's Postgres connection string (starts with `postgresql://...`).
3. Apply migrations to the `step-05` branch:
   ```powershell
   $env:NEON_URL = "postgresql://..."
   npm.cmd run db:migrate
   ```
4. Seed demo sales data into your own signed-in company (`org_id` from Step 04's D1 `member` table):
   ```powershell
   npm.cmd run db:seed -- <your_org_id>
   ```
5. Set Worker secrets & deploy:
   ```powershell
   npx.cmd wrangler secret put BETTER_AUTH_SECRET
   npx.cmd wrangler secret put NEON_URL
   npm.cmd run deploy
   ```

## Five prompts to test in Claude and ChatGPT

1. *"Describe our sales database schema and explain why `unit_price` is stored on `order_items`."*
2. *"What is our monthly revenue?"*
3. *"Which products are our top sellers?"*
4. *"Who are our best customers and which ones are repeat buyers?"*
5. *"Why did the old spreadsheet give Karachi Foods two different cities?"*
