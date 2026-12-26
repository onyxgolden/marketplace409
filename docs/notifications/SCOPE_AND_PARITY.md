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
| workflows / triggers | payment_failed from Stripe webhook (deduped, gate-off default); others later | 2 (built) |
| email provider | existing Resend sender + rental_email_settings identity, FORGE_NOTIFICATIONS_EMAIL_ENABLED gate (default off), editable templates, bounded retry (3) | 2 (built) |
| sms/push providers | none connected; queued = log only | later, Jason's word + provider pick |
| topics / broadcasts | -- | not scoped |
| digests | -- | not scoped |

Slice 1 is the core: subscribers, inbox with read/unread, preferences
gating, delivery log. Slice 2 adds the email channel on the existing
Resend sender (gate default off -- no production behavior change until
Jason flips it after the migrations are applied), per-category editable
templates, bounded retry, and the payment_failed trigger from the
Stripe webhook. SMS/push rows still say "log only" so the log never
claims a send that did not happen.
