import { redirect } from "next/navigation";
import TimekeeperScreen from "@/components/forge/timekeeper/TimekeeperScreen";
import { createClient } from "@/lib/supabase/server";

export default async function TimekeeperPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <TimekeeperScreen />;
}
