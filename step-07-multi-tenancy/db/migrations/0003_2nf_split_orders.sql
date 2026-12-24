-- Migration 0003: Second Normal Form (2NF)
-- Rule: Every non-key column must depend on the ENTIRE composite key (order_id, line_no),
--       not just part of it (order_id alone).
-- Fix: Move order-level facts (date, status, customer_*) into staging.orders_2nf.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  order_id        text PRIMARY KEY,
  order_date      date NOT NULL,
  order_status    text NOT NULL,
  customer_id     text NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL
);

CREATE TABLE IF NOT EXISTS staging.order_lines_2nf (
  order_id       text NOT NULL REFERENCES staging.orders_2nf (order_id),
  line_no        integer NOT NULL,
  product_name   text NOT NULL,
  category_name  text NOT NULL,
  unit_price     numeric(10, 2) NOT NULL,
  quantity       integer NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

-- Pick the earliest line's customer_city per order so each order has one row.
INSERT INTO staging.orders_2nf (
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (order_id)
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
FROM staging.sales_lines_1nf
ORDER BY order_id, line_no
ON CONFLICT (order_id) DO NOTHING;

INSERT INTO staging.order_lines_2nf (
  order_id, line_no, product_name, category_name, unit_price, quantity
)
SELECT
  order_id, line_no, product_name, category_name, unit_price, quantity
FROM staging.sales_lines_1nf
ON CONFLICT (order_id, line_no) DO NOTHING;
