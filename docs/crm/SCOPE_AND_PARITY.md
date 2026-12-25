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
| tags | crm_tags + link | 4 |
| sales (users) | FORGE auth/workspace members | already exists |
| import | CSV import, preview + duplicate guard | 4 |

Linkage (slice 4): contact <-> rental_tenants, company/contact <->
rental_vendors/rental_contractors, company <-> Cost Tracking company.
Link, don't duplicate; operational records stay source of truth for money.
