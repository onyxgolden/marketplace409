import { WorkspaceRegistry } from "./WorkspaceRegistry.js";

import {
  FinancialWorkspaceModule,
  HealthWorkspaceModule,
  PropertyPortfolioWorkspaceModule,
  TransactionReviewWorkspaceModule,
} from "../modules/index.js";

export function createWorkspaceRegistry() {
  const registry = new WorkspaceRegistry();

  registry.register(
    FinancialWorkspaceModule,
  );

  registry.register(
    HealthWorkspaceModule,
  );

  registry.register(
    TransactionReviewWorkspaceModule,
  );

  registry.register(
    PropertyPortfolioWorkspaceModule,
  );

  // FORGE OS intentionally not registered: its tile had no href, so the
  // chooser showed a blank dead-end card (Jason, Dec 27 2026). Runtime
  // diagnostics live in the Read Model Diagnostic Layer below the chooser
  // and in Dev (/forge/developer, programmer-gated).

  return registry;
}
