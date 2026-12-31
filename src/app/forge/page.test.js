import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((href) => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

import ForgePage from "./page.jsx";

// Jason, Dec 31 2026: clicking FORGE opens Financial Position directly --
// the Forge applications cards page duplicated Choose a workspace.
describe("/forge", () => {
  it("redirects straight to Financial Position", () => {
    expect(() => ForgePage()).toThrow("NEXT_REDIRECT:/forge/financial");
    expect(mocks.redirect).toHaveBeenCalledWith("/forge/financial");
  });
});
