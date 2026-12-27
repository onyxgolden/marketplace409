import { notFound } from "next/navigation";
import { BLOG_BASE_URL } from "@/domains/publishing/publicPublishing";
import { loadBlogForViewer } from "@/lib/publishing/memberBlog";
import { BlogShell, PostList } from "@/components/blog/BlogChrome";

export const dynamic = "force-dynamic";

async function findAuthor(slug) {
  const blog = await loadBlogForViewer();
  if (!blog) return null;
  const author = blog.authors.find((row) => row.slug === slug);
  return author ? { blog, author } : null;
}

export async function generateMetadata({ params }) {
  const { slug } = await params;
  const found = await findAuthor(slug);
  if (!found) return { title: "Not found" };
  const title = `${found.author.display_name} — 409 Marketplace Blog`;
  const description = found.author.bio
    || `Posts by ${found.author.display_name} on the 409 Marketplace Blog.`;
  return {
    title,
    description,
    alternates: { canonical: `${BLOG_BASE_URL}/blog/author/${found.author.slug}` },
    openGraph: { title, description, type: "profile" },
  };
}

export default async function BlogAuthorPage({ params }) {
  const { slug } = await params;
  const found = await findAuthor(slug);
  if (!found) notFound();
  const { blog, author } = found;
  const posts = blog.posts.filter(
    (post) => post.kind === "post" && (post.author_ids || []).includes(author.id),
  );
  return (
    <BlogShell>
      <h1 style={{ fontSize: 30, margin: "0 0 8px" }}>{author.display_name}</h1>
      {author.bio ? <p style={{ color: "#555" }}>{author.bio}</p> : null}
      <PostList posts={posts} tags={blog.tags} authors={blog.authors} />
    </BlogShell>
  );
}
