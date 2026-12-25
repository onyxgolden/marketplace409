# FORGE Notifications -- screen inventory

- `/forge/notifications` -- one screen, single column, 360px, 44px
  targets, plain-words confirmations, not-applied banner until the
  migration lands.
- Header: unread badge + count; log-only explanation for
  email/text/push.
- Inbox: search, category filter, unread-only toggle; unread first;
  mark read/unread, edit, delete per notification; subscriber name,
  category, time, in-app link.
- New/edit notification form: title, message, category, subscriber
  picker, link path, "also log" channel checkboxes (email/text/push,
  create only).
- Subscribers: list with kind/email/phone + notification/unread
  counts, edit/delete (delete keeps notifications, count stated);
  add/edit form (name, kind, email, phone).
- Channel preferences: subscriber picker + category x channel toggle
  matrix (default-on; off = suppressed).
- Delivery log: newest first, notification title, channel, status,
  plain-words detail (delivered / queued log-only / suppressed).
