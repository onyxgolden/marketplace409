import Link from "next/link";
import { publicPostView } from "@/domains/publishing/publicPublishing";

// Shared public blog chrome (slice 2): one built-in FORGE-styled theme,
// no theme engine. 360px-safe, plain links, RSS discoverable.
export function BlogShell({ children }) {
  return (
    <main style={{
      maxWidth: 760, margin: "0 auto", padding: "24px 16px 64px",
      fontFamily: "system-ui, sans-serif", lineHeight: 1.6,
    }}>
      <header style={{
        display: "flex", flexWrap: "wrap", gap: 16, alignItems: "baseline",
        justifyContent: "space-between", borderBottom: "1px solid #ddd",
        paddingBottom: 12, marginBottom: 24,
      }}>
        <Link href="/blog" style={{ fontSize: 22, fontWeight: 700, color: "inherit" }}>
          409 Marketplace Blog
        </Link>
        <nav style={{ display: "flex", gap: 16, fontSize: 14 }}>
          <Link href="/">409 Marketplace</Link>
          <a href="/blog/rss.xml">RSS</a>
        </nav>
      </header>
      {children}
    </main>
  );
}

export function formatBlogDate(iso) {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
  });
}

export function PostList({ posts, tags, authors }) {
  const tagById = new Map((tags || []).map((tag) => [tag.id, tag]));
  const authorById = new Map((authors || []).map((author) => [author.id, author]));
  if (!posts.length) return <p>No posts yet.</p>;
  return (
    <div>
      {posts.map((post) => {
        const view = publicPostView(post);
        const postAuthors = view.author_ids
          .map((id) => authorById.get(id)).filter(Boolean);
        const postTags = view.tag_ids.map((id) => tagById.get(id)).filter(Boolean);
        return (
          <article key={view.id} style={{ marginBottom: 32 }}>
            <h2 style={{ margin: "0 0 4px", fontSize: 24 }}>
              <Link href={`/blog/${view.slug}`}>{view.title}</Link>
            </h2>
            <p style={{ margin: "0 0 8px", color: "#555", fontSize: 14 }}>
              {post.visibility === "members" ? "Members only · " : ""}
              {formatBlogDate(view.published_at)}
              {postAuthors.length ? (
                <> by {postAuthors.map((author, index) => (
                  <span key={author.id}>
                    {index > 0 ? ", " : ""}
                    <Link href={`/blog/author/${author.slug}`}>{author.display_name}</Link>
                  </span>
                ))}</>
              ) : null}
              {` · ${view.reading_time_minutes} min read`}
            </p>
            <p style={{ margin: 0 }}>{view.excerpt}</p>
            {postTags.length ? (
              <p style={{ margin: "8px 0 0", fontSize: 14 }}>
                {postTags.map((tag) => (
                  <span key={tag.id} style={{ marginRight: 12 }}>
                    <Link href={`/blog/tag/${tag.slug}`}>#{tag.name}</Link>
                  </span>
                ))}
              </p>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
