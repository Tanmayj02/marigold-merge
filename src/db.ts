import pg from "pg";
import { config } from "./config.js";

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

const TENANT_TABLES = [
  "ingest_runs", "raw_member_records", "raw_claims", "rejected_rows", "golden_members",
  "member_xref", "review_queue", "contact_outcomes", "audit_log",
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (tenant_id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS ingest_runs (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL REFERENCES tenants,
  source text NOT NULL, label text, payload_sha256 text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  status text NOT NULL DEFAULT 'running',
  rows_received int NOT NULL DEFAULT 0, rows_new int NOT NULL DEFAULT 0,
  rows_duplicate int NOT NULL DEFAULT 0, rows_rejected int NOT NULL DEFAULT 0, error text);
CREATE INDEX IF NOT EXISTS ingest_runs_tenant_started ON ingest_runs (tenant_id, started_at DESC);
CREATE TABLE IF NOT EXISTS raw_member_records (
  tenant_id text NOT NULL REFERENCES tenants, member_id text NOT NULL, content_hash text NOT NULL,
  snapshot_date date NOT NULL, record jsonb NOT NULL, payload jsonb NOT NULL,
  first_run_id uuid NOT NULL, ingested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, member_id, content_hash));
ALTER TABLE raw_member_records ADD COLUMN IF NOT EXISTS schema_version int NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS raw_claims (
  tenant_id text NOT NULL REFERENCES tenants, claim_key text NOT NULL, member_id text NOT NULL,
  record jsonb NOT NULL, payload jsonb NOT NULL, first_run_id uuid NOT NULL,
  ingested_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, claim_key));
CREATE TABLE IF NOT EXISTS rejected_rows (
  id bigserial PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants, run_id uuid NOT NULL,
  source text NOT NULL, row_ref text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS golden_members (
  tenant_id text NOT NULL REFERENCES tenants, golden_id text NOT NULL,
  care_manager text, status text NOT NULL, record jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, golden_id));
CREATE INDEX IF NOT EXISTS golden_members_cm ON golden_members (tenant_id, care_manager, status);
CREATE TABLE IF NOT EXISTS member_xref (
  tenant_id text NOT NULL REFERENCES tenants, member_id text NOT NULL, golden_id text NOT NULL,
  PRIMARY KEY (tenant_id, member_id));
CREATE TABLE IF NOT EXISTS review_queue (
  tenant_id text NOT NULL REFERENCES tenants, member_id_a text NOT NULL, member_id_b text NOT NULL,
  reason text NOT NULL, PRIMARY KEY (tenant_id, member_id_a, member_id_b));
CREATE TABLE IF NOT EXISTS contact_outcomes (
  outcome_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id text NOT NULL REFERENCES tenants,
  member_id text NOT NULL, golden_id_at_write text NOT NULL, outcome text NOT NULL,
  contacted_at timestamptz NOT NULL, note text, idempotency_key text NOT NULL, actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (tenant_id, idempotency_key));
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants, at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL, action text NOT NULL, entity text, detail jsonb);
`;

/** Defence in depth: every query filters by tenant_id in SQL, and RLS enforces it again in the database. */
function rlsSql(t: string) {
  return `
ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = '${t}' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON ${t}
      USING (tenant_id = current_setting('app.tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
  END IF;
END $$;`;
}

export async function migrate(tenants: string[]): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(424242)");
    await c.query(SCHEMA);
    for (const t of TENANT_TABLES) await c.query(rlsSql(t));
    for (const t of tenants) await c.query("INSERT INTO tenants (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING", [t]);
  } finally {
    await c.query("SELECT pg_advisory_unlock(424242)").catch(() => {});
    c.release();
  }
}

/** Run fn in a transaction bound to one tenant (sets app.tenant_id for RLS). */
export async function withTenant<T>(tenantId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
