# FORGE CRM -- screen inventory

- `/forge/crm` -- Contacts tab (default): add/edit/delete contact, company
  picker, relationship, search. Companies tab: add/edit/delete company,
  kind, contact counts, search. One column, 360px, 44px targets,
  plain-words confirmations, not-applied banner until migration lands.
- `/forge/crm` Deals tab (slice 2): open-pipeline totals, add/edit/delete
  deal, stage columns wide / stage picker + grouped list at 360px, move
  via select, per-stage + weighted totals, search by title/company/contact.
- `/forge/crm` Activity tab (slice 3): composer (type/subject/details,
  contact/company/deal pickers, when/due), timeline newest first, edit/
  delete, task complete/reopen. Tasks tab: overdue/today/upcoming/completed
  buckets + counts. Contact/company/deal rows: History expander (that
  record's timeline), Log activity (prefilled composer), last-contacted date
  on contacts/companies. Activities failing to load (migration pending)
  reports in its own tabs without breaking the rest.
- Later: tags/import/linkage (slice 4).
