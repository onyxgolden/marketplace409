# FORGE CRM -- workflow acceptance (slices 1-2)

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
