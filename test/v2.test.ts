import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeAll, type MergeConfig } from "../src/domain/merge.js";
import { detectSchema, normalizeMember, normalizeMemberV2, type MemberRecord } from "../src/domain/normalize.js";

const cfg: MergeConfig = { tenantId: "t1", idSecret: "test", measureYear: 2026, now: new Date("2026-12-20T00:00:00Z"), cooldownDays: 3 };
const read = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
const v1 = (): MemberRecord[] => [1, 2, 3, 4, 5].flatMap((i) => {
  const p = read(`members_page_${i}.json`);
  return p.data.map((r: unknown) => { const n = normalizeMember(r, p.snapshot_date); assert.ok(n.ok); return n.value; });
});
const v2 = (): MemberRecord[] => read("members_v2_overlap.json").map((r: unknown) => { const n = normalizeMemberV2(r); assert.ok(n.ok); return n.value; });
const g = (res: ReturnType<typeof mergeAll>, id: string) => res.golden.find((x) => x.source_member_ids.includes(id))!;

test("schema detection", () => {
  assert.equal(detectSchema(read("members_page_1.json").data[0]), 1);
  assert.equal(detectSchema(read("members_v2_overlap.json")[0]), 2);
  assert.equal(detectSchema({ foo: 1 }), null);
});

test("v2 maps onto the same record shape (phone, gaps, consent)", () => {
  const ana = v2().find((m) => m.member_id === "SYN-M-361859")!;
  assert.deepEqual(ana.open_gaps, ["BCS-E"]); // CBP status=closed is not open
  assert.equal(ana.phone, "+19515550111");
  assert.equal(ana.opted_out, false);
  assert.equal(v2().find((m) => m.member_id === "SYN-M-463635")!.opted_out, true); // revoked
});

test("v1+v2: newer v2 wins, older v2 loses, revoked consent and deceased exclude", () => {
  const res = mergeAll([...v1(), ...v2()], [], [], cfg);
  assert.equal(res.golden.length, 113); // +Rosa Delgado (new in v2, sent twice)
  const teresa = g(res, "SYN-M-463635");
  assert.equal(teresa.first_name, "Teresa");
  assert.equal(teresa.status, "excluded");
  assert.ok(teresa.status_reasons.includes("opted_out"));
  const luis = g(res, "SYN-M-921154"); // v2 emitted 12-08 is older than the 12-09 v1 snapshot
  assert.equal(luis.first_name, "Nadine");
  assert.equal(luis.status, "needs_review"); // same id, different person across versions -> held back
  assert.equal(g(res, "SYN-M-361859").status, "needs_review");
  assert.equal(g(res, "SYN-M-990101").status, "callable");
  assert.equal(g(res, "SYN-M-538825").status, "excluded"); // deceased
  assert.deepEqual(g(res, "SYN-M-361859").open_gaps, ["BCS-E"]);
  assert.ok(teresa.conflicts.includes("identity_changed_across_versions"));
  assert.ok(res.review.some((r) => r.member_id_a === "SYN-M-463635"));
});

test("v1+v2 merge is idempotent and order independent", () => {
  const once = mergeAll([...v1(), ...v2()], [], [], cfg);
  assert.deepEqual(mergeAll([...v2(), ...v1(), ...v2()].reverse(), [], [], cfg), once);
});

test("no regression: v1-only output unchanged by the v2 code path", () => {
  const res = mergeAll(v1(), [], [], cfg);
  assert.equal(res.golden.length, 112);
  assert.equal(res.golden.filter((x) => x.source_member_ids.length > 1).length, 3);
});

test("consent: any opted-out version means do-not-contact, even if a newer version grants", () => {
  const base = v1().find((m) => m.member_id === "SYN-M-711613")!;
  const oldOptOut = { ...base, opted_out: true, content_hash: "a" };
  const newer = { ...base, schema_version: 2 as const, event_at: "2026-12-14T08:00:00.000Z", snapshot_date: "2026-12-14", consent_at: "2026-12-14T08:00:00.000Z", opted_out: false, content_hash: "b" };
  const res = mergeAll([oldOptOut, newer], [], [], cfg);
  assert.equal(res.golden[0].opted_out, true);
  assert.equal(res.golden[0].status, "excluded");
});
