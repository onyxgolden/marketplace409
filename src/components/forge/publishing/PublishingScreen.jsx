"use client";

// FORGE Publishing slices 1-5 -- posts/pages/tags/authors + markdown
// editor + members + newsletter email + paid tiers (/forge/publishing).
// 360px-usable, 44px touch targets, plain-words confirmations,
// everything editable incl. delete (counts stated by the API). Public
// pages (slice 2), signups (slice 3), newsletter sending (slice 4),
// and paid checkout (slice 5) stay OFF until their env gates are
// flipped; with a gate off the screen says so and nothing goes out
// and nobody is charged.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  STATUS_LABELS, VISIBILITY_LABELS, renderMarkdown, slugify,
} from "@/domains/publishing/publishing";
import {
  MEMBER_SOURCE_LABELS, MEMBER_STATUS_LABELS,
} from "@/domains/publishing/members";
import { centsToDollarsInput } from "@/domains/publishing/paidTiers";

const TOUCH = 44;
const EMPTY_POST = {
  title: "", slug: "", kind: "post", status: "draft", visibility: "public",
  bodyMarkdown: "", excerpt: "", publishedAt: "", tagIds: [], authorIds: [],
  // Version stamp of the post as opened for editing (#945): carried
  // verbatim into PATCH so a stale form cannot overwrite a newer
  // save. Null for a new post.
  expectedUpdatedAt: null,
};
const EMPTY_TAG = { name: "", slug: "", color: "", description: "" };
const EMPTY_AUTHOR = { displayName: "", slug: "", bio: "", email: "" };
const EMPTY_TEMPLATE = {
  name: "", subject: "{{post_title}}",
  body: "Hi {{member_name}},\n\n{{post_title}}\n\n{{post_excerpt}}\n\n"
    + "Read it here: {{post_url}}\n\n---\n"
    + "Unsubscribe: {{unsubscribe_url}}\n{{physical_address}}",
  physicalAddress: "", isDefault: false,
};
const EMPTY_TIER = {
  name: "", description: "", monthlyDollars: "", yearlyDollars: "",
  stripeProductId: "", stripeMonthlyPriceId: "", stripeYearlyPriceId: "",
  active: true, sortOrder: 0,
};
const EMPTY_MEMBER = {
  email: "", name: "", status: "free", source: "manual", notes: "",
  crmContactId: "", subscribedAt: "", unsubscribed: false,
  suppressionReason: "",
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || "Something went wrong. Try again.");
    error.notApplied = Boolean(body.notApplied);
    error.body = body;
    throw error;
  }
  return body;
}

async function apiForm(path, formData) {
  const response = await fetch(path, { method: "POST", body: formData });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || "Something went wrong. Try again.");
    error.notApplied = Boolean(body.notApplied);
    error.body = body;
    throw error;
  }
  return body;
}

