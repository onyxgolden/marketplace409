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
