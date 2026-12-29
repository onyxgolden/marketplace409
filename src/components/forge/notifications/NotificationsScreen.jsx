"use client";

// FORGE Notifications slice 1 -- inbox, subscribers, preferences,
// delivery log (/forge/notifications). 360px-usable single column, 44px
// touch targets, plain-words confirmations. Everything is editable
// incl. delete; deleting a subscriber keeps their notifications
// unassigned (count stated by the API). In-app delivery is real;
// email sends on the existing sender once Jason turns sending on
// (slice 2), with editable per-category templates and a bounded
// retry on failed rows; text/push are log-only and the screen says
// so wherever they appear.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DELIVERY_STATUS_LABELS,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_LABELS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_CHANNEL_LABELS,
  MAX_EMAIL_ATTEMPTS,
  SUBSCRIBER_KINDS,
  SUBSCRIBER_KIND_LABELS,
  canRetryDelivery,
  filterNotifications,
} from "@/domains/notifications/notifications";

const TOUCH_TARGET_PX = 44;
const EMPTY_NOTIFICATION = {
  title: "", body: "", category: "other", subscriberId: "", linkPath: "",
  email: false, sms: false, push: false,
};
const EMPTY_SUBSCRIBER = {
  displayName: "", kind: "other", email: "", phone: "", userId: "",
};

const styles = {
  page: {
    boxSizing: "border-box", maxWidth: 760, margin: "0 auto",
    padding: 16, display: "flex", flexDirection: "column", gap: 20,
    fontFamily: "inherit",
  },
  section: {
    boxSizing: "border-box", border: "1px solid #d4d4d8",
    borderRadius: 12, padding: 16, display: "flex",
    flexDirection: "column", gap: 12,
  },
  row: {
    display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center",
  },
  input: {
    boxSizing: "border-box", minHeight: TOUCH_TARGET_PX, padding: "8px 10px",
    border: "1px solid #a1a1aa", borderRadius: 8, flex: "1 1 160px",
    minWidth: 0, fontSize: 16,
  },
  button: {
    boxSizing: "border-box", minHeight: TOUCH_TARGET_PX, padding: "8px 14px",
    border: "1px solid #a1a1aa", borderRadius: 8, background: "#f4f4f5",
    cursor: "pointer", fontSize: 15,
  },
  primaryButton: {
    boxSizing: "border-box", minHeight: TOUCH_TARGET_PX, padding: "8px 14px",
    border: "1px solid #1d4ed8", borderRadius: 8, background: "#2563eb",
    color: "#fff", cursor: "pointer", fontSize: 15,
  },
  badge: {
    display: "inline-block", minWidth: 24, textAlign: "center",
    padding: "2px 8px", borderRadius: 999, background: "#dc2626",
    color: "#fff", fontWeight: 700, fontSize: 14,
  },
  card: {
    boxSizing: "border-box", border: "1px solid #e4e4e7",
    borderRadius: 10, padding: 12, display: "flex",
    flexDirection: "column", gap: 6,
  },
  muted: { color: "#52525b", fontSize: 14 },
  checkLabel: {
    display: "inline-flex", alignItems: "center", gap: 6,
    minHeight: TOUCH_TARGET_PX, fontSize: 15,
  },
  tableWrap: { overflowX: "auto", boxSizing: "border-box" },
  table: { borderCollapse: "collapse", width: "100%", fontSize: 14 },
  cell: {
    border: "1px solid #e4e4e7", padding: 6, textAlign: "center",
    whiteSpace: "nowrap",
  },
  rowHeader: {
    border: "1px solid #e4e4e7", padding: 6, textAlign: "left",
    whiteSpace: "nowrap",
  },
};

function formatWhen(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  });
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

