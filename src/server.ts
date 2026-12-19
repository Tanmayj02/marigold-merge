import { buildApp, ingestBundled } from "./app.js";
import { config } from "./config.js";
import { migrate, pool, withTenant } from "./db.js";
import { rebuild } from "./ingest.js";

const app = buildApp();
await migrate([...new Set(config.apiKeys.values())]);
// Re-derive golden records on boot so normaliser changes and MEMBER_SCHEMAS flips apply to existing data.
for (const t of new Set(config.apiKeys.values())) {
  const r = await withTenant(t, async (c) => { await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [t]); return rebuild(c, t, "system:boot"); });
  app.log.info({ tenant: t, member_schemas: [...config.memberSchemas], ...r }, "boot rebuild done");
}
if (config.seedTenant) {
  const r = await ingestBundled(config.seedTenant, "system:seed");
  app.log.info({ seed: r.runs.map((x) => ({ source: x.source, new: x.rows_new, dup: x.rows_duplicate, rejected: x.rows_rejected })) }, "seed ingest done");
}
await app.listen({ port: config.port, host: "0.0.0.0" });

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    app.log.info({ sig }, "shutting down");
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
