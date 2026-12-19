import { createHash } from "node:crypto";

export const MEASURES = ["GSD", "CBP", "BCS-E"] as const;
export type Measure = (typeof MEASURES)[number];
const MEASURE_SET = new Set<string>(MEASURES);

/** Row exactly as it appears in GET /v1/members (v1). */
export interface RawMemberRow {
  member_id: string;
  first_name: string;
  last_name: string;
  sex: string;
  birth_year: number;
  preferred_language?: string | null;
  phone?: string | null;
  care_manager?: string | null;
  risk_score?: number | null;
  open_gaps?: string[] | null;
  last_contact_at?: string | null;
  last_contact_outcome?: string | null;
  outreach_opt_out?: string | boolean | number | null;
  deceased_date?: string | null;
}

export interface RawClaimRow {
  member_id: string;
  code: string;
  service_date: string;
  received_date?: string | null;
  note?: string | null;
}

export type SchemaVersion = 1 | 2;

export interface MemberRecord {
  member_id: string;
  schema_version: SchemaVersion;
  snapshot_date: string; // YYYY-MM-DD: v1 export as-of date, v2 emitted_at date
  event_at: string; // ISO event time used for "newest wins": v1 = snapshot date 00:00Z, v2 = emitted_at
  record_version: number | null; // v2 only
  consent_at: string; // when the opt-out/consent value was last observed or changed
  content_hash: string;
  first_name: string;
  last_name: string;
  sex: "M" | "F" | "U";
  birth_year: number;
  preferred_language: string | null;
  phone: string | null; // normalised +1XXXXXXXXXX, null when missing/invalid
  care_manager: string | null;
  risk_score: number | null;
  open_gaps: Measure[];
  last_contact_at: string | null; // ISO
  last_contact_outcome: string | null;
  opted_out: boolean;
  deceased_date: string | null;
  issues: string[]; // non-fatal data-quality notes (never contain PHI)
}

export interface ClaimRecord {
  claim_key: string;
  member_id: string;
  code: string;
  service_date: string;
  received_date: string | null;
  note: string | null;
}

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

const OPT_OUT_TRUE = new Set(["y", "yes", "true", "1", "t"]);
const OPT_OUT_FALSE = new Set(["n", "no", "false", "0", "f", ""]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MEMBER_ID = /^SYN-M-\d{6}$/;

/** Stable JSON: sorted keys, so the same logical row always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Opt-out arrives as N/no/0/""/yes/TRUE/1/Y. Unknown values are treated as opted out (fail safe). */
export function parseOptOut(v: unknown): { value: boolean; issue?: string } {
  if (v === null || v === undefined) return { value: false };
  if (typeof v === "boolean") return { value: v };
  const s = String(v).trim().toLowerCase();
  if (OPT_OUT_TRUE.has(s)) return { value: true };
  if (OPT_OUT_FALSE.has(s)) return { value: false };
  return { value: true, issue: "opt_out_unrecognised_treated_as_opted_out" };
}

export function normalizePhone(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let d = v.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10 || d[0] === "0" || d[0] === "1") return null;
  return `+1${d}`;
}

function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function normalizeMember(row: unknown, snapshotDate: string): Result<MemberRecord> {
  if (!row || typeof row !== "object") return { ok: false, reason: "row_not_object" };
  const r = row as RawMemberRow;
  if (typeof r.member_id !== "string" || !MEMBER_ID.test(r.member_id.trim())) return { ok: false, reason: "invalid_member_id" };
  if (typeof r.first_name !== "string" || !r.first_name.trim()) return { ok: false, reason: "missing_first_name" };
  if (typeof r.last_name !== "string" || !r.last_name.trim()) return { ok: false, reason: "missing_last_name" };
  const by = Number(r.birth_year);
  if (!Number.isInteger(by) || by < 1900 || by > 2026) return { ok: false, reason: "invalid_birth_year" };
  if (!ISO_DATE.test(snapshotDate)) return { ok: false, reason: "invalid_snapshot_date" };

  const issues: string[] = [];
  const sexRaw = String(r.sex ?? "").trim().toUpperCase();
  const sex = sexRaw === "M" || sexRaw === "F" ? sexRaw : "U";
  if (sex === "U") issues.push("sex_unknown");

  const gaps: Measure[] = [];
  if (r.open_gaps != null && !Array.isArray(r.open_gaps)) issues.push("open_gaps_not_array");
  for (const g of Array.isArray(r.open_gaps) ? r.open_gaps : []) {
    const code = String(g).trim().toUpperCase();
    if (MEASURE_SET.has(code)) { if (!gaps.includes(code as Measure)) gaps.push(code as Measure); }
    else issues.push("unknown_measure_dropped");
  }
  gaps.sort();

  const phone = normalizePhone(r.phone);
  if (!phone) issues.push("phone_missing_or_invalid");
  const opt = parseOptOut(r.outreach_opt_out);
  if (opt.issue) issues.push(opt.issue);
  const risk = typeof r.risk_score === "number" && Number.isFinite(r.risk_score) ? r.risk_score : null;
  if (risk === null) issues.push("risk_score_missing");
  const deceased = typeof r.deceased_date === "string" && ISO_DATE.test(r.deceased_date.trim()) ? r.deceased_date.trim() : null;

  return {
    ok: true,
    value: {
      member_id: r.member_id.trim(),
      schema_version: 1,
      snapshot_date: snapshotDate,
      event_at: `${snapshotDate}T00:00:00.000Z`,
      record_version: null,
      consent_at: `${snapshotDate}T00:00:00.000Z`,
      content_hash: sha256(canonicalJson({ snapshot_date: snapshotDate, row: r })),
      first_name: r.first_name.trim(),
      last_name: r.last_name.trim(),
      sex,
      birth_year: by,
      preferred_language: r.preferred_language?.trim() || null,
      phone,
      care_manager: r.care_manager?.trim() || null,
      risk_score: risk,
      open_gaps: gaps,
      last_contact_at: isoOrNull(r.last_contact_at),
      last_contact_outcome: r.last_contact_outcome?.trim() || null,
      opted_out: opt.value,
      deceased_date: deceased,
      issues,
    },
  };
}

