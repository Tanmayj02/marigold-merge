import type pg from "pg";
import { config } from "./config.js";
import { withTenant } from "./db.js";
import { mergeAll, type OutcomeEvent } from "./domain/merge.js";
import { detectSchema, normalizeClaim, normalizeMember, normalizeMemberV2, sha256, canonicalJson, type ClaimRecord, type MemberRecord, type Result } from "./domain/normalize.js";
import { inc, setGauge } from "./metrics.js";

export interface IngestSummary {
  run_id: string; source: string; rows_received: number; rows_new: number; rows_duplicate: number;
  rows_rejected: number; golden_members: number; review_candidates: number;
}

export class BadPayload extends Error {}

/**
 * One ingest = one transaction, serialised per tenant by an advisory lock:
 *  raw rows are inserted with ON CONFLICT DO NOTHING on their content key (replays are no-ops),
 *  then golden records are rebuilt deterministically from *all* raw rows.
 * If anything fails the whole run rolls back, so a retry is always safe.
 */
export async function ingest(tenantId: string, source: "members" | "claims", payload: unknown, label: string, actor: string): Promise<IngestSummary> {
  // v1 = paginated envelope {snapshot_date, page, data:[...]}; v2 = bare array (or {data:[...]}). Rows may mix formats.
  const body = Array.isArray(payload) ? { data: payload } : payload;
  if (!body || typeof body !== "object" || !Array.isArray((body as { data?: unknown }).data)) {
    throw new BadPayload("payload must be an array of rows or an export object with a data array");
  }
  const p = body as { data: unknown[]; snapshot_date?: string; page?: number };
  const snap = typeof p.snapshot_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.snapshot_date) ? p.snapshot_date : null;
  return withTenant(tenantId, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tenantId]);
    const run = await c.query<{ run_id: string }>(
      "INSERT INTO ingest_runs (tenant_id, source, label, payload_sha256) VALUES ($1,$2,$3,$4) RETURNING run_id",
      [tenantId, source, label, sha256(canonicalJson(payload))],
    );
    const runId = run.rows[0].run_id;
    let fresh = 0, dup = 0, rejected = 0;
    for (const [i, row] of p.data.entries()) {
      const ref = source === "members" && p.page ? `page ${p.page} row ${i + 1}` : `row ${i + 1}`;
      let n: Result<MemberRecord | ClaimRecord>;
      if (source === "claims") n = normalizeClaim(row);
      else {
        const v = detectSchema(row);
        n = v === 2 ? normalizeMemberV2(row)
          : v === 1 ? (snap ? normalizeMember(row, snap) : { ok: false, reason: "v1_row_without_snapshot_date" })
          : { ok: false, reason: "unknown_member_schema" };
      }
      if (!n.ok) {
        rejected++;
        await c.query("INSERT INTO rejected_rows (tenant_id, run_id, source, row_ref, reason) VALUES ($1,$2,$3,$4,$5)", [tenantId, runId, source, ref, n.reason]);
        continue;
      }
      let r;
      if (source === "members") {
        const m = n.value as MemberRecord;
        r = await c.query(
          `INSERT INTO raw_member_records (tenant_id, member_id, content_hash, snapshot_date, schema_version, record, payload, first_run_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [tenantId, m.member_id, m.content_hash, m.snapshot_date, m.schema_version, m, row, runId]);
        inc("ingest_member_rows_by_schema_total", { schema: `v${m.schema_version}` });
      } else {
        const cl = n.value as ClaimRecord;
        r = await c.query(
          `INSERT INTO raw_claims (tenant_id, claim_key, member_id, record, payload, first_run_id)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [tenantId, cl.claim_key, cl.member_id, cl, row, runId]);
      }
      if (r.rowCount) fresh++; else dup++;
    }
    const rebuilt = fresh > 0 ? await rebuild(c, tenantId, actor) : await currentCounts(c, tenantId);
    await c.query(
      `UPDATE ingest_runs SET status='succeeded', finished_at=now(), rows_received=$2, rows_new=$3, rows_duplicate=$4, rows_rejected=$5 WHERE run_id=$1`,
      [runId, p.data.length, fresh, dup, rejected]);
    inc("ingest_rows_total", { source, result: "new" }, fresh);
    inc("ingest_rows_total", { source, result: "duplicate" }, dup);
    inc("ingest_rows_total", { source, result: "rejected" }, rejected);
    return { run_id: runId, source, rows_received: p.data.length, rows_new: fresh, rows_duplicate: dup, rows_rejected: rejected, ...rebuilt };
  });
}