function toLocalInput(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const styles = {
  wrap: { maxWidth: 960, margin: "0 auto", padding: 16, boxSizing: "border-box" },
  row: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" },
  input: {
    minHeight: TOUCH, padding: "8px 10px", borderRadius: 8,
    border: "1px solid #cbd5e1", fontSize: 16, boxSizing: "border-box",
    width: "100%",
  },
  button: {
    minHeight: TOUCH, padding: "8px 14px", borderRadius: 8,
    border: "1px solid #94a3b8", background: "#f8fafc", cursor: "pointer",
    fontSize: 15,
  },
  primary: {
    minHeight: TOUCH, padding: "8px 14px", borderRadius: 8, border: "none",
    background: "#1d4ed8", color: "#fff", cursor: "pointer", fontSize: 15,
  },
  card: {
    border: "1px solid #e2e8f0", borderRadius: 12, padding: 12,
    marginBottom: 10, overflowWrap: "anywhere",
  },
  label: { display: "block", fontSize: 13, fontWeight: 600, margin: "10px 0 4px" },
  check: {
    display: "inline-flex", alignItems: "center", gap: 6, minHeight: TOUCH,
    padding: "4px 10px", border: "1px solid #cbd5e1", borderRadius: 999,
  },
};

function Field({ label, children }) {
  return (
    <div>
      <span style={styles.label}>{label}</span>
      {children}
    </div>
  );
}

export default function PublishingScreen() {
  const [tab, setTab] = useState("posts");
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [postForm, setPostForm] = useState(EMPTY_POST);
  const [editingPostId, setEditingPostId] = useState(null);
  const [tagForm, setTagForm] = useState(EMPTY_TAG);
  const [editingTagId, setEditingTagId] = useState(null);
  const [authorForm, setAuthorForm] = useState(EMPTY_AUTHOR);
  const [editingAuthorId, setEditingAuthorId] = useState(null);
  const [memberForm, setMemberForm] = useState(EMPTY_MEMBER);
  const [editingMemberId, setEditingMemberId] = useState(null);
  const [importFile, setImportFile] = useState(null);
  const [importInspect, setImportInspect] = useState(null);
  const [importMap, setImportMap] = useState({});
  const [importPreview, setImportPreview] = useState(null);
  const [importAllOrNothing, setImportAllOrNothing] = useState(false);
  const [sendPostId, setSendPostId] = useState("");
  const [sendTemplateId, setSendTemplateId] = useState("");
  const [templateForm, setTemplateForm] = useState(EMPTY_TEMPLATE);
  const [editingTemplateId, setEditingTemplateId] = useState(null);
  const [tierForm, setTierForm] = useState(EMPTY_TIER);
  const [editingTierId, setEditingTierId] = useState(null);
  const [checkoutMemberId, setCheckoutMemberId] = useState("");
  const [checkoutTierId, setCheckoutTierId] = useState("");
  const [checkoutInterval, setCheckoutInterval] = useState("monthly");
  const [checkoutUrl, setCheckoutUrl] = useState("");

  const posts = useStaleWhileRevalidate("publishing-posts",
    () => api("/api/forge/publishing/posts"));
  const tags = useStaleWhileRevalidate("publishing-tags",
    () => api("/api/forge/publishing/tags"));
  const authors = useStaleWhileRevalidate("publishing-authors",
    () => api("/api/forge/publishing/authors"));
  const members = useStaleWhileRevalidate("publishing-members",
    () => api("/api/forge/publishing/members"));
  const newsletter = useStaleWhileRevalidate("publishing-newsletter",
    () => api("/api/forge/publishing/newsletter"));
  const tiers = useStaleWhileRevalidate("publishing-tiers",
    () => api("/api/forge/publishing/tiers"));

  // SWR cache stores errors as message strings (CRM/Cost pattern).
  const errorText = (error) => (typeof error === "string"
    ? error : error?.message || "");
  const isNotApplied = (error) => /has not been applied/.test(errorText(error));
  const notApplied = [posts, tags, authors].some(
    (query) => isNotApplied(query.error));
  const loadError = [posts, tags, authors]
    .map((query) => errorText(query.error))
    .find((text) => text && !/has not been applied/.test(text));

  async function run(action, after) {
    setBusy(true);
    setNotice(null);
    try {
      const body = await action();
      setNotice({ ok: true, text: body.message || "Saved." });
      if (after) after();
      await Promise.all([
        posts.refresh(), tags.refresh(), authors.refresh(), members.refresh(),
        newsletter.refresh(), tiers.refresh(),
      ]);
    } catch (error) {
      // Conflict (#945): the edit form is NOT cleared (after() runs
      // only on success), so the editor's words survive; refresh the
      // list underneath so re-opening carries the newer version.
      if (error.body?.conflict) {
        setNotice({
          ok: false,
          text: `${error.message} Your edits are still in the form — `
            + "reload the post to see the newer version before saving again.",
        });
        await posts.refresh().catch(() => {});
      } else {
        setNotice({ ok: false, text: error.message });
      }
    } finally {
      setBusy(false);
    }
  }

  function toggleId(field, id) {
    setPostForm((form) => ({
      ...form,
      [field]: form[field].includes(id)
        ? form[field].filter((value) => value !== id)
        : [...form[field], id],
    }));
  }

  function editPost(post) {
    setEditingPostId(post.id);
    setPostForm({
      title: post.title, slug: post.slug, kind: post.kind,
      status: post.status, visibility: post.visibility,
      bodyMarkdown: post.body_markdown || "", excerpt: post.excerpt || "",
      publishedAt: toLocalInput(post.published_at),
      tagIds: post.tag_ids || [], authorIds: post.author_ids || [],
      // Verbatim opened version (no Date round-trip: microseconds).
      expectedUpdatedAt: post.updated_at ?? null,
    });
    setTab("posts");
  }

  function savePost() {
    const payload = {
      ...postForm,
      // Only an edit carries a version; a create has none to guard.
      expectedUpdatedAt: editingPostId
        ? postForm.expectedUpdatedAt : undefined,
      slug: postForm.slug || slugify(postForm.title),
      publishedAt: postForm.publishedAt
        ? new Date(postForm.publishedAt).toISOString() : null,
    };
    run(
      () => (editingPostId
        ? api(`/api/forge/publishing/posts/${editingPostId}`, {
          method: "PATCH", body: JSON.stringify(payload),
        })
        : api("/api/forge/publishing/posts", {
          method: "POST", body: JSON.stringify(payload),
        })),
      () => { setPostForm(EMPTY_POST); setEditingPostId(null); },
    );
  }

  function saveTag() {
    run(
      () => (editingTagId
        ? api(`/api/forge/publishing/tags/${editingTagId}`, {
          method: "PATCH", body: JSON.stringify(tagForm),
        })
        : api("/api/forge/publishing/tags", {
          method: "POST", body: JSON.stringify(tagForm),
        })),
      () => { setTagForm(EMPTY_TAG); setEditingTagId(null); },
    );
  }

  function saveAuthor() {
    run(
      () => (editingAuthorId
        ? api(`/api/forge/publishing/authors/${editingAuthorId}`, {
          method: "PATCH", body: JSON.stringify(authorForm),
        })
        : api("/api/forge/publishing/authors", {
          method: "POST", body: JSON.stringify(authorForm),
        })),
      () => { setAuthorForm(EMPTY_AUTHOR); setEditingAuthorId(null); },
    );
  }

  function editMember(member) {
    setEditingMemberId(member.id);
    setMemberForm({
      email: member.email, name: member.name || "",
      status: member.status, source: member.source,
      notes: member.notes || "",
      crmContactId: member.crm_contact_id || "",
      subscribedAt: toLocalInput(member.subscribed_at),
      unsubscribed: Boolean(member.unsubscribed_at),
      suppressionReason: member.suppression_reason || "",
    });
    setTab("members");
  }

  function saveMember() {
    const payload = {
      email: memberForm.email,
      name: memberForm.name,
      status: memberForm.status,
      source: memberForm.source,
      notes: memberForm.notes,
      crmContactId: memberForm.crmContactId || null,
      subscribedAt: memberForm.subscribedAt
        ? new Date(memberForm.subscribedAt).toISOString() : undefined,
      unsubscribedAt: memberForm.unsubscribed
        ? (editingMemberId ? undefined : new Date().toISOString())
        : null,
      suppressionReason: memberForm.suppressionReason,
    };
    // Editing an already-unsubscribed member keeps the original date:
    // only send unsubscribedAt when the checkbox state changed it.
    if (editingMemberId && memberForm.unsubscribed) {
      const existing = (members.data?.members || [])
        .find((member) => member.id === editingMemberId);
      payload.unsubscribedAt = existing?.unsubscribed_at
        || new Date().toISOString();
    }
    run(
      () => (editingMemberId
        ? api(`/api/forge/publishing/members/${editingMemberId}`, {
          method: "PATCH", body: JSON.stringify(payload),
        })
        : api("/api/forge/publishing/members", {
          method: "POST", body: JSON.stringify(payload),
        })),
      () => { setMemberForm(EMPTY_MEMBER); setEditingMemberId(null); },
    );
  }

  function importFormData(withMap) {
    const formData = new FormData();
    formData.append("file", importFile);
    if (withMap) formData.append("columnMap", JSON.stringify(importMap));
    if (importAllOrNothing) formData.append("allOrNothing", "true");
    return formData;
  }

  function inspectImport() {
    if (!importFile) return;
    run(async () => {
      const body = await apiForm(
        "/api/forge/publishing/members/import/preview", importFormData(false));
      setImportInspect(body);
      setImportMap(body.suggestedColumnMap || {});
      setImportPreview(null);
      return { message: `Found ${body.rowCount} rows in ${body.fileName}. Match the columns, then preview.` };
    });
  }

  function previewImport() {
    if (!importFile) return;
    run(async () => {
      const body = await apiForm(
        "/api/forge/publishing/members/import/preview", importFormData(true));
      setImportPreview(body);
      return {
        message: `Preview: ${body.counts.importable} to import, `
          + `${body.counts.duplicates} duplicates to skip, `
          + `${body.counts.errors} rows with errors. Nothing imported yet.`,
      };
    });
  }

  function confirmImport() {
    if (!importFile) return;
    run(
      () => apiForm("/api/forge/publishing/members/import", importFormData(true)),
      () => {
        setImportFile(null);
        setImportInspect(null);
        setImportMap({});
        setImportPreview(null);
      },
    );
  }

  function queueSend() {
    run(async () => {
      const payload = {
        postId: sendPostId, templateId: sendTemplateId || null,
      };
      try {
        return await api("/api/forge/publishing/newsletter", {
          method: "POST", body: JSON.stringify(payload),
        });
      } catch (error) {
        if (error.body?.needsConfirmResend
          && window.confirm(`${error.message} Email it again?`)) {
          return api("/api/forge/publishing/newsletter", {
            method: "POST",
            body: JSON.stringify({ ...payload, confirmResend: true }),
          });
        }
        throw error;
      }
    });
  }

  function editTemplate(template) {
    setEditingTemplateId(template.id);
    setTemplateForm({
      name: template.name, subject: template.subject, body: template.body,
      physicalAddress: template.physical_address || "",
      isDefault: Boolean(template.is_default),
    });
    setTab("newsletter");
  }

  function saveTemplate() {
    run(
      () => (editingTemplateId
        ? api(`/api/forge/publishing/newsletter/templates/${editingTemplateId}`, {
          method: "PATCH", body: JSON.stringify(templateForm),
        })
        : api("/api/forge/publishing/newsletter/templates", {
          method: "POST", body: JSON.stringify(templateForm),
        })),
      () => { setTemplateForm(EMPTY_TEMPLATE); setEditingTemplateId(null); },
    );
  }

  function editTier(tier) {
    setEditingTierId(tier.id);
    setTierForm({
      name: tier.name,
      description: tier.description || "",
      monthlyDollars: centsToDollarsInput(tier.monthly_cents),
      yearlyDollars: centsToDollarsInput(tier.yearly_cents),
      stripeProductId: tier.stripe_product_id || "",
      stripeMonthlyPriceId: tier.stripe_monthly_price_id || "",
      stripeYearlyPriceId: tier.stripe_yearly_price_id || "",
      active: tier.active !== false,
      sortOrder: tier.sort_order || 0,
    });
    setTab("tiers");
  }

  function saveTier() {
    const payload = {
      ...tierForm,
      yearlyDollars: tierForm.yearlyDollars || null,
      sortOrder: Number(tierForm.sortOrder) || 0,
    };
    run(
      () => (editingTierId
        ? api(`/api/forge/publishing/tiers/${editingTierId}`, {
          method: "PATCH", body: JSON.stringify(payload),
        })
        : api("/api/forge/publishing/tiers", {
          method: "POST", body: JSON.stringify(payload),
        })),
      () => { setTierForm(EMPTY_TIER); setEditingTierId(null); },
    );
  }

  function createCheckoutLink() {
    setCheckoutUrl("");
    run(async () => {
      const body = await api("/api/forge/publishing/checkout", {
        method: "POST",
        body: JSON.stringify({
          memberId: checkoutMemberId,
          tierId: checkoutTierId,
          interval: checkoutInterval,
        }),
      });
      setCheckoutUrl(body.checkoutUrl || "");
      return body;
    });
  }

  // Comp toggle: comped reads paid posts free; un-comping returns the
  // member to free (a live Stripe subscription re-pays them via the
  // webhook). Paid status itself is never hand-set here.
  function toggleComp(member) {
    run(() => api(`/api/forge/publishing/members/${member.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        status: member.status === "comped" ? "free" : "comped",
      }),
    }));
  }

  function confirmDelete(label, action) {
    if (window.confirm(`Delete ${label}? This cannot be undone.`)) run(action);
  }

  if (notApplied) {
    return (
      <main style={styles.wrap}>
        <h1>Publishing</h1>
        <p>
          Publishing is not available yet — the database change for this
          feature has not been applied.
        </p>
      </main>
    );
  }

  return (
    <main style={styles.wrap}>
      <h1 style={{ marginBottom: 4 }}>Publishing</h1>
      <p style={{ marginTop: 0, color: "#475569" }}>
        Posts, pages, members, the newsletter, and paid tiers live
        here. Public pages, signups, email sending, and paid checkout
        stay off until you turn them on.
      </p>
      <div style={styles.row} role="tablist" aria-label="Publishing sections">
        {[["posts", "Posts"], ["tags", "Tags"], ["authors", "Authors"], ["members", "Members"], ["newsletter", "Newsletter"], ["tiers", "Tiers"]].map(
          ([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              style={tab === key ? styles.primary : styles.button}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
      </div>
      {notice && (
        <p role="status" style={{
          padding: 10, borderRadius: 8,
          background: notice.ok ? "#dcfce7" : "#fee2e2",
        }}
        >
          {notice.text}
        </p>
      )}
      {loadError && <p role="alert">Could not load: {loadError}</p>}

      {tab === "posts" && (
        <section>
          <h2>{editingPostId ? "Edit post" : "New post"}</h2>
          <Field label="Title">
            <input
              style={styles.input} value={postForm.title}
              onChange={(e) => setPostForm({ ...postForm, title: e.target.value })}
              placeholder="Post title"
            />
          </Field>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
            <Field label="Slug (web address ending)">
              <input
                style={styles.input} value={postForm.slug}
                onChange={(e) => setPostForm({ ...postForm, slug: e.target.value })}
                placeholder={slugify(postForm.title) || "my-post"}
              />
            </Field>
            <Field label="Kind">
              <select
                style={styles.input} value={postForm.kind}
                onChange={(e) => setPostForm({ ...postForm, kind: e.target.value })}
              >
                <option value="post">Post</option>
                <option value="page">Page</option>
              </select>
            </Field>
            <Field label="Status">
              <select
                style={styles.input} value={postForm.status}
                onChange={(e) => setPostForm({ ...postForm, status: e.target.value })}
              >
                {Object.entries(STATUS_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </Field>
            <Field label="Who can read it">
              <select
                style={styles.input} value={postForm.visibility}
                onChange={(e) => setPostForm({ ...postForm, visibility: e.target.value })}
              >
                {Object.entries(VISIBILITY_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </Field>
            {postForm.status !== "draft" && (
              <Field label="Publish date and time">
                <input
                  type="datetime-local" style={styles.input}
                  value={postForm.publishedAt}
                  onChange={(e) => setPostForm({ ...postForm, publishedAt: e.target.value })}
                />
              </Field>
            )}
          </div>
          <Field label="Excerpt (short summary)">
            <input
              style={styles.input} value={postForm.excerpt}
              onChange={(e) => setPostForm({ ...postForm, excerpt: e.target.value })}
            />
          </Field>
          <Field label="Tags">
            <div style={styles.row}>
              {(tags.data?.tags || []).map((tag) => (
                <label key={tag.id} style={styles.check}>
                  <input
                    type="checkbox"
                    checked={postForm.tagIds.includes(tag.id)}
                    onChange={() => toggleId("tagIds", tag.id)}
                  />
                  {tag.name}
                </label>
              ))}
              {(tags.data?.tags || []).length === 0 && <span>No tags yet — add some in the Tags tab.</span>}
            </div>
          </Field>
          <Field label="Authors">
            <div style={styles.row}>
              {(authors.data?.authors || []).map((author) => (
                <label key={author.id} style={styles.check}>
                  <input
                    type="checkbox"
                    checked={postForm.authorIds.includes(author.id)}
                    onChange={() => toggleId("authorIds", author.id)}
                  />
                  {author.display_name}
                </label>
              ))}
              {(authors.data?.authors || []).length === 0 && <span>No authors yet — add some in the Authors tab.</span>}
            </div>
          </Field>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(260px,1fr))", gap: 12 }}>
            <Field label="Body (markdown: # heading, **bold**, - list)">
              <textarea
                style={{ ...styles.input, minHeight: 220, fontFamily: "monospace" }}
                value={postForm.bodyMarkdown}
                onChange={(e) => setPostForm({ ...postForm, bodyMarkdown: e.target.value })}
                placeholder={"# Heading\n\nWrite here…"}
              />
            </Field>
            <Field label="Preview">
              <div
                style={{ ...styles.card, minHeight: 220, marginBottom: 0 }}
                // renderMarkdown escapes raw HTML; only its safe subset renders.
                dangerouslySetInnerHTML={{ __html: renderMarkdown(postForm.bodyMarkdown) }}
              />
            </Field>
          </div>
          <div style={{ ...styles.row, marginTop: 12 }}>
            <button type="button" style={styles.primary} disabled={busy} onClick={savePost}>
              {editingPostId ? "Save changes" : "Save post"}
            </button>
            {editingPostId && (
              <button
                type="button" style={styles.button}
                onClick={() => { setPostForm(EMPTY_POST); setEditingPostId(null); }}
              >
                Cancel editing
              </button>
            )}
          </div>

          <h2>All posts and pages</h2>
          {(posts.data?.posts || []).length === 0 && <p>No posts yet.</p>}
          {(posts.data?.posts || []).map((post) => (
            <article key={post.id} style={styles.card}>
              <strong>{post.title}</strong>
              {" — "}{post.kind}, {STATUS_LABELS[post.status]},
              {" "}{VISIBILITY_LABELS[post.visibility]},
              {" "}{post.reading_time_minutes} min read
              <div style={{ color: "#475569" }}>/{post.slug}</div>
              <div style={{ ...styles.row, marginTop: 8 }}>
                <button type="button" style={styles.button} onClick={() => editPost(post)}>
                  Edit
                </button>
                <button
                  type="button" style={styles.button} disabled={busy}
                  onClick={() => confirmDelete(`"${post.title}"`,
                    () => api(`/api/forge/publishing/posts/${post.id}`, { method: "DELETE" }))}
                >
                  Delete
                </button>
              </div>
            </article>
          ))}
        </section>
      )}

      {tab === "tags" && (
        <section>
          <h2>{editingTagId ? "Edit tag" : "New tag"}</h2>
          <Field label="Name">
            <input
              style={styles.input} value={tagForm.name}
              onChange={(e) => setTagForm({ ...tagForm, name: e.target.value })}
            />
          </Field>
          <Field label="Slug">
            <input
              style={styles.input} value={tagForm.slug}
              onChange={(e) => setTagForm({ ...tagForm, slug: e.target.value })}
              placeholder={slugify(tagForm.name)}
            />
          </Field>
          <Field label="Color (#1a2b3c, optional)">
            <input
              style={styles.input} value={tagForm.color}
              onChange={(e) => setTagForm({ ...tagForm, color: e.target.value })}
            />
          </Field>
          <Field label="Description">
            <input
              style={styles.input} value={tagForm.description}
              onChange={(e) => setTagForm({ ...tagForm, description: e.target.value })}
            />
          </Field>
          <div style={{ ...styles.row, marginTop: 12 }}>
            <button type="button" style={styles.primary} disabled={busy} onClick={saveTag}>
              {editingTagId ? "Save changes" : "Save tag"}
            </button>
            {editingTagId && (
              <button
                type="button" style={styles.button}
                onClick={() => { setTagForm(EMPTY_TAG); setEditingTagId(null); }}
              >
                Cancel editing
              </button>
            )}
          </div>
          <h2>All tags</h2>
          {(tags.data?.tags || []).length === 0 && <p>No tags yet.</p>}
          {(tags.data?.tags || []).map((tag) => (
            <article key={tag.id} style={styles.card}>
              <strong>{tag.name}</strong> — on {tag.post_count} post{tag.post_count === 1 ? "" : "s"}
              <div style={{ ...styles.row, marginTop: 8 }}>
                <button
                  type="button" style={styles.button}
                  onClick={() => {
                    setEditingTagId(tag.id);
                    setTagForm({
                      name: tag.name, slug: tag.slug,
                      color: tag.color || "", description: tag.description || "",
                    });
                  }}
                >
                  Edit
                </button>
                <button
                  type="button" style={styles.button} disabled={busy}
                  onClick={() => confirmDelete(`tag "${tag.name}"`,
                    () => api(`/api/forge/publishing/tags/${tag.id}`, { method: "DELETE" }))}
                >
                  Delete
                </button>
              </div>
            </article>
          ))}
        </section>
      )}

      {tab === "authors" && (
        <section>
          <h2>{editingAuthorId ? "Edit author" : "New author"}</h2>
          <Field label="Display name">
            <input
              style={styles.input} value={authorForm.displayName}
              onChange={(e) => setAuthorForm({ ...authorForm, displayName: e.target.value })}
            />
          </Field>
          <Field label="Slug">
            <input
              style={styles.input} value={authorForm.slug}
              onChange={(e) => setAuthorForm({ ...authorForm, slug: e.target.value })}
              placeholder={slugify(authorForm.displayName)}
            />
          </Field>
          <Field label="Bio">
            <textarea
              style={{ ...styles.input, minHeight: 80 }} value={authorForm.bio}
              onChange={(e) => setAuthorForm({ ...authorForm, bio: e.target.value })}
            />
          </Field>
          <Field label="Email (optional)">
            <input
              style={styles.input} value={authorForm.email}
              onChange={(e) => setAuthorForm({ ...authorForm, email: e.target.value })}
            />
          </Field>
          <div style={{ ...styles.row, marginTop: 12 }}>
            <button type="button" style={styles.primary} disabled={busy} onClick={saveAuthor}>
              {editingAuthorId ? "Save changes" : "Save author"}
            </button>
            {editingAuthorId && (
              <button
                type="button" style={styles.button}
                onClick={() => { setAuthorForm(EMPTY_AUTHOR); setEditingAuthorId(null); }}
              >
                Cancel editing
              </button>
            )}
          </div>
          <h2>All authors</h2>
          {(authors.data?.authors || []).length === 0 && <p>No authors yet.</p>}
          {(authors.data?.authors || []).map((author) => (
            <article key={author.id} style={styles.card}>
              <strong>{author.display_name}</strong> — on {author.post_count} post{author.post_count === 1 ? "" : "s"}
              <div style={{ ...styles.row, marginTop: 8 }}>
                <button
                  type="button" style={styles.button}
                  onClick={() => {
                    setEditingAuthorId(author.id);
                    setAuthorForm({
                      displayName: author.display_name, slug: author.slug,
                      bio: author.bio || "", email: author.email || "",
                    });
                  }}
                >
                  Edit
                </button>
                <button
                  type="button" style={styles.button} disabled={busy}
                  onClick={() => confirmDelete(`author "${author.display_name}"`,
                    () => api(`/api/forge/publishing/authors/${author.id}`, { method: "DELETE" }))}
                >
                  Delete
                </button>
              </div>
            </article>
          ))}
        </section>
      )}

      {tab === "members" && (
        <section>
          <h2>Members</h2>
          {isNotApplied(members.error) ? (
            <p>
              Members are not available yet — the database change for
              this feature has not been applied.
            </p>
          ) : (
            <>
              <p style={{ color: "#475569" }}>
                {(members.data?.counts?.total || 0)} members
                {" · "}{(members.data?.counts?.free || 0)} free
                {" · "}{(members.data?.counts?.comped || 0)} comped
                {" · "}{(members.data?.counts?.paid || 0)} paid
                {" · "}{(members.data?.counts?.unsubscribed || 0)} unsubscribed
                {" · "}{(members.data?.counts?.suppressed || 0)} suppressed
                {" · "}{(members.data?.counts?.crmLinked || 0)} linked to CRM.
                Members-only posts open for a signed-in account whose
                confirmed email matches a member below. No email is
                sent from here.
              </p>
              <h3>{editingMemberId ? "Edit member" : "New member"}</h3>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                <Field label="Email">
                  <input
                    style={styles.input} value={memberForm.email} type="email"
                    onChange={(e) => setMemberForm({ ...memberForm, email: e.target.value })}
                    placeholder="member@example.com"
                  />
                </Field>
                <Field label="Name (optional)">
                  <input
                    style={styles.input} value={memberForm.name}
                    onChange={(e) => setMemberForm({ ...memberForm, name: e.target.value })}
                  />
                </Field>
                <Field label="Status">
                  <select
                    style={styles.input} value={memberForm.status}
                    onChange={(e) => setMemberForm({ ...memberForm, status: e.target.value })}
                  >
                    {Object.entries(MEMBER_STATUS_LABELS)
                      .filter(([value]) => value !== "paid")
                      .map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                  </select>
                </Field>
                <Field label="Source">
                  <select
                    style={styles.input} value={memberForm.source}
                    onChange={(e) => setMemberForm({ ...memberForm, source: e.target.value })}
                  >
                    {Object.entries(MEMBER_SOURCE_LABELS).map(([value, label]) => (
                      <option key={value} value={value}>{label}</option>
                    ))}
                  </select>
                </Field>
                <Field label="CRM contact (optional)">
                  <select
                    style={styles.input} value={memberForm.crmContactId}
                    onChange={(e) => setMemberForm({ ...memberForm, crmContactId: e.target.value })}
                  >
                    <option value="">Not linked</option>
                    {(members.data?.crmContacts || []).map((contact) => (
                      <option key={contact.id} value={contact.id}>
                        {contact.name}{contact.email ? ` (${contact.email})` : ""}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Subscribed date">
                  <input
                    type="datetime-local" style={styles.input}
                    value={memberForm.subscribedAt}
                    onChange={(e) => setMemberForm({ ...memberForm, subscribedAt: e.target.value })}
                  />
                </Field>
              </div>
              <Field label="Notes (optional)">
                <input
                  style={styles.input} value={memberForm.notes}
                  onChange={(e) => setMemberForm({ ...memberForm, notes: e.target.value })}
                />
              </Field>
              <Field label="Suppression reason (blocks email and members-only reading; blank = not suppressed)">
                <input
                  style={styles.input} value={memberForm.suppressionReason}
                  onChange={(e) => setMemberForm({ ...memberForm, suppressionReason: e.target.value })}
                  placeholder="e.g. Hard bounce"
                />
              </Field>
              <label style={{ ...styles.check, marginTop: 10 }}>
                <input
                  type="checkbox" checked={memberForm.unsubscribed}
                  onChange={(e) => setMemberForm({ ...memberForm, unsubscribed: e.target.checked })}
                />
                Unsubscribed
              </label>
              <div style={{ ...styles.row, marginTop: 12 }}>
                <button type="button" style={styles.primary} disabled={busy} onClick={saveMember}>
                  {editingMemberId ? "Save changes" : "Save member"}
                </button>
                {editingMemberId && (
                  <button
                    type="button" style={styles.button}
                    onClick={() => { setMemberForm(EMPTY_MEMBER); setEditingMemberId(null); }}
                  >
                    Cancel editing
                  </button>
                )}
              </div>

              <h3>Import members from CSV</h3>
              <p style={{ color: "#475569" }}>
                Pick a .csv file, match its columns, preview, then
                import. Rows already members or already imported skip
                instead of duplicating.
              </p>
              <input
                type="file" accept=".csv,.tsv,.txt" style={{ minHeight: TOUCH }}
                onChange={(e) => {
                  setImportFile(e.target.files?.[0] || null);
                  setImportInspect(null);
                  setImportPreview(null);
                }}
              />
              <div style={{ ...styles.row, marginTop: 8 }}>
                <button type="button" style={styles.button} disabled={busy || !importFile} onClick={inspectImport}>
                  Inspect file
                </button>
                {importInspect && (
                  <button type="button" style={styles.button} disabled={busy} onClick={previewImport}>
                    Preview import
                  </button>
                )}
                {importPreview && (
                  <button type="button" style={styles.primary} disabled={busy} onClick={confirmImport}>
                    Import {importPreview.counts.importable} members
                  </button>
                )}
              </div>
              {importInspect && (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                  {(importInspect.fields || []).map((field) => (
                    <Field key={field.key} label={`${field.label}${field.required ? " (required)" : ""}`}>
                      <select
                        style={styles.input} value={importMap[field.key] || ""}
                        onChange={(e) => setImportMap({ ...importMap, [field.key]: e.target.value })}
                      >
                        <option value="">Not in file</option>
                        {(importInspect.headers || []).map((header) => (
                          <option key={header} value={header}>{header}</option>
                        ))}
                      </select>
                    </Field>
                  ))}
                </div>
              )}
              {importInspect && (
                <label style={{ ...styles.check, marginTop: 10 }}>
                  <input
                    type="checkbox" checked={importAllOrNothing}
                    onChange={(e) => setImportAllOrNothing(e.target.checked)}
                  />
                  All or nothing (any row error stops the import)
                </label>
              )}
              {importPreview && (
                <div>
                  <p>
                    Preview: {importPreview.counts.importable} to import,{" "}
                    {importPreview.counts.duplicates} duplicates to skip,{" "}
                    {importPreview.counts.errors} rows with errors.
                    Nothing imported yet.
                  </p>
                  {(importPreview.rows || []).slice(0, 50).map((row) => (
                    <div key={row.rowNumber} style={styles.card}>
                      Row {row.rowNumber}: {row.label || row.email || "—"}
                      {row.duplicate ? " (duplicate, will skip)" : ""}
                      {row.errors?.length ? ` — ${row.errors.join(" ")}` : ""}
                      {row.warnings?.length ? ` — ${row.warnings.join(" ")}` : ""}
                    </div>
                  ))}
                </div>
              )}

              <h3>All members</h3>
              {(members.data?.members || []).length === 0 && <p>No members yet.</p>}
              {(members.data?.members || []).map((member) => (
                <article key={member.id} style={styles.card}>
                  <strong>{member.name || member.email}</strong>
                  {" — "}{member.email}
                  <div style={{ color: "#475569" }}>
                    {member.state_label}
                    {" · "}{MEMBER_SOURCE_LABELS[member.source] || member.source}
                    {member.crm_contact_name
                      ? ` · CRM: ${member.crm_contact_name}` : ""}
                    {member.suppression_reason
                      ? ` · Suppressed: ${member.suppression_reason}` : ""}
                  </div>
                  <div style={{ ...styles.row, marginTop: 8 }}>
                    <button type="button" style={styles.button} onClick={() => editMember(member)}>
                      Edit
                    </button>
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => toggleComp(member)}
                    >
                      {member.status === "comped" ? "Remove comp" : "Comp (free paid access)"}
                    </button>
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => confirmDelete(`member "${member.name || member.email}"`,
                        () => api(`/api/forge/publishing/members/${member.id}`, { method: "DELETE" }))}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              ))}
            </>
          )}
        </section>
      )}

      {tab === "newsletter" && (
        <section>
          <h2>Newsletter email</h2>
          {isNotApplied(newsletter.error) ? (
            <p>
              Newsletter email is not available yet — the database change
              for this feature has not been applied.
            </p>
          ) : (
            <>
              <p role="status" style={{
                padding: 10, borderRadius: 8,
                background: newsletter.data?.emailGateEnabled ? "#dcfce7" : "#fef9c3",
              }}
              >
                {newsletter.data?.emailGateEnabled
                  ? "Email sending is ON. Sending a post emails every free, comped, and paid member who has not unsubscribed or been suppressed."
                  : "Email sending is not turned on yet. You can queue a send and it will wait — nothing goes out until sending is turned on."}
              </p>
              <p style={{ color: "#475569" }}>
                {(newsletter.data?.recipientCounts?.eligible ?? 0)} member(s) would
                receive a send now; {(newsletter.data?.recipientCounts?.excluded ?? 0)}
                {" "}unsubscribed/suppressed member(s) would be skipped and logged.
                Anyone who unsubscribes after queueing is still skipped at send time.
              </p>

              <h3>Send a post</h3>
              <Field label="Published post">
                <select
                  style={styles.input} value={sendPostId}
                  onChange={(event) => setSendPostId(event.target.value)}
                >
                  <option value="">Pick a published post…</option>
                  {(posts.data?.posts || [])
                    .filter((post) => post.kind === "post" && post.status === "published")
                    .map((post) => (
                      <option key={post.id} value={post.id}>{post.title}</option>
                    ))}
                </select>
              </Field>
              <Field label="Email template">
                <select
                  style={styles.input} value={sendTemplateId}
                  onChange={(event) => setSendTemplateId(event.target.value)}
                >
                  <option value="">Default template (or built-in)</option>
                  {(newsletter.data?.templates || []).map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}{template.is_default ? " (default)" : ""}
                    </option>
                  ))}
                </select>
              </Field>
              <div style={{ ...styles.row, marginTop: 10 }}>
                <button
                  type="button" style={styles.primary}
                  disabled={busy || !sendPostId} onClick={queueSend}
                >
                  {newsletter.data?.emailGateEnabled ? "Send to members" : "Queue send"}
                </button>
              </div>

              <h3>Sends</h3>
              {(newsletter.data?.sends || []).length === 0 && <p>No sends yet.</p>}
              {(newsletter.data?.sends || []).map((send) => (
                <article key={send.id} style={styles.card}>
                  <strong>{send.post_title}</strong>
                  <div style={{ color: "#475569" }}>
                    {send.status} · {send.counts.delivered} delivered ·{" "}
                    {send.counts.queued} queued · {send.counts.failed} failed ·{" "}
                    {send.counts.unknown || 0} unknown
                    {(send.counts.unknownClosed || 0) > 0
                      ? ` (${send.counts.unknownClosed} no further attempt)`
                      : ""} ·{" "}
                    {send.counts.suppressed} suppressed
                    {send.detail ? ` — ${send.detail}` : ""}
                  </div>
                  <div style={{ ...styles.row, marginTop: 8 }}>
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => run(() => api(
                        `/api/forge/publishing/newsletter/${send.id}/dispatch`,
                        { method: "POST", body: "{}" }))}
                    >
                      {newsletter.data?.emailGateEnabled ? "Dispatch / resume" : "Try dispatch"}
                    </button>
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => confirmDelete(`the "${send.post_title}" send and its log`,
                        () => api(`/api/forge/publishing/newsletter/${send.id}`,
                          { method: "DELETE" }))}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              ))}

              <h3>Email log</h3>
              {(newsletter.data?.deliveries || []).length === 0 && <p>No log rows yet.</p>}
              {(newsletter.data?.deliveries || []).slice(0, 100).map((row) => (
                <article key={row.id} style={styles.card}>
                  <strong>{row.email}</strong>{" — "}{row.status}
                  <div style={{ color: "#475569" }}>
                    Attempts: {row.attempts} of 3
                    {row.detail ? ` · ${row.detail}` : ""}
                  </div>
                  <div style={{ ...styles.row, marginTop: 8 }}>
                    {(row.status === "queued" || row.status === "failed"
                      || row.status === "unknown")
                      && row.attempts < 3
                      && !row.no_further_attempt_reason && (
                      <button
                        type="button" style={styles.button} disabled={busy}
                        onClick={() => run(() => api(
                          `/api/forge/publishing/newsletter/deliveries/${row.id}/retry`,
                          { method: "POST", body: "{}" }))}
                      >
                        Retry
                      </button>
                    )}
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => confirmDelete(`the log row for ${row.email}`,
                        () => api(
                          `/api/forge/publishing/newsletter/deliveries/${row.id}`,
                          { method: "DELETE" }))}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              ))}

              <h3>{editingTemplateId ? "Edit template" : "New template"}</h3>
              <p style={{ color: "#475569" }}>
                Placeholders: {(newsletter.data?.placeholders || []).join(" ")}.
                The unsubscribe link and mailing address are added automatically
                if you leave them out. A physical mailing address is required by
                law before the first send — that address is your call to fill in.
                Before the first real send, newsletter mail should also move to
                its own sending subdomain so it cannot hurt tenant email.
              </p>
              <Field label="Template name">
                <input
                  style={styles.input} value={templateForm.name}
                  onChange={(event) => setTemplateForm(
                    { ...templateForm, name: event.target.value })}
                />
              </Field>
              <Field label="Subject">
                <input
                  style={styles.input} value={templateForm.subject}
                  onChange={(event) => setTemplateForm(
                    { ...templateForm, subject: event.target.value })}
                />
              </Field>
              <Field label="Body">
                <textarea
                  style={{ ...styles.input, minHeight: 180, fontFamily: "monospace" }}
                  value={templateForm.body}
                  onChange={(event) => setTemplateForm(
                    { ...templateForm, body: event.target.value })}
                />
              </Field>
              <Field label="Physical mailing address (required before first send)">
                <input
                  style={styles.input} value={templateForm.physicalAddress}
                  placeholder="Street, City, ST ZIP"
                  onChange={(event) => setTemplateForm(
                    { ...templateForm, physicalAddress: event.target.value })}
                />
              </Field>
              <div style={{ ...styles.row, marginTop: 10 }}>
                <label style={styles.check}>
                  <input
                    type="checkbox" checked={templateForm.isDefault}
                    onChange={(event) => setTemplateForm(
                      { ...templateForm, isDefault: event.target.checked })}
                  />
                  Use as default
                </label>
                <button
                  type="button" style={styles.primary}
                  disabled={busy} onClick={saveTemplate}
                >
                  {editingTemplateId ? "Save template" : "Add template"}
                </button>
                {editingTemplateId && (
                  <button
                    type="button" style={styles.button}
                    onClick={() => {
                      setEditingTemplateId(null);
                      setTemplateForm(EMPTY_TEMPLATE);
                    }}
                  >
                    Cancel edit
                  </button>
                )}
              </div>

              <h3>Saved templates</h3>
              {(newsletter.data?.templates || []).length === 0 && (
                <p>
                  None saved — sends use the built-in default
                  ({newsletter.data?.builtInTemplate?.subject || "{{post_title}}"}),
                  which still needs a mailing address before anything can send.
                </p>
              )}
              {(newsletter.data?.templates || []).map((template) => (
                <article key={template.id} style={styles.card}>
                  <strong>{template.name}</strong>
                  {template.is_default ? " (default)" : ""}
                  <div style={{ color: "#475569" }}>
                    Subject: {template.subject}
                    {" · "}Address: {template.physical_address || "not set — sending is blocked"}
                  </div>
                  <div style={{ ...styles.row, marginTop: 8 }}>
                    <button
                      type="button" style={styles.button}
                      onClick={() => editTemplate(template)}
                    >
                      Edit
                    </button>
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => confirmDelete(`template "${template.name}"`,
                        () => api(
                          `/api/forge/publishing/newsletter/templates/${template.id}`,
                          { method: "DELETE" }))}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              ))}
            </>
          )}
        </section>
      )}

      {tab === "tiers" && (
        <section>
          <h2>Paid tiers</h2>
          {isNotApplied(tiers.error) ? (
            <p>
              Paid tiers are not available yet — the database change for
              this feature has not been applied.
            </p>
          ) : (
            <>
              <p role="status" style={{
                padding: 10, borderRadius: 8,
                background: tiers.data?.paidGateEnabled ? "#dcfce7" : "#fef9c3",
              }}
              >
                {tiers.data?.paidGateEnabled
                  ? "Paid checkout is ON. Creating a checkout link below lets that member subscribe through Stripe; they are charged only if they complete checkout."
                  : "Paid memberships are not turned on yet. You can set up tiers now — nobody can check out and nobody is charged until checkout is turned on."}
              </p>
              <p style={{ color: "#475569" }}>
                Paid posts open for comped members and for paid members
                whose subscription is paying. If a card payment fails,
                access stays until the paid period ends; a canceled
                subscription loses paid posts when its period ends.
                {" "}{(tiers.data?.counts?.paying || 0)} paying
                {" · "}{(tiers.data?.counts?.pastDue || 0)} past due.
              </p>

              <h3>{editingTierId ? "Edit tier" : "New tier"}</h3>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                <Field label="Tier name">
                  <input
                    style={styles.input} value={tierForm.name}
                    onChange={(e) => setTierForm({ ...tierForm, name: e.target.value })}
                    placeholder="Supporter"
                  />
                </Field>
                <Field label="Monthly price ($)">
                  <input
                    style={styles.input} value={tierForm.monthlyDollars}
                    inputMode="decimal"
                    onChange={(e) => setTierForm({ ...tierForm, monthlyDollars: e.target.value })}
                    placeholder="10"
                  />
                </Field>
                <Field label="Yearly price ($, optional)">
                  <input
                    style={styles.input} value={tierForm.yearlyDollars}
                    inputMode="decimal"
                    onChange={(e) => setTierForm({ ...tierForm, yearlyDollars: e.target.value })}
                    placeholder="100"
                  />
                </Field>
                <Field label="Sort order">
                  <input
                    style={styles.input} value={tierForm.sortOrder} type="number" min="0"
                    onChange={(e) => setTierForm({ ...tierForm, sortOrder: e.target.value })}
                  />
                </Field>
              </div>
              <Field label="Description (optional)">
                <input
                  style={styles.input} value={tierForm.description}
                  onChange={(e) => setTierForm({ ...tierForm, description: e.target.value })}
                />
              </Field>
              <p style={{ color: "#475569" }}>
                Stripe ids come from Stripe (test mode first): create the
                product and prices there, then paste the ids here. The
                amount a member pays is the Stripe price — keep it
                matching the prices above.
              </p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                <Field label="Stripe product id (prod_…)">
                  <input
                    style={styles.input} value={tierForm.stripeProductId}
                    onChange={(e) => setTierForm({ ...tierForm, stripeProductId: e.target.value })}
                  />
                </Field>
                <Field label="Stripe monthly price id (price_…)">
                  <input
                    style={styles.input} value={tierForm.stripeMonthlyPriceId}
                    onChange={(e) => setTierForm({ ...tierForm, stripeMonthlyPriceId: e.target.value })}
                  />
                </Field>
                <Field label="Stripe yearly price id (price_…)">
                  <input
                    style={styles.input} value={tierForm.stripeYearlyPriceId}
                    onChange={(e) => setTierForm({ ...tierForm, stripeYearlyPriceId: e.target.value })}
                  />
                </Field>
              </div>
              <label style={{ ...styles.check, marginTop: 10 }}>
                <input
                  type="checkbox" checked={tierForm.active}
                  onChange={(e) => setTierForm({ ...tierForm, active: e.target.checked })}
                />
                Active (open for new checkouts)
              </label>
              <div style={{ ...styles.row, marginTop: 12 }}>
                <button type="button" style={styles.primary} disabled={busy} onClick={saveTier}>
                  {editingTierId ? "Save tier" : "Save new tier"}
                </button>
                {editingTierId && (
                  <button
                    type="button" style={styles.button}
                    onClick={() => { setTierForm(EMPTY_TIER); setEditingTierId(null); }}
                  >
                    Cancel editing
                  </button>
                )}
              </div>

              <h3>All tiers</h3>
              {(tiers.data?.tiers || []).length === 0 && <p>No tiers yet.</p>}
              {(tiers.data?.tiers || []).map((tier) => (
                <article key={tier.id} style={styles.card}>
                  <strong>{tier.name}</strong>
                  {" — "}{tier.price_label}
                  {tier.active ? "" : " (archived)"}
                  <div style={{ color: "#475569" }}>
                    {tier.live_subscriber_count} live subscriber
                    {tier.live_subscriber_count === 1 ? "" : "s"}
                    {" · "}{tier.subscriber_count} total
                    {" · "}{tier.stripe_monthly_price_id
                      ? "Stripe monthly price set"
                      : "no Stripe monthly price id yet — checkout not ready"}
                  </div>
                  <div style={{ ...styles.row, marginTop: 8 }}>
                    <button type="button" style={styles.button} onClick={() => editTier(tier)}>
                      Edit
                    </button>
                    <button
                      type="button" style={styles.button} disabled={busy}
                      onClick={() => confirmDelete(
                        `tier "${tier.name}" (${tier.live_subscriber_count} live subscribers — with live subscribers it is archived instead, and they keep access)`,
                        () => api(`/api/forge/publishing/tiers/${tier.id}`, { method: "DELETE" }))}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              ))}

              <h3>Checkout link for a member</h3>
              <p style={{ color: "#475569" }}>
                Pick a member and tier; the link goes to Stripe checkout.
                Send it to the member — they pay there, and paid posts
                open for them automatically.
              </p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                <Field label="Member">
                  <select
                    style={styles.input} value={checkoutMemberId}
                    onChange={(e) => setCheckoutMemberId(e.target.value)}
                  >
                    <option value="">Pick a member</option>
                    {(members.data?.members || [])
                      .filter((member) => member.status !== "comped")
                      .map((member) => (
                        <option key={member.id} value={member.id}>
                          {member.name || member.email} ({member.email})
                        </option>
                      ))}
                  </select>
                </Field>
                <Field label="Tier">
                  <select
                    style={styles.input} value={checkoutTierId}
                    onChange={(e) => setCheckoutTierId(e.target.value)}
                  >
                    <option value="">Pick a tier</option>
                    {(tiers.data?.tiers || [])
                      .filter((tier) => tier.active)
                      .map((tier) => (
                        <option key={tier.id} value={tier.id}>
                          {tier.name} — {tier.price_label}
                        </option>
                      ))}
                  </select>
                </Field>
                <Field label="Billing">
                  <select
                    style={styles.input} value={checkoutInterval}
                    onChange={(e) => setCheckoutInterval(e.target.value)}
                  >
                    <option value="monthly">Monthly</option>
                    <option value="yearly">Yearly</option>
                  </select>
                </Field>
              </div>
              <div style={{ ...styles.row, marginTop: 12 }}>
                <button
                  type="button" style={styles.primary}
                  disabled={busy || !checkoutMemberId || !checkoutTierId}
                  onClick={createCheckoutLink}
                >
                  Create checkout link
                </button>
              </div>
              {checkoutUrl && (
                <p role="status">
                  Checkout link:{" "}
                  <a href={checkoutUrl} target="_blank" rel="noreferrer">
                    {checkoutUrl}
                  </a>
                </p>
              )}

              <h3>Subscriptions</h3>
              {(tiers.data?.subscriptions || []).length === 0 && (
                <p>No subscriptions yet.</p>
              )}
              {(tiers.data?.subscriptions || []).map((subscription) => (
                <article key={subscription.id} style={styles.card}>
                  <strong>
                    {subscription.member_name || subscription.member_email || subscription.member_id}
                  </strong>
                  {" — "}{subscription.tier_name || "tier removed"}
                  <div style={{ color: "#475569" }}>
                    {subscription.status_label}
                    {subscription.current_period_end
                      ? ` · paid through ${new Date(subscription.current_period_end).toLocaleDateString()}`
                      : ""}
                    {subscription.cancel_at_period_end
                      ? " · cancels at period end" : ""}
                  </div>
                </article>
              ))}
            </>
          )}
        </section>
      )}
    </main>
  );
}
