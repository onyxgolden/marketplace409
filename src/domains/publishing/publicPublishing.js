// FORGE Publishing slice 2 -- public rendering domain (pure, no I/O).
//
// The public read path is defense-in-depth: the service_role-only
// database RPC (publishing_public_bundle, #911 -- anon/authenticated
// cannot call it directly, so the env gate + owner pin in the server
// loader cannot be bypassed through PostgREST) returns published +
// public + due posts only,
// and every consumer re-checks with isPubliclyVisible/filterPublicPosts
// here, so a draft, a scheduled post, a future-dated "published" post, or
// a members/paid post cannot render even if a query regresses. The public
// gate is OFF unless FORGE_PUBLISHING_PUBLIC_ENABLED is exactly "true";
// gate off = every /blog route 404s and the sitemap is unchanged.

import { deriveExcerpt, readingTimeMinutes, renderMarkdown } from "./publishing";

export const BLOG_BASE_URL = "https://www.409marketplace.online";
export const BLOG_TITLE = "409 Marketplace Blog";
export const BLOG_DESCRIPTION =
  "FORGE product updates and rental-owner education from 409 Marketplace.";

export function isPublicGateEnabled(env = process.env) {
  return env?.FORGE_PUBLISHING_PUBLIC_ENABLED === "true";
}

// The one visibility rule, mirrored in SQL: status published AND
// visibility public AND published_at set and not in the future.
// Scheduled posts stay hidden even after their time passes until an
// owner flips them to published (no auto-publish cron yet, slice 1 flag).
export function isPubliclyVisible(post, now = new Date()) {
  if (!post || post.status !== "published" || post.visibility !== "public") {
    return false;
  }
  if (!post.published_at) return false;
  const publishedAt = new Date(post.published_at).getTime();
  return Number.isFinite(publishedAt) && publishedAt <= now.getTime();
}

export function filterPublicPosts(posts, now = new Date()) {
  return (posts || [])
    .filter((post) => isPubliclyVisible(post, now))
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
}

export function blogPostUrl(slug) {
  return `${BLOG_BASE_URL}/blog/${slug}`;
}

// Strip everything internal (owner_id, status, visibility) before a post
// reaches a public page, feed, or metadata.
export function publicPostView(post) {
  return {
    id: post.id,
    kind: post.kind,
    title: post.title,
    slug: post.slug,
    body_markdown: post.body_markdown || "",
    excerpt: post.excerpt || deriveExcerpt(post.body_markdown || ""),
    feature_image_url: post.feature_image_url || null,
    published_at: post.published_at,
    updated_at: post.updated_at || post.published_at,
    meta_title: post.meta_title || null,
    meta_description: post.meta_description || null,
    canonical_url: post.canonical_url || null,
    og_image_url: post.og_image_url || null,
    tag_ids: post.tag_ids || [],
    author_ids: post.author_ids || [],
    reading_time_minutes: readingTimeMinutes(post.body_markdown || ""),
    url: blogPostUrl(post.slug),
  };
}

export function postMetadata(post, authors = []) {
  const view = publicPostView(post);
  const title = view.meta_title || view.title;
  const description = view.meta_description || view.excerpt;
  const canonical = view.canonical_url || view.url;
  const image = view.og_image_url || view.feature_image_url;
  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title,
      description,
      url: canonical,
      siteName: BLOG_TITLE,
      type: "article",
      publishedTime: view.published_at,
      modifiedTime: view.updated_at,
      authors: authors.map((author) => author.display_name),
      ...(image ? { images: [{ url: image }] } : {}),
    },
    twitter: {
      card: image ? "summary_large_image" : "summary",
      title,
      description,
      ...(image ? { images: [image] } : {}),
    },
  };
}

