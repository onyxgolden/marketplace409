"use client";

// FORGE Publishing slice 3 -- public signup form. Plain words, 360px,
// 44px targets. The "website" field is a honeypot: hidden from people,
// filled by bots; the route pretends success and writes nothing.
// Consent is an explicit required checkbox (#914), and the copy says
// plainly that joining does not verify the inbox and sends no email:
// members-only reading needs a signed-in account whose confirmed
// email matches.

import { useState } from "react";

const input = {
  minHeight: 44, padding: "8px 10px", borderRadius: 8,
  border: "1px solid #cbd5e1", fontSize: 16, boxSizing: "border-box",
  width: "100%",
};
const label = { display: "block", fontSize: 14, fontWeight: 600, margin: "12px 0 4px" };

export default function JoinForm() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [website, setWebsite] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/blog/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, website, consent }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
      setNotice({ ok: true, text: body.message || "Thanks — you're on the list." });
      setName("");
      setEmail("");
      setConsent(false);
    } catch (error) {
      setNotice({ ok: false, text: error.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <label style={label} htmlFor="join-name">Name (optional)</label>
      <input
        id="join-name" style={input} value={name} autoComplete="name"
        onChange={(event) => setName(event.target.value)}
      />
      <label style={label} htmlFor="join-email">Email</label>
      <input
        id="join-email" style={input} value={email} type="email"
        autoComplete="email" required
        onChange={(event) => setEmail(event.target.value)}
      />
      {/* Honeypot: leave blank. Hidden from people and screen readers. */}
      <div aria-hidden="true" style={{ position: "absolute", left: -9999, top: -9999 }}>
        <label htmlFor="join-website">Website</label>
        <input
          id="join-website" value={website} tabIndex={-1} autoComplete="off"
          onChange={(event) => setWebsite(event.target.value)}
        />
      </div>
      <label
        style={{
          display: "flex", gap: 10, alignItems: "flex-start",
          fontSize: 14, marginTop: 16, minHeight: 44,
        }}
        htmlFor="join-consent"
      >
        <input
          id="join-consent" type="checkbox" checked={consent} required
          style={{ width: 20, height: 20, marginTop: 2, flexShrink: 0 }}
          onChange={(event) => setConsent(event.target.checked)}
        />
        <span>
          Email me new posts and member updates. I understand joining
          does not verify my inbox and no email is sent when I join —
          to read members-only posts I sign in with a FORGE account
          whose confirmed email matches this address.
        </span>
      </label>
      <button
        type="submit" disabled={busy || !consent}
        style={{
          minHeight: 44, padding: "8px 16px", borderRadius: 8, border: "none",
          background: "#1d4ed8", color: "#fff", cursor: "pointer",
          fontSize: 15, marginTop: 16,
        }}
      >
        Join free
      </button>
      {notice && (
        <p role="status" style={{
          padding: 10, borderRadius: 8,
          background: notice.ok ? "#dcfce7" : "#fee2e2",
        }}
        >
          {notice.text}
        </p>
      )}
    </form>
  );
}
