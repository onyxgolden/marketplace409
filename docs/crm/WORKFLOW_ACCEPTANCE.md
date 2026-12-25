# FORGE CRM -- workflow acceptance (slices 1-4, CRM scope complete)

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
12. Add a tag, tick it on a contact and a company: chips show on both
    rows; tag filter narrows both lists; untick on save unassigns.
    Delete the tag: confirmation states 1 contact + 1 company, both kept.
    A second tag with the same name in different case is refused.
13. Link a contact to a Rental tenant: row shows "Tenant: <name>" linking
    to the tenant record in Rental; clear the link and it is gone.
    Linking another workspace's tenant is refused.
14. Import a contacts CSV: read file, match columns, preview shows the
    bad row's error, the new company + tag that will be created, and
    possible-duplicate warnings; confirm imports the good rows and says
    exactly what happened. Import the same file again: rows skip as
    already imported, nothing duplicates. All-or-nothing on: the whole
    file refuses while any row errors.
15. Save the mapping, reuse it on the next file, delete it: past import
    history keeps the mapping name. Delete an import record: imported
    contacts stay and re-import still skips them.
