import { redirect } from "next/navigation";
import PublishingScreen from "@/components/forge/publishing/PublishingScreen";
import { createClient } from "@/lib/supabase/server";

export default async function PublishingPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <PublishingScreen />;
}
