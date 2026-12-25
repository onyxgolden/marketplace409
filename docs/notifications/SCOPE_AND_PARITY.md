# FORGE Notifications -- scope and parity

Design reference: Novu (MIT) -- entity shape only, no code copied;
enterprise folder out; FORGE-native tables/auth/RLS. Purpose: one inbox
in front of Rental/CRM events (rent due/paid/late, tenant invite,
maintenance, deal stage, task due, payment failed) with per-person
channel preferences and an honest delivery log. Owner login (Jason +
Brandy) is never subscription-gated.

| Novu entity | FORGE | Slice |
|---|---|---|
| subscribers | notification_subscribers | 1 (built) |
| notifications (in-app feed) | notifications + read_at | 1 (built) |
| subscriber preferences | notification_preferences (overrides, default-on) | 1 (built) |
| delivery / execution log | notification_deliveries (queued/delivered/failed/suppressed) | 1 (built, log-only outside in-app) |
| workflows / triggers | FORGE modules create notifications via API | later (Rental/CRM wiring) |
| email/sms/push providers | none connected; queued = log only | later, Jason's word + provider pick |
| topics / broadcasts | -- | not scoped |
| digests | -- | not scoped |

Slice 1 is the core only: subscribers, inbox with read/unread,
preferences gating, delivery log. Nothing is sent outside the app;
email/sms/push rows say "log only" so the log never claims a send that
did not happen.
