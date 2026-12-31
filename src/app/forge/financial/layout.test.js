import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((href) => { throw new Error(`NEXT_REDIRECT:${href}`); }),
  getUser: vi.fn(),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: mocks.getUser } }),
}));

import FinancialLayout from "./layout.js";

// Jason, Dec 31 2026: FORGE lands on Financial Position directly, so this
// layout carries the sign-in gate the retired cards page used to provide.
describe("/forge/financial layout sign-in gate", () => {
  it("redirects a signed-out visitor to /auth", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } });
    await expect(FinancialLayout({ children: "x" })).rejects.toThrow("NEXT_REDIRECT:/auth");
  });
  it("renders children for a signed-in user", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    await expect(FinancialLayout({ children: "x" })).resolves.toBe("x");
  });
});
