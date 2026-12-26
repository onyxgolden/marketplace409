"use client";

// FORGE Publishing slice 1 -- posts/pages/tags/authors + markdown editor
// (/forge/publishing). 360px-usable, 44px touch targets, plain-words
// confirmations, everything editable incl. delete (counts stated by the
// API). No public routes yet -- public rendering is slice 2, gate OFF.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  STATUS_LABELS, VISIBILITY_LABELS, renderMarkdown, slugify,
} from "@/domains/publishing/publishing";

const TOUCH = 44;
const EMPTY_POST = {
  title: "", slug: "", kind: "post", status: "draft", visibility: "public",
  bodyMarkdown: "", excerpt: "", publishedAt: "", tagIds: [], authorIds: [],
};
const EMPTY_TAG = { name: "", slug: "", color: "", description: "" };
const EMPTY_AUTHOR = { displayName: "", slug: "", bio: "", email: "" };

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || "Something went wrong. Try again.");
    error.notApplied = Boolean(body.notApplied);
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

  const posts = useStaleWhileRevalidate("publishing-posts",
    () => api("/api/forge/publishing/posts"));
  const tags = useStaleWhileRevalidate("publishing-tags",
    () => api("/api/forge/publishing/tags"));
  const authors = useStaleWhileRevalidate("publishing-authors",
    () => api("/api/forge/publishing/authors"));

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
      await Promise.all([posts.refresh(), tags.refresh(), authors.refresh()]);
    } catch (error) {
      setNotice({ ok: false, text: error.message });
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
    });
    setTab("posts");
  }

  function savePost() {
    const payload = {
      ...postForm,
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
        Posts and pages live here. Nothing is public yet — public pages
        arrive in the next slice, off until you turn them on.
      </p>
      <div style={styles.row} role="tablist" aria-label="Publishing sections">
        {[["posts", "Posts"], ["tags", "Tags"], ["authors", "Authors"]].map(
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
            <Field label="Who can read it (later slices)">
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
    </main>
  );
}
