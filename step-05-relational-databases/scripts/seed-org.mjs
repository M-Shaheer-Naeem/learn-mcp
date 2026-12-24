import { neon } from "@neondatabase/serverless";

const databaseUrl = process.env.NEON_URL;
const targetOrgId = process.argv[2]?.trim();

if (!databaseUrl) {
  console.error("Missing NEON_URL environment variable.");
  process.exit(1);
}
if (!targetOrgId) {
  console.error("Usage: npm run db:seed -- <org_id>");
  process.exit(1);
}

const sql = neon(databaseUrl);

console.log(`Copying org_demo sample sales data into ${targetOrgId}...`);

await sql.query(
  `INSERT INTO customers (org_id, customer_id, name, email, city)
   SELECT $1, customer_id, name, email, city
   FROM customers WHERE org_id = 'org_demo'
   ON CONFLICT (org_id, customer_id) DO NOTHING`,
  [targetOrgId],
);

await sql.query(
  `INSERT INTO categories (org_id, category_id, name)
   SELECT $1, category_id, name
   FROM categories WHERE org_id = 'org_demo'
   ON CONFLICT (org_id, category_id) DO NOTHING`,
  [targetOrgId],
);

await sql.query(
  `INSERT INTO products (org_id, product_id, category_id, name, list_price)
   SELECT $1, product_id, category_id, name, list_price
   FROM products WHERE org_id = 'org_demo'
   ON CONFLICT (org_id, product_id) DO NOTHING`,
  [targetOrgId],
);

await sql.query(
  `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
   SELECT $1, order_id, customer_id, order_date, status
   FROM orders WHERE org_id = 'org_demo'
   ON CONFLICT (org_id, order_id) DO NOTHING`,
  [targetOrgId],
);

await sql.query(
  `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
   SELECT $1, order_id, line_no, product_id, quantity, unit_price
   FROM order_items WHERE org_id = 'org_demo'
   ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
  [targetOrgId],
);

console.log(`Done seeding ${targetOrgId}.`);
