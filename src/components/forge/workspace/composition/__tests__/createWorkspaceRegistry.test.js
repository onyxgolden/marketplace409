import {
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock(
  "@/components/forge/ForgeExecutiveBriefing",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/financial/FinancialKpiSurface",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/financial/FinancialExecutiveIntelligence",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/financial/FinancialExecutiveIntelligence",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/ForgePortfolioSummary",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/ForgeSystemHealth",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/ForgeSystemStatus",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/TransactionReviewContainer",
  () => ({
    default: () => null,
  }),
);

vi.mock(
  "@/components/forge/workspace/ForgeWorkspaceTile",
  () => ({
    default: () => null,
  }),
);

import {
  createWorkspaceRegistry,
} from "../createWorkspaceRegistry.js";

describe("createWorkspaceRegistry", () => {
  it("registers the production workspace modules", () => {
    const registry =
      createWorkspaceRegistry();

    expect(
      registry.list().map(
        ({ moduleIdentity }) =>
          moduleIdentity,
      ),
    ).toEqual([
      "financial-position",
      "health",
      "transaction-review",
      "property-portfolio",
    ]);
  });

  it("creates an isolated registry instance", () => {
    const firstRegistry =
      createWorkspaceRegistry();

    const secondRegistry =
      createWorkspaceRegistry();

    expect(
      firstRegistry,
    ).not.toBe(
      secondRegistry,
    );

    expect(
      firstRegistry.list(),
    ).toEqual(
      secondRegistry.list(),
    );
  });

  it("supports production module lookup", () => {
    const registry =
      createWorkspaceRegistry();

    expect(
      registry.get(
        "transaction-review",
      )?.displayName,
    ).toBe(
      "Transaction Review",
    );

    expect(
      registry.has(
        "property-portfolio",
      ),
    ).toBe(true);

    expect(
      registry.get(
        "missing-module",
      ),
    ).toBeNull();
  });

  it("lists the Health module on the application chooser, gated by membership at render time", () => {
    const registry = createWorkspaceRegistry();

    expect(registry.has("health")).toBe(true);
    expect(registry.get("health")?.displayName).toBe("Health");
    expect(
      registry.get("health")?.isVisible({ isHealthWorkspaceMember: true }),
    ).toBe(true);
    expect(
      registry.get("health")?.isVisible({ isHealthWorkspaceMember: false }),
    ).toBe(false);
    expect(registry.get("health")?.isVisible({})).toBe(false);
  });
});

describe("chooser dead-end guard", () => {
  it("does not register the href-less FORGE OS card (Jason Dec 27: blank, no arrow)", () => {
    const registry = createWorkspaceRegistry();
    expect(registry.has("forge-operating-system")).toBe(false);
  });
});
