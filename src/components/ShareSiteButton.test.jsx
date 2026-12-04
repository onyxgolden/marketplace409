/** @vitest-environment jsdom */
// Tests for src/component./ShareSiteButton.jsx — the site-level Share button
// in the main nav and on the workspace landing. navigator.share and
// navigator.clipboard are local mocks; nothing leaves the test process.
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";

import React, { act } from "react";
import { createRoot } from "react-dom/client";

import ShareSiteButton, {
  SITE_SHARE_URL,
  SITE_SHARE_TITLE,
} from "./ShareSiteButton.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const originalShareDescriptor = Object.getOwnPropertyDescriptor(
  window.navigator,
  "share",
);
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  window.navigator,
  "clipboard",
);

beforeEach(() => {
  // Start each test with neither Web Share nor clipboard present, so each
  // test opts into exactly the capability it exercises.
  if ("share" in window.navigator) {
    delete window.navigator.share;
  }
  if ("clipboard" in window.navigator) {
    delete window.navigator.clipboard;
  }
});

afterEach(() => {
  if (originalShareDescriptor) {
    Object.defineProperty(window.navigator, "share", originalShareDescriptor);
  } else if ("share" in window.navigator) {
    delete window.navigator.share;
  }
  if (originalClipboardDescriptor) {
    Object.defineProperty(
      window.navigator,
      "clipboard",
      originalClipboardDescriptor,
    );
  } else if ("clipboard" in window.navigator) {
    delete window.navigator.clipboard;
  }
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderButton(props = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(ShareSiteButton, props));
  });
  const button = container.querySelector("button");
  return { container, root, button };
}

