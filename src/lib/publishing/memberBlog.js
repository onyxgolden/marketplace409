import { filterMemberPosts } from "@/domains/publishing/members";
import { loadPublicBlog, publicBlogConfig } from "./publicBlog";

// Server loader for the members-only blog surface (slice 3).
//
// Fail-closed at every step: public gate OFF, no pinned owner, no
// session, non-member, other-workspace member, unconfirmed email,
// unsubscribed/suppressed, RPC error (incl. migration not applied)
// all return null and the caller falls back to the public bundle --
// members posts simply do not exist for that viewer. Reads run with
// the viewer's own session through the authenticated-only
// publishing_member_bundle RPC (identity proven in SQL from
// auth.uid + confirmed email), and the result is re-filtered in JS
// (filterMemberPosts) so the SQL rule and the JS rule must both pass
// before anything renders. Paid posts render only when the bundle
// says has_paid_access (comped, or paid with a live subscription);
// the JS re-filter drops them otherwise.

export async function loadMemberBlog(env = process.env, clientFactory = null) {
  const config = publicBlogConfig(env);
  if (!config) return null;
  try {
    let supabase;
    if (clientFactory) {
      supabase = clientFactory(config);
    } else {
      const { createClient } = await import("@/lib/supabase/server");
      supabase = await createClient();
    }
    const { data, error } = await supabase
      .rpc("publishing_member_bundle", { p_owner_id: config.ownerId });
    if (error || !data || !data.member) return null;
    const posts = filterMemberPosts(data.posts || [], {
      isMember: true,
      hasPaidAccess: data.member.has_paid_access === true,
    });
    const usedTagIds = new Set(posts.flatMap((post) => post.tag_ids || []));
    const usedAuthorIds = new Set(posts.flatMap((post) => post.author_ids || []));
    return {
      member: data.member,
      posts,
      tags: (data.tags || []).filter((tag) => usedTagIds.has(tag.id)),
      authors: (data.authors || []).filter((author) => usedAuthorIds.has(author.id)),
    };
  } catch {
    return null;
  }
}

// What this viewer may read: the member bundle when they prove
// membership, otherwise the public bundle. RSS and sitemap never use
// this -- they stay public-only.
export async function loadBlogForViewer(env = process.env, factories = {}) {
  const memberBlog = await loadMemberBlog(env, factories.memberClientFactory || null);
  if (memberBlog) return memberBlog;
  return loadPublicBlog(env, factories.publicClientFactory || null);
}
