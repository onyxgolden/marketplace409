import { createClient } from "@supabase/supabase-js";
import { hashUnsubscribeToken } from "@/application/publishing/newsletterSend";

// FORGE Publishing slice 4 -- public unsubscribe link target.
// GET only shows a confirm button (mail scanners prefetch links, so a
// GET must never unsubscribe anyone). POST performs it through the
// service-role-only publishing_newsletter_unsubscribe RPC, which
// stamps unsubscribed_at once and answers identically for matched,
// already-unsubscribed, and unknown tokens -- no oracle, idempotent.
// Independent of the email gate: unsubscribing must keep working even
// if sending is later turned off.

const THANKS = "You have been unsubscribed. You will not receive these emails again.";

function page(bodyHtml) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>Unsubscribe</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:480px;margin:40px auto;padding:16px">`
    + `${bodyHtml}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

function thanksPage() {
  return page(`<h1>Unsubscribed</h1><p>${THANKS}</p>`);
}

export async function GET(request) {
  const token = new URL(request.url).searchParams.get("token") || "";
  const safeToken = token.replace(/[^A-Za-z0-9_-]/g, "");
  return page(
    `<h1>Unsubscribe</h1>`
    + `<p>Stop receiving these newsletter emails?</p>`
    + `<form method="post" action="/api/blog/unsubscribe?token=${safeToken}">`
    + `<button type="submit" style="min-height:44px;padding:10px 18px;font-size:16px">`
    + `Yes, unsubscribe me</button></form>`,
  );
}

export async function POST(request) {
  const url = new URL(request.url);
  let token = url.searchParams.get("token") || "";
  if (!token) {
    const form = await request.formData().catch(() => null);
    token = form?.get("token")?.toString() || "";
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return page(
      `<h1>Unsubscribe</h1><p>Unsubscribing is not available right now — `
      + `please try again later.</p>`,
    );
  }
  try {
    const supabase = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await supabase.rpc("publishing_newsletter_unsubscribe", {
      p_token_hash: hashUnsubscribeToken(token),
    });
    if (error) throw error;
  } catch (error) {
    console.error("Publishing unsubscribe error", error);
    return page(
      `<h1>Unsubscribe</h1><p>Something went wrong — please try again later.</p>`,
    );
  }
  return thanksPage();
}
