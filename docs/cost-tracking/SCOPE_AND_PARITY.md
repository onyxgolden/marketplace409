# Cost Tracking — scope and parity

Jason's word Dec 23, 2026: build cost tracking for cost engineers natively in
the FORGE stack (Next.js/Supabase); ezBookkeeping (MIT) is design reference
only — no fork, no copied code without license notice. Route: `/forge/cost`
(confirmed Dec 24). Scheduling owns the P6/MS Project/Excel schedule-import
parser; Cost Tracking reads. Receipt OCR reuses the existing Google Cloud
Vision adapter (rental documents) when structured extraction lands.

## Slice 1 (this lane: cost code tree vertical workflow)
- [x] Cost code tree, unlimited depth: code, name, parent, type
  (labor/material/equipment/subcontract/other), optional unit of measure.
  Everything editable incl. delete; delete refused while children exist.
- [x] Cost transactions (project, cost code, work package FK, date, amount,
  quantity, man-hours, vendor, PO ref, comment, attachment metadata, tags)
  — built Dec 24 stacked on PR #897, migration file-only.
- [x] Budget lines per project+cost code (+ optional work package) with
  trigger-recorded append-only revision history — built Dec 24, file-only.
- [x] Commitments (PO/subcontract, committed, invoiced-to-date, remaining
  exposure; no over-invoicing; status must agree with amounts; closed
  releases the remainder) — built Dec 24 stacked on #897, migration
  file-only (20261224140000).
- [x] Variance: budget vs committed vs actual vs forecast EAC with
  variance $/% vs forecast, budget-vs-actual alongside, rollup totals
  (mayDoubleCount flagged on whole-code + packaged overlap), unbudgeted
  scopes, and per-cost-code grouping — built Dec 24.
- [x] Rate tables per company (effective-dated versions; manpower
  ST/OT/DT + per diem + burden/markup, equipment tiers/minimums/
  delivery/pickup/unload/reload/fuel/operator, material markup/tax/
  freight) + remaining-work inputs + pinned rate-based projection
  (ETC; EAC = actual + ETC where a projection covers the line, else
  actual + remaining commitment; manual ETC override labeled) — built
  Dec 24 stacked on #897, migration file-only (20261224150000).
  Addenda Dec 23 23:33/23:44/23:46 (projection half; daily-log half
  still queued below).
- [x] Daily manpower/equipment/material logs (estimates pinned to the
  rate version effective on the log date), equipment rental records
  (planned-duration estimate, actual-duration expected billed, tier
  boundary alerts), estimate-vs-billed reconciliation
  (estimated -> billed -> reconciled, variance/accuracy, aged items),
  weekly report + pinned snapshots — built Dec 24 stacked on #897,
  migration file-only (20261224160000). Addenda Dec 23 23:40/23:44/
  23:46. Report generation only; sending is Jason-gated.
- [x] CSV/Excel import into transactions with saved column-mapping
  presets per company/source, preview-before-confirm with per-row
  errors, partial import (all-or-nothing optional), content-
  fingerprint duplicate protection — built Dec 24 stacked on #897,
  migration file-only (20261224170000). Slice 1 complete; multi-
  contractor schedule read remains Scheduling-owned (below).
- [ ] Multi-contractor master schedule read (Scheduling-owned import) —
  addendum Dec 24 00:17.

## Slice 2
Receipt/invoice structured extraction via existing Vision adapter
(review-before-save), burn rate / S-curve insights, MCP/API read,
Scheduling cash-flow reads, recurring costs.

## Gates
No production migration without Jason's separate word. No merge without
cross-review (Claude; ChatGPT post-merge re-review Dec 26, 2026).
