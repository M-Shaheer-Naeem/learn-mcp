-- Migration 0001: Staging flat sales spreadsheet (intentionally unnormalized)
-- Mirrors a typical messy customer spreadsheet exported from Excel:
--   - Repeats customer name, email, and city on every order line
--   - Repeats product name, category, and price on every order line
--   - Contains multi-product cells (violates 1NF)
--   - Contains an update anomaly (Karachi Foods appears as both "Karachi" and "Karachi South")
--   - Contains a mid-year price inconsistency for Basmati Rice 5kg

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id          integer PRIMARY KEY,
  order_id        text NOT NULL,
  order_date      date NOT NULL,
  order_status    text NOT NULL,
  customer_id     text NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,
  product_cell    text NOT NULL,
  category_name   text NOT NULL,
  unit_price      numeric(10, 2) NOT NULL,
  quantity        integer NOT NULL
);

INSERT INTO staging.flat_sales (
  row_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_cell, category_name, unit_price, quantity
) VALUES
  (1,  'ord_1001', '2026-01-12', 'delivered', 'cust_01', 'Karachi Foods',        'ali@karachifoods.pk',       'Karachi',       'Basmati Rice 5kg',        'Grains',    1850.00, 10),
  (2,  'ord_1001', '2026-01-12', 'delivered', 'cust_01', 'Karachi Foods',        'ali@karachifoods.pk',       'Karachi',       'Cooking Oil 5L',          'Oils',      2400.00, 5),
  (3,  'ord_1002', '2026-02-04', 'delivered', 'cust_02', 'Lahore Traders',       'sana@lahoretraders.pk',     'Lahore',        'Wheat Flour 10kg',        'Grains',    1450.00, 12),
  (4,  'ord_1003', '2026-03-19', 'delivered', 'cust_03', 'Islamabad Mart',       'omar@islamabadmart.pk',     'Islamabad',     'Black Tea 900g',          'Beverages', 1650.00, 8),
  (5,  'ord_1004', '2026-04-08', 'delivered', 'cust_01', 'Karachi Foods',        'ali@karachifoods.pk',       'Karachi South', 'Cooking Oil 5L, Sugar 2kg','Oils',     2400.00, 6),
  (6,  'ord_1005', '2026-05-15', 'delivered', 'cust_04', 'Faisalabad Wholesale', 'zain@faisalabadwh.pk',      'Faisalabad',    'White Sugar 5kg',         'Staples',    780.00, 20),
  (7,  'ord_1006', '2026-06-22', 'delivered', 'cust_05', 'Multan Grocers',       'hina@multangrocers.pk',     'Multan',        'Basmati Rice 5kg',        'Grains',    1950.00, 15),
  (8,  'ord_1007', '2026-07-09', 'delivered', 'cust_02', 'Lahore Traders',       'sana@lahoretraders.pk',     'Lahore',        'Red Lentils 1kg',         'Pulses',     340.00, 30),
  (9,  'ord_1008', '2026-08-18', 'shipped',   'cust_03', 'Islamabad Mart',       'omar@islamabadmart.pk',     'Islamabad',     'Cooking Oil 5L',          'Oils',      2450.00, 10),
  (10, 'ord_1009', '2026-09-05', 'delivered', 'cust_01', 'Karachi Foods',        'ali@karachifoods.pk',       'Karachi',       'Black Tea 900g, Milk 1L', 'Beverages', 1650.00, 7),
  (11, 'ord_1010', '2026-10-14', 'shipped',   'cust_04', 'Faisalabad Wholesale', 'zain@faisalabadwh.pk',      'Faisalabad',    'Basmati Rice 5kg',        'Grains',    1950.00, 18),
  (12, 'ord_1011', '2026-11-02', 'pending',   'cust_05', 'Multan Grocers',       'hina@multangrocers.pk',     'Multan',        'Wheat Flour 10kg',        'Grains',    1500.00, 14),
  (13, 'ord_1012', '2026-11-28', 'cancelled', 'cust_02', 'Lahore Traders',       'sana@lahoretraders.pk',     'Lahore',        'White Sugar 5kg',         'Staples',    800.00, 10),
  (14, 'ord_1013', '2026-12-06', 'delivered', 'cust_01', 'Karachi Foods',        'ali@karachifoods.pk',       'Karachi South', 'Chickpeas 1kg',           'Pulses',     420.00, 25),
  (15, 'ord_1014', '2026-12-15', 'pending',   'cust_03', 'Islamabad Mart',       'omar@islamabadmart.pk',     'Islamabad',     'Basmati Rice 5kg',        'Grains',    1950.00, 9)
ON CONFLICT (row_id) DO NOTHING;
