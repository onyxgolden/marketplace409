import { redirect } from "next/navigation";
import CostReadThroughPanel from "@/components/forge/scheduling/CostReadThroughPanel";
import { createClient } from "@/lib/supabase/server";

export default async function SchedulingCostPage({ params }) {
  const { projectId } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <CostReadThroughPanel projectId={projectId} />;
}
