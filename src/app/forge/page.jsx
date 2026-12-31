import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

// Jason, Dec 31 2026: clicking FORGE opens Financial Position directly.
// The old Forge applications cards page duplicated Choose a workspace, so
// /forge now redirects to the Financial Position screen. Every other Forge
// app stays reachable from the Applications drawer / All apps picker.
// Sign-in gate lives in src/app/forge/financial/layout.js.
export default function ForgePage() {
  redirect("/forge/financial");
}
