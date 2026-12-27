import { buildRssFeed } from "@/domains/publishing/publicPublishing";
import { loadPublicBlog } from "@/lib/publishing/publicBlog";

// RSS feed (slice 2). Gate OFF = plain 404, same as every /blog route.
export const dynamic = "force-dynamic";

export async function GET() {
  const blog = await loadPublicBlog();
  if (!blog) {
    return new Response("Not found", { status: 404 });
  }
  return new Response(
    buildRssFeed(blog.posts, { tags: blog.tags, authors: blog.authors }),
    {
      headers: {
        "Content-Type": "application/rss+xml; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    },
  );
}
