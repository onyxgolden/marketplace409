// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PublishingScreen from "./PublishingScreen";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;

async function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<PublishingScreen />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  clearSWRCache();
  vi.stubGlobal("fetch", vi.fn(async (path) => {
    const payloads = {
      "/api/forge/publishing/posts": {
        success: true,
        posts: [{
          id: "p1", title: "Hello FORGE", slug: "hello-forge", kind: "post",
          status: "draft", visibility: "public", reading_time_minutes: 1,
          body_markdown: "# Hi", tag_ids: [], author_ids: [],
        }],
      },
      "/api/forge/publishing/tags": { success: true, tags: [] },
      "/api/forge/publishing/authors": { success: true, authors: [] },
      "/api/forge/publishing/newsletter": {
        success: true,
        emailGateEnabled: false,
        recipientCounts: { eligible: 1, excluded: 0 },
        templates: [],
        builtInTemplate: { name: "Built-in default", subject: "{{post_title}}" },
        placeholders: ["{{post_title}}", "{{unsubscribe_url}}", "{{physical_address}}"],
        sends: [{
          id: "s1", post_title: "Hello FORGE", status: "queued",
          detail: "Email sending is not turned on yet",
          counts: { total: 1, queued: 1, delivered: 0, failed: 0, suppressed: 0 },
        }],
        deliveries: [{
          id: "d1", email: "member@example.com", status: "queued",
          attempts: 0, detail: null,
        }],
      },
      "/api/forge/publishing/tiers": {
        success: true,
        paidGateEnabled: false,
        counts: { tiers: 1, paying: 1, pastDue: 0 },
        tiers: [{
          id: "tier-1", name: "Supporter", price_label: "$10/month",
          monthly_cents: 1000, yearly_cents: null, active: true,
          sort_order: 0, subscriber_count: 1, live_subscriber_count: 1,
          stripe_monthly_price_id: "price_test_monthly",
        }],
        subscriptions: [{
          id: "s1", member_id: "m1", tier_id: "tier-1", status: "active",
          status_label: "Paying", member_email: "member@example.com",
          member_name: "Member Person", tier_name: "Supporter",
          current_period_end: "2027-01-26T12:00:00Z",
          cancel_at_period_end: false,
        }],
      },
      "/api/forge/publishing/members": {
        success: true,
        counts: { total: 1, free: 1, comped: 0, unsubscribed: 0, suppressed: 0, crmLinked: 0 },
        crmContacts: [],
        members: [{
          id: "m1", email: "member@example.com", name: "Member Person",
          status: "free", source: "signup", state_label: "Free member",
          crm_contact_id: null, crm_contact_name: null,
        }],
      },
    };
    return {
      ok: true, status: 200,
      json: async () => payloads[path] || { success: true },
    };
  }));
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

describe("PublishingScreen", () => {
  it("shows editor, preview, tabs, and existing posts", async () => {
    await render();
    expect(container.textContent).toContain("Publishing");
    expect(container.textContent).toContain("paid checkout");
    expect(container.textContent).toContain("stay off until you turn them on");
    expect(container.textContent).toContain("Hello FORGE");
    expect(container.textContent).toContain("Preview");
    const tabs = [...container.querySelectorAll('[role="tab"]')]
      .map((tab) => tab.textContent);
    expect(tabs).toEqual(["Posts", "Tags", "Authors", "Members", "Newsletter", "Tiers"]);
    const buttons = [...container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Save post");
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
  });

  it("members tab lists members with counts and import controls", async () => {
    await render();
    const membersTab = [...container.querySelectorAll('[role="tab"]')]
      .find((tab) => tab.textContent === "Members");
    await act(async () => { membersTab.click(); });
    expect(container.textContent).toContain("Members");
    expect(container.textContent).toContain("Member Person");
    expect(container.textContent).toContain("member@example.com");
    expect(container.textContent).toContain("1 members");
    expect(container.textContent).toContain("Import members from CSV");
    const buttons = [...container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Save member");
    expect(buttons).toContain("Inspect file");
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
  });

  it("newsletter tab shows gate-off banner, send panel, log, and templates", async () => {
    await render();
    const newsletterTab = [...container.querySelectorAll('[role="tab"]')]
      .find((tab) => tab.textContent === "Newsletter");
    await act(async () => { newsletterTab.click(); });
    expect(container.textContent).toContain("Email sending is not turned on yet");
    expect(container.textContent).toContain("would receive a send now");
    expect(container.textContent).toContain("Send a post");
    expect(container.textContent).toContain("Email log");
    expect(container.textContent).toContain("member@example.com");
    expect(container.textContent).toContain("Physical mailing address");
    expect(container.textContent).toContain("built-in default");
    const buttons = [...container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Queue send");
    expect(buttons).toContain("Try dispatch");
    expect(buttons).toContain("Retry");
    expect(buttons).toContain("Add template");
    expect(buttons).toContain("Delete");
  });

  it("tiers tab shows gate-off banner, tier, checkout, subscriptions", async () => {
    await render();
    const tiersTab = [...container.querySelectorAll('[role="tab"]')]
      .find((tab) => tab.textContent === "Tiers");
    await act(async () => { tiersTab.click(); });
    expect(container.textContent).toContain("Paid tiers");
    expect(container.textContent)
      .toContain("Paid memberships are not turned on yet");
    expect(container.textContent).toContain("Supporter");
    expect(container.textContent).toContain("$10/month");
    expect(container.textContent).toContain("1 live subscriber");
    expect(container.textContent).toContain("Checkout link for a member");
    expect(container.textContent).toContain("Paying");
    const buttons = [...container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Save new tier");
    expect(buttons).toContain("Create checkout link");
  });

  it("shows plain-words not-applied state pre-migration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false, status: 503,
      json: async () => ({
        error: "Publishing is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    await render();
    expect(container.textContent).toContain("has not been applied");
    expect(container.textContent).not.toContain("Save post");
  });
});
