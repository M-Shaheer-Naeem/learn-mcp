-- Migration 0002: First Normal Form (1NF)
-- Rule: Every cell holds one atomic value; no repeating groups like "Oil, Sugar".
-- Breaks down staging.flat_sales.product_cell into one row per product line.

CREATE TABLE IF NOT EXISTS staging.sales_lines_1nf (
  order_id        text NOT NULL,
  line_no         integer NOT NULL,
  order_date      date NOT NULL,
  order_status    text NOT NULL,
  customer_id     text NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,
  product_name    text NOT NULL,
  category_name   text NOT NULL,
  unit_price      numeric(10, 2) NOT NULL,
  quantity        integer NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO staging.sales_lines_1nf (
  order_id, line_no, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_name, category_name, unit_price, quantity
)
SELECT
  expanded.order_id,
  ROW_NUMBER() OVER (PARTITION BY expanded.order_id ORDER BY expanded.row_id, expanded.part_ord)::integer AS line_no,
  expanded.order_date,
  expanded.order_status,
  expanded.customer_id,
  expanded.customer_name,
  expanded.customer_email,
  expanded.customer_city,
  TRIM(expanded.product_part) AS product_name,
  expanded.category_name,
  expanded.unit_price,
  expanded.quantity
FROM (
  SELECT
    f.*,
    p.product_part,
    p.part_ord
  FROM staging.flat_sales f,
  LATERAL unnest(string_to_array(f.product_cell, ',')) WITH ORDINALITY AS p(product_part, part_ord)
) AS expanded
ON CONFLICT (order_id, line_no) DO NOTHING;
