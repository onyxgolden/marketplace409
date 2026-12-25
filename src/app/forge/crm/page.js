import { redirect } from "next/navigation";
import CrmScreen from "@/components/forge/crm/CrmScreen";
import { createClient } from "@/lib/supabase/server";

export default async function CrmPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <CrmScreen />;
}
