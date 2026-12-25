# FORGE CRM -- workflow acceptance (slices 1-3)

1. Add a CPA firm, add a CPA contact at it: confirmation reads
   "Saved contact <name> at <firm>."; company shows 1 contact.
2. Edit both; search finds them by name, firm, email, "CPA".
3. Delete the firm: contact remains, company cleared, confirmation says so.
4. Another workspace sees none of it (RLS + owner filter, PGlite-proven).
5. Before the migration is applied, the screen shows the not-applied
   banner instead of erroring (API 503).
6. Add a deal at a company in Proposal with a value: confirmation names
   deal, company, stage; board shows it under Proposal with weighted value;
   open pipeline counts it.
7. Move it to Won: probability becomes 100%, closed_at stamps, open
   pipeline no longer counts it. Reopen to Negotiation: closed_at clears.
8. Delete its company/contact: deal remains, links cleared.
9. Log a call on a contact: timeline + contact History show it newest
   first; contact and its company show "last contacted" that date. A newer
   note does not move last contacted.
10. Add a task due yesterday, one due later today, one next week: Tasks tab
    buckets them overdue/today/upcoming. Complete the overdue one: it moves
    to Completed; reopen returns it. Edit/delete both kinds.
11. Delete its contact/company/deal: the activity remains, links cleared.
    An unlinked note/task is allowed.
