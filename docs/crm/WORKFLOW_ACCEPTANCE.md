# FORGE CRM -- workflow acceptance (slice 1)

1. Add a CPA firm, add a CPA contact at it: confirmation reads
   "Saved contact <name> at <firm>."; company shows 1 contact.
2. Edit both; search finds them by name, firm, email, "CPA".
3. Delete the firm: contact remains, company cleared, confirmation says so.
4. Another workspace sees none of it (RLS + owner filter, PGlite-proven).
5. Before the migration is applied, the screen shows the not-applied
   banner instead of erroring (API 503).
