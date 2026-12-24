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
- Forecast EAC per budget line: actual + pinned-projection ETC where a
  projection covers the line (ETC is the full remaining-work estimate;
  adding remaining commitment would double-count), else actual +
  remaining commitment with ETC 0 labeled `etcSource: "none"`. This
  assumes invoiced amounts are also recorded as actual transactions, so
  invoiced cost counts once (through actuals) and remaining exposure
  excludes it. Variance $/% = budget - forecast EAC; budget-vs-actual
  variance kept alongside (`budgetVsActualVariance*`); % null at zero
  budget. Rollup totals sum the budget lines as presented and flag
  `mayDoubleCount` when a whole-code line overlaps packaged lines.
  Actuals/commitments with no covering budget line surface as
  `unbudgetedScopes` (budget 0) instead of hiding; `byCostCode` groups
  variance per project+cost code ignoring work package.
- `cost_rate_tables` (20261224150000, file-only): one row = one company's
  effective-dated rate version, unique (owner, company, effective_date).
  `cost_manpower_rates` per craft (ST required; OT/DT blank derive
  1.5x/2x ST; billing = base x (1+burden%) x (1+markup%); per diem/day).
  `cost_equipment_rates` per type + operated/bare (at least one of
  hourly/daily/weekly/monthly priced; minimum rental days; delivery/
  pickup/unload/reload each end; fuel type/burn/price; operator craft +
  optional explicit operator $/hr). `cost_material_rates` per material
  (unit price, markup %, tax % on material+markup, freight/unit untaxed).
  Rate lines cascade with their table; craft/type/material matching is
  case-insensitive and case-only duplicates are refused by the API.
- `cost_remaining_work` + manpower/equipment/material lines: remaining
  ST/OT/DT hours + per-diem man-days, planned rental days/hours +
  operating hours per unit, remaining material quantities, per project +
  cost code (+ work package). Header carries optional rate table, company
  (effective-date pick), as-of date, remaining quantity, and a manual ETC
  override (labeled manual; wins over computed, computed kept alongside).
  Lines cascade with the header.
- `cost_projections`: pinned snapshot (rate table id + copied company/
  name/effective date, as-of, ETC, source rate_table/manual_override,
  breakdown + rate snapshot jsonb). Later rate edits never reprice it;
  reprice = new projection; delete + rerun is the edit path. A rate-table
  projection must name its table; manual may stand alone. Unpriced lines
  (missing craft/type/material, operated unit with no operator rate)
  refuse the pin instead of pricing $0, unless a manual override carries
  the ETC (warnings still reported). Operator cost: operated only, $0
  when operator hours are already in the manpower lines. Rental pricing:
  month=30d/week=7d, planned days round up, minimum floors billable days,
  cheapest covering combination (over-cover allowed), hourly competes
  when planned hours given and minimum <= 1 day. Table/remaining deletes
  RESTRICT while pinned projections reference them.
- Budgets GET reads latest projection per remaining-work header; if the
  rates migration is not applied yet it still serves budgets with
  `etcNotApplied: true` instead of 503ing the whole section.
