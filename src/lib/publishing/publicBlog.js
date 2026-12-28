import { createClient } from "@supabase/supabase-js";
import {
  filterPublicPosts, isPublicGateEnabled,
} from "@/domains/publishing/publicPublishing";

// Server loader for the public /blog surface (slice 2, gate/pin
// fix-forward #911 Dec 28).
//
// Fail-closed at every step: gate OFF, no pinned owner, missing
// Supabase env or service key, RPC error (incl. migration not
// applied yet) all return null and the routes 404 -- zero behavior
// change until Jason flips FORGE_PUBLISHING_PUBLIC_ENABLED=true AND
// sets FORGE_PUBLISHING_OWNER_ID to the publication workspace AND
// applies the publishing migrations through
// 20261228070000_forge_publishing_bundle_gate_fix.sql.
//
// The bundle RPC is service_role-only (#911): anon/authenticated
// have no EXECUTE, so a direct PostgREST call with the publishable
// key cannot bypass the env gate or read another publication. This
// loader is the sole caller; it checks gate + pin first, then calls
// with the service key, and re-filters in JS (filterPublicPosts) so
// the SQL rule and the JS rule must both pass before anything
// renders. The service key never leaves the server.

export function publicBlogConfig(env = process.env) {
  if (!isPublicGateEnabled(env)) return null;
  const ownerId = typeof env.FORGE_PUBLISHING_OWNER_ID === "string"
    ? env.FORGE_PUBLISHING_OWNER_ID.trim() : "";
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!ownerId || !url || !serviceKey) return null;
  return { ownerId, url, serviceKey };
}

export async function loadPublicBlog(env = process.env, clientFactory = null) {
  const config = publicBlogConfig(env);
  if (!config) return null;
  try {
    const supabase = clientFactory
      ? clientFactory(config)
      : createClient(config.url, config.serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    const { data, error } = await supabase
      .rpc("publishing_public_bundle", { p_owner_id: config.ownerId });
    if (error || !data) return null;
    const posts = filterPublicPosts(data.posts || []);
    const usedTagIds = new Set(posts.flatMap((post) => post.tag_ids || []));
    const usedAuthorIds = new Set(posts.flatMap((post) => post.author_ids || []));
    return {
      posts,
      tags: (data.tags || []).filter((tag) => usedTagIds.has(tag.id)),
      authors: (data.authors || []).filter((author) => usedAuthorIds.has(author.id)),
    };
  } catch {
    return null;
  }
}

export function tagsForPost(blog, post) {
  const byId = new Map(blog.tags.map((tag) => [tag.id, tag]));
  return (post.tag_ids || []).map((id) => byId.get(id)).filter(Boolean);
}

export function authorsForPost(blog, post) {
  const byId = new Map(blog.authors.map((author) => [author.id, author]));
  return (post.author_ids || []).map((id) => byId.get(id)).filter(Boolean);
}
