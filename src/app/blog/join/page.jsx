import { notFound } from "next/navigation";
import { signupConfig } from "@/app/api/blog/join/route";
import { BlogShell } from "@/components/blog/BlogChrome";
import JoinForm from "@/components/blog/JoinForm";

// Public signup page (slice 3). Signup gate OFF (default), owner
// unpinned, or no service key = 404, same as the API. Note: this
// static route shadows a post slug literally named "join".
export const dynamic = "force-dynamic";

export const metadata = {
  title: "Join — 409 Marketplace Blog",
  robots: { index: false, follow: false },
};

export default function BlogJoinPage() {
  if (!signupConfig()) notFound();
  return (
    <BlogShell>
      <h1 style={{ fontSize: 32, margin: "0 0 8px" }}>Join free</h1>
      <p style={{ color: "#555", marginTop: 0 }}>
        Free members can read members-only posts. Sign up with the email
        you use for your FORGE account, then sign in to read them.
        Joining does not verify your inbox and sends no email — reading
        members-only posts requires a signed-in account whose confirmed
        email matches the address you join with.
      </p>
      <JoinForm />
    </BlogShell>
  );
}
