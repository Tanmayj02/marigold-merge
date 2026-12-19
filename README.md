# marigold-merge

Idempotent ingest-and-merge service for care-gap outreach at Marigold Valley Health Partners Plan (fictional).
It ingests the paginated member export and the recent-claims feed, merges them into one golden record per real member,
and serves member lookup, care-manager lists and a prioritised worklist. **All data is synthetic.**

- **Deployed:** https://marigold-merge.onrender.com (admin/status view at [/admin](https://marigold-merge.onrender.com/admin); API key shared with reviewers separately). Hosted on Render's free tier with Neon Postgres: the first request after 15 min idle takes ~30–60 s while the instance wakes.
- Stack: TypeScript, Fastify 5, PostgreSQL (row-level security), Docker

## Run it

```bash
# needs Node 22+ and a Postgres 14+ database
npm ci
export DATABASE_URL=postgres://user:pass@localhost:5432/marigold
export API_KEYS="mvhp:dev-mvhp-key,other-plan:dev-other-key"   # tenant_id:key pairs
export SEED_TENANT=mvhp          # optional: ingest the bundled synthetic files on boot
npm run dev                      # or: npm run build && npm start
npm test                         # merge/idempotency tests on the real fixtures (no DB needed)

docker build -t marigold-merge . && docker run -p 8080:8080 -e DATABASE_URL=... -e API_KEYS=... -e GOLDEN_ID_SECRET=... marigold-merge
```

In production (`NODE_ENV=production`), `DATABASE_URL`, `API_KEYS` and `GOLDEN_ID_SECRET` are required. The dev defaults are refused.
The tables and RLS policies are created on boot. Use a **non-superuser** DB role, because superusers bypass RLS.

## API

