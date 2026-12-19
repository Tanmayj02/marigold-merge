import { createHmac } from "node:crypto";
import { firstNamesEquivalent, normalizeName } from "./nicknames.js";
import type { ClaimRecord, Measure, MemberRecord } from "./normalize.js";
import { MEASURES } from "./normalize.js";

export interface OutcomeEvent {
  member_id: string; // source member id the outcome was recorded against
  outcome: string;
  contacted_at: string; // ISO
}

export interface MergeConfig {
  tenantId: string;
  idSecret: string;
  measureYear: number;
  now: Date;
  cooldownDays: number;
}

export type WorklistStatus = "callable" | "needs_contact_info" | "needs_review" | "excluded";

export interface GoldenMember {
  golden_id: string;
  source_member_ids: string[];
  first_name: string;
  last_name: string;
  sex: string;
  birth_year: number;
  preferred_language: string | null;
  phone: string | null;
  care_manager: string | null;
  risk_score: number | null;
  open_gaps: Measure[];
  closed_gaps: { measure: Measure; service_date: string; evidence: "claim" }[];
  last_contact_at: string | null;
  last_contact_outcome: string | null;
  opted_out: boolean;
  deceased_date: string | null;
  snapshot_date: string;
  status: WorklistStatus;
  status_reasons: string[];
  recently_contacted: boolean;
  provenance: Record<string, string>; // field -> source member_id that supplied it
  conflicts: string[]; // field names where cluster members disagreed
}

export interface ReviewCandidate { member_id_a: string; member_id_b: string; reason: string }

export interface MergeResult {
  golden: GoldenMember[];
  review: ReviewCandidate[];
  unmatchedClaims: number;
  appliedClaimClosures: number;
}

/** Opaque, stable, non-reversible id. Anchor = lowest source member_id in the cluster. */
export function goldenIdFor(cfg: MergeConfig, anchorMemberId: string): string {
  return "gm_" + createHmac("sha256", cfg.idSecret).update(`${cfg.tenantId}|${anchorMemberId}`).digest("hex").slice(0, 24);
}

const cmpStr = (a: string | null, b: string | null) => (a ?? "").localeCompare(b ?? "");

/** Newest-by-event-time ordering: snapshot date, then last contact, then member_id as the deterministic tie-break. */
const eventAt = (r: MemberRecord) => r.event_at ?? `${r.snapshot_date}T00:00:00.000Z`;

function recencyOrder(a: MemberRecord, b: MemberRecord): number {
  return (
    cmpStr(eventAt(b), eventAt(a)) ||
    (b.record_version ?? -1) - (a.record_version ?? -1) ||
    (b.schema_version ?? 1) - (a.schema_version ?? 1) ||
    cmpStr(b.last_contact_at, a.last_contact_at) ||
    a.member_id.localeCompare(b.member_id) ||
    a.content_hash.localeCompare(b.content_hash)
  );
}

class UnionFind {
  private p = new Map<string, string>();
  find(x: string): string {
    if (!this.p.has(x)) this.p.set(x, x);
    const px = this.p.get(x)!;
    if (px === x) return x;
    const r = this.find(px);
    this.p.set(x, r);
    return r;
  }
  union(a: string, b: string) {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.p.set(rb, ra); else this.p.set(ra, rb);
  }
}

/**
 * Pure, deterministic merge. Same inputs in any order => identical output.
 * That property (not "skip if seen") is what makes re-ingest and out-of-order arrival safe.
 */
