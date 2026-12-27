import Link from "next/link";

import ForgeManual from "@/components/forge/manual/ForgeManual";
import { isManualHouseholdActor } from "@/domains/manual/manualAccess";

// Shared server page behind both hidden Manual routes
// (/forge/scheduling/manual and /forge/work/manual). The household
// gate is checked server-side on every load; a non-owner gets the
// same non-disclosing "Not found" the External Accounts Register
// uses, with no manual content and no hint the tab exists.
export default async function ForgeManualPage({ backHref, backLabel }) {
  const allowed = await isManualHouseholdActor();
  if (!allowed) {
    return (
      <main className="mx-auto w-full max-w-3xl px-4 py-4">
        <h1 className="text-xl font-bold">Not found</h1>
        <p className="mt-1 text-sm">The page you are looking for doesn&apos;t exist.</p>
        <p className="mt-1 text-sm">
          <Link href="/forge" className="font-bold underline">
            ← Back to FORGE
          </Link>
        </p>
      </main>
    );
  }
  return (
    <main>
      <div className="mx-auto w-full max-w-3xl px-4 pt-4">
        <p className="text-sm">
          <Link href={backHref} className="font-bold underline">
            ← {backLabel}
          </Link>
        </p>
        <h1 className="mt-2 text-2xl font-bold">Manual</h1>
        <p className="mt-1 text-sm text-slate-600">
          Scheduling and work-packaging reference. Only you and your co-owner can see this tab.
        </p>
      </div>
      <ForgeManual />
    </main>
  );
}
