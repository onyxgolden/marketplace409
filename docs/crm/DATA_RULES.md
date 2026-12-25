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
