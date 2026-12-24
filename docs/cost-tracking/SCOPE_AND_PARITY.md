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
- [ ] Commitments (PO/subcontract, committed, invoiced-to-date, remaining).
- [~] Variance: budget vs actual $ and % built Dec 24 (domain compute;
  no-work-package budget covers all actuals for project+code). Committed
  and forecast EAC remain queued with commitments/rates.
- [ ] Rate tables per company + rate-based projection (ETC/EAC, pinned
  rate-table version) — addendum Dec 23 23:33.
- [ ] Daily manpower/equipment logs, weekly report, estimate-vs-billed
  reconciliation — addenda Dec 23 23:40/23:44/23:46 (rental tiers,
  minimums, delivery/pickup/unload/reload, fuel/operator).
- [ ] CSV/Excel import with saved column-mapping presets.
- [ ] Multi-contractor master schedule read (Scheduling-owned import) —
  addendum Dec 24 00:17.

## Slice 2
Receipt/invoice structured extraction via existing Vision adapter
(review-before-save), burn rate / S-curve insights, MCP/API read,
Scheduling cash-flow reads, recurring costs.

## Gates
No production migration without Jason's separate word. No merge without
cross-review (Claude; ChatGPT post-merge re-review Dec 26, 2026).
