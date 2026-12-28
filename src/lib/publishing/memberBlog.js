import { createClient as createServiceClient } from "@supabase/supabase-js";
import { filterMemberPosts } from "@/domains/publishing/members";
import { loadPublicBlog, publicBlogConfig } from "./publicBlog";

// Server loader for the members-only blog surface (slice 3,
// gate/pin fix-forward #914 Dec 28).
//
// Fail-closed at every step: public gate OFF, no pinned owner, no
// service key, no verified session, non-member, other-workspace
// member, unconfirmed email, unsubscribed/suppressed, RPC error
// (incl. migration not applied) all return null and the caller
// falls back to the public bundle -- members posts simply do not
// exist for that viewer.
//
// The bundle RPC is service_role-only (#914): authenticated users
// cannot call it directly through PostgREST while the gate is OFF
// or for a publication other than the pinned one. This loader is
// the sole caller: it checks gate + pin (publicBlogConfig),
// verifies the viewer's session server-side with auth.getUser(),
// and passes that verified user id -- never a caller-supplied id.
// SQL re-proves membership from auth.users (confirmed canonical
// email, member row, suppression, paid rule), and the result is
// re-filtered in JS (filterMemberPosts) so both layers must pass.
// Paid posts render only when the bundle says has_paid_access
// (comped, or paid with a live subscription).

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadMemberBlog(env = process.env, factories = {}) {
  const config = publicBlogConfig(env);
  if (!config) return null;
  try {
    let sessionClient;
    if (factories.sessionClientFactory) {
      sessionClient = factories.sessionClientFactory(config);
    } else {
      const { createClient } = await import("@/lib/supabase/server");
      sessionClient = await createClient();
    }
    const { data: userData, error: userError } =
      await sessionClient.auth.getUser();
    const userId = userData?.user?.id;
    if (userError || !userId || !UUID_PATTERN.test(userId)) return null;

    const supabase = factories.serviceClientFactory
      ? factories.serviceClientFactory(config)
      : createServiceClient(config.url, config.serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    const { data, error } = await supabase.rpc("publishing_member_bundle", {
      p_owner_id: config.ownerId,
      p_auth_user_id: userId,
    });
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
  const memberBlog = await loadMemberBlog(env, factories);
  if (memberBlog) return memberBlog;
  return loadPublicBlog(env, factories.publicClientFactory || null);
}
