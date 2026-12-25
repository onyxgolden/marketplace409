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
