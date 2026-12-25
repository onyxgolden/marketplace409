# FORGE Notifications -- workflow acceptance (slice 1)

1. Add a tenant subscriber, add a "Rent due" notification for them with
   email + text also logged: confirmation names the notification and
   subscriber; in-app delivered, email/text queued log-only (nothing
   sent), delivery log shows all three rows.
2. Turn email off for rent due in that subscriber's preferences, add
   another rent-due notification with email logged: email row is
   suppressed and the confirmation says so; in-app still delivers.
3. Mark the notification read: unread badge drops; mark unread: it
   returns. Search and category/unread filters narrow the inbox;
   badge count stays whole-inbox.
4. Edit title/category/subscriber/link; an external link
   (https://...) is refused in plain words.
5. Delete the subscriber: their notifications stay in the inbox
   unassigned, the confirmation states the count, preferences are gone.
6. Delete a notification: it and its delivery-log rows are gone.
7. Another workspace sees none of it (RLS + owner filter, PGlite-proven).
8. Before the migration is applied, the screen shows the not-applied
   banner instead of erroring (API 503).
