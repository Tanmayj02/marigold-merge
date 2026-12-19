# Northstar CareOS member export: schema v2 (synthetic)

All data is synthetic.

| v1 field | v2 field |
|---|---|
| member_id | id |
| first_name / last_name | name.given / name.family |
| sex | sex |
| birth_year | birth_year |
| preferred_language | lang (ISO 639-1, e.g. `es`, `en`) |
| phone | contact.phone (E.164) |
| care_manager | assigned_cm |
| risk_score | risk.score |
| open_gaps | gaps[] with {measure, status: open/closed} |
| last_contact_at / last_contact_outcome | last_contact.at / last_contact.outcome |
| outreach_opt_out | contact.consent.outreach (`granted` / `revoked`) + contact.consent.updated_at |
| deceased_date | deceased_on |
| (none) | record_version, emitted_at (ISO 8601 UTC) |

- v2 is sent as a single array with no pagination in this file.
- v1 is retired after 2026-12-16 23:59 PT.
- During the overlap, the same member may appear in both formats.