Every `/v1` route needs `Authorization: Bearer <key>`. **The tenant comes from the key**, never from the request.

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/ingest/members` | Body = one export page (`{snapshot_date, page, data:[…]}`) |
| POST | `/v1/ingest/claims` | Body = claims export (`{data:[…]}`) |
| POST | `/v1/ingest/bundled` | Replays the 5 bundled member pages + claims (demo) |
| GET | `/v1/members/:goldenId` | Golden record + provenance + recent outcomes |
| POST | `/v1/members/lookup` | `{member_id:"SYN-M-…"}` → golden record (id kept out of the URL) |
| GET | `/v1/members?care_manager=&status=&limit=&offset=` | List/search by care manager |
| GET | `/v1/worklist?care_manager=` | Prioritised `callable` list + separate `needs_contact_info` list |
| POST | `/v1/members/:goldenId/outcomes` | `{outcome, contacted_at?, note?}` + `Idempotency-Key` header |
| GET | `/v1/admin/status`, `/v1/admin/audit` | Last ingest, counts, rejected rows, review queue; audit trail |
| GET | `/healthz`, `/readyz`, `/metrics`, `/admin` | Liveness, readiness (DB), Prometheus text, HTML status page |

```bash
K="authorization: Bearer dev-mvhp-key"
curl -XPOST localhost:8080/v1/ingest/bundled -H "$K"            # run twice: rows_new=0, nothing changes
curl "localhost:8080/v1/worklist?care_manager=Brooks%20T." -H "$K"
```

## How it works

1. **Ingest:** each row is normalised and stored raw in `raw_member_records` / `raw_claims` with `ON CONFLICT DO NOTHING`.
   A member row's key is `(tenant, member_id, sha256(snapshot_date + row))`. A claim's key is `(tenant, hash(member_id, code, service_date))`.
   Replaying a page or a whole file inserts nothing (the response shows `rows_duplicate`). Each ingest runs in one transaction,
   serialised per tenant by an advisory lock, so a failed run rolls back and a retry is safe.
2. **Merge:** golden records are rebuilt from *all* raw rows by a pure function (`src/domain/merge.ts`).
   Same inputs in any order give an identical output (tested). Idempotency comes from determinism, not from "skip if seen".
3. **Serve:** golden records are stored as JSONB with indexed `care_manager` and `status` columns.

### Merge rules (from the kickoff with Omar)
- **Same person:** same normalised last name + birth year + sex + phone, **and** first names equal or nickname-equivalent
  (Peggy↔Margaret, Ray↔Raymond, Alex↔Alejandro). Auto-merge only on that strong match, because a wrong merge is worse than a duplicate.
  A name match with only one of sex or phone agreeing goes to `review_queue`, never auto-merged.
- **What wins:** per field, the newest record by **event time** (snapshot date, then `last_contact_at`), never by arrival time.
  **Tie-break (Omar had no rule):** lowest source `member_id`. That's arbitrary but deterministic.
  Field provenance and conflicting fields are kept on every golden record.
- **Gaps:** the union of open gaps across the newest-snapshot records in the cluster, so a gap open in any current source stays open.
  A claim for GSD/CBP/BCS-E with a service date in measure year 2026 closes that gap, even if it is after the 2026-12-09 snapshot.
- **Safety flags fail safe:** any source saying opted-out or deceased wins. An `opted_out` outcome posted via the API also excludes the member.
- **Golden id:** `gm_` + HMAC(secret, tenant + lowest member_id in the cluster). It's opaque, contains no PHI, and is stable across replays.

### Worklist priority (my call, per Omar)
Excluded: deceased, opted out, no open gaps. `needs_review` (held back, never called): identity changed across schema versions. `needs_contact_info` (shown separately, not hidden): no valid phone, or the last outcome was `wrong_number`.
Order: (1) not `reached` in the last 3 days, (2) more open gaps first (one call can close more measures), (3) higher risk score,
(4) longest since last contact, with never-contacted first, (5) golden_id.
At kickoff I said "then oldest gap". All gaps share measure year 2026, so the gap's age carries no signal and I used risk score instead.

## Schema v2 cutover (stage 3)

Northstar CareOS moves the member feed to schema v2 (`data/schema_v2_changes.md`). v1 retires after 2026-12-16 23:59 PT. During the overlap, both formats arrive in the same feed.

- **Ingest:** `POST /v1/ingest/members` accepts the v1 page envelope, a bare v2 array, or both formats mixed. The schema is detected per row. `normalizeMemberV2` maps v2 onto the same internal record, so merge, idempotency (v2 key = hash of the row) and exclusions share one code path. The duplicated Rosa Delgado row shows `rows_duplicate: 1`.
- **Newest wins across schemas:** order by event time (v1 = snapshot date, v2 = `emitted_at`), then `record_version`, then schema version. Example: SYN-M-921154's v2 record (emitted 12-08) loses to the 12-09 v1 snapshot.
- **Consent moved:** `contact.consent.outreach` `granted` means contactable. `revoked`, missing or unknown means opted out (my call, conservative). **Agreed with Omar:** consent is the exception to "newest wins". If *any* version of a member says opted out or revoked, the member is do-not-contact until Leila Mwangi confirms otherwise. `deceased` is taken from any version. Example: SYN-M-463635 (revoked 12-13) is excluded.
- **Gaps:** only `status: open` counts. Ana Velasquez's closed CBP gap is dropped.
- **Reprocess, not migrate:** golden records are re-derived from the stored raw payloads with the current normalisers, on every ingest, on boot and via `POST /v1/admin/rebuild`. No data migration is needed; one `ALTER TABLE … ADD COLUMN schema_version DEFAULT 1` marks existing rows as v1.
- **Identity drift, held back (agreed with Omar):** 4 member_ids carry a different person in v2 (different name, sex and/or birth year). Rather than risk phoning the wrong person, these members get status `needs_review`: off the callable list, counted in the worklist as `held_for_review`, listed in `review_queue`, and flagged `identity_changed_across_versions` on the golden record. Their excluded/deceased status still applies.
- **Feed assumption:** v2 is treated as **deltas**. A member missing from a v2 batch keeps their last known record and is never treated as removed or disenrolled. If v2 turns out to be a full snapshot, the same behaviour is still safe; we'd add a "not seen since" staleness flag.
- **06:00 PT lists:** worklists are computed on read from golden records that are rebuilt inside each ingest transaction, so the lists are current as soon as the morning feed lands. The risk is the free tier's cold start: warm the service before 06:00 PT, or move to a paid instance.
- **Rollback:** set the env var `MEMBER_SCHEMAS=v1` and restart. The boot rebuild then ignores v2 rows (still stored), and output is identical to pre-cutover (112 golden; tested). Set `v1,v2` to roll forward without re-ingesting.

## Assumptions
- `snapshot_date` is the event time of a member row. Members missing from a later export are kept and never assumed disenrolled.
- Unrecognised opt-out values are treated as **opted out** (fail safe) and recorded as a data issue.
- Informational claim codes (A1C-LAB, FLU, AWV) don't close gaps. An A1C *lab* isn't proof of GSD *control*. The `note` field is a hint only; the code + date decide.
- Claims for unknown members are stored and applied automatically once the member arrives.
- Contact outcomes attach to the cluster's anchor `member_id`, so they survive re-merges. Reusing an `Idempotency-Key` returns the original outcome.
- Auth is a static API key per tenant (this is a backend service). The care-manager UI would use the IdP's short-lived sessions with an idle timeout.

## Data issues found
- **3 nickname duplicates** under different member_ids (Peggy/Margaret Ibarra, Raymond/Ray Saldana, Alejandro/Alex Fairweather). All merged.
  The Saldana pair disagrees on care manager and gaps: the tie-break picks Brooks T.; gaps are unioned; the conflict is recorded.
- **3 decoys:** same surname + birth year but different sex and first name (Prewitt, Yarbrough, Nakashima). Kept separate.
- `outreach_opt_out` comes in 8 spellings: `N/no/0/""` and `yes/TRUE/1/Y`.
- 3 members are deceased. 22 have never been contacted. 17 have `wrong_number` as their last outcome.
- Phones are shared across unrelated members (e.g. one number on 5 records), so phone alone isn't identity.
- 4 claims close gaps after the snapshot. 4 are informational.
- No rows failed validation. Rejects would be recorded per run with row reference + reason (no PHI) in `/v1/admin/status`.

## What I cut
- Incremental merge (it rebuilds the whole tenant per ingest; fine at 115 rows, see the architecture note).
- A review-queue UI and endpoints to resolve review items or unmerge.
- Pulling from the live API with 429/Retry-After handling (ingest is push-based).
- Redirects for golden ids that change when clusters change. Short-lived tokens / OAuth. Encryption beyond managed-Postgres at-rest + TLS.
- k8s manifests.

## Architecture note: scaling to 5M members per tenant

*(≤300 words)*

**Flow.** A per-tenant fetcher pulls pages under a 5 req/s token bucket, honouring 429 `Retry-After`. It writes each page to object storage (`tenant/source/snapshot/page`, with a checksum) and enqueues `{tenant, object_key, sha}` on a queue partitioned by tenant (SQS FIFO or Kafka). Consumers parse in batches and `COPY` into a staging table, then `INSERT … ON CONFLICT DO NOTHING` into raw tables.

**Idempotency.** Delivery is at-least-once. Raw rows keep the content-hash key, so redelivery, page resends and re-pulls are no-ops. A `processed_messages(sha)` table short-circuits whole duplicate pages. The merge stays a pure function, so recomputing is always safe.

**Incremental merge.** A full-tenant rebuild doesn't scale to 5M members. Each consumer emits the blocking keys it touched (`last_name|birth_year`). Merge workers recompute only those blocks, taking one advisory lock per block, and upsert the golden rows. Late claims recompute only their member's cluster.

**Retries.** Exponential backoff with jitter, 5 attempts, for transient errors only (DB timeout, 5xx). Validation failures are not retried; they go to `rejected_rows` with a reason and row reference.

**Dead letters.** After max attempts the message goes to a DLQ with its error class. We alert on DLQ depth and age. A replay tool re-enqueues messages after a fix, which is safe because ingest is idempotent.

**Backpressure.** Bounded consumer concurrency sized to the DB pool. The fetcher pauses when queue lag passes a threshold. Batching (about 1k rows per transaction) keeps transactions short. Worklist reads use a replica.

**What Postgres gives up.** Transactions, unique constraints and RLS make correctness cheap. The cost is horizontal write scale: one primary absorbs all ingest. 5M members per tenant (tens of GB) still fits, with tables hash-partitioned by tenant, and Citus or database-per-tenant later. JSONB golden rows are poor for analytics, so CDC feeds the warehouse. Freshness is minutes, not streaming.

## AI-usage note

*(≤150 words)*

**Tools:** Claude Code (Claude Opus) as a pair programmer in the terminal.
**Used for:** profiling the synthetic exports (it found the 3 nickname duplicates, the decoys and the 8 opt-out spellings), scaffolding the Fastify/Postgres service, the pure merge function and its tests, and drafting this README.
**Rejected:** at kickoff the AI-drafted plan ranked the worklist by "oldest gap". Once the data was profiled, every gap shared measure year 2026, so gap age carried no signal; I replaced it with risk score. I also noticed that local tests ran as a Postgres superuser, which silently bypasses RLS, so I re-ran them as a non-superuser role and checked that an unscoped query returns 0 rows.
**Myself:** the merge and safety rules (precision-first matching, fail-safe opt-out, tie-break), reviewing every diff, the tenancy checks, and deployment.
