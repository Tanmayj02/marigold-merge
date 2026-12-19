import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeAll, worklistOrder, type MergeConfig } from "../src/domain/merge.js";
import { normalizeClaim, normalizeMember, parseOptOut, type ClaimRecord, type MemberRecord } from "../src/domain/normalize.js";

const cfg: MergeConfig = { tenantId: "t1", idSecret: "test", measureYear: 2026, now: new Date("2026-12-20T00:00:00Z"), cooldownDays: 3 };

function load() {
  const members: MemberRecord[] = [];
  for (let i = 1; i <= 5; i++) {
    const page = JSON.parse(readFileSync(new URL(`../data/members_page_${i}.json`, import.meta.url), "utf8"));
    for (const row of page.data) { const r = normalizeMember(row, page.snapshot_date); assert.ok(r.ok); members.push(r.value); }
  }
  const claims: ClaimRecord[] = JSON.parse(readFileSync(new URL("../data/recent_claims.json", import.meta.url), "utf8")).data
    .map((c: unknown) => { const r = normalizeClaim(c); assert.ok(r.ok); return r.value; });
  return { members, claims };
}
const byId = (res: ReturnType<typeof mergeAll>, id: string) => res.golden.find((g) => g.source_member_ids.includes(id))!;

test("merges the three nickname duplicates and nothing else", () => {
  const { members, claims } = load();
  const res = mergeAll(members, claims, [], cfg);
  assert.equal(members.length, 115);
  assert.equal(res.golden.length, 112);
  const multi = res.golden.filter((g) => g.source_member_ids.length > 1).map((g) => g.source_member_ids.join("+")).sort();
  assert.deepEqual(multi, ["SYN-M-157790+SYN-M-484964", "SYN-M-443960+SYN-M-706761", "SYN-M-467443+SYN-M-623903"]);
  // decoys: same surname + birth year but different sex / first name must stay apart
  for (const [a, b] of [["SYN-M-827224", "SYN-M-074212"], ["SYN-M-382665", "SYN-M-427696"], ["SYN-M-378388", "SYN-M-177907"]]) {
    assert.notEqual(byId(res, a).golden_id, byId(res, b).golden_id);
  }
});

test("idempotent: replaying every page and claim yields identical output", () => {
  const { members, claims } = load();
  const once = mergeAll(members, claims, [], cfg);
  const twice = mergeAll([...members, ...members], [...claims, ...claims], [], cfg);
  assert.deepEqual(twice, once);
});

test("order independent: shuffled arrival yields identical output", () => {
  const { members, claims } = load();
  const once = mergeAll(members, claims, [], cfg);
  const shuffled = [...members].reverse();
  const res = mergeAll(shuffled, [...claims].reverse(), [], cfg);
  assert.deepEqual(res, once);
});

test("newest event time wins, not newest arrival", () => {
  const { members } = load();
  const base = members.find((m) => m.member_id === "SYN-M-711613")!;
  const older = { ...base, snapshot_date: "2026-11-01", phone: "+12165550999", content_hash: "older" };
  const a = mergeAll([base, older], [], [], cfg);
  const b = mergeAll([older, base], [], [], cfg);
  assert.equal(byId(a, base.member_id).phone, base.phone);
  assert.deepEqual(a, b);
});

test("closes_gap claims dated after the snapshot close the gap; informational codes do not", () => {
  const { members, claims } = load();
  const res = mergeAll(members, claims, [], cfg);
  const g = byId(res, "SYN-M-177907");
  assert.ok(!g.open_gaps.includes("CBP"));
  assert.deepEqual(g.closed_gaps.map((c) => c.measure), ["CBP"]);
  assert.ok(byId(res, "SYN-M-238246").open_gaps.includes("GSD")); // A1C-LAB is informational
  assert.equal(res.appliedClaimClosures, 4);
});

test("deceased and opted-out members are excluded from outreach", () => {
  const { members, claims } = load();
  const res = mergeAll(members, claims, [], cfg);
  assert.equal(byId(res, "SYN-M-622303").status, "excluded"); // deceased
  for (const g of res.golden) {
    if (g.deceased_date || g.opted_out) assert.equal(g.status, "excluded");
  }
});

test("opt-out spellings parse correctly and unknown values fail safe", () => {
  for (const v of ["N", "no", "0", "", null]) assert.equal(parseOptOut(v).value, false);
  for (const v of ["yes", "TRUE", "1", "Y"]) assert.equal(parseOptOut(v).value, true);
  assert.equal(parseOptOut("maybe").value, true);
});

test("recorded outcomes update last contact and opted_out outcome excludes", () => {
  const { members } = load();
  const res = mergeAll(members, [], [{ member_id: "SYN-M-711613", outcome: "opted_out", contacted_at: "2026-12-19T10:00:00.000Z" }], cfg);
  const g = byId(res, "SYN-M-711613");
  assert.equal(g.last_contact_outcome, "opted_out");
  assert.equal(g.status, "excluded");
});

test("worklist ordering puts more open gaps first", () => {
  const { members, claims } = load();
  const list = mergeAll(members, claims, [], cfg).golden.filter((g) => g.status === "callable").sort(worklistOrder);
  for (let i = 1; i < list.length; i++) {
    if (list[i - 1].recently_contacted === list[i].recently_contacted) assert.ok(list[i - 1].open_gaps.length >= list[i].open_gaps.length);
  }
});
