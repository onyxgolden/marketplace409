import { notFound } from "next/navigation";
import { BLOG_BASE_URL } from "@/domains/publishing/publicPublishing";
import { loadBlogForViewer } from "@/lib/publishing/memberBlog";
import { BlogShell, PostList } from "@/components/blog/BlogChrome";

export const dynamic = "force-dynamic";

async function findTag(slug) {
  const blog = await loadBlogForViewer();
  if (!blog) return null;
  const tag = blog.tags.find((row) => row.slug === slug);
  return tag ? { blog, tag } : null;
}

export async function generateMetadata({ params }) {
  const { slug } = await params;
  const found = await findTag(slug);
  if (!found) return { title: "Not found" };
  const title = `${found.tag.name} — 409 Marketplace Blog`;
  const description = found.tag.description
    || `Posts tagged ${found.tag.name} on the 409 Marketplace Blog.`;
  return {
    title,
    description,
    alternates: { canonical: `${BLOG_BASE_URL}/blog/tag/${found.tag.slug}` },
    openGraph: { title, description, type: "website" },
  };
}

export default async function BlogTagPage({ params }) {
  const { slug } = await params;
  const found = await findTag(slug);
  if (!found) notFound();
  const { blog, tag } = found;
  const posts = blog.posts.filter(
    (post) => post.kind === "post" && (post.tag_ids || []).includes(tag.id),
  );
  return (
    <BlogShell>
      <h1 style={{ fontSize: 30, margin: "0 0 8px" }}>#{tag.name}</h1>
      {tag.description ? <p style={{ color: "#555" }}>{tag.description}</p> : null}
      <PostList posts={posts} tags={blog.tags} authors={blog.authors} />
    </BlogShell>
  );
}
