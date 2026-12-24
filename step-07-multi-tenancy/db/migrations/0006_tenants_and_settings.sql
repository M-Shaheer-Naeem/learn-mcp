-- Migration 0006: Tenants registry and per-company settings (with forced RLS)
-- Implements Step 07 multi-tenancy:
--   - `tenants`: maps each company org_id to its isolation tier ('shared' or 'enterprise')
--     and database binding name ('HYPERDRIVE' or 'ENTERPRISE_HYPERDRIVE').
--   - `company_settings`: per-company currency, fiscal year start month, and sales threshold,
--     enforced with forced RLS and cached in Workers KV under org:<orgId>:settings.

CREATE TABLE IF NOT EXISTS tenants (
  org_id       text PRIMARY KEY,
  tier         text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  db_binding   text NOT NULL DEFAULT 'HYPERDRIVE',
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS company_settings (
  org_id                   text PRIMARY KEY,
  currency                 text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month  integer NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold          numeric(12, 2) NOT NULL DEFAULT 50000.00 CHECK (sales_threshold >= 0),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- Least-privilege grants (no TRUNCATE, no DDL).
REVOKE TRUNCATE ON TABLE tenants, company_settings FROM PUBLIC;
REVOKE TRUNCATE ON TABLE tenants, company_settings FROM stockroom_app;
GRANT SELECT, INSERT, UPDATE ON TABLE tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE company_settings TO stockroom_app;

-- Force RLS on company_settings (same fail-closed policy as all business tables).
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON company_settings;
CREATE POLICY tenant_isolation ON company_settings
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Register demo org as shared tier.
INSERT INTO tenants (org_id, tier, db_binding)
VALUES ('org_demo', 'shared', 'HYPERDRIVE')
ON CONFLICT (org_id) DO NOTHING;

INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
VALUES ('org_demo', 'PKR', 7, 50000.00)
ON CONFLICT (org_id) DO NOTHING;
