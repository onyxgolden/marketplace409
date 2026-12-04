"use client";

import { useRef, useState } from "react";
import { Check, Share2 } from "lucide-react";

export const SITE_SHARE_URL = "https://409marketplace.online";
export const SITE_SHARE_TITLE = "409 Marketplace";

// How long the plain-words confirmation stays on the button after a
// share/copy before it goes back to "Share".
const CONFIRMATION_MS = 4000;

// Shares the 409 Marketplace site itself (not a listing): opens the device's
// native share sheet where one exists (phones especially), otherwise copies
// the site link to the clipboard. The button label itself becomes the
// confirmation ("Link copied" / "Link shared") so the user sees it exactly
// where they tapped, with no alert() and no layout shift.
//
// Assistive technology gets the same confirmation two ways, without
// double-announcing: the button's accessible name follows the visible label
// (a name change on the focused button is not announced by screen readers),
// and a visually hidden polite status region announces the result while
// focus stays on the button. Cancellation leaves both empty, so nothing
// is announced. Each invocation first clears any prior confirmation, so a
// cancelled retry inside the window never re-presents the previous
// success, and a repeated equal success is a fresh status event.
export default function ShareSiteButton({ fullWidth = false }) {
  const [confirmation, setConfirmation] = useState("");
  const timerRef = useRef(null);

  // Every invocation starts fresh: cancel the prior timer and clear the
  // prior confirmation/status before awaiting the share sheet or the
  // clipboard. Otherwise cancelling a second attempt inside the window
  // would leave the first action's success on the button and in the status
  // region, and two equal successes in a row would not produce a fresh
  // status event for assistive technology.
  function clearConfirmation() {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setConfirmation("");
  }

  function showConfirmation(message) {
    setConfirmation(message);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setConfirmation(""), CONFIRMATION_MS);
  }

  async function copyToClipboard() {
    try {
      await navigator.clipboard.writeText(SITE_SHARE_URL);
      showConfirmation("Link copied");
    } catch {
      // Clipboard access can be denied (permissions, non-secure context);
      // still tell the user the link in plain words instead of failing
      // silently.
      showConfirmation("Copy this link: 409marketplace.online");
    }
  }

  async function handleShare() {
    // Start from the resting state, so a cancelled retry never re-presents
    // the previous action's success and a repeated success is a fresh event.
    clearConfirmation();

    // A cancelled share sheet is not an error -- the user simply closed it,
    // so it shows nothing. Any other share failure falls back to copying.
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({ title: SITE_SHARE_TITLE, url: SITE_SHARE_URL });
        showConfirmation("Link shared");
      } catch (error) {
        if (error?.name !== "AbortError") {
          await copyToClipboard();
        }
      }
      return;
    }
    await copyToClipboard();
  }

  return (
    <>
      <button
        type="button"
        onClick={handleShare}
        aria-label={confirmation || "Share 409 Marketplace"}
        className={`flex min-h-[44px] items-center gap-1.5 rounded-xl bg-slate-800 px-4 py-2 font-bold text-white hover:bg-slate-700 ${
          fullWidth ? "w-full justify-start" : ""
        }`}
      >
        {confirmation ? (
          <Check aria-hidden="true" className="h-4 w-4" />
        ) : (
          <Share2 aria-hidden="true" className="h-4 w-4" />
        )}
        {confirmation || "Share"}
      </button>
      <p role="status" className="sr-only">
        {confirmation}
      </p>
    </>
  );
}
