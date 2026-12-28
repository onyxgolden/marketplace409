import ForgeExecutiveBriefing from "@/components/forge/ForgeExecutiveBriefing";
import FinancialKpiSurface from "@/components/forge/financial/FinancialKpiSurface";
import NetWorthMissingBalancesWarning from "@/components/forge/financial/NetWorthMissingBalancesWarning";
import { buildFinancialTilePresentation } from "@/components/forge/financial/buildFinancialTilePresentation";
import ForgeWorkspaceTile from "@/components/forge/workspace/ForgeWorkspaceTile";
import { WorkspaceModule } from "@/components/forge/workspace/composition/WorkspaceModule";

function renderFinancialWorkspaceTile({
  financialKpiModel,
  financialExecutiveSummary,
  riskSummary = {
    status: "Loading",
    score: 0,
    summary: "Dashboard intelligence is loading.",
  },
  riskAssessment = {
    primaryDrivers: [],
    trendIndicators: [],
    recommendations: [],
  },
  executiveBriefing = {
    headline: "Loading executive briefing",
    overview: "Dashboard intelligence is loading.",
    outlook: "Preparing financial outlook.",
  },
  insightItems = [],
}) {
  const presentation =
    buildFinancialTilePresentation({
      kpiModel: financialKpiModel,
      executiveSummary:
        financialExecutiveSummary,
    });

  return (
    <ForgeWorkspaceTile
      eyebrow="Financial Application"
      title="Financial Position"
      detail="Money position: accounts, net worth, cash flow, and risk. Property values count here; the holdings themselves live in Property Portfolio."
      href="/forge/financial"
      actionLabel="Open financial workspace"
      status={presentation.health.label}
      span="wide"
    >
      <FinancialKpiSurface
        kpis={presentation.kpis}
        variant="embedded"
      />

      <NetWorthMissingBalancesWarning
        missingBalances={
          presentation.missingBalances
        }
      />

      <div className="mt-5">
        <ForgeExecutiveBriefing
          executiveBriefing={executiveBriefing}
          riskAssessment={riskAssessment}
          variant="embedded"
        />
      </div>
    </ForgeWorkspaceTile>
  );
}

export const FinancialWorkspaceModule =
  new WorkspaceModule({
    moduleIdentity: "financial-position",
    displayName: "Financial Position",
    category: "financial",
    priority: 10,
    renderTile: renderFinancialWorkspaceTile,
  });
