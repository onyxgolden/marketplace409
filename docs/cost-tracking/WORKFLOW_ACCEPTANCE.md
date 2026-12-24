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
