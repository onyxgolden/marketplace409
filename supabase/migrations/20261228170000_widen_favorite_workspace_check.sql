-- Widen the favorite-workspace CHECK to every registered workspace.
--
-- The chooser registry (src/lib/workspaces.js WORKSPACES, plus the explicit
-- "health" dashboard tile) is what the favorite-workspace API validates
-- against, so the API accepts: marketplace, rentals, private-financing,
-- reservations, forge, scheduling, work-packages, designer, cost, crm,
-- doc-overview, publishing, timekeeper, notifications, dev, health.
-- But the CHECK from 20260902000100 (widened once by 20261108220000 for
-- 'work-packages') still only allowed marketplace/rentals/forge/scheduling/
-- dev/health/work-packages, so starring any newer tile passed app
-- validation and then failed at the database (ChatGPT post-merge re-review
-- Dec 28, #921/#924 NEEDS CHANGES).
--
-- This re-adds the constraint with the full registered set. Null (no
-- favorite) stays allowed: a CHECK over IN (...) passes on null.
--
-- FILE ONLY: applying needs a separate owner word. Until it is applied,
-- the favorite-workspace route turns the database's check-violation into a
-- plain-words refusal (not a 500) and the chooser shows that message and
-- keeps the previous favorite; tile links work regardless.
--
-- Adding a workspace to the registry from now on must ship with a matching
-- widening migration like this one -- the migration test
-- (user-workspace-preferences.migration.test.js) fails if the registry and
-- this constraint drift apart again.
alter table public.user_workspace_preferences
  drop constraint if exists user_workspace_preferences_favorite_workspace_id_check;

alter table public.user_workspace_preferences
  add constraint user_workspace_preferences_favorite_workspace_id_check
  check (favorite_workspace_id in (
    'marketplace', 'rentals', 'private-financing', 'reservations', 'forge',
    'scheduling', 'work-packages', 'designer', 'cost', 'crm', 'doc-overview',
    'publishing', 'timekeeper', 'notifications', 'dev', 'health'
  ));
