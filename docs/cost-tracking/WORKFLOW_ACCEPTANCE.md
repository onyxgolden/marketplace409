# Cost Tracking — workflow acceptance (slice 1, cost codes)

1. Signed-in owner opens `/forge/cost`, adds `01 General` (Other), then
   `01-100 Supervision` (Labor, MH) under it. Tree shows both, child indented,
   plain-words "Saved cost code …" confirmation each time.
2. Edit renames/reparents a code; parent picker never offers the code itself
   or its descendants.
3. Delete on a code with children is refused in plain words; leaf delete works.
4. Duplicate code in the same workspace is refused (409, plain words); the
   same code in another workspace is fine.
5. Co-owner (Brandy) sees and edits the same tree; a stranger sees nothing;
   anon gets nothing.
6. 360px: single column, 44px targets, no horizontal table.
7. Before the migration is applied, the screen shows the not-applied banner
   instead of erroring.

## Transactions + budgets (Dec 24, stacked on #897)

8. Owner records a transaction (project + cost code + date + amount);
   plain-words "Saved $… cost transaction…" confirmation; edit/delete work.
9. Owner adds a budget for project+cost code; the list shows budget, actual
   summed from transactions, and variance $ and % (blank % at zero budget).
10. Editing the budget with a reason appends History (old → new, reason);
    history cannot be edited or deleted from the app.
11. A second budget for the same project+code+package is refused (409).
12. Co-owner sees the same rows; stranger/anon see nothing; a project/code/
    package with cost history cannot be deleted underneath it.

## Commitments + forecast EAC (Dec 24, stacked on #897)

13. Owner adds a PO commitment (project + cost code + committed amount);
    list shows committed, invoiced, remaining; plain-words confirmation.
14. Invoicing past the committed amount is refused in plain words
    (change order first); status must match invoicing (Open with
    invoicing, Partially invoiced at $0 or in full all refused).
15. Closing a commitment early releases its remainder (remaining $0);
    reopening works when amounts agree; edit/delete work.
16. Budget list shows committed, remaining commitment, forecast EAC
    (actual + remaining, ETC $0 labeled not-yet-included), variance vs
    forecast and budget-vs-actual; totals roll up; spend with no covering
    budget line is called out, not hidden.
17. Co-owner sees the same commitments; stranger/anon see nothing; a
    project/code/package with commitments cannot be deleted underneath.

## Rate tables + projection (Dec 24, stacked on #897)

18. Owner adds a company rate table (effective date), then manpower
    (craft ST/OT/DT, per diem, burden/markup), equipment (type,
    operated/bare, tiers, minimum, delivery/pickup/unload/reload, fuel,
    operator), and material (unit price, markup/tax/freight) rates;
    duplicate craft/type/material in one version refused in plain words.
19. Owner adds remaining work (project + cost code, craft hours ST/OT/DT
    + per-diem days, equipment planned days + operating hours, material
    quantities) and runs a projection: ETC pins with the rate-table
    version named; editing rates afterward does not move the pinned ETC.
20. Equipment ETC uses the cheapest tier combination (6 days can bill as
    1 week), enforces minimums, adds delivery/pickup/unload/reload +
    fuel + operator; operator already in manpower adds $0 (no double
    count); bare adds no operator.
21. A craft/type/material missing from the table refuses the projection
    in plain words (never silent $0); a manual ETC override pins labeled
    manual with the computed figure alongside.
22. Budget forecast EAC = actual + ETC where a projection covers the
    line (remaining commitment shown, not double-counted); no projection
    = actual + remaining commitment, labeled.
23. Co-owner sees the same tables/work/projections; stranger/anon see
    nothing; a table or remaining-work record with pinned projections
    cannot be deleted underneath them.

## Daily logs + rentals + reconciliation + weekly report (Dec 24, stacked on #897)

24. Owner logs a day per company (craft headcount + ST/OT/DT total
    hours, equipment units/planned days/operating hours, material
    receipts); lines price as estimates from the rate version
    effective on the log date, pinned with a snapshot; plain-words
    "Saved daily log … estimated $…" confirmation.
25. Equipment accrues at the planned tier (24 planned days accrues at
    the monthly tier, not the daily rate); fuel from logged gallons
    or burn estimate; operator adds $0 when already in the manpower
    log (flag or same craft) — never double-counted; bare adds none.
26. An unpriced craft/type/material refuses the log in plain words;
    a manual estimated amount carries the line, labeled manual.
27. When billing arrives, Mark billed (amount + invoice ref) shows
    variance vs estimate; Mark reconciled closes the line; Back to
    estimated clears billing fields for corrections. A billed line's
    estimate cannot be edited until it moves back to estimated.
28. Rental record estimates at planned duration with minimums +
    delivery/pickup + unload/reload; setting the actual off-rent
    reprices expected billed at the actual tier and calls out a tier
    change; billing shows variance vs estimate and vs expected.
29. Weekly report for a week start shows effective actual with the
    still-estimated portion named, manpower/equipment summaries,
    to-date variance/accuracy, aged unreconciled items, active
    rentals, and projected final vs budget; Pin snapshot saves it.
30. Co-owner sees the same logs/rentals/reports; stranger/anon see
    nothing; a pinned rate table or project/code cannot be deleted
    underneath a log or rental; deleting a log cascades its lines.

## CSV/Excel import (Dec 24, stacked on #897 — slice 1 complete)
31. Owner picks a .csv/.xlsx billing file; columns auto-match from
    common headers or a saved mapping preset (per company/source,
    editable incl. delete); Preview shows every row with plain-words
    errors and already-imported flags — nothing saved yet.
32. Confirm imports the good rows as transactions and skips
    error/duplicate rows, counted in the confirmation and the import
    history; all-or-nothing refuses the whole file on any row error.
    Unknown cost codes/projects/work packages are row errors, never
    silently created.
33. Re-importing the same file (or the same rows in another file)
    posts nothing twice — content fingerprints under a DB unique
    index; identical charges inside one file both import. Deleting
    a mapping or import record keeps transactions and protection.
34. Co-owner sees the same mappings/history; stranger/anon see
    nothing; a mapping's default project cannot be deleted under it.
