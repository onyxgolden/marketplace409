# FORGE Notifications -- data rules

- owner_id workspace scoping, composite (owner_id, id) PKs, composite
  FKs notifications.subscriber_id / preferences.subscriber_id ->
  subscribers and deliveries.notification_id -> notifications; forced
  RLS, has_workspace_access, anon/public revoked. Notification data is
  never public.
- No appKey entitlement yet (no "notifications" key in
  forge_check_app_access); auth + RLS is the gate. Flagged for
  cross-review, same as CRM slice 1.
- Categories fixed: rent_due/rent_paid/rent_late/tenant_invite/
  maintenance/deal_stage/task_due/payment_failed/system/other.
  Channels fixed: in_app/email/sms/push. Subscriber kinds fixed:
  owner/tenant/vendor/professional/other.
- Preferences are overrides only: no row = enabled (default-on). One
  row per (subscriber, category, channel), unique in DB; PUT upserts.
- Delivery planning: in-app always planned (delivered, or suppressed
  if that preference is off); email/sms/push planned only when
  requested in `channels`, queued log-only (no provider connected,
  detail says nothing was sent) or suppressed by preference. No real
  outbound sends in slice 1.
- Delete subscriber => notifications kept, subscriber_id null (SET
  NULL (subscriber_id)), count stated; preferences removed (CASCADE).
  Delete notification => delivery log removed (CASCADE).
- link_path must start with "/" (in-app path only, never external).
- subscriber user_id is plain text, no FK: subscribers may have no
  FORGE login yet (unlinked until a later slice wires auth users).
- Lists are unpaginated in slice 1 (flagged; inbox/delivery log grow
  unbounded until a pagination slice).
- Migration 20261225130000 file only; production application needs
  Jason's separate word.
