-- Migration 0005: Forced Row-Level Security (RLS) and Least-Privilege Role
-- Implements book lessons 19.8, 19.9, and 19.10:
--   1. Dedicated connector role (stockroom_app): no SUPERUSER, no CREATEDB,
--      no CREATEROLE, no BYPASSRLS, no DDL, no TRUNCATE.
--   2. ENABLE and FORCE ROW LEVEL SECURITY on every business table so policies
--      apply even to the table owner.
--   3. USING + WITH CHECK against current_setting('app.tenant_id', true), which
--      returns NULL when unset -> fails closed (0 rows visible, writes rejected).
--   4. Revoke TRUNCATE (RLS does not apply to TRUNCATE).
--   5. Revoke staging.* and schema_migrations access from stockroom_app.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_app NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Allow the connector role to read/write business tables only (no DDL, no TRUNCATE).
GRANT USAGE ON SCHEMA public TO stockroom_app;
REVOKE CREATE ON SCHEMA public FROM stockroom_app;
REVOKE ALL ON SCHEMA staging FROM stockroom_app;

REVOKE TRUNCATE ON TABLE customers, categories, products, orders, order_items FROM PUBLIC;
REVOKE TRUNCATE ON TABLE customers, categories, products, orders, order_items FROM stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE customers, categories, products, orders, order_items TO stockroom_app;

-- Force RLS on every business table.
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;

-- Policies: USING filters reads/updates/deletes; WITH CHECK rejects writes for another org.
-- NULLIF(..., '') ensures an empty string also fails closed.
DROP POLICY IF EXISTS tenant_isolation ON customers;
CREATE POLICY tenant_isolation ON customers
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON categories;
CREATE POLICY tenant_isolation ON categories
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON orders;
CREATE POLICY tenant_isolation ON orders
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON order_items;
CREATE POLICY tenant_isolation ON order_items
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
