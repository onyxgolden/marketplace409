import { notFound } from "next/navigation";
import {
  BLOG_BASE_URL, BLOG_DESCRIPTION, BLOG_TITLE,
} from "@/domains/publishing/publicPublishing";
import { loadBlogForViewer } from "@/lib/publishing/memberBlog";
import { BlogShell, PostList } from "@/components/blog/BlogChrome";

// Public blog index (slice 2); a proven member also sees members-only
// posts here (slice 3). Gate OFF (default) = 404, zero change.
export const dynamic = "force-dynamic";

export const metadata = {
  title: BLOG_TITLE,
  description: BLOG_DESCRIPTION,
  alternates: {
    canonical: `${BLOG_BASE_URL}/blog`,
    types: { "application/rss+xml": `${BLOG_BASE_URL}/blog/rss.xml` },
  },
  openGraph: {
    title: BLOG_TITLE,
    description: BLOG_DESCRIPTION,
    url: `${BLOG_BASE_URL}/blog`,
    siteName: BLOG_TITLE,
    type: "website",
  },
};

export default async function BlogIndexPage() {
  const blog = await loadBlogForViewer();
  if (!blog) notFound();
  const posts = blog.posts.filter((post) => post.kind === "post");
  return (
    <BlogShell>
      <h1 style={{ fontSize: 32, margin: "0 0 8px" }}>{BLOG_TITLE}</h1>
      <p style={{ color: "#555", marginTop: 0 }}>{BLOG_DESCRIPTION}</p>
      <PostList posts={posts} tags={blog.tags} authors={blog.authors} />
    </BlogShell>
  );
}
