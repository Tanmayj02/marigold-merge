import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { config } from "./config.js";
import { pool, withTenant } from "./db.js";
import { worklistOrder, type GoldenMember } from "./domain/merge.js";
import { BadPayload, ingest, rebuild } from "./ingest.js";
import { inc, render } from "./metrics.js";
import { ADMIN_PAGE } from "./admin-page.js";

const OUTCOMES = ["reached", "voicemail", "no_answer", "wrong_number", "declined", "opted_out"] as const;
const DATA_DIR = new URL("../data/", import.meta.url);

declare module "fastify" {
  interface FastifyRequest { tenantId: string; actor: string }
}

export function buildApp() {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: ["req.headers.authorization", "req.headers.cookie"],
      // Structured logs carry method, route pattern, status and request id only: no bodies, no PHI.
      serializers: {
        req: (req) => ({ method: req.method, route: req.routeOptions?.url ?? "unmatched", reqId: req.id }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    },
    genReqId: () => randomUUID(),
    bodyLimit: 5 * 1024 * 1024,
  });
  app.decorateRequest("tenantId", "");
  app.decorateRequest("actor", "");

  app.addHook("onResponse", async (req, reply) => {
    inc("http_requests_total", { route: req.routeOptions?.url ?? "unmatched", method: req.method, status: String(reply.statusCode) });
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("cache-control", "no-store");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-content-type-options", "nosniff");
    return payload;
  });

  // ---- auth: bearer API key -> tenant. Unknown key = 401; the tenant comes from the key, never from the request.
  async function auth(req: FastifyRequest, reply: FastifyReply) {
    const h = req.headers.authorization ?? "";
    const key = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    const hash = createHash("sha256").update(key).digest("hex");
    const tenant = key ? config.apiKeys.get(hash) : undefined;
    if (!tenant) return reply.code(401).send({ error: "unauthorized" });
    req.tenantId = tenant;
    req.actor = `key:${hash.slice(0, 8)}`;
  }

  // ---- health
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try { await pool.query("SELECT 1 FROM tenants LIMIT 1"); return { status: "ready" }; }
    catch { return reply.code(503).send({ status: "not_ready" }); }
  });
  app.get("/metrics", async (_req, reply) => reply.type("text/plain; version=0.0.4").send(render()));
  app.get("/admin", async (_req, reply) => reply.type("text/html").send(ADMIN_PAGE));
  app.get("/", async () => ({ service: "marigold-merge", docs: "see README", admin: "/admin", health: "/healthz" }));

  app.register(async (api) => {
    api.addHook("preHandler", auth);

    // ---- ingest
    api.post("/v1/ingest/members", async (req, reply) => runIngest(req, reply, "members"));
    api.post("/v1/ingest/claims", async (req, reply) => runIngest(req, reply, "claims"));
    async function runIngest(req: FastifyRequest, reply: FastifyReply, source: "members" | "claims") {
      try {
        const s = await ingest(req.tenantId, source, req.body, (req.headers["x-source-label"] as string) ?? "api", req.actor);
        req.log.info({ ingest: { ...s } }, "ingest complete");
        return s;
      } catch (e) {
        if (e instanceof BadPayload) return reply.code(400).send({ error: e.message });
        throw e;
      }
    }
    /** Demo convenience: replay the bundled synthetic export (5 member pages + claims) for the caller's tenant. */
    api.post("/v1/ingest/bundled", async (req) => ingestBundled(req.tenantId, req.actor));

    // ---- members
    api.get<{ Params: { goldenId: string } }>("/v1/members/:goldenId", async (req, reply) => {
      const g = await withTenant(req.tenantId, (c) => c.query("SELECT record FROM golden_members WHERE tenant_id=$1 AND golden_id=$2", [req.tenantId, req.params.goldenId]));
      if (!g.rowCount) return reply.code(404).send({ error: "not_found" });
      const outcomes = await withTenant(req.tenantId, (c) => c.query(
        `SELECT outcome_id, outcome, contacted_at, note, created_at FROM contact_outcomes
          WHERE tenant_id=$1 AND member_id = ANY($2) ORDER BY contacted_at DESC LIMIT 20`,
        [req.tenantId, (g.rows[0].record as GoldenMember).source_member_ids]));
      return { ...g.rows[0].record, outcomes: outcomes.rows };
    });
    // Lookup by source member id goes in the body, so identifiers never land in URLs or access logs.
    api.post<{ Body: { member_id?: string } }>("/v1/members/lookup", async (req, reply) => {
      const id = req.body?.member_id;
      if (typeof id !== "string") return reply.code(400).send({ error: "member_id required" });
      const r = await withTenant(req.tenantId, (c) => c.query(
        `SELECT g.record FROM member_xref x JOIN golden_members g ON g.tenant_id=x.tenant_id AND g.golden_id=x.golden_id
          WHERE x.tenant_id=$1 AND x.member_id=$2`, [req.tenantId, id.trim()]));
      if (!r.rowCount) return reply.code(404).send({ error: "not_found" });
      return r.rows[0].record;
    });
    api.get<{ Querystring: { care_manager?: string; status?: string; limit?: string; offset?: string } }>("/v1/members", async (req) => {
      const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);
      const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
      const r = await withTenant(req.tenantId, (c) => c.query(
        `SELECT record FROM golden_members WHERE tenant_id=$1
           AND ($2::text IS NULL OR care_manager=$2) AND ($3::text IS NULL OR status=$3)
         ORDER BY golden_id LIMIT $4 OFFSET $5`,
        [req.tenantId, req.query.care_manager ?? null, req.query.status ?? null, limit, offset]));
      return { limit, offset, count: r.rowCount, data: r.rows.map((x) => x.record) };
    });

    // ---- worklist
    api.get<{ Querystring: { care_manager?: string; limit?: string } }>("/v1/worklist", async (req, reply) => {
      const cm = req.query.care_manager;
      if (!cm) return reply.code(400).send({ error: "care_manager required" });
      const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
      const r = await withTenant(req.tenantId, (c) => c.query(
        "SELECT record FROM golden_members WHERE tenant_id=$1 AND care_manager=$2 AND status <> 'excluded'", [req.tenantId, cm]));
      const all = r.rows.map((x) => x.record as GoldenMember);
      const view = (g: GoldenMember, i: number) => ({
        rank: i + 1, golden_id: g.golden_id, first_name: g.first_name, last_name: g.last_name, phone: g.phone,
        preferred_language: g.preferred_language, open_gaps: g.open_gaps, risk_score: g.risk_score,
        last_contact_at: g.last_contact_at, last_contact_outcome: g.last_contact_outcome,
        recently_contacted: g.recently_contacted, status_reasons: g.status_reasons,
      });
      return {
        care_manager: cm,
        ordering: ["not reached within cooldown", "open gap count desc", "risk_score desc", "last contact oldest first", "golden_id"],
        callable: all.filter((g) => g.status === "callable").sort(worklistOrder).slice(0, limit).map(view),
        needs_contact_info: all.filter((g) => g.status === "needs_contact_info").sort(worklistOrder).slice(0, limit).map(view),
        held_for_review: all.filter((g) => g.status === "needs_review").length, // never callable; see review queue
      };
    });

    // ---- outcomes (idempotent on Idempotency-Key)
    api.post<{ Params: { goldenId: string }; Body: { outcome?: string; contacted_at?: string; note?: string } }>(
      "/v1/members/:goldenId/outcomes", async (req, reply) => {
        const b = req.body ?? {};
        if (!OUTCOMES.includes(b.outcome as (typeof OUTCOMES)[number])) return reply.code(400).send({ error: `outcome must be one of ${OUTCOMES.join(", ")}` });
        const at = b.contacted_at ? Date.parse(b.contacted_at) : Date.now();
        if (Number.isNaN(at) || at > Date.now() + 5 * 60_000) return reply.code(400).send({ error: "contacted_at must be an ISO timestamp, not in the future" });
        if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 1000)) return reply.code(400).send({ error: "note must be a string up to 1000 chars" });
        const idem = (req.headers["idempotency-key"] as string | undefined)?.trim();
        if (!idem || idem.length > 200) return reply.code(400).send({ error: "Idempotency-Key header required" });

        return withTenant(req.tenantId, async (c) => {
          await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [req.tenantId]);
          const g = await c.query("SELECT record FROM golden_members WHERE tenant_id=$1 AND golden_id=$2", [req.tenantId, req.params.goldenId]);
          if (!g.rowCount) return reply.code(404).send({ error: "not_found" });
          const anchor = (g.rows[0].record as GoldenMember).source_member_ids[0];
          const ins = await c.query(
            `INSERT INTO contact_outcomes (tenant_id, member_id, golden_id_at_write, outcome, contacted_at, note, idempotency_key, actor)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING outcome_id, outcome, contacted_at`,
            [req.tenantId, anchor, req.params.goldenId, b.outcome, new Date(at).toISOString(), b.note ?? null, idem, req.actor]);
          if (!ins.rowCount) {
            const prev = await c.query("SELECT outcome_id, outcome, contacted_at, golden_id_at_write FROM contact_outcomes WHERE tenant_id=$1 AND idempotency_key=$2", [req.tenantId, idem]);
            return reply.code(200).send({ ...prev.rows[0], replayed: true });
          }
          await c.query("INSERT INTO audit_log (tenant_id, actor, action, entity, detail) VALUES ($1,$2,'outcome_recorded',$3,$4)",
            [req.tenantId, req.actor, req.params.goldenId, { outcome_id: ins.rows[0].outcome_id, outcome: b.outcome }]);
          await rebuild(c, req.tenantId, req.actor);
          return reply.code(201).send({ ...ins.rows[0], replayed: false });
        });
      });

    // ---- admin / status (counts only, no PHI)
    api.get("/v1/admin/status", async (req) => withTenant(req.tenantId, async (c) => {
      const t = req.tenantId;
      const one = async (sql: string) => (await c.query(sql, [t])).rows[0];
      const counts = await one(`SELECT
        (SELECT count(*)::int FROM raw_member_records WHERE tenant_id=$1) raw_member_versions,
        (SELECT count(DISTINCT member_id)::int FROM raw_member_records WHERE tenant_id=$1) source_member_ids,
        (SELECT count(*)::int FROM raw_claims WHERE tenant_id=$1) raw_claims,
        (SELECT count(*)::int FROM golden_members WHERE tenant_id=$1) golden_members,
        (SELECT count(*)::int FROM golden_members WHERE tenant_id=$1 AND jsonb_array_length(record->'source_member_ids') > 1) merged_golden_members,
        (SELECT count(*)::int FROM review_queue WHERE tenant_id=$1) review_candidates,
        (SELECT count(*)::int FROM contact_outcomes WHERE tenant_id=$1) contact_outcomes,
        (SELECT count(*)::int FROM rejected_rows WHERE tenant_id=$1) rejected_rows_total`);
      const byStatus = (await c.query("SELECT status, count(*)::int n FROM golden_members WHERE tenant_id=$1 GROUP BY status ORDER BY status", [t])).rows;
      const runs = (await c.query(`SELECT run_id, source, label, status, started_at, finished_at, rows_received, rows_new, rows_duplicate, rows_rejected
        FROM ingest_runs WHERE tenant_id=$1 ORDER BY started_at DESC LIMIT 10`, [t])).rows;
      const rejected = (await c.query("SELECT run_id, source, row_ref, reason, created_at FROM rejected_rows WHERE tenant_id=$1 ORDER BY id DESC LIMIT 50", [t])).rows;
      const review = (await c.query("SELECT reason, count(*)::int n FROM review_queue WHERE tenant_id=$1 GROUP BY reason", [t])).rows;
      const bySchema = (await c.query("SELECT 'v' || schema_version AS schema, count(*)::int n FROM raw_member_records WHERE tenant_id=$1 GROUP BY 1 ORDER BY 1", [t])).rows;
      return { tenant: t, member_schemas_enabled: [...config.memberSchemas].map((v) => `v${v}`), raw_member_rows_by_schema: bySchema, last_ingest: runs[0] ?? null, counts, golden_by_status: byStatus, review_queue: review, recent_runs: runs, recent_rejected_rows: rejected };
    }));
    /** Recompute golden records from raw rows (e.g. after flipping MEMBER_SCHEMAS). Idempotent. */
    api.post("/v1/admin/rebuild", async (req) => withTenant(req.tenantId, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [req.tenantId]);
      return { member_schemas: [...config.memberSchemas].map((v) => `v${v}`), ...(await rebuild(c, req.tenantId, req.actor)) };
    }));
    api.get("/v1/admin/audit", async (req) => withTenant(req.tenantId, async (c) =>
      ({ data: (await c.query("SELECT at, actor, action, entity, detail FROM audit_log WHERE tenant_id=$1 ORDER BY id DESC LIMIT 100", [req.tenantId])).rows })));
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const code = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (code >= 500) req.log.error({ err: { message: err.message, name: err.name } }, "request failed");
    reply.code(code).send({ error: code >= 500 ? "internal_error" : err.message });
  });
  return app;
}

export async function ingestBundled(tenantId: string, actor: string) {
  const results = [];
  for (let i = 1; i <= 5; i++) {
    const page = JSON.parse(readFileSync(new URL(`members_page_${i}.json`, DATA_DIR), "utf8"));
    results.push(await ingest(tenantId, "members", page, `bundled:members_page_${i}.json`, actor));
  }
  results.push(await ingest(tenantId, "members", JSON.parse(readFileSync(new URL("members_v2_overlap.json", DATA_DIR), "utf8")), "bundled:members_v2_overlap.json", actor));
  results.push(await ingest(tenantId, "claims", JSON.parse(readFileSync(new URL("recent_claims.json", DATA_DIR), "utf8")), "bundled:recent_claims.json", actor));
  return { runs: results };
}
