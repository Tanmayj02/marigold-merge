import { buildApp, ingestBundled } from "./app.js";
import { config } from "./config.js";
import { migrate, pool } from "./db.js";

const app = buildApp();
await migrate([...new Set(config.apiKeys.values())]);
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