export function normalizeClaim(row: unknown): Result<ClaimRecord> {
  if (!row || typeof row !== "object") return { ok: false, reason: "row_not_object" };
  const r = row as RawClaimRow;
  if (typeof r.member_id !== "string" || !MEMBER_ID.test(r.member_id.trim())) return { ok: false, reason: "invalid_member_id" };
  if (typeof r.code !== "string" || !r.code.trim()) return { ok: false, reason: "missing_code" };
  if (typeof r.service_date !== "string" || !ISO_DATE.test(r.service_date)) return { ok: false, reason: "invalid_service_date" };
  const member_id = r.member_id.trim();
  const code = r.code.trim().toUpperCase();
  // Same member + code + service date = same service, however often it is resent.
  return {
    ok: true,
    value: {
      claim_key: sha256(`${member_id}|${code}|${r.service_date}`),
      member_id,
      code,
      service_date: r.service_date,
      received_date: typeof r.received_date === "string" && ISO_DATE.test(r.received_date) ? r.received_date : null,
      note: r.note ?? null,
    },
  };
}

/** Row as sent by Northstar CareOS schema v2 (see data/schema_v2_changes.md). */
export interface RawMemberRowV2 {
  id: string;
  name?: { given?: string; family?: string } | null;
  sex?: string | null;
  birth_year?: number | null;
  lang?: string | null;
  contact?: { phone?: string | null; consent?: { outreach?: string | null; updated_at?: string | null } | null } | null;
  assigned_cm?: string | null;
  risk?: { score?: number | null } | null;
  gaps?: { measure?: string; status?: string }[] | null;
  last_contact?: { at?: string | null; outcome?: string | null } | null;
  deceased_on?: string | null;
  record_version?: number | null;
  emitted_at?: string | null;
}

export function detectSchema(row: unknown): SchemaVersion | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (typeof r.member_id === "string") return 1;
  if (typeof r.id === "string" && r.name && typeof r.name === "object") return 2;
  return null;
}

/**
 * v2 -> the same internal MemberRecord as v1, so merge, idempotency and exclusions are unchanged.
 * Consent: "granted" = may contact, "revoked" = opted out, anything else/missing = opted out (fail safe).
 * Gaps: only status "open" counts as open; "closed" is dropped.
 */
export function normalizeMemberV2(row: unknown): Result<MemberRecord> {
  if (!row || typeof row !== "object") return { ok: false, reason: "row_not_object" };
  const r = row as RawMemberRowV2;
  const v1Shape = {
    member_id: r.id,
    first_name: r.name?.given ?? "",
    last_name: r.name?.family ?? "",
    sex: r.sex ?? "",
    birth_year: r.birth_year as number,
    preferred_language: r.lang ?? null,
    phone: r.contact?.phone ?? null,
    care_manager: r.assigned_cm ?? null,
    risk_score: r.risk?.score ?? null,
    open_gaps: (Array.isArray(r.gaps) ? r.gaps : []).filter((g) => String(g?.status ?? "").toLowerCase() === "open").map((g) => String(g.measure)),
    last_contact_at: r.last_contact?.at ?? null,
    last_contact_outcome: r.last_contact?.outcome ?? null,
    outreach_opt_out: null,
    deceased_date: r.deceased_on ?? null,
  };
  const emitted = typeof r.emitted_at === "string" && !Number.isNaN(Date.parse(r.emitted_at)) ? new Date(r.emitted_at).toISOString() : null;
  if (!emitted) return { ok: false, reason: "missing_emitted_at" };
  const base = normalizeMember(v1Shape, emitted.slice(0, 10));
  if (!base.ok) return base;
  const consentRaw = String(r.contact?.consent?.outreach ?? "").trim().toLowerCase();
  const issues = base.value.issues.filter((i) => !i.startsWith("opt_out"));
  if (consentRaw !== "granted" && consentRaw !== "revoked") issues.push("consent_missing_treated_as_revoked");
  const consentAt = r.contact?.consent?.updated_at && !Number.isNaN(Date.parse(r.contact.consent.updated_at))
    ? new Date(r.contact.consent.updated_at).toISOString() : emitted;
  return {
    ok: true,
    value: {
      ...base.value,
      schema_version: 2,
      event_at: emitted,
      record_version: Number.isInteger(r.record_version) ? (r.record_version as number) : null,
      consent_at: consentAt,
      opted_out: consentRaw !== "granted",
      content_hash: sha256(canonicalJson({ schema: 2, row: r })),
      issues,
    },
  };
}
