import { redirect } from "next/navigation";

import { createClient } from "@/lib/supabase/server";

// Sign-in gate for Financial Position. Jason, Dec 31 2026: every FORGE
// entry point (Launch FORGE, Forge workspace tile, /forge redirect) now
// lands here directly instead of the applications cards page -- and that
// cards page was the surface carrying the redirect-to-/auth gate. The
// financial page itself is a client component whose data routes 401
// JSON, which rendered as a generic load error for signed-out visitors.
// Same server pattern as /forge/health: no user, bounce to /auth.
export default async function FinancialLayout({ children }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return children;
}
