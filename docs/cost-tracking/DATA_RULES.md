# Cost Tracking — data rules

- `cost_codes`: owner_id text + id text composite PK (scheduling convention),
  parent_id self-FK ON DELETE RESTRICT, unique (owner_id, code),
  cost_type in labor/material/equipment/subcontract/other, blank code/name
  refused by check constraint.
- Cycle prevention is a DB trigger (ancestor walk), not only API validation.
- RLS forced; policy `has_workspace_access(owner_id)` for authenticated;
  anon/public revoked explicitly (default privileges grant broadly here).
- No dollar figures in slice 1. Transactions/budgets/rates carry money in
  later slices; production migration for any of them needs Jason's word.
- Work Package Builder stays cost book of record for packages; Cost Tracking
  transactions will FK to it (exact target settled in the transactions slice
  against the live schema).
