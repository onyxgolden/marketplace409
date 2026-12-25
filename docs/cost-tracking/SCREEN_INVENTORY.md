# Cost Tracking — screen inventory

| Route | Screen | State |
|---|---|---|
| `/forge/cost` | Cost code tree: add/edit/delete, parent picker, type, unit | Built slice 1 (this lane); shows not-applied banner until migration is applied |
| `/forge/cost` Transactions section | Add/edit/delete actuals; project picker from hierarchy selector, cost-code picker, work package optional ID field | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Commitments section | Add/edit/delete POs/subcontracts; committed/invoiced/remaining, status | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Budgets, forecast & variance section | Add/edit/delete budget lines; budget/committed/actual/remaining/forecast EAC (pinned ETC labeled rate-table/manual/none) + variance $/%, totals, unbudgeted scopes, revision History | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Rate tables section | Add/edit/delete company versions + manpower/equipment/material rates inside the selected version | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Remaining work & projection section | Add/edit/delete remaining work + lines, Run projection (pins ETC snapshot), delete projection; manual override labeled | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Daily logs, rentals & reconciliation section | Add daily log (manpower/equipment/material lines, pinned estimate), mark billed/reconciled/back, delete; rental records with actual off-rent repricing; weekly report generate + pin snapshot; aged unreconciled callout | Built Dec 24 stacked on #897; not-applied banner until migration applied |
| `/forge/cost` Import section | Pick .csv/.xlsx, saved mapping presets (add/edit/delete), column matching, preview with per-row errors + already-imported flags, confirm (partial or all-or-nothing), import history with delete-record | Built Dec 24 stacked on #897; not-applied banner until migration applied |