async function clickButton(button) {
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

// The polite status region that announces the result to assistive
// technology while focus stays on the button.
function getStatus(container) {
  return container.querySelector('[role="status"]');
}

function mockClipboard(writeText) {
  Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
}

function mockShare(share) {
  Object.defineProperty(window.navigator, "share", {
    value: share,
    configurable: true,
  });
}

describe("ShareSiteButton", () => {
  it("renders a Share button with a 44px minimum tap target", () => {
    const { button } = renderButton();
    expect(button).not.toBeNull();
    expect(button.textContent).toBe("Share");
    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(button.className).toContain("min-h-[44px]");
  });

  it("copies the site link and confirms when Web Share is unavailable", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { button } = renderButton();
    await clickButton(button);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("https://409marketplace.online");
    expect(button.textContent).toBe("Link copied");
  });

  it("opens the native share sheet with the site title and URL when available", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "share", {
      value: share,
      configurable: true,
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { button } = renderButton();
    await clickButton(button);

    expect(share).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledWith({
      title: "409 Marketplace",
      url: "https://409marketplace.online",
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(button.textContent).toBe("Link shared");
    expect(SITE_SHARE_URL).toBe("https://409marketplace.online");
    expect(SITE_SHARE_TITLE).toBe("409 Marketplace");
  });

  it("shows nothing and copies nothing when the user cancels the share sheet", async () => {
    const abortError = Object.assign(new Error("Share cancelled"), {
      name: "AbortError",
    });
    const share = vi.fn().mockRejectedValue(abortError);
    Object.defineProperty(window.navigator, "share", {
      value: share,
      configurable: true,
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { button } = renderButton();
    await clickButton(button);

    expect(share).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(button.textContent).toBe("Share");
  });

  it("falls back to the native share sheet failure to clipboard copy", async () => {
    const share = vi.fn().mockRejectedValue(new Error("Share failed"));
    Object.defineProperty(window.navigator, "share", {
      value: share,
      configurable: true,
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { button } = renderButton();
    await clickButton(button);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(button.textContent).toBe("Link copied");
  });

  it("tells the user the link in plain words when clipboard access is denied", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Denied"));
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { button } = renderButton();
    await clickButton(button);

    expect(button.textContent).toBe("Copy this link: 409marketplace.online");
  });

  it("returns the button to Share after the confirmation window", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { button } = renderButton();
    await clickButton(button);
    expect(button.textContent).toBe("Link copied");

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(button.textContent).toBe("Share");
  });

  it("announces native-share success through the accessible name and status region", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    mockShare(share);
    mockClipboard(vi.fn().mockResolvedValue(undefined));

    const { container, button } = renderButton();
    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(getStatus(container).textContent).toBe("");

    await clickButton(button);

    expect(button.getAttribute("aria-label")).toBe("Link shared");
    expect(getStatus(container).textContent).toBe("Link shared");
  });

  it("announces clipboard success through the accessible name and status region", async () => {
    mockClipboard(vi.fn().mockResolvedValue(undefined));

    const { container, button } = renderButton();
    await clickButton(button);

    expect(button.getAttribute("aria-label")).toBe("Link copied");
    expect(getStatus(container).textContent).toBe("Link copied");
  });

  it("announces the manual-copy fallback through the accessible name and status region", async () => {
    mockClipboard(vi.fn().mockRejectedValue(new Error("Denied")));

    const { container, button } = renderButton();
    await clickButton(button);

    expect(button.getAttribute("aria-label")).toBe(
      "Copy this link: 409marketplace.online",
    );
    expect(getStatus(container).textContent).toBe(
      "Copy this link: 409marketplace.online",
    );
  });

  it("announces nothing and keeps the Share name when the user cancels the share sheet", async () => {
    const abortError = Object.assign(new Error("Share cancelled"), {
      name: "AbortError",
    });
    mockShare(vi.fn().mockRejectedValue(abortError));
    mockClipboard(vi.fn().mockResolvedValue(undefined));

    const { container, button } = renderButton();
    await clickButton(button);

    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(getStatus(container).textContent).toBe("");
  });

  it("returns the accessible name and status to Share after the confirmation window", async () => {
    vi.useFakeTimers();
    mockClipboard(vi.fn().mockResolvedValue(undefined));

    const { container, button } = renderButton();
    await clickButton(button);
    expect(button.getAttribute("aria-label")).toBe("Link copied");
    expect(getStatus(container).textContent).toBe("Link copied");

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(getStatus(container).textContent).toBe("");
  });

  it("clears the prior success when a second share is cancelled inside the window", async () => {
    vi.useFakeTimers();
    const abortError = Object.assign(new Error("Share cancelled"), {
      name: "AbortError",
    });
    const share = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(abortError);
    mockShare(share);
    mockClipboard(vi.fn().mockResolvedValue(undefined));

    const { container, button } = renderButton();
    await clickButton(button);
    expect(button.getAttribute("aria-label")).toBe("Link shared");
    expect(getStatus(container).textContent).toBe("Link shared");

    // Second attempt inside the 4s window, cancelled: the first action's
    // success must not survive on the button or in the status region.
    await clickButton(button);

    expect(share).toHaveBeenCalledTimes(2);
    expect(button.textContent).toBe("Share");
    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(getStatus(container).textContent).toBe("");

    // The first confirmation's timer was cancelled with it, so nothing
    // re-appears when the window expires.
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(button.textContent).toBe("Share");
    expect(getStatus(container).textContent).toBe("");
  });

  it("announces a fresh status event for two consecutive equal successes inside the window", async () => {
    vi.useFakeTimers();
    let resolveSecond;
    const secondShare = new Promise((resolve) => {
      resolveSecond = resolve;
    });
    const share = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(secondShare);
    mockShare(share);
    mockClipboard(vi.fn().mockResolvedValue(undefined));

    const { container, button } = renderButton();
    await clickButton(button);
    expect(button.getAttribute("aria-label")).toBe("Link shared");
    expect(getStatus(container).textContent).toBe("Link shared");

    // Second attempt inside the 4s window: dispatch the click and let the
    // handler run up to the pending share promise, so the intermediate
    // cleared state is observable before the second success lands.
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(button.textContent).toBe("Share");
    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(getStatus(container).textContent).toBe("");

    await act(async () => {
      resolveSecond(undefined);
    });
    expect(share).toHaveBeenCalledTimes(2);
    expect(button.getAttribute("aria-label")).toBe("Link shared");
    expect(getStatus(container).textContent).toBe("Link shared");

    // The second confirmation starts its own fresh 4s window.
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(button.getAttribute("aria-label")).toBe("Link shared");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.getAttribute("aria-label")).toBe("Share 409 Marketplace");
    expect(getStatus(container).textContent).toBe("");
  });
});
