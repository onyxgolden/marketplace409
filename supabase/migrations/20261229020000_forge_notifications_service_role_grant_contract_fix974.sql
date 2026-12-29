-- FORGE Notifications fix-forward (#974 residual post-merge
-- re-review, Dec 28, 2026) -- service_role grant contract for the
-- notifications lineage.
-- FORGE_NOTIFICATIONS_EMAIL_ENABLED stays OFF; nothing sends.
--
-- Defect: 20261228260000 created notification_delivery_tombstones
-- and granted select, insert to service_role, but never revoked
-- the ambient ALTER DEFAULT PRIVILEGES grant documented in
-- 20260912020000 (production migrations run as supabase_admin,
-- whose default ACL auto-grants FULL table privileges -- DELETE,
-- TRUNCATE, REFERENCES, TRIGGER included -- and EXECUTE to
-- anon/authenticated/service_role on every new object). A bare
-- positive grant is additive; it does not narrow what the role
-- already holds. service_role has BYPASSRLS, so FORCE ROW LEVEL
-- SECURITY and every RLS policy are no protection against it, and
-- the row guard triggers (guard_notification_delivery_identity,
-- guard_notification_delete) are BEFORE INSERT/UPDATE/DELETE row
-- triggers: TRUNCATE bypasses row triggers entirely (it has no
-- rows to fire on), so a service_role actor could TRUNCATE the
-- tombstones (or UPDATE/DELETE individual tombstone, delivery,
-- or notification rows) and reopen the exact cascade / erase /
-- recreate / reclaim attack #966 -> #971 -> #974 exists to close.
-- No row trigger can ever close the TRUNCATE leg; only the
-- grant/revoke boundary can, because BYPASSRLS leaves no RLS
-- backstop for this actor. The same ambient gap pre-existed on
-- notifications and notification_deliveries (20261225130000
-- revoked only public/anon; 20261228251000 then additively
-- granted service_role full CRUD on deliveries), and on the
-- sibling lineage tables (notification_subscribers,
-- notification_preferences, notification_templates,
-- payment_failed_notification_outbox), whose intended contracts
-- are likewise stated in their creating migrations but were
-- never enforced against the ambient grant. Authenticated also
-- retained ambient TRUNCATE/REFERENCES/TRIGGER on the tables
-- where 20261225130000/20261225140000 only additively granted
-- CRUD (notifications, subscribers, preferences, templates);
-- deliveries/tombstones/outbox already revoke authenticated.
--
-- Fix, following the 20260912020000 grant-contract pattern:
-- revoke ALL from service_role (and re-normalize authenticated
-- where the same ambient gap exists), then grant back only what
-- production code actually uses. Audit (Dec 28, this worktree):
--   * Direct service_role table access in app code is SELECT
--     only: deliverNotificationEmail.js reads notifications,
--     notification_subscribers, notification_preferences,
--     notification_templates; queuePaymentFailedNotification.js
--     reads notification_subscribers. No production code inserts,
--     updates, or deletes any of these tables as service_role.
--   * Every service_role write goes through a SECURITY DEFINER
--     RPC (queue_payment_failed_notification,
--     claim_notification_email_delivery,
--     begin_notification_email_handoff,
--     confirm_notification_email_handoff,
--     record_notification_email_outcome,
--     resolve_notification_email_outcome_unknown,
--     record/list/complete/defer payment-failed outbox RPCs,
--     reconcile_settled_payment_failed_events,
--     list_incomplete_payment_failed_notifications), which runs
--     as its owner and needs no table grant for the caller. The
--     tombstone writes happen inside the SECURITY DEFINER guard
--     trigger / claim / handoff functions for the same reason;
--     select, insert on tombstones is retained as the stated
--     server contract from 20261228260000 (read + append only).
--   * DELETE is therefore NOT re-granted to service_role on any
--     table here: no app or RPC path needs it (parent/child
--     deletion is an authenticated, RLS-bounded inbox action,
--     still trigger-guarded for handed-off identities), and
--     service_role DELETE/TRUNCATE is precisely the erase leg of
--     the attack. TRUNCATE, REFERENCES, and TRIGGER are not
--     re-granted anywhere in this file.
--   * payment_failed_notification_outbox keeps its stated
--     20261228211000 contract (select, insert, update) -- the
--     revoke strips only the ambient delete/truncate/references/
--     trigger excess.
--   * Functions: every lineage RPC already revokes EXECUTE from
--     public/anon/authenticated and grants service_role only
--     (verified per migration; the superseded 4-arg
--     resolve_notification_email_outcome_unknown was dropped by
--     20261228251000), so the ambient EXECUTE grant is already
--     normalized for them. The two guard trigger functions were
--     created with no revoke at all and retain ambient EXECUTE
--     for anon/authenticated/service_role; trigger functions
--     need no EXECUTE grant to fire, so all API roles lose it.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, after 20261228260000. Production untouched by this change.

-- Tombstones: append-only even for the server. Revoke first so
-- the ambient full grant (update/delete/truncate/references/
-- trigger) is actually removed, then grant back read/insert.
revoke all on table notification_delivery_tombstones from service_role;
grant select, insert
    on table notification_delivery_tombstones to service_role;

-- Parent/child: service_role reads only. All writes are
-- SECURITY DEFINER RPCs (owner-executed) or authenticated inbox
-- actions; no service_role insert/update/delete path exists.
revoke all on table notifications from service_role;
grant select on table notifications to service_role;
revoke all on table notification_deliveries from service_role;
grant select on table notification_deliveries to service_role;

-- Authenticated on notifications: same ambient excess
-- (truncate/references/trigger) over the intended CRUD contract.
revoke all on table notifications from authenticated;
grant select, insert, update, delete
    on table notifications to authenticated;

-- Sibling lineage tables, same defect, audited minimal sets:
-- service_role direct reads only (dispatcher/queue lookups);
-- authenticated keeps its intended CRUD and nothing more.
revoke all on table notification_subscribers from service_role;
grant select on table notification_subscribers to service_role;
revoke all on table notification_subscribers from authenticated;
grant select, insert, update, delete
    on table notification_subscribers to authenticated;

revoke all on table notification_preferences from service_role;
grant select on table notification_preferences to service_role;
revoke all on table notification_preferences from authenticated;
grant select, insert, update, delete
    on table notification_preferences to authenticated;

revoke all on table notification_templates from service_role;
grant select on table notification_templates to service_role;
revoke all on table notification_templates from authenticated;
grant select, insert, update, delete
    on table notification_templates to authenticated;

-- Outbox: preserve the stated select/insert/update contract,
-- strip ambient delete/truncate/references/trigger.
revoke all on table payment_failed_notification_outbox from service_role;
grant select, insert, update
    on table payment_failed_notification_outbox to service_role;

-- Guard trigger functions: no API role may execute them directly
-- (ambient EXECUTE from default privileges); triggers fire as
-- the table owner regardless of caller EXECUTE grants.
revoke all on function public.guard_notification_delivery_identity()
    from public;
revoke all on function public.guard_notification_delivery_identity()
    from anon;
revoke all on function public.guard_notification_delivery_identity()
    from authenticated;
revoke all on function public.guard_notification_delivery_identity()
    from service_role;
revoke all on function public.guard_notification_delete() from public;
revoke all on function public.guard_notification_delete() from anon;
revoke all on function public.guard_notification_delete()
    from authenticated;
revoke all on function public.guard_notification_delete()
    from service_role;
