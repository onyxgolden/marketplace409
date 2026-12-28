// FORGE Publishing slice 1 -- posts/pages/tags/authors domain (pure, no I/O).
//
// Design reference: Ghost (MIT) entity shape; no code copied. API routes
// and the screen share validity, slugs, status pairing, reading time, and
// the markdown renderer so they can never drift apart. The renderer
// escapes all HTML first -- raw HTML in a post body is shown as text,
// never injected (public rendering slice 2 reuses this).

export const POST_KINDS = ["post", "page"];
export const POST_STATUSES = ["draft", "published", "scheduled"];
export const POST_VISIBILITIES = ["public", "members", "paid"];
export const STATUS_LABELS = {
  draft: "Draft", published: "Published", scheduled: "Scheduled",
};
export const VISIBILITY_LABELS = {
  public: "Public", members: "Members only", paid: "Paid members",
};

const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function slugify(text) {
  return trimmed(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120)
    .replace(/-+$/, "");
}

function optionalText(body, camel, snake, maxLength, label, errors, value) {
  if (!(camel in body) && !(snake in body)) return;
  const text = trimmed(body[camel] ?? body[snake]);
  if (text.length > maxLength) {
    errors[camel] = `${label} is too long (${maxLength} characters max).`;
  } else {
    value[snake] = text || null;
  }
}

function slugField(body, fallbackText, errors, value, { partial }) {
  const raw = trimmed(body.slug);
  if (!raw) {
    if (partial) return;
    const derived = slugify(fallbackText);
    if (!derived) {
      errors.slug = "Give it a slug (lowercase letters, numbers, hyphens).";
    } else {
      value.slug = derived;
    }
    return;
  }
  const slug = raw.toLowerCase();
  if (!SLUG_PATTERN.test(slug) || slug.length > 120) {
    errors.slug = "Slug must be lowercase letters, numbers, and single hyphens.";
  } else {
    value.slug = slug;
  }
}

function idList(body, camel, label, errors, value) {
  if (!(camel in body)) return;
  const list = body[camel];
  if (!Array.isArray(list) || list.some((id) => typeof id !== "string" || !id.trim())) {
    errors[camel] = `${label} must be a list of ids.`;
    return;
  }
  value[camel] = [...new Set(list.map((id) => id.trim()))];
}

