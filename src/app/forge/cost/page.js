import { redirect } from "next/navigation";
import CostCodesScreen from "@/components/forge/cost/CostCodesScreen";
import { createClient } from "@/lib/supabase/server";

export default async function CostTrackingPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <CostCodesScreen />;
}
