import { redirect } from "next/navigation";
import ActivitiesPage from "@/components/forge/scheduling/ActivitiesPage";
import { createClient } from "@/lib/supabase/server";

export default async function SchedulingActivitiesPage({ params }) {
  // Gate lifted Dec 25, 2026 on Jason's word: Activities (P6 parity, slice 2) is live in
  // production like the Gantt board. Auth still required, same as the board page.
  const { projectId } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <ActivitiesPage projectId={projectId} />;
}
