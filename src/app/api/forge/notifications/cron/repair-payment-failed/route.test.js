// Repair-sweep cron route: cron-secret auth, gate-off no-op (no
// activation from scheduling alone), dry-run scan. The sweep logic
// itself is proven in queuePaymentFailedNotification.test.js; the
// SQL in notifications.migration.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/createRentalWebhookClient", () => ({
  createRentalWebhookClient: vi.fn(),
}));

import { createRentalWebhookClient } from "@/lib/supabase/createRentalWebhookClient";
import { GET } from "./route";

const OLD_ENV = { ...process.env };

function request(path = "/api/forge/notifications/cron/repair-payment-failed", secret = "cron-secret") {
  return new Request(`https://example.test${path}`, {
    method: "GET",
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
}

describe("repair-payment-failed cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = "cron-secret";
    delete process.env.FORGE_NOTIFICATIONS_EMAIL_ENABLED;
  });
  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("refuses without the cron secret and never touches the database", async () => {
    const rpc = vi.fn();
    createRentalWebhookClient.mockReturnValue({ rpc });
    const result = await GET(request(undefined, null));
    expect(result.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses a wrong cron secret", async () => {
    createRentalWebhookClient.mockReturnValue({ rpc: vi.fn() });
    const result = await GET(request(undefined, "wrong"));
    expect(result.status).toBe(401);
  });

  it("gate off is a no-op: no scan, no writes, no send", async () => {
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    createRentalWebhookClient.mockReturnValue({ rpc });
    const result = await GET(request());
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      success: true, scanned: 0, repaired: 0, dispatched: 0,
      skipped: "email_sending_disabled",
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("dryRun scans and reports without repairing", async () => {
    process.env.FORGE_NOTIFICATIONS_EMAIL_ENABLED = "true";
    const rpc = vi.fn(async () => ({
      data: [{ owner_id: "user_1", notification_id: "n_1" }],
      error: null,
    }));
    createRentalWebhookClient.mockReturnValue({ rpc });
    const result = await GET(request("/api/forge/notifications/cron/repair-payment-failed?dryRun=true"));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      success: true, dryRun: true, scanned: 1, repaired: 0, dispatched: 0,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][0]).toBe("list_incomplete_payment_failed_notifications");
  });
});
