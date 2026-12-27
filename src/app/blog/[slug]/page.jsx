import Link from "next/link";
import { notFound } from "next/navigation";
import { renderMarkdown } from "@/domains/publishing/publishing";
import {
  postJsonLd, postMetadata, publicPostView,
} from "@/domains/publishing/publicPublishing";
import { authorsForPost, tagsForPost } from "@/lib/publishing/publicBlog";
import { loadBlogForViewer } from "@/lib/publishing/memberBlog";
import { BlogShell, formatBlogDate } from "@/components/blog/BlogChrome";

// Public post/page (slice 2) + members-only posts (slice 3). Only
// loader output renders: a proven member sees public+members, everyone
// else public only, and a draft/members slug 404s the same as a slug
// that never existed (no existence oracle).
export const dynamic = "force-dynamic";

async function findPost(slug) {
  const blog = await loadBlogForViewer();
  if (!blog) return null;
  const post = blog.posts.find((row) => row.slug === slug);
  return post ? { blog, post } : null;
}

export async function generateMetadata({ params }) {
  const { slug } = await params;
  const found = await findPost(slug);
  if (!found) return { title: "Not found" };
  const metadata = postMetadata(found.post, authorsForPost(found.blog, found.post));
  if (found.post.visibility === "members") {
    return { ...metadata, robots: { index: false, follow: false } };
  }
  return metadata;
}

export default async function BlogPostPage({ params }) {
  const { slug } = await params;
  const found = await findPost(slug);
  if (!found) notFound();
  const { blog, post } = found;
  const view = publicPostView(post);
  const authors = authorsForPost(blog, post);
  const tags = tagsForPost(blog, post);
  return (
    <BlogShell>
      <script
        type="application/ld+json"
        // JSON-LD built from public fields only (postJsonLd strips owner).
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(postJsonLd(post, authors)).replace(/</g, "\\u003c"),
        }}
      />
      <article>
        <h1 style={{ fontSize: 34, margin: "0 0 8px", lineHeight: 1.2 }}>{view.title}</h1>
        <p style={{ color: "#555", fontSize: 14, marginTop: 0 }}>
          {post.visibility === "members" ? "Members only · " : ""}
          {formatBlogDate(view.published_at)}
          {authors.length ? (
            <> by {authors.map((author, index) => (
              <span key={author.id}>
                {index > 0 ? ", " : ""}
                <Link href={`/blog/author/${author.slug}`}>{author.display_name}</Link>
              </span>
            ))}</>
          ) : null}
          {` · ${view.reading_time_minutes} min read`}
        </p>
        {view.feature_image_url ? (
          // Owner-supplied feature image URL (http/https validated slice 1).
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={view.feature_image_url}
            alt=""
            style={{ maxWidth: "100%", height: "auto", borderRadius: 8 }}
          />
        ) : null}
        <div
          // renderMarkdown escapes raw HTML first (slice 1 renderer).
          dangerouslySetInnerHTML={{ __html: renderMarkdown(view.body_markdown) }}
        />
        {tags.length ? (
          <p style={{ fontSize: 14 }}>
            {tags.map((tag) => (
              <span key={tag.id} style={{ marginRight: 12 }}>
                <Link href={`/blog/tag/${tag.slug}`}>#{tag.name}</Link>
              </span>
            ))}
          </p>
        ) : null}
      </article>
    </BlogShell>
  );
}
