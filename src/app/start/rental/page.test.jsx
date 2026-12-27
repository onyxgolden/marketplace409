import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

import RentalQuizPage from "./page.jsx";

afterEach(() => {
  delete process.env.FORGE_RENTAL_QUIZ_ENABLED;
  delete process.env.FORGE_RENTAL_QUIZ_OWNER_ID;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("/start/rental gate", () => {
  it("gate OFF (default) 404s", async () => {
    await expect(RentalQuizPage({ searchParams: Promise.resolve({}) }))
      .rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("gate ON but owner unpinned still 404s (fail-closed)", async () => {
    process.env.FORGE_RENTAL_QUIZ_ENABLED = "true";
    await expect(RentalQuizPage({ searchParams: Promise.resolve({}) }))
      .rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("gate ON + pinned renders hook, collage placeholders, step 1 of 6", async () => {
    process.env.FORGE_RENTAL_QUIZ_ENABLED = "true";
    process.env.FORGE_RENTAL_QUIZ_OWNER_ID = "owner-1";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
    const element = await RentalQuizPage({
      searchParams: Promise.resolve({ utm_source: "facebook" }),
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("You&#x27;re not a bad landlord. Your spreadsheet is.");
    expect(html).toContain("Rent roll");
    expect(html).toContain("Step 1 of 6");
    expect(html).toContain("How many doors do you manage?");
    // Honest claims only: no invented rating/press badge.
    expect(html).not.toMatch(/4\.\d-star|Forbes|Wall Street Journal/);
  });
});
