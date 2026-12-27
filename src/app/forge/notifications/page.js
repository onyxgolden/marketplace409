import { redirect } from "next/navigation";
import NotificationsScreen from "@/components/forge/notifications/NotificationsScreen";
import { createClient } from "@/lib/supabase/server";

export default async function NotificationsPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth");
  return <NotificationsScreen />;
}