// Validate a post/page create (partial=false) or PATCH (partial=true).
// Status/published_at pairing is resolved here against `existing` (the
// stored row on PATCH) so the DB CHECK can never be tripped by the API:
// draft clears published_at, published defaults to now, scheduled
// requires a date. Returns { ok, errors, value } where value carries
// snake_case columns plus tagIds/authorIds when present.
export function validatePostInput(body = {}, { partial = false, existing = null, now = new Date() } = {}) {
  const errors = {};
  const value = {};

  if (!partial || "title" in body) {
    const title = trimmed(body.title);
    if (!title) errors.title = "Give the post a title.";
    else if (title.length > 300) errors.title = "Title is too long (300 characters max).";
    else value.title = title;
  }
  slugField(body, value.title || existing?.title || "", errors, value, { partial });

  if (!partial || "kind" in body) {
    const kind = trimmed(body.kind) || "post";
    if (!POST_KINDS.includes(kind)) errors.kind = "Kind must be post or page.";
    else value.kind = kind;
  }
  if (!partial || "visibility" in body) {
    const visibility = trimmed(body.visibility) || "public";
    if (!POST_VISIBILITIES.includes(visibility)) {
      errors.visibility = "Visibility must be public, members, or paid.";
    } else value.visibility = visibility;
  }
  if (!partial || "bodyMarkdown" in body || "body_markdown" in body) {
    const text = typeof (body.bodyMarkdown ?? body.body_markdown) === "string"
      ? (body.bodyMarkdown ?? body.body_markdown) : "";
    if (text.length > 200000) errors.bodyMarkdown = "Body is too long (200,000 characters max).";
    else value.body_markdown = text;
  }
  optionalText(body, "excerpt", "excerpt", 500, "Excerpt", errors, value);
  optionalText(body, "metaTitle", "meta_title", 300, "Meta title", errors, value);
  optionalText(body, "metaDescription", "meta_description", 500, "Meta description", errors, value);
  for (const [camel, snake, label] of [
    ["featureImageUrl", "feature_image_url", "Feature image"],
    ["canonicalUrl", "canonical_url", "Canonical URL"],
    ["ogImageUrl", "og_image_url", "Social image"],
  ]) {
    optionalText(body, camel, snake, 1000, label, errors, value);
    if (value[snake] && !/^https?:\/\//.test(value[snake])) {
      errors[camel] = `${label} must start with http:// or https://.`;
      delete value[snake];
    }
  }
  idList(body, "tagIds", "Tags", errors, value);
  idList(body, "authorIds", "Authors", errors, value);

  const statusTouched = !partial || "status" in body
    || "publishedAt" in body || "published_at" in body;
  if (statusTouched) {
    const status = trimmed(body.status) || existing?.status || "draft";
    if (!POST_STATUSES.includes(status)) {
      errors.status = "Status must be draft, published, or scheduled.";
    } else {
      value.status = status;
      const rawDate = body.publishedAt ?? body.published_at;
      let publishedAt = null;
      if (rawDate) {
        const parsed = new Date(rawDate);
        if (Number.isNaN(parsed.getTime())) {
          errors.publishedAt = "That publish date is not a real date.";
        } else publishedAt = parsed.toISOString();
      } else if (existing?.published_at) {
        publishedAt = new Date(existing.published_at).toISOString();
      }
      if (status === "draft") value.published_at = null;
      else if (status === "published") value.published_at = publishedAt || now.toISOString();
      else if (!publishedAt) {
        errors.publishedAt = "Pick the date and time this should publish.";
      } else value.published_at = publishedAt;
    }
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateTagInput(body = {}, { partial = false } = {}) {
  const errors = {};
  const value = {};
  if (!partial || "name" in body) {
    const name = trimmed(body.name);
    if (!name) errors.name = "Give the tag a name.";
    else if (name.length > 80) errors.name = "Tag name is too long (80 characters max).";
    else value.name = name;
  }
  slugField(body, value.name || "", errors, value, { partial });
  if ("color" in body) {
    const color = trimmed(body.color);
    if (color && !COLOR_PATTERN.test(color)) {
      errors.color = "Color must look like #1a2b3c.";
    } else value.color = color || null;
  }
  optionalText(body, "description", "description", 500, "Description", errors, value);
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateAuthorInput(body = {}, { partial = false } = {}) {
  const errors = {};
  const value = {};
  if (!partial || "displayName" in body || "display_name" in body) {
    const name = trimmed(body.displayName ?? body.display_name);
    if (!name) errors.displayName = "Give the author a display name.";
    else if (name.length > 120) errors.displayName = "Display name is too long (120 characters max).";
    else value.display_name = name;
  }
  slugField(body, value.display_name || "", errors, value, { partial });
  optionalText(body, "bio", "bio", 1000, "Bio", errors, value);
  if ("email" in body) {
    const email = trimmed(body.email);
    if (email && !EMAIL_PATTERN.test(email)) errors.email = "That email does not look right.";
    else value.email = email || null;
  }
  optionalText(body, "userId", "user_id", 200, "User id", errors, value);
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function readingTimeMinutes(markdown) {
  const words = trimmed(markdown).split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 200));
}

export function deriveExcerpt(markdown, maxLength = 200) {
  const text = trimmed(markdown)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`>]/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ");
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).replace(/\s+\S*$/, "")}…`;
}

// Snapshot posts already carry tag_ids/author_ids from the same SQL
// statement as the row + version (#953 fix-forward). The only field
// added in JS is the derived reading time, computed from the
// snapshot's own body -- never re-join assignments from separately
// fetched link rows here; that assembly is what let a fresh version
// bless stale assignment ids.
export function withReadingTime(posts) {
  return posts.map((post) => ({
    ...post,
    tag_ids: post.tag_ids || [],
    author_ids: post.author_ids || [],
    reading_time_minutes: readingTimeMinutes(post.body_markdown || ""),
  }));
}

export function withCounts(rows, links, key) {
  return rows.map((row) => ({
    ...row,
    post_count: links.filter((link) => link[key] === row.id).length,
  }));
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inline(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" rel="noopener noreferrer">$1</a>');
}

// Small safe markdown subset: headings, paragraphs, bold/italic/code,
// http(s) links, bullet/numbered lists, blockquotes, rules. Raw HTML is
// escaped, javascript: links stay literal text.
export function renderMarkdown(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  const html = [];
  let list = null;
  const closeList = () => {
    if (list) { html.push(`</${list}>`); list = null; }
  };
  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (bullet || numbered) {
      const kind = bullet ? "ul" : "ol";
      if (list !== kind) { closeList(); html.push(`<${kind}>`); list = kind; }
      html.push(`<li>${inline((bullet || numbered)[1])}</li>`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList();
      html.push("<hr />");
    } else if (/^>\s?/.test(line)) {
      closeList();
      html.push(`<blockquote>${inline(line.replace(/^>\s?/, ""))}</blockquote>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      html.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return html.join("\n");
}