async function currentCounts(c: pg.PoolClient, tenantId: string) {
  const g = await c.query("SELECT count(*)::int n FROM golden_members WHERE tenant_id=$1", [tenantId]);
  const r = await c.query("SELECT count(*)::int n FROM review_queue WHERE tenant_id=$1", [tenantId]);
  return { golden_members: g.rows[0].n as number, review_candidates: r.rows[0].n as number };
}

/** Recompute all golden records for a tenant. Call inside withTenant + the tenant advisory lock. */
export async function rebuild(c: pg.PoolClient, tenantId: string, actor: string) {
  // Reprocess, don't migrate: golden records are re-derived from the stored raw payloads with the current
  // normalisers, so v1 history and v2 rows go through one code path. MEMBER_SCHEMAS filters what feeds the merge.
  const members: MemberRecord[] = [];
  for (const r of (await c.query("SELECT schema_version, to_char(snapshot_date, 'YYYY-MM-DD') snap, payload FROM raw_member_records WHERE tenant_id=$1", [tenantId])).rows) {
    if (!config.memberSchemas.has(r.schema_version)) continue;
    const n = r.schema_version === 2 ? normalizeMemberV2(r.payload) : normalizeMember(r.payload, r.snap);
    if (n.ok) members.push(n.value);
  }
  const claims = (await c.query("SELECT record FROM raw_claims WHERE tenant_id=$1", [tenantId])).rows.map((r) => r.record as ClaimRecord);
  const outcomes = (await c.query(
    "SELECT member_id, outcome, to_char(contacted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') contacted_at FROM contact_outcomes WHERE tenant_id=$1",
    [tenantId])).rows as OutcomeEvent[];
  const prevXref = new Map((await c.query("SELECT member_id, golden_id FROM member_xref WHERE tenant_id=$1", [tenantId])).rows.map((r) => [r.member_id as string, r.golden_id as string]));

  const res = mergeAll(members, claims, outcomes, {
    tenantId, idSecret: config.idSecret, measureYear: config.measureYear, now: new Date(), cooldownDays: config.cooldownDays,
  });

  await c.query("DELETE FROM golden_members WHERE tenant_id=$1", [tenantId]);
  await c.query("DELETE FROM member_xref WHERE tenant_id=$1", [tenantId]);
  await c.query("DELETE FROM review_queue WHERE tenant_id=$1", [tenantId]);
  for (const g of res.golden) {
    await c.query("INSERT INTO golden_members (tenant_id, golden_id, care_manager, status, record) VALUES ($1,$2,$3,$4,$5)",
      [tenantId, g.golden_id, g.care_manager, g.status, g]);
    for (const m of g.source_member_ids) {
      await c.query("INSERT INTO member_xref (tenant_id, member_id, golden_id) VALUES ($1,$2,$3)", [tenantId, m, g.golden_id]);
    }
    // Audit only merges that are new or changed, so replays do not spam the trail.
    if (g.source_member_ids.length > 1 && g.source_member_ids.some((m) => prevXref.get(m) !== g.golden_id)) {
      await c.query("INSERT INTO audit_log (tenant_id, actor, action, entity, detail) VALUES ($1,$2,'merge',$3,$4)",
        [tenantId, actor, g.golden_id, { source_member_ids: g.source_member_ids, conflicts: g.conflicts, rule: "first_name~nickname+last_name+birth_year+sex+phone" }]);
    }
  }
  for (const r of res.review) {
    await c.query("INSERT INTO review_queue (tenant_id, member_id_a, member_id_b, reason) VALUES ($1,$2,$3,$4)", [tenantId, r.member_id_a, r.member_id_b, r.reason]);
  }
  setGauge("golden_members", { tenant: tenantId }, res.golden.length);
  return { golden_members: res.golden.length, review_candidates: res.review.length };
}
