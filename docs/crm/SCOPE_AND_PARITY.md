# FORGE CRM -- scope and parity

Design reference: Atomic CRM (Marmelab, MIT) -- entity shape only, no code
copied; FORGE-native tables/auth/RLS. Purpose: professionals network (CPAs
first) + tenant/owner/vendor relationships, the front door in front of
Rental. Owner login (Jason + Brandy) is never subscription-gated.

| Atomic CRM entity | FORGE | Slice |
|---|---|---|
| companies | crm_companies | 1 (built) |
| contacts | crm_contacts | 1 (built) |
| deals | crm_deals (pipeline/Kanban) | 2 (built) |
| contactNotes + dealNotes | crm_activities (one timeline) | 3 (built) |
| tasks | crm_activities type=task (due_at + completed_at) | 3 (built) |
| tags | crm_tags + crm_tag_links (contacts/companies) | 4 (built) |
| sales (users) | FORGE auth/workspace members | already exists |
| import | CSV import, inspect/preview/confirm + duplicate guard + saved mappings | 4 (built) |

Linkage (slice 4, built): contact -> rental_tenants/rental_vendors/
rental_contractors, company -> rental_vendors/rental_contractors
(composite FKs, SET NULL on Rental delete, real "open in Rental" jumps),
company -> Cost Tracking company BY NAME (rate tables key on
company_name text; #897 not in this branch -- flagged, no fake cost
jump). Link, don't duplicate; operational records stay source of truth
for money. CRM scope complete (slices 1-4); merge/migration gates stand.
