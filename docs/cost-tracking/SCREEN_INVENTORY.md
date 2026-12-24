# Cost Tracking — screen inventory

| Route | Screen | State |
|---|---|---|
| `/forge/cost` | Cost code tree: add/edit/delete, parent picker, type, unit | Built slice 1 (this lane); shows not-applied banner until migration is applied |
| `/forge/cost` Transactions section | Add/edit/delete actuals; project picker from hierarchy selector, cost-code picker, work package optional ID field | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Commitments section | Add/edit/delete POs/subcontracts; committed/invoiced/remaining, status | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Budgets, forecast & variance section | Add/edit/delete budget lines; budget/committed/actual/remaining/forecast EAC (ETC $0 labeled) + variance $/%, totals, unbudgeted scopes, revision History | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` (later slices) | Rates/projection (real ETC), daily logs, import | Not built — queued slices, see SCOPE_AND_PARITY.md |
