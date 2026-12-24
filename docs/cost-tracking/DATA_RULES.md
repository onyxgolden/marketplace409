# Cost Tracking — data rules

- `cost_codes`: owner_id text + id text composite PK (scheduling convention),
  parent_id self-FK ON DELETE RESTRICT, unique (owner_id, code),
  cost_type in labor/material/equipment/subcontract/other, blank code/name
  refused by check constraint.
- Cycle prevention is a DB trigger (ancestor walk), not only API validation.
- RLS forced; policy `has_workspace_access(owner_id)` for authenticated;
  anon/public revoked explicitly (default privileges grant broadly here).
- `cost_transactions`: project + cost code required, work package optional;
  composite FKs (owner_id, project_id) -> forge_projects,
  (owner_id, cost_code_id) -> cost_codes, (owner_id, work_package_id) ->
  forge_work_packages, all ON DELETE RESTRICT (cross-owner refs impossible).
  Negative amount = credit; quantity/man-hours >= 0; tags text[];
  attachments jsonb metadata array. Production migration needs Jason's word.
- `cost_budget_lines`: one line per owner+project+cost code+work package
  (unique index coalesces null work package). Budget amount/quantity/hours
  >= 0. Variance computed in domain: a line with no work package covers all
  transactions for that project+code; variance % null when budget is zero.
- `cost_budget_revisions`: append-only history written by DB trigger on
  budget insert/update (old/new jsonb, actor from updated_by/created_by,
  reason from revision_reason). Authenticated gets select+insert only —
  no update/delete grant or policy. Deleting a budget line cascades its
  revisions. Work-package picker is an optional ID field until an
  owner-wide package list endpoint exists (list route is project-scoped).
- `cost_commitments` (20261224140000, file-only): PO/subcontract against
  project + cost code (+ optional work package), same composite FKs /
  RESTRICT / RLS shape. No over-invoicing (`invoiced_amount <=
  committed_amount`; a change order raises committed first). Status must
  agree with amounts, in DB check and domain alike: open => invoiced 0;
  partially_invoiced => 0 < invoiced < committed; closed => any invoiced
  <= committed. Reopening a closed commitment is allowed when amounts
  agree; everything editable incl. delete.
- Remaining exposure = committed - invoiced while open/partially invoiced,
  0 once closed (unspent remainder released, not forecast).
- Forecast EAC per budget line = actual + remaining commitment + ETC.
  ETC is a manual placeholder 0 (`etcManual`, labeled in UI "ETC not yet
  included — rate-table projection coming") until rate tables land. This
  assumes invoiced amounts are also recorded as actual transactions, so
  invoiced cost counts once (through actuals) and remaining exposure
  excludes it. Variance $/% = budget - forecast EAC; budget-vs-actual
  variance kept alongside (`budgetVsActualVariance*`); % null at zero
  budget. Rollup totals sum the budget lines as presented and flag
  `mayDoubleCount` when a whole-code line overlaps packaged lines.
  Actuals/commitments with no covering budget line surface as
  `unbudgetedScopes` (budget 0) instead of hiding; `byCostCode` groups
  variance per project+cost code ignoring work package.
