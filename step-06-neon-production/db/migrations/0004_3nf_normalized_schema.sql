-- Migration 0004: Third Normal Form (3NF) + Multi-Tenant Composite Keys
-- Rule: No non-key column depends on another non-key column.
--   - customer_name/email/city depend on customer_id -> customers table
--   - category_name depends on category_id -> categories table
--   - product_name/list_price/category_id depend on product_id -> products table
-- Deliberate copy: order_items.unit_price stores the SALE price at the time of order
-- so changing products.list_price later never rewrites historical revenue.
-- Multi-tenancy: Every business row carries org_id, and every PK/FK includes org_id
-- so no row can ever point at another company's row.

CREATE TABLE IF NOT EXISTS customers (
  org_id         text NOT NULL,
  customer_id    text NOT NULL,
  name           text NOT NULL,
  email          text NOT NULL,
  city           text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS categories (
  org_id         text NOT NULL,
  category_id    text NOT NULL,
  name           text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id         text NOT NULL,
  product_id     text NOT NULL,
  category_id    text NOT NULL,
  name           text NOT NULL,
  list_price     numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS orders (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  customer_id    text NOT NULL,
  order_date     date NOT NULL,
  status         text NOT NULL CHECK (status IN ('pending', 'shipped', 'delivered', 'cancelled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS order_items (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  line_no        integer NOT NULL CHECK (line_no > 0),
  product_id     text NOT NULL,
  quantity       integer NOT NULL CHECK (quantity > 0),
  -- Copy on purpose: price charged at the time of sale.
  unit_price     numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Seed canonical demo company (`org_demo`) with clean 3NF records.
INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
  ('org_demo', 'cust_01', 'Karachi Foods',        'ali@karachifoods.pk',   'Karachi'),
  ('org_demo', 'cust_02', 'Lahore Traders',       'sana@lahoretraders.pk', 'Lahore'),
  ('org_demo', 'cust_03', 'Islamabad Mart',       'omar@islamabadmart.pk', 'Islamabad'),
  ('org_demo', 'cust_04', 'Faisalabad Wholesale', 'zain@faisalabadwh.pk',  'Faisalabad'),
  ('org_demo', 'cust_05', 'Multan Grocers',       'hina@multangrocers.pk', 'Multan')
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO categories (org_id, category_id, name) VALUES
  ('org_demo', 'cat_grains',    'Grains'),
  ('org_demo', 'cat_oils',      'Oils'),
  ('org_demo', 'cat_beverages', 'Beverages'),
  ('org_demo', 'cat_staples',   'Staples'),
  ('org_demo', 'cat_pulses',    'Pulses'),
  ('org_demo', 'cat_dairy',     'Dairy')
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES
  ('org_demo', 'prod_rice',    'cat_grains',    'Basmati Rice 5kg', 1950.00),
  ('org_demo', 'prod_flour',   'cat_grains',    'Wheat Flour 10kg', 1500.00),
  ('org_demo', 'prod_oil',     'cat_oils',      'Cooking Oil 5L',   2450.00),
  ('org_demo', 'prod_tea',     'cat_beverages', 'Black Tea 900g',   1650.00),
  ('org_demo', 'prod_sugar2',  'cat_staples',   'Sugar 2kg',         320.00),
  ('org_demo', 'prod_sugar5',  'cat_staples',   'White Sugar 5kg',   800.00),
  ('org_demo', 'prod_lentils', 'cat_pulses',    'Red Lentils 1kg',   340.00),
  ('org_demo', 'prod_chana',   'cat_pulses',    'Chickpeas 1kg',     420.00),
  ('org_demo', 'prod_milk',    'cat_dairy',     'Milk 1L',           230.00)
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES
  ('org_demo', 'ord_1001', 'cust_01', '2026-01-12', 'delivered'),
  ('org_demo', 'ord_1002', 'cust_02', '2026-02-04', 'delivered'),
  ('org_demo', 'ord_1003', 'cust_03', '2026-03-19', 'delivered'),
  ('org_demo', 'ord_1004', 'cust_01', '2026-04-08', 'delivered'),
  ('org_demo', 'ord_1005', 'cust_04', '2026-05-15', 'delivered'),
  ('org_demo', 'ord_1006', 'cust_05', '2026-06-22', 'delivered'),
  ('org_demo', 'ord_1007', 'cust_02', '2026-07-09', 'delivered'),
  ('org_demo', 'ord_1008', 'cust_03', '2026-08-18', 'shipped'),
  ('org_demo', 'ord_1009', 'cust_01', '2026-09-05', 'delivered'),
  ('org_demo', 'ord_1010', 'cust_04', '2026-10-14', 'shipped'),
  ('org_demo', 'ord_1011', 'cust_05', '2026-11-02', 'pending'),
  ('org_demo', 'ord_1012', 'cust_02', '2026-11-28', 'cancelled'),
  ('org_demo', 'ord_1013', 'cust_01', '2026-12-06', 'delivered'),
  ('org_demo', 'ord_1014', 'cust_03', '2026-12-15', 'pending')
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES
  ('org_demo', 'ord_1001', 1, 'prod_rice',    10, 1850.00),
  ('org_demo', 'ord_1001', 2, 'prod_oil',      5, 2400.00),
  ('org_demo', 'ord_1002', 1, 'prod_flour',   12, 1450.00),
  ('org_demo', 'ord_1003', 1, 'prod_tea',      8, 1650.00),
  ('org_demo', 'ord_1004', 1, 'prod_oil',      6, 2400.00),
  ('org_demo', 'ord_1004', 2, 'prod_sugar2',   6,  320.00),
  ('org_demo', 'ord_1005', 1, 'prod_sugar5',  20,  780.00),
  ('org_demo', 'ord_1006', 1, 'prod_rice',    15, 1950.00),
  ('org_demo', 'ord_1007', 1, 'prod_lentils', 30,  340.00),
  ('org_demo', 'ord_1008', 1, 'prod_oil',     10, 2450.00),
  ('org_demo', 'ord_1009', 1, 'prod_tea',      7, 1650.00),
  ('org_demo', 'ord_1009', 2, 'prod_milk',     7,  230.00),
  ('org_demo', 'ord_1010', 1, 'prod_rice',    18, 1950.00),
  ('org_demo', 'ord_1011', 1, 'prod_flour',   14, 1500.00),
  ('org_demo', 'ord_1012', 1, 'prod_sugar5',  10,  800.00),
  ('org_demo', 'ord_1013', 1, 'prod_chana',   25,  420.00),
  ('org_demo', 'ord_1014', 1, 'prod_rice',     9, 1950.00)
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
