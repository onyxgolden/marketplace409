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