export function mergeAll(records: MemberRecord[], claims: ClaimRecord[], outcomes: OutcomeEvent[], cfg: MergeConfig): MergeResult {
  // 1. One current version per source member_id: newest by event time, never by arrival.
  //    Safety facts are resolved across *all* versions of the id, not just the newest record:
  //    consent = newest consent event (tie -> opted out); deceased = any version reports it.
  const latest = new Map<string, MemberRecord>();
  const versions = new Map<string, MemberRecord[]>();
  for (const r of [...records].sort(recencyOrder)) {
    if (!latest.has(r.member_id)) latest.set(r.member_id, r);
    if (!versions.has(r.member_id)) versions.set(r.member_id, []);
    versions.get(r.member_id)!.push(r);
  }
  const review: ReviewCandidate[] = [];
  const identityChanged = new Set<string>();
  for (const [id, vs] of versions) {
    const cur = latest.get(id)!;
    // Per Omar: if ANY version says opted out / revoked, do not contact until the consent owner confirms.
    // (Consent is the one field where "newest wins" does not apply.)
    const optedOut = vs.some((v) => v.opted_out);
    const deceased = vs.map((v) => v.deceased_date).filter(Boolean).sort()[0] ?? null;
    latest.set(id, { ...cur, opted_out: optedOut, deceased_date: deceased });
    // Same source id, different person (surname / birth year / sex changed): flag for review.
    if (new Set(vs.map((v) => `${normalizeName(v.last_name)}|${v.birth_year}|${v.sex}`)).size > 1) {
      identityChanged.add(id);
      review.push({ member_id_a: id, member_id_b: id, reason: "same_member_id_demographics_changed_across_versions" });
    }
  }
  const members = [...latest.values()].sort((a, b) => a.member_id.localeCompare(b.member_id));

  // 2. Blocking + matching. Auto-merge only on a strong match; near misses go to review.
  const blocks = new Map<string, MemberRecord[]>();
  for (const m of members) {
    const key = `${normalizeName(m.last_name)}|${m.birth_year}`;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key)!.push(m);
  }
  const uf = new UnionFind();
  for (const m of members) uf.find(m.member_id);
  for (const block of blocks.values()) {
    for (let i = 0; i < block.length; i++) for (let j = i + 1; j < block.length; j++) {
      const a = block[i], b = block[j];
      const nameMatch = firstNamesEquivalent(a.first_name, b.first_name);
      const sexMatch = a.sex === b.sex && a.sex !== "U";
      const phoneMatch = a.phone !== null && a.phone === b.phone;
      if (nameMatch && sexMatch && phoneMatch) uf.union(a.member_id, b.member_id);
      else if (nameMatch && (sexMatch || phoneMatch)) {
        review.push({ member_id_a: a.member_id, member_id_b: b.member_id, reason: sexMatch ? "name_birthyear_sex_match_phone_differs" : "name_birthyear_phone_match_sex_differs" });
      }
    }
  }

  const clusters = new Map<string, MemberRecord[]>();
  for (const m of members) {
    const root = uf.find(m.member_id);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root)!.push(m);
  }
  const clusterOf = new Map<string, string>();
  for (const [root, ms] of clusters) for (const m of ms) clusterOf.set(m.member_id, root);

  // 3. Claims: a measure claim with a service date in the measure year closes that gap,
  //    even when it postdates the list snapshot. Informational codes are ignored.
  const closures = new Map<string, Map<Measure, string>>();
  let unmatchedClaims = 0;
  for (const c of claims) {
    const root = clusterOf.get(c.member_id);
    if (!root) { unmatchedClaims++; continue; }
    if (!(MEASURES as readonly string[]).includes(c.code)) continue;
    if (Number(c.service_date.slice(0, 4)) !== cfg.measureYear) continue;
    if (!closures.has(root)) closures.set(root, new Map());
    const m = closures.get(root)!;
    const prev = m.get(c.code as Measure);
    if (!prev || c.service_date > prev) m.set(c.code as Measure, c.service_date);
  }

  const outcomesByRoot = new Map<string, OutcomeEvent[]>();
  for (const o of outcomes) {
    const root = clusterOf.get(o.member_id);
    if (!root) continue;
    if (!outcomesByRoot.has(root)) outcomesByRoot.set(root, []);
    outcomesByRoot.get(root)!.push(o);
  }

  const cooldownMs = cfg.cooldownDays * 86_400_000;
  let appliedClaimClosures = 0;
  const golden: GoldenMember[] = [];
  for (const [root, ms] of clusters) {
    const ordered = [...ms].sort(recencyOrder);
    const s = ordered[0];
    const provenance: Record<string, string> = {};
    const conflicts: string[] = [];
    const pick = <K extends keyof MemberRecord>(field: K, ok: (v: MemberRecord[K]) => boolean = (v) => v !== null && v !== undefined) => {
      const src = ordered.find((r) => ok(r[field])) ?? s;
      provenance[field] = src.member_id;
      if (new Set(ordered.map((r) => JSON.stringify(r[field]))).size > 1) conflicts.push(field);
      return src[field];
    };

    // Gaps: union across records from the newest snapshot (a gap open in any current source stays open).
    const newestSnap = s.snapshot_date;
    const gapSet = new Set<Measure>();
    for (const r of ordered) if (r.snapshot_date === newestSnap) r.open_gaps.forEach((g) => gapSet.add(g));
    if (new Set(ordered.map((r) => r.open_gaps.join(","))).size > 1) conflicts.push("open_gaps");
    const closed: GoldenMember["closed_gaps"] = [];
    for (const [measure, date] of closures.get(root) ?? []) {
      if (gapSet.delete(measure)) { closed.push({ measure, service_date: date, evidence: "claim" }); appliedClaimClosures++; }
    }

    // Last contact: newest event across source exports and outcomes we recorded ourselves.
    let lastAt: string | null = null, lastOutcome: string | null = null;
    for (const r of ordered) if (r.last_contact_at && (!lastAt || r.last_contact_at > lastAt)) { lastAt = r.last_contact_at; lastOutcome = r.last_contact_outcome; }
    for (const o of outcomesByRoot.get(root) ?? []) if (!lastAt || o.contacted_at >= lastAt) { lastAt = o.contacted_at; lastOutcome = o.outcome; }

    // Safety flags: any source saying opted-out / deceased wins (fail safe).
    const optedOut = ordered.some((r) => r.opted_out) || (outcomesByRoot.get(root) ?? []).some((o) => o.outcome === "opted_out");
    const deceased = ordered.map((r) => r.deceased_date).filter(Boolean).sort()[0] ?? null;

    const phone = pick("phone");
    const reasons: string[] = [];
    if (deceased) reasons.push("deceased");
    if (optedOut) reasons.push("opted_out");
    if (gapSet.size === 0) reasons.push("no_open_gaps");
    let status: WorklistStatus = reasons.length ? "excluded" : "callable";
    // Same member_id now describes a different person: hold back from outreach until reviewed (agreed with Omar).
    if (status === "callable" && ms.some((m) => identityChanged.has(m.member_id))) { status = "needs_review"; reasons.push("identity_changed_across_versions"); }
    if (status === "callable") {
      if (!phone) { status = "needs_contact_info"; reasons.push("no_valid_phone"); }
      else if (lastOutcome === "wrong_number") { status = "needs_contact_info"; reasons.push("last_outcome_wrong_number"); }
    }
    const recently = !!lastAt && cfg.now.getTime() - Date.parse(lastAt) < cooldownMs && lastOutcome === "reached";

    const anchor = [...ms].map((m) => m.member_id).sort()[0];
    golden.push({
      golden_id: goldenIdFor(cfg, anchor),
      source_member_ids: ms.map((m) => m.member_id).sort(),
      first_name: pick("first_name") as string,
      last_name: pick("last_name") as string,
      sex: pick("sex") as string,
      birth_year: pick("birth_year") as number,
      preferred_language: pick("preferred_language") as string | null,
      phone: phone as string | null,
      care_manager: pick("care_manager") as string | null,
      risk_score: pick("risk_score") as number | null,
      open_gaps: [...gapSet].sort(),
      closed_gaps: closed.sort((a, b) => a.measure.localeCompare(b.measure)),
      last_contact_at: lastAt,
      last_contact_outcome: lastOutcome,
      opted_out: optedOut,
      deceased_date: deceased,
      snapshot_date: newestSnap,
      status,
      status_reasons: reasons,
      recently_contacted: recently,
      provenance,
      conflicts: [...(ms.length > 1 ? conflicts : []), ...(ms.some((m) => identityChanged.has(m.member_id)) ? ["identity_changed_across_versions"] : [])],
    });
  }
  golden.sort((a, b) => a.golden_id.localeCompare(b.golden_id));
  review.sort((a, b) => a.member_id_a.localeCompare(b.member_id_a) || a.member_id_b.localeCompare(b.member_id_b));
  return { golden, review, unmatchedClaims, appliedClaimClosures };
}

/**
 * Worklist priority (documented in README):
 *  1. not contacted-and-reached within the cooldown window
 *  2. more open gaps first (each call can close more measures)
 *  3. higher prospective risk score
 *  4. longest since last contact (never contacted first)
 *  5. golden_id (deterministic)
 */
export function worklistOrder(a: GoldenMember, b: GoldenMember): number {
  return (
    Number(a.recently_contacted) - Number(b.recently_contacted) ||
    b.open_gaps.length - a.open_gaps.length ||
    (b.risk_score ?? -1) - (a.risk_score ?? -1) ||
    cmpStr(a.last_contact_at, b.last_contact_at) ||
    a.golden_id.localeCompare(b.golden_id)
  );
}
