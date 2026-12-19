import { createHash } from "node:crypto";

const PROD = process.env.NODE_ENV === "production";

/** Dev fallbacks are refused in production so a deploy can never run with the demo keys/secret. */
function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? (PROD ? undefined : fallback);
  if (v === undefined || v === "") throw new Error(`missing env ${name}`);
  return v;
}

/** API_KEYS="tenant_id:key,tenant_id:key". Keys are kept only as sha256 hashes in memory. */
function parseKeys(raw: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const pair of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = pair.indexOf(":");
    if (i <= 0) throw new Error("API_KEYS entries must be tenant_id:key");
    m.set(createHash("sha256").update(pair.slice(i + 1)).digest("hex"), pair.slice(0, i));
  }
  return m;
}

export const config = {
  port: Number(process.env.PORT ?? 8080),
  databaseUrl: req("DATABASE_URL", "postgres://localhost:5432/marigold"),
  databaseSsl: process.env.DATABASE_SSL === "true",
  apiKeys: parseKeys(req("API_KEYS", "mvhp:dev-mvhp-key,other-plan:dev-other-key")),
  idSecret: req("GOLDEN_ID_SECRET", "dev-only-secret"),
  measureYear: Number(process.env.MEASURE_YEAR ?? 2026),
  cooldownDays: Number(process.env.COOLDOWN_DAYS ?? 3),
  seedTenant: process.env.SEED_TENANT ?? "", // ingest bundled synthetic files for this tenant on boot
  logLevel: process.env.LOG_LEVEL ?? "info",
  // Feature flag / rollback switch: which member schemas feed the merge. "v1" = v1-only (pre-cutover behaviour).
  // Raw rows of every schema are still stored, so flipping the flag back needs no re-ingest.
  memberSchemas: new Set((process.env.MEMBER_SCHEMAS ?? "v1,v2").split(",").map((x) => Number(x.trim().replace(/^v/i, ""))).filter((n) => n === 1 || n === 2)),
};
