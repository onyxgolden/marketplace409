import { createClient } from "@supabase/supabase-js";
import {
  filterPublicPosts, isPublicGateEnabled,
} from "@/domains/publishing/publicPublishing";

// Server loader for the public /blog surface (slice 2).
//
// Fail-closed at every step: gate OFF, no pinned owner, missing Supabase
// env, RPC error (incl. migration not applied yet) all return null and
// the routes 404 -- zero behavior change until Jason flips
// FORGE_PUBLISHING_PUBLIC_ENABLED=true AND sets
// FORGE_PUBLISHING_OWNER_ID to the publication workspace AND applies
// migrations 20261226180000 + 20261226190000.
//
// Reads run as anon (publishable key, no session) through the
// publishing_public_bundle RPC -- base tables stay anon-revoked -- and
// the result is re-filtered in JS (filterPublicPosts) so the SQL rule
// and the JS rule must both pass before anything renders.

export function publicBlogConfig(env = process.env) {
  if (!isPublicGateEnabled(env)) return null;
  const ownerId = typeof env.FORGE_PUBLISHING_OWNER_ID === "string"
    ? env.FORGE_PUBLISHING_OWNER_ID.trim() : "";
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
    || env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!ownerId || !url || !key) return null;
  return { ownerId, url, key };
}

export async function loadPublicBlog(env = process.env, clientFactory = null) {
  const config = publicBlogConfig(env);
  if (!config) return null;
  try {
    const supabase = clientFactory
      ? clientFactory(config)
      : createClient(config.url, config.key, {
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
