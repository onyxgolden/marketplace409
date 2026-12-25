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
- `cost_daily_logs` + `cost_daily_log_lines` (20261224160000, file-only):
  one company/project/cost-code/date per log; pinned pricing basis
  (rate_table_id RESTRICT + copied company/name/effective date + full
  rate_snapshot jsonb). Lines unified manpower/equipment/material;
  estimated_amount pinned at save (estimate_source rate_table/
  manual_override, override required iff manual, breakdown jsonb).
  Manpower hours are TOTAL craft hours; per-diem man-days blank =
  headcount. Equipment daily accrual: planned total days prices the
  cheapest tier combination (minimums enforced) amortized per planned
  day; no planned length prices accrued days directly. Delivery/
  pickup + unload/reload default off on daily lines (rental record
  carries them). Fuel: logged gallons/unit win, else operating hrs x
  burn, priced at line override or rate. Operator: operated only,
  $0 when operator_in_manpower OR the operator craft is in the same
  log's manpower lines (double-count guard, note in breakdown).
  Unpriced lines refuse the save unless a manual override carries
  them. Reconciliation estimated -> billed -> reconciled on every
  line: DB check + domain agree (estimated carries no billing fields;
  billed requires amount+date, no reconciled date; reconciled
  requires all, reconciled >= billed). Backward moves clear later
  fields. Estimate frozen once billed (pricing edits refused; move
  back to estimated first). Variance = billed - estimated, % null at
  zero estimate; effective actual = billed once billed, else estimate.
- `cost_equipment_rentals`: vendor rental, on/planned-off/actual-off
  dates (off >= on, duration = off - on days, minimum 1), pinned
  snapshot like logs. Estimate = planned-duration tiers + minimums +
  delivery/pickup + unload/reload; expected_billed_amount reprices
  the actual duration (null until actual off-rent; DB check) and a
  tier-label change flags the boundary crossing. Same reconciliation
  flow and frozen-estimate rule; actual off-rent may still move after
  billing. Fuel/operator stay on daily lines, not the rental record.
- `cost_weekly_reports`: pinned snapshot (week end = start + 6 by DB
  check, report jsonb as generated, delete + regenerate to redo).
  Weekly report computes from logs: week estimated/billed/effective
  actual, manpower hours by craft, equipment unit-days/operating
  hrs/fuel, to-date position, variance + accuracy by company/kind/
  label, aged unreconciled (estimated or billed older than threshold,
  default 14 days), rentals active in week, projected final =
  effective actual to date + latest pinned ETC vs budget. Log actuals
  and cost_transactions are separate actual sources until a posting
  rule is chosen — the report labels its source and never adds both.
  Generation only; sending is a separate Jason-gated step.
- `cost_import_mappings` + `cost_import_batches` (20261224170000,
  file-only): CSV/Excel import into cost_transactions. A mapping is a
  saved preset per company/source (name unique case-insensitive per
  workspace, optional company + default project RESTRICT, column_map
  field->file-header jsonb, defaults jsonb), editable incl. delete.
  A batch is the audit row per confirmed import (file name + SHA-256
  file fingerprint, copied mapping name, counts imported/errors/
  duplicates <= row_count by DB check, imported total). Preview
  writes nothing; confirm re-parses server-side. Partial rule:
  good rows import, error/duplicate rows skip and are counted;
  allOrNothing refuses the whole file on any row error (duplicates
  still skip). Cost codes resolve by code or verified path, projects
  by id/code/name, work packages by id/code; unknown values are row
  errors, never silently created. Duplicate guard:
  cost_transactions.import_row_fingerprint = SHA-256 of canonical row
  content + occurrence among identical rows in the file, partial
  unique index per owner — re-importing the same file or rows skips
  instead of double-posting; hand-entered rows (null) never collide.
  Deleting a mapping or batch nulls the link, keeps transactions and
  fingerprints. Caps: 10 MB, 5000 rows, first worksheet, header row 1;
  .xls refused with instructions. Import target is transactions only
  (daily-log/rate-sheet import not built — flagged for cross-review).
