# FORGE CRM -- data rules

- owner_id workspace scoping, composite (owner_id, id) PKs, composite FK
  contacts.company_id -> companies; forced RLS, has_workspace_access,
  anon/public revoked. Relationship data is never public.
- No appKey entitlement yet (no "crm" key in forge_check_app_access);
  auth + RLS is the gate. Flagged for cross-review.
- No uniqueness on company name / contact email by design; duplicate
  warnings belong to CSV import (slice 4).
- Delete company => contacts kept, company_id null (SET NULL (company_id)).
- Website stored only as http(s) URL; bare domains normalized to https.
- Migration 20261224230000 file only; production application needs
  Jason's separate word.
- Deals (slice 2): fixed stages lead/contacted/meeting/proposal/
  negotiation/won/lost; won/lost terminal, closed_at set exactly then
  (DB check), cleared on reopen. Probability defaults by stage
  (10/25/50/65/80/100/0); stage move resets unless supplied. Weighted =
  value x probability; open pipeline excludes won/lost. Company/contact
  delete keeps deals, links null. Migration 20261225080000 file only.
- Activities/tasks (slice 3): one `crm_activities` timeline, type
  call/email/meeting/note/task. Logged types carry occurred_at; tasks carry
  due_at + completed_at (null = open) -- DB checks enforce the pairing both
  ways, like deals.closed_at. Contact/company/deal links all nullable and an
  activity may be fully unlinked (flagged); deleting a linked record clears
  the link, history survives (SET NULL, flagged). Last contacted is derived
  (latest call/email/meeting; notes/tasks excluded, flagged), never stored.
  Task buckets: overdue = open and due_at < now, today = due later today
  (local day), upcoming = after today, completed separate. Migration
  20261225110000 file only. Contacts/companies still load (lastContactedAt
  null) if the activities migration is not applied yet.
- Tags/import/linkage (slice 4): `crm_tags` + `crm_tag_links` (exactly
  one of contact/company per link, DB check; deals untagged per scope).
  Tag name unique case-insensitively per workspace (the one CRM
  uniqueness, flagged); duplicate create/rename = plain-words 409.
  Assign/unassign rides the contact/company save (`tagIds` = full
  desired set, absent = leave alone); `?tagId=` filters lists. Delete
  tag removes only assignments, count stated; delete record cascades
  its assignments. Linkage: contact -> rental tenant/vendor/contractor,
  company -> rental vendor/contractor (composite FKs, SET NULL when the
  Rental record is deleted; ids validated against the workspace;
  nullable/editable/clearable) + company `cost_company_name` text link
  to Cost Tracking rate-table company names (no cost entity/#897 not in
  branch, flagged; no "open in Cost" jump until /forge/cost exists
  here). Rental jumps: tenant record deep link, vendors section,
  maintenance section (contractor directory). CSV import (Cost pattern):
  inspect -> mapped preview -> confirm, server re-parses, RFC-4180,
  10 MB / 5000 rows, CSV only. Partial default + allOrNothing.
  Duplicate guard = SHA-256 content fingerprint + occurrence index
  under partial unique index (re-import skips, identical rows in one
  file both post, hand-entered nulls never collide); email/name match
  = possible-duplicate warning, not a skip. Unknown company on a
  contact row = create on confirm (preview lists them; kind other or
  mapping default; ambiguous name = row error) -- picked + flagged.
  Tags column creates missing tags on confirm. Saved mappings
  (name unique per workspace+target) + batch audit; deleting either
  keeps imported rows/fingerprints. Migration 20261225120000 file only;
  lists degrade (empty tags, null link names) and plain saves keep
  working until it applies; real tag/link attempts 503 plainly.
