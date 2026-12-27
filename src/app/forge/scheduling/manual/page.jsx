import ForgeManualPage from "@/components/forge/manual/ForgeManualPage";

// Hidden owner-only Manual tab inside Scheduling (Jason, Dec 27 2026).
// Static route: wins over the sibling [projectId] dynamic segment.
// The household gate lives in ForgeManualPage; non-owners get a
// non-disclosing "Not found" and never see a Manual link.
export default function SchedulingManualPage() {
  return <ForgeManualPage backHref="/forge/scheduling" backLabel="Back to Scheduling" />;
}