export function postJsonLd(post, authors = []) {
  const view = publicPostView(post);
  return {
    "@context": "https://schema.org",
    "@type": view.kind === "page" ? "WebPage" : "BlogPosting",
    headline: view.title,
    description: view.meta_description || view.excerpt,
    url: view.canonical_url || view.url,
    datePublished: view.published_at,
    dateModified: view.updated_at,
    ...(view.feature_image_url ? { image: view.feature_image_url } : {}),
    author: authors.map((author) => ({
      "@type": "Person",
      name: author.display_name,
      url: `${BLOG_BASE_URL}/blog/author/${author.slug}`,
    })),
    publisher: { "@type": "Organization", name: "409 Marketplace", url: BLOG_BASE_URL },
  };
}

function escapeXml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// RSS 2.0 over public posts only (pages excluded). Re-filters here even
// though callers pass loader output -- the feed must never carry a draft.
export function buildRssFeed(posts, { tags = [], authors = [], now = new Date() } = {}) {
  const tagById = new Map(tags.map((tag) => [tag.id, tag]));
  const authorById = new Map(authors.map((author) => [author.id, author]));
  const items = filterPublicPosts(posts, now)
    .filter((post) => post.kind === "post")
    .map((post) => {
      const view = publicPostView(post);
      const categories = view.tag_ids
        .map((id) => tagById.get(id)?.name)
        .filter(Boolean)
        .map((name) => `      <category>${escapeXml(name)}</category>`)
        .join("\n");
      const creators = view.author_ids
        .map((id) => authorById.get(id)?.display_name)
        .filter(Boolean)
        .map((name) => `      <dc:creator>${escapeXml(name)}</dc:creator>`)
        .join("\n");
      return [
        "    <item>",
        `      <title>${escapeXml(view.title)}</title>`,
        `      <link>${escapeXml(view.url)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(view.url)}</guid>`,
        `      <pubDate>${new Date(view.published_at).toUTCString()}</pubDate>`,
        `      <description>${escapeXml(view.excerpt)}</description>`,
        `      <content:encoded><![CDATA[${renderMarkdown(view.body_markdown)}]]></content:encoded>`,
        categories,
        creators,
        "    </item>",
      ].filter(Boolean).join("\n");
    })
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    `    <title>${escapeXml(BLOG_TITLE)}</title>`,
    `    <link>${BLOG_BASE_URL}/blog</link>`,
    `    <description>${escapeXml(BLOG_DESCRIPTION)}</description>`,
    `    <atom:link href="${BLOG_BASE_URL}/blog/rss.xml" rel="self" type="application/rss+xml" />`,
    `    <lastBuildDate>${now.toUTCString()}</lastBuildDate>`,
    items,
    "  </channel>",
    "</rss>",
    "",
  ].filter((line) => line !== "").join("\n");
}

// Sitemap entries for the blog surface; only called when the gate is ON,
// and still re-filtered so a draft slug can never be advertised.
export function sitemapBlogEntries(posts, { tags = [], authors = [], now = new Date() } = {}) {
  const publicPosts = filterPublicPosts(posts, now);
  const entries = [{
    url: `${BLOG_BASE_URL}/blog`,
    lastModified: publicPosts[0]?.updated_at || now,
    changeFrequency: "weekly",
    priority: 0.6,
  }];
  for (const post of publicPosts) {
    entries.push({
      url: blogPostUrl(post.slug),
      lastModified: post.updated_at || post.published_at,
      changeFrequency: "monthly",
      priority: post.kind === "page" ? 0.5 : 0.6,
    });
  }
  const usedTagIds = new Set(publicPosts.flatMap((post) => post.tag_ids || []));
  for (const tag of tags.filter((tag) => usedTagIds.has(tag.id))) {
    entries.push({
      url: `${BLOG_BASE_URL}/blog/tag/${tag.slug}`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.4,
    });
  }
  const usedAuthorIds = new Set(publicPosts.flatMap((post) => post.author_ids || []));
  for (const author of authors.filter((author) => usedAuthorIds.has(author.id))) {
    entries.push({
      url: `${BLOG_BASE_URL}/blog/author/${author.slug}`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.4,
    });
  }
  return entries;
}
