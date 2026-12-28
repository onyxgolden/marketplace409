// isMissing must recognize BOTH missing-schema families: direct
// Postgres codes (42P01/42703) and the PostgREST schema-cache codes
// (PGRST205 table / PGRST204 column) PostgREST actually returns when
// the notifications migrations have not been applied. Checking only
// the Postgres codes turned the plain-words 503 into a 500 (the
// Dec 25 CRM/Cost lesson, #901; Notifications was left behind).
import { describe, expect, it } from "vitest";
import { isMissing } from "./notificationsRouteShared";

describe("notifications isMissing", () => {
  it("recognizes Postgres missing table/column codes", () => {
    expect(isMissing({
      code: "42P01",
      message: 'relation "public.notifications" does not exist',
    })).toBe(true);
    expect(isMissing({
      code: "42703",
      message: 'column notifications.dedupe_key does not exist',
    })).toBe(true);
  });

  it("recognizes PostgREST schema-cache missing table (PGRST205)", () => {
    expect(isMissing({
      code: "PGRST205",
      message: "Could not find the table 'public.notifications' in the schema cache",
      details: null,
      hint: "Perhaps you meant the table 'public.notification_subscribers'",
    })).toBe(true);
  });

  it("recognizes PostgREST schema-cache missing column (PGRST204)", () => {
    expect(isMissing({
      code: "PGRST204",
      message: "Could not find the 'dedupe_key' column of 'notifications' in the schema cache",
      details: null,
      hint: null,
    })).toBe(true);
  });

  it("does not swallow real failures (negative controls)", () => {
    expect(isMissing({ code: "42501", message: "permission denied for table notifications" })).toBe(false);
    expect(isMissing({ code: "23505", message: "duplicate key value violates unique constraint" })).toBe(false);
    expect(isMissing({ code: "23503", message: "insert or update violates foreign key constraint" })).toBe(false);
    expect(isMissing({ code: "PGRST301", message: "JWT expired" })).toBe(false);
    expect(isMissing(new Error("fetch failed"))).toBe(false);
    expect(isMissing(null)).toBe(false);
    expect(isMissing(undefined)).toBe(false);
  });
});
