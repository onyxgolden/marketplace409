import ForgeManualPage from "@/components/forge/manual/ForgeManualPage";

// Hidden owner-only Manual tab inside the Work Package Planner
// (Jason, Dec 27 2026). Static route: wins over the sibling
// [packageId] dynamic segment. The household gate lives in
// ForgeManualPage; non-owners get a non-disclosing "Not found" and
// never see a Manual link in PlannerNavBar.
export default function PlannerManualPage() {
  return <ForgeManualPage backHref="/forge/work" backLabel="Back to Work Packages" />;
}