export default function NotificationsScreen() {
  const [notifications, setNotifications] = useState([]);
  const [unread, setUnread] = useState(0);
  const [subscribers, setSubscribers] = useState([]);
  const [deliveries, setDeliveries] = useState([]);
  const [preferences, setPreferences] = useState([]);
  const [preferenceSubscriberId, setPreferenceSubscriberId] = useState("");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [notApplied, setNotApplied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notificationForm, setNotificationForm] = useState(EMPTY_NOTIFICATION);
  const [editingNotificationId, setEditingNotificationId] = useState("");
  const [subscriberForm, setSubscriberForm] = useState(EMPTY_SUBSCRIBER);
  const [editingSubscriberId, setEditingSubscriberId] = useState("");
  const [templates, setTemplates] = useState([]);
  const [templateCategory, setTemplateCategory] = useState("payment_failed");
  const [templateForm, setTemplateForm] = useState({ subject: "", body: "" });

  const loadPreferences = useCallback(async (subscriberId) => {
    if (!subscriberId) {
      setPreferences([]);
      return;
    }
    const { ok, body } = await api(
      `/api/forge/notifications/preferences?subscriberId=${encodeURIComponent(subscriberId)}`);
    if (ok) setPreferences(body.preferences || []);
  }, []);

  const load = useCallback(async () => {
    const [inbox, subs, log, tmpl] = await Promise.all([
      api("/api/forge/notifications"),
      api("/api/forge/notifications/subscribers"),
      api("/api/forge/notifications/deliveries"),
      api("/api/forge/notifications/templates"),
    ]);
    if (inbox.body.notApplied || subs.body.notApplied || log.body.notApplied) {
      setNotApplied(true);
      setError(inbox.body.error || subs.body.error || log.body.error || "");
      setLoading(false);
      return;
    }
    if (inbox.ok) {
      setNotifications(inbox.body.notifications || []);
      setUnread(inbox.body.unreadCount || 0);
    } else {
      setError(inbox.body.error || "Unable to load notifications.");
    }
    if (subs.ok) {
      const rows = subs.body.subscribers || [];
      setSubscribers(rows);
      setPreferenceSubscriberId((current) =>
        current && rows.some((row) => row.id === current)
          ? current
          : rows[0]?.id || "");
    }
    if (log.ok) setDeliveries(log.body.deliveries || []);
    if (tmpl.ok) {
      const rows = tmpl.body.templates || [];
      setTemplates(rows);
      setTemplateForm((current) => {
        if (current.subject || current.body) return current;
        const row = rows.find((entry) => entry.category === "payment_failed");
        return row ? { subject: row.subject, body: row.body } : current;
      });
    }
    setLoading(false);
  }, []);

  // Data loads are async fetches (setState lands after the await, in the
  // fetch callback) -- same mount-load idiom as other FORGE screens.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch on mount; state updates after the response, not synchronously in the effect body.
    load();
  }, [load]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch when the selected subscriber changes; state updates after the response.
    if (preferenceSubscriberId) loadPreferences(preferenceSubscriberId);
  }, [preferenceSubscriberId, loadPreferences]);

  const visible = useMemo(
    () => filterNotifications(notifications, {
      search, category: categoryFilter, unreadOnly,
    }),
    [notifications, search, categoryFilter, unreadOnly],
  );

  async function act(path, options, after) {
    setMessage("");
    setError("");
    const { ok, body } = await api(path, options);
    if (!ok) {
      if (body.notApplied) setNotApplied(true);
      setError(body.error || "Something went wrong. Nothing was saved.");
      return false;
    }
    if (body.message) setMessage(body.message);
    if (after) after();
    await load();
    if (preferenceSubscriberId) await loadPreferences(preferenceSubscriberId);
    return true;
  }

  async function submitNotification(event) {
    event.preventDefault();
    const channels = ["email", "sms", "push"]
      .filter((channel) => notificationForm[channel]);
    const payload = {
      title: notificationForm.title,
      body: notificationForm.body,
      category: notificationForm.category,
      subscriberId: notificationForm.subscriberId || null,
      linkPath: notificationForm.linkPath,
      channels,
    };
    const done = editingNotificationId
      ? await act(`/api/forge/notifications/${editingNotificationId}`, {
        method: "PATCH", body: JSON.stringify(payload),
      })
      : await act("/api/forge/notifications", {
        method: "POST", body: JSON.stringify(payload),
      });
    if (done) {
      setNotificationForm(EMPTY_NOTIFICATION);
      setEditingNotificationId("");
    }
  }

  function editNotification(notification) {
    setEditingNotificationId(notification.id);
    setNotificationForm({
      title: notification.title || "",
      body: notification.body || "",
      category: notification.category || "other",
      subscriberId: notification.subscriber_id || "",
      linkPath: notification.link_path || "",
      email: false, sms: false, push: false,
    });
  }

  async function submitSubscriber(event) {
    event.preventDefault();
    const done = editingSubscriberId
      ? await act(`/api/forge/notifications/subscribers/${editingSubscriberId}`, {
        method: "PATCH", body: JSON.stringify(subscriberForm),
      })
      : await act("/api/forge/notifications/subscribers", {
        method: "POST", body: JSON.stringify(subscriberForm),
      });
    if (done) {
      setSubscriberForm(EMPTY_SUBSCRIBER);
      setEditingSubscriberId("");
    }
  }

  function editSubscriber(subscriber) {
    setEditingSubscriberId(subscriber.id);
    setSubscriberForm({
      displayName: subscriber.display_name || "",
      kind: subscriber.kind || "other",
      email: subscriber.email || "",
      phone: subscriber.phone || "",
      userId: subscriber.user_id || "",
    });
  }

  async function togglePreference(category, channel, enabled) {
    await act("/api/forge/notifications/preferences", {
      method: "PUT",
      body: JSON.stringify({
        subscriberId: preferenceSubscriberId, category, channel, enabled,
      }),
    });
  }

  function chooseTemplateCategory(category) {
    setTemplateCategory(category);
    const row = templates.find((entry) => entry.category === category);
    setTemplateForm(row
      ? { subject: row.subject, body: row.body }
      : { subject: "", body: "" });
  }

  async function submitTemplate(event) {
    event.preventDefault();
    await act("/api/forge/notifications/templates", {
      method: "PUT",
      body: JSON.stringify({ category: templateCategory, ...templateForm }),
    });
  }

  async function deleteTemplate() {
    const saved = await act(
      `/api/forge/notifications/templates?category=${encodeURIComponent(templateCategory)}`,
      { method: "DELETE" },
    );
    if (saved) setTemplateForm({ subject: "{{title}}", body: "{{body}}" });
  }

  const preferenceEnabled = (category, channel) => {
    const row = preferences.find(
      (preference) => preference.category === category && preference.channel === channel);
    return row ? row.enabled : true;
  };

  return (
    <main style={styles.page}>
      <header style={styles.row}>
        <h1 style={{ margin: 0, fontSize: 26 }}>Notifications</h1>
        <span style={styles.badge} aria-label={`${unread} unread`}>
          {unread}
        </span>
        <span style={styles.muted}>
          {unread === 1 ? "1 unread" : `${unread} unread`}
        </span>
      </header>
      <p style={{ ...styles.muted, margin: 0 }}>
        In-app notifications are delivered to this inbox. Email sends on
        the existing sender once sending is turned on; until then email
        rows queue in the delivery log and nothing is sent. Text message
        and push are log-only. Preferences turn a channel off per
        category, and the delivery log shows exactly what happened.
      </p>
      {notApplied ? (
        <div role="alert" style={{ ...styles.card, background: "#fef3c7" }}>
          {error || "Notifications are not available yet — the database change for this feature has not been applied."}
        </div>
      ) : null}
      {message ? <div role="status" style={styles.card}>{message}</div> : null}
      {error && !notApplied ? (
        <div role="alert" style={{ ...styles.card, background: "#fee2e2" }}>{error}</div>
      ) : null}
      {loading ? <p style={styles.muted}>Loading…</p> : null}

      <section style={styles.section} aria-label="Inbox">
        <h2 style={{ margin: 0, fontSize: 20 }}>Inbox</h2>
        <div style={styles.row}>
          <input
            style={styles.input}
            aria-label="Search notifications"
            placeholder="Search title, message, person…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <select
            style={styles.input}
            aria-label="Filter by category"
            value={categoryFilter}
            onChange={(event) => setCategoryFilter(event.target.value)}
          >
            <option value="">All categories</option>
            {NOTIFICATION_CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {NOTIFICATION_CATEGORY_LABELS[category]}
              </option>
            ))}
          </select>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(event) => setUnreadOnly(event.target.checked)}
            />
            Unread only
          </label>
        </div>
        {visible.length === 0 && !loading ? (
          <p style={styles.muted}>No notifications match.</p>
        ) : null}
        {visible.map((notification) => (
          <article key={notification.id} style={styles.card}>
            <div style={styles.row}>
              <strong>{notification.title}</strong>
              {notification.read_at ? (
                <span style={styles.muted}>Read</span>
              ) : (
                <span style={styles.badge}>Unread</span>
              )}
              <span style={styles.muted}>
                {NOTIFICATION_CATEGORY_LABELS[notification.category] || notification.category}
              </span>
              {notification.subscriber_name ? (
                <span style={styles.muted}>for {notification.subscriber_name}</span>
              ) : null}
              <span style={styles.muted}>{formatWhen(notification.created_at)}</span>
            </div>
            {notification.body ? <p style={{ margin: 0 }}>{notification.body}</p> : null}
            {notification.link_path ? (
              <a href={notification.link_path}>{notification.link_path}</a>
            ) : null}
            <div style={styles.row}>
              {notification.read_at ? (
                <button
                  type="button"
                  style={styles.button}
                  onClick={() => act(`/api/forge/notifications/${notification.id}`, {
                    method: "PATCH", body: JSON.stringify({ read: false }),
                  })}
                >
                  Mark unread
                </button>
              ) : (
                <button
                  type="button"
                  style={styles.button}
                  onClick={() => act(`/api/forge/notifications/${notification.id}`, {
                    method: "PATCH", body: JSON.stringify({ read: true }),
                  })}
                >
                  Mark read
                </button>
              )}
              <button
                type="button"
                style={styles.button}
                onClick={() => editNotification(notification)}
              >
                Edit
              </button>
              <button
                type="button"
                style={styles.button}
                onClick={() => act(`/api/forge/notifications/${notification.id}`, {
                  method: "PATCH", body: JSON.stringify({ hidden: true }),
                })}
              >
                Hide
              </button>
              <button
                type="button"
                style={styles.button}
                onClick={() => {
                  if (!window.confirm(`Delete notification "${notification.title}"? Its delivery log goes with it. A notification whose email was handed to the provider cannot be deleted -- hide it instead.`)) return;
                  act(`/api/forge/notifications/${notification.id}`, { method: "DELETE" });
                }}
              >
                Delete
              </button>
            </div>
          </article>
        ))}
      </section>

      <section style={styles.section} aria-label="New notification">
        <h2 style={{ margin: 0, fontSize: 20 }}>
          {editingNotificationId ? "Edit notification" : "New notification"}
        </h2>
        <form onSubmit={submitNotification} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={styles.row}>
            <input
              style={styles.input}
              aria-label="Notification title"
              placeholder="Title (required)"
              value={notificationForm.title}
              onChange={(event) => setNotificationForm(
                { ...notificationForm, title: event.target.value })}
            />
            <select
              style={styles.input}
              aria-label="Notification category"
              value={notificationForm.category}
              onChange={(event) => setNotificationForm(
                { ...notificationForm, category: event.target.value })}
            >
              {NOTIFICATION_CATEGORIES.map((category) => (
                <option key={category} value={category}>
                  {NOTIFICATION_CATEGORY_LABELS[category]}
                </option>
              ))}
            </select>
            <select
              style={styles.input}
              aria-label="Notification subscriber"
              value={notificationForm.subscriberId}
              onChange={(event) => setNotificationForm(
                { ...notificationForm, subscriberId: event.target.value })}
            >
              <option value="">No subscriber</option>
              {subscribers.map((subscriber) => (
                <option key={subscriber.id} value={subscriber.id}>
                  {subscriber.display_name}
                </option>
              ))}
            </select>
          </div>
          <textarea
            style={{ ...styles.input, minHeight: 72 }}
            aria-label="Notification message"
            placeholder="Message (optional)"
            value={notificationForm.body}
            onChange={(event) => setNotificationForm(
              { ...notificationForm, body: event.target.value })}
          />
          <input
            style={styles.input}
            aria-label="Notification link path"
            placeholder="Link path inside FORGE, e.g. /forge/rental (optional)"
            value={notificationForm.linkPath}
            onChange={(event) => setNotificationForm(
              { ...notificationForm, linkPath: event.target.value })}
          />
          {!editingNotificationId ? (
            <div style={styles.row}>
              <span style={styles.muted}>Also log (nothing sent yet):</span>
              {["email", "sms", "push"].map((channel) => (
                <label key={channel} style={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={notificationForm[channel]}
                    onChange={(event) => setNotificationForm(
                      { ...notificationForm, [channel]: event.target.checked })}
                  />
                  {NOTIFICATION_CHANNEL_LABELS[channel]}
                </label>
              ))}
            </div>
          ) : null}
          <div style={styles.row}>
            <button type="submit" style={styles.primaryButton}>
              {editingNotificationId ? "Save notification" : "Add notification"}
            </button>
            {editingNotificationId ? (
              <button
                type="button"
                style={styles.button}
                onClick={() => {
                  setEditingNotificationId("");
                  setNotificationForm(EMPTY_NOTIFICATION);
                }}
              >
                Cancel edit
              </button>
            ) : null}
          </div>
        </form>
      </section>

      <section style={styles.section} aria-label="Subscribers">
        <h2 style={{ margin: 0, fontSize: 20 }}>Subscribers</h2>
        {subscribers.length === 0 && !loading ? (
          <p style={styles.muted}>No subscribers yet. Add the first one below.</p>
        ) : null}
        {subscribers.map((subscriber) => (
          <article key={subscriber.id} style={styles.card}>
            <div style={styles.row}>
              <strong>{subscriber.display_name}</strong>
              <span style={styles.muted}>
                {SUBSCRIBER_KIND_LABELS[subscriber.kind] || subscriber.kind}
              </span>
              {subscriber.email ? <span style={styles.muted}>{subscriber.email}</span> : null}
              {subscriber.phone ? <span style={styles.muted}>{subscriber.phone}</span> : null}
              <span style={styles.muted}>
                {subscriber.notificationCount || 0} notifications
                {subscriber.unreadCount ? `, ${subscriber.unreadCount} unread` : ""}
              </span>
            </div>
            <div style={styles.row}>
              <button
                type="button"
                style={styles.button}
                onClick={() => editSubscriber(subscriber)}
              >
                Edit
              </button>
              <button
                type="button"
                style={styles.button}
                onClick={() => {
                  if (!window.confirm(`Delete subscriber ${subscriber.display_name}? Their notifications stay in the inbox, unassigned.`)) return;
                  act(`/api/forge/notifications/subscribers/${subscriber.id}`,
                    { method: "DELETE" });
                }}
              >
                Delete
              </button>
            </div>
          </article>
        ))}
        <form onSubmit={submitSubscriber} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={styles.row}>
            <input
              style={styles.input}
              aria-label="Subscriber name"
              placeholder="Name (required)"
              value={subscriberForm.displayName}
              onChange={(event) => setSubscriberForm(
                { ...subscriberForm, displayName: event.target.value })}
            />
            <select
              style={styles.input}
              aria-label="Subscriber kind"
              value={subscriberForm.kind}
              onChange={(event) => setSubscriberForm(
                { ...subscriberForm, kind: event.target.value })}
            >
              {SUBSCRIBER_KINDS.map((kind) => (
                <option key={kind} value={kind}>{SUBSCRIBER_KIND_LABELS[kind]}</option>
              ))}
            </select>
          </div>
          <div style={styles.row}>
            <input
              style={styles.input}
              aria-label="Subscriber email"
              placeholder="Email (optional)"
              value={subscriberForm.email}
              onChange={(event) => setSubscriberForm(
                { ...subscriberForm, email: event.target.value })}
            />
            <input
              style={styles.input}
              aria-label="Subscriber phone"
              placeholder="Phone (optional)"
              value={subscriberForm.phone}
              onChange={(event) => setSubscriberForm(
                { ...subscriberForm, phone: event.target.value })}
            />
          </div>
          <div style={styles.row}>
            <button type="submit" style={styles.primaryButton}>
              {editingSubscriberId ? "Save subscriber" : "Add subscriber"}
            </button>
            {editingSubscriberId ? (
              <button
                type="button"
                style={styles.button}
                onClick={() => {
                  setEditingSubscriberId("");
                  setSubscriberForm(EMPTY_SUBSCRIBER);
                }}
              >
                Cancel edit
              </button>
            ) : null}
          </div>
        </form>
      </section>

      <section style={styles.section} aria-label="Preferences">
        <h2 style={{ margin: 0, fontSize: 20 }}>Channel preferences</h2>
        <p style={{ ...styles.muted, margin: 0 }}>
          Everything is on unless turned off here. Turning a channel off
          suppresses it for that category; the delivery log records the
          suppression instead of sending.
        </p>
        <div style={styles.row}>
          <select
            style={styles.input}
            aria-label="Preferences subscriber"
            value={preferenceSubscriberId}
            onChange={(event) => setPreferenceSubscriberId(event.target.value)}
          >
            <option value="">Choose a subscriber</option>
            {subscribers.map((subscriber) => (
              <option key={subscriber.id} value={subscriber.id}>
                {subscriber.display_name}
              </option>
            ))}
          </select>
        </div>
        {preferenceSubscriberId ? (
          <div style={styles.tableWrap}>
            <table style={styles.table}>
              <thead>
                <tr>
                  <th style={styles.rowHeader}>Category</th>
                  {NOTIFICATION_CHANNELS.map((channel) => (
                    <th key={channel} style={styles.cell}>
                      {NOTIFICATION_CHANNEL_LABELS[channel]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {NOTIFICATION_CATEGORIES.map((category) => (
                  <tr key={category}>
                    <th style={styles.rowHeader}>
                      {NOTIFICATION_CATEGORY_LABELS[category]}
                    </th>
                    {NOTIFICATION_CHANNELS.map((channel) => (
                      <td key={channel} style={styles.cell}>
                        <input
                          type="checkbox"
                          aria-label={`${NOTIFICATION_CATEGORY_LABELS[category]} ${NOTIFICATION_CHANNEL_LABELS[channel]}`}
                          checked={preferenceEnabled(category, channel)}
                          onChange={(event) => togglePreference(
                            category, channel, event.target.checked)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p style={styles.muted}>Add a subscriber to set preferences.</p>
        )}
      </section>

      <section style={styles.section} aria-label="Email templates">
        <h2 style={{ margin: 0, fontSize: 20 }}>Email templates</h2>
        <p style={{ ...styles.muted, margin: 0 }}>
          One subject and message per category. Placeholders{" "}
          {"{{title}}"}, {"{{body}}"}, {"{{category}}"}, and{" "}
          {"{{subscriber_name}}"} are filled in when the email sends.
          Deleting a saved template goes back to the built-in default.
        </p>
        <div style={styles.row}>
          <select
            style={styles.input}
            aria-label="Template category"
            value={templateCategory}
            onChange={(event) => chooseTemplateCategory(event.target.value)}
          >
            {NOTIFICATION_CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {NOTIFICATION_CATEGORY_LABELS[category]}
                {templates.find((entry) => entry.category === category)?.isDefault
                  ? " (default)"
                  : ""}
              </option>
            ))}
          </select>
        </div>
        <form onSubmit={submitTemplate} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <input
            style={styles.input}
            aria-label="Template subject"
            placeholder="Email subject"
            value={templateForm.subject}
            onChange={(event) => setTemplateForm(
              { ...templateForm, subject: event.target.value })}
          />
          <textarea
            style={{ ...styles.input, minHeight: 96 }}
            aria-label="Template message"
            placeholder="Email message"
            value={templateForm.body}
            onChange={(event) => setTemplateForm(
              { ...templateForm, body: event.target.value })}
          />
          <div style={styles.row}>
            <button type="submit" style={styles.primaryButton}>
              Save template
            </button>
            <button type="button" style={styles.button} onClick={deleteTemplate}>
              Delete saved template
            </button>
          </div>
        </form>
      </section>

      <section style={styles.section} aria-label="Delivery log">
        <h2 style={{ margin: 0, fontSize: 20 }}>Delivery log</h2>
        {deliveries.length === 0 && !loading ? (
          <p style={styles.muted}>Nothing logged yet.</p>
        ) : null}
        {deliveries.map((delivery) => (
          <article key={delivery.id} style={styles.card}>
            <div style={styles.row}>
              <strong>{delivery.notification_title || "Notification"}</strong>
              <span style={styles.muted}>
                {NOTIFICATION_CHANNEL_LABELS[delivery.channel] || delivery.channel}
              </span>
              <span>{DELIVERY_STATUS_LABELS[delivery.status] || delivery.status}</span>
              <span style={styles.muted}>{formatWhen(delivery.created_at)}</span>
            </div>
            {delivery.detail ? (
              <p style={{ ...styles.muted, margin: 0 }}>{delivery.detail}</p>
            ) : null}
            {delivery.channel === "email" && delivery.attempts ? (
              <p style={{ ...styles.muted, margin: 0 }}>
                Attempts: {delivery.attempts} of {MAX_EMAIL_ATTEMPTS}
              </p>
            ) : null}
            {canRetryDelivery(delivery) && delivery.status === "failed" ? (
              <div style={styles.row}>
                <button
                  type="button"
                  style={styles.button}
                  onClick={() => act(
                    `/api/forge/notifications/deliveries/${delivery.id}/retry`,
                    { method: "POST" },
                  )}
                >
                  Retry email
                </button>
              </div>
            ) : null}
          </article>
        ))}
      </section>
    </main>
  );
}
