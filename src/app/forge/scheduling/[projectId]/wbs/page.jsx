import { redirect } from "next/navigation";
import WbsPage from "@/components/forge/scheduling/WbsPage";
import { createClient } from "@/lib/supabase/server";

export default async function SchedulingWbsPage({ params }) {
  // Gate lifted Dec 25, 2026 on Jason's word: WBS (slice 3) is live in production like
  // the Gantt board. Auth still required, same as the board page.
  const { projectId } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <WbsPage projectId={projectId} />;
}
