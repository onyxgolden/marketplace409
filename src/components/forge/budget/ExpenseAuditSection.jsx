"use client";
import { useEffect, useMemo, useState } from "react";
import auditExpenses, {
  CADENCE_OPTIONS,
  chargesFromRecurringPatterns,
} from "@/domains/retirement/auditExpenses";

import { useIdentityBoundPersistedState } from "@/hooks/useIdentityBoundPersistedState";
import { RETIREMENT_EXPENSE_AUDIT_KEY } from "@/lib/retirement/retirementStorage.js";

const wholeDollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

const inputClassName =
  "w-full min-h-11 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-900 shadow-sm transition focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-500/40 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-sky-500";

const DEFAULTS = { charges: [], policies: [], renegotiations: [] };
const NO_LEDGER_CHARGES = [];

function sanitizePersisted(parsed) {
  if (!parsed || typeof parsed !== "object") return { ...DEFAULTS };
  return {
    charges: Array.isArray(parsed.charges) ? parsed.charges : [],
    policies: Array.isArray(parsed.policies) ? parsed.policies : [],
    renegotiations: Array.isArray(parsed.renegotiations) ? parsed.renegotiations : [],
  };
}

function parseNumber(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function Field({ label, hint, children }) {
  return (
    <label className="block min-w-0">
      <span className="text-xs font-bold text-slate-600 dark:text-slate-300">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">{hint}</span> : null}
    </label>
  );
}

function CadenceSelect({ value, onChange }) {
  return (
    <select className={`mt-1 ${inputClassName}`} value={value} onChange={(e) => onChange(e.target.value)}>
      {CADENCE_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

function newId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const RENEWAL_STATUS_TEXT = {
  overdue: "renewal date has passed",
  "due-soon": "renews within 60 days",
  upcoming: "upcoming",
  unknown: "no renewal date entered",
};

export default function ExpenseAuditSection() {
  // Identity-bound persistence: manual charges/policies/log are stored only
  // under the signed-in user's key, never loaded before auth, and dropped
  // on account switch (same isolation as the IRMAA/Roth sections).
  const [persisted, updatePersisted, boundary] = useIdentityBoundPersistedState(
    RETIREMENT_EXPENSE_AUDIT_KEY,
    sanitizePersisted,
  );
  // Every piece of mounted per-identity state below is keyed to the
  // identity/session boundary token (#943 fix-forward): when the token
  // moves (switch, sign-out, expiry, cross-tab purge), the previous
  // identity's ledger rows, error note, and save announcement stop
  // rendering in the same commit -- they are never carried across.
  const [saved, setSaved] = useState({ token: boundary.token, message: "" });
  const savedMessage = saved.token === boundary.token ? saved.message : "";
  // Ledger charges: read-only patterns from the existing recurring detector.
  // null = not loaded yet for THIS identity; [] with an error note = load
  // failed, manual list below still works. Nothing is ever written back
  // to the ledger.
  const [ledger, setLedger] = useState({ token: boundary.token, charges: null, error: false });
  const ledgerCharges =
    ledger.token === boundary.token ? ledger.charges : boundary.identity == null ? NO_LEDGER_CHARGES : null;
  const ledgerError = ledger.token === boundary.token ? ledger.error : false;

  const update = (patch) => {
    // Announce only the actual write result (#943): updatePersisted
    // writes synchronously and returns whether storage accepted it.
    const wasSaved = updatePersisted(patch);
    setSaved({
      token: boundary.token,
      message: wasSaved
        ? "Saved — kept on this device only, nothing sent anywhere."
        : boundary.identity == null
          ? "Kept on screen only — sign in to save it on this device."
          : "Not saved — this browser refused storage, so this stays on screen only and will be lost when you leave.",
    });
  };

  useEffect(() => {
    // No identity, no ledger fetch: there is no one's ledger to read, and
    // a pre-auth response could only belong to a session that has ended.
    if (boundary.identity == null) return undefined;
    const token = boundary.token;
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/financial/recurring", { signal: controller.signal });
        const payload = await response.json().then((body) => body).catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || "Unable to detect recurring payments.");
        // A response that arrives after an identity switch is dropped:
        // the cleanup below cancels this effect when the token moves.
        if (!cancelled) {
          setLedger({ token, charges: chargesFromRecurringPatterns(payload.patterns ?? []), error: false });
        }
      } catch {
        if (!cancelled) {
          setLedger({ token, charges: [], error: true });
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [boundary.identity, boundary.token]);

  const result = useMemo(
    () =>
      auditExpenses({
        charges: [
          ...(ledgerCharges ?? []),
          ...persisted.charges.map((charge) => ({
            ...charge,
            amount: parseNumber(charge.amountText),
            previousAmount: parseNumber(charge.previousAmountText),
            source: "manual",
          })),
        ],
        policies: persisted.policies.map((policy) => ({
          ...policy,
          premium: parseNumber(policy.premiumText),
        })),
        renegotiations: persisted.renegotiations.map((entry) => ({
          ...entry,
          oldAmount: parseNumber(entry.oldAmountText),
          newAmount: parseNumber(entry.newAmountText),
        })),
      }),
    [ledgerCharges, persisted],
  );
  const renegotiationById = new Map(result.renegotiations.map((entry) => [entry.id, entry]));

  const addRow = (key, row) => update({ [key]: [...persisted[key], row] });
  const patchRow = (key, id, patch) =>
    update({ [key]: persisted[key].map((row) => (row.id === id ? { ...row, ...patch } : row)) });
  const removeRow = (key, id) => update({ [key]: persisted[key].filter((row) => row.id !== id) });

  const textField = (label, value, onChange, props = {}) => (
    <Field label={label} hint={props.hint}>
      <input
        type={props.type ?? "text"}
        inputMode={props.inputMode}
        min={props.min}
        step={props.step}
        className={`mt-1 ${inputClassName}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={props.placeholder}
      />
    </Field>
  );

  const deleteButton = (key, id, label) => (
    <button
      type="button"
      onClick={() => removeRow(key, id)}
      className="mt-2 min-h-11 rounded-xl px-3 text-sm font-bold text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
    >
      {label}
    </button>
  );

  const addButton = (label, onClick) => (
    <button
      type="button"
      onClick={onClick}
      className="mt-3 min-h-11 rounded-xl bg-sky-600 px-4 text-sm font-black text-white hover:bg-sky-500"
    >
      {label}
    </button>
  );

  return (
    <div className="mt-5 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
      <p className="text-sm font-bold text-slate-800 dark:text-slate-200">Expense renegotiation audit</p>
      <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
        Recurring charges sorted by what they cost per year — biggest first, because that is where renegotiating
        pays. Ledger rows come from the recurring-payment detector already in your books (read-only; it groups by
        account and category, so it cannot name the vendor or the last price increase). Add charges it misses by
        hand, keep insurance renewals in one calendar, and log what renegotiating actually saved.
      </p>

      <p className="mt-3 text-sm font-semibold text-slate-700 dark:text-slate-200">
        Recurring charges {wholeDollars.format(result.totalAnnualCharges)}/yr · insurance premiums{" "}
        {wholeDollars.format(result.totalAnnualPremiums)}/yr · renegotiated savings{" "}
        {wholeDollars.format(result.totalAnnualSavings)}/yr
      </p>
      {savedMessage ? (
        <p role="status" aria-live="polite" className="mt-1 text-xs font-bold text-emerald-700 dark:text-emerald-400">
          {savedMessage}
        </p>
      ) : null}

      {/* Sorted charge list */}
      <p className="mt-4 text-xs font-bold text-slate-600 dark:text-slate-300">
        Recurring charges, biggest annual cost first
      </p>
      {ledgerCharges === null ? (
        <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
          Looking for recurring charges in your ledger…
        </p>
      ) : ledgerError ? (
        <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
          Couldn&apos;t load ledger charges right now — your manual list below still works.
        </p>
      ) : ledgerCharges.length === 0 ? (
        <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
          No recurring charges detected in your ledger yet — add them by hand below.
        </p>
      ) : null}
      {result.charges.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {result.charges.map((charge) => (
            <li
              key={charge.id}
              className="rounded-xl bg-white px-3 py-2.5 text-sm font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"
            >
              <span className="break-words">{charge.vendor}</span>: {wholeDollars.format(charge.amount)}{" "}
              {charge.cadence} · {wholeDollars.format(charge.annualCost)}/yr
              <span className="mt-0.5 block text-xs font-medium text-slate-500 dark:text-slate-400">
                {charge.source === "ledger"
                  ? `From your ledger${charge.lastSeenDate ? ` · last seen ${charge.lastSeenDate}` : ""} · last increase not detected`
                  : "Added by hand"}
                {charge.lastIncreaseDate
                  ? ` · last increase ${charge.lastIncreaseDate}${
                      charge.lastIncreasePct != null ? ` (+${charge.lastIncreasePct}%)` : ""
                    }`
                  : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {/* Manual charges */}
      <p className="mt-4 text-xs font-bold text-slate-600 dark:text-slate-300">Charges you add by hand</p>
      <div className="mt-2 space-y-3">
        {persisted.charges.map((charge) => (
          <div key={charge.id} className="rounded-xl bg-white p-3 ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {textField("Vendor", charge.vendor, (v) => patchRow("charges", charge.id, { vendor: v }), {
                placeholder: "e.g. Internet provider",
              })}
              {textField("Amount ($)", charge.amountText, (v) => patchRow("charges", charge.id, { amountText: v }), {
                type: "number",
                inputMode: "decimal",
                min: "0",
                step: "1",
                placeholder: "e.g. 85",
              })}
              <Field label="How often">
                <CadenceSelect
                  value={charge.cadence}
                  onChange={(v) => patchRow("charges", charge.id, { cadence: v })}
                />
              </Field>
              {textField(
                "Last increase date",
                charge.lastIncreaseDate,
                (v) => patchRow("charges", charge.id, { lastIncreaseDate: v }),
                { type: "date" },
              )}
              {textField(
                "Amount before increase ($, optional)",
                charge.previousAmountText,
                (v) => patchRow("charges", charge.id, { previousAmountText: v }),
                { type: "number", inputMode: "decimal", min: "0", step: "1", placeholder: "e.g. 75" },
              )}
            </div>
            {deleteButton("charges", charge.id, "Delete charge")}
          </div>
        ))}
      </div>
      {addButton("Add charge", () =>
        addRow("charges", {
          id: newId("charge"),
          vendor: "",
          amountText: "",
          cadence: "monthly",
          lastIncreaseDate: "",
          previousAmountText: "",
        }),
      )}

      {/* Insurance renewal calendar */}
      <p className="mt-5 text-xs font-bold text-slate-600 dark:text-slate-300">Insurance renewal calendar</p>
      {result.policies.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {result.policies.map((policy) => (
            <li
              key={policy.id}
              className="rounded-xl bg-white px-3 py-2.5 text-sm font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"
            >
              <span className="break-words">{policy.policy}</span>
              {policy.propertyOrEntity ? (
                <span className="break-words"> · {policy.propertyOrEntity}</span>
              ) : null}
              {policy.renewalDate ? ` · renews ${policy.renewalDate}` : ""} ·{" "}
              {wholeDollars.format(policy.premiumAnnual)}/yr premium
              <span
                className={`mt-0.5 block text-xs font-bold ${
                  policy.status === "overdue"
                    ? "text-red-700 dark:text-red-400"
                    : policy.status === "due-soon"
                      ? "text-amber-700 dark:text-amber-400"
                      : "font-medium text-slate-500 dark:text-slate-400"
                }`}
              >
                {RENEWAL_STATUS_TEXT[policy.status]}
                {policy.daysUntilRenewal != null && policy.daysUntilRenewal >= 0
                  ? ` (${policy.daysUntilRenewal} days)`
                  : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
          No policies yet — add each property or entity policy so renewals never surprise you.
        </p>
      )}
      <div className="mt-2 space-y-3">
        {persisted.policies.map((policy) => (
          <div key={policy.id} className="rounded-xl bg-white p-3 ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {textField("Policy", policy.policy, (v) => patchRow("policies", policy.id, { policy: v }), {
                placeholder: "e.g. Landlord policy",
              })}
              {textField(
                "Property / entity",
                policy.propertyOrEntity,
                (v) => patchRow("policies", policy.id, { propertyOrEntity: v }),
                { placeholder: "e.g. XP LLC — Highland" },
              )}
              {textField("Renewal date", policy.renewalDate, (v) => patchRow("policies", policy.id, { renewalDate: v }), {
                type: "date",
              })}
              {textField("Premium ($)", policy.premiumText, (v) => patchRow("policies", policy.id, { premiumText: v }), {
                type: "number",
                inputMode: "decimal",
                min: "0",
                step: "10",
                placeholder: "e.g. 3400",
              })}
              <Field label="Premium paid">
                <CadenceSelect
                  value={policy.premiumCadence}
                  onChange={(v) => patchRow("policies", policy.id, { premiumCadence: v })}
                />
              </Field>
            </div>
            {deleteButton("policies", policy.id, "Delete policy")}
          </div>
        ))}
      </div>
      {addButton("Add policy", () =>
        addRow("policies", {
          id: newId("policy"),
          policy: "",
          propertyOrEntity: "",
          renewalDate: "",
          premiumText: "",
          premiumCadence: "yearly",
        }),
      )}

      {/* Renegotiated log */}
      <p className="mt-5 text-xs font-bold text-slate-600 dark:text-slate-300">Renegotiated log</p>
      <p className="mt-1 text-xs font-medium text-slate-500 dark:text-slate-400">
        Total saved: {wholeDollars.format(result.totalAnnualSavings)}/yr
        {result.totalAnnualSavings < 0 ? " — negative means renegotiations raised prices overall." : ""}
      </p>
      <div className="mt-2 space-y-3">
        {persisted.renegotiations.map((entry) => {
          const computed = renegotiationById.get(entry.id);
          return (
            <div key={entry.id} className="rounded-xl bg-white p-3 ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {textField("What", entry.label, (v) => patchRow("renegotiations", entry.id, { label: v }), {
                  placeholder: "e.g. Internet bill",
                })}
                {textField("Date", entry.date, (v) => patchRow("renegotiations", entry.id, { date: v }), {
                  type: "date",
                })}
                {textField("Old amount ($)", entry.oldAmountText, (v) => patchRow("renegotiations", entry.id, { oldAmountText: v }), {
                  type: "number",
                  inputMode: "decimal",
                  min: "0",
                  step: "1",
                  placeholder: "e.g. 100",
                })}
                {textField("New amount ($)", entry.newAmountText, (v) => patchRow("renegotiations", entry.id, { newAmountText: v }), {
                  type: "number",
                  inputMode: "decimal",
                  min: "0",
                  step: "1",
                  placeholder: "e.g. 70",
                })}
                <Field label="How often">
                  <CadenceSelect
                    value={entry.cadence}
                    onChange={(v) => patchRow("renegotiations", entry.id, { cadence: v })}
                  />
                </Field>
              </div>
              {computed?.valid ? (
                <p className="mt-2 text-xs font-bold text-slate-600 dark:text-slate-300">
                  Saves {wholeDollars.format(computed.annualSavings)}/yr
                </p>
              ) : (
                <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Enter old and new amounts to see the yearly savings.
                </p>
              )}
              {deleteButton("renegotiations", entry.id, "Delete log entry")}
            </div>
          );
        })}
      </div>
      {addButton("Add renegotiation", () =>
        addRow("renegotiations", {
          id: newId("renegotiation"),
          label: "",
          date: "",
          oldAmountText: "",
          newAmountText: "",
          cadence: "monthly",
        }),
      )}

      <p className="mt-3 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
        Manual entries, policies, and the log are kept on this device only, like the Medicare and Roth sections
        above — no account record is created. Ledger charges are read-only detector results; annual costs assume
        the current amount and rhythm continue. Facts and dates only, not advice.
      </p>
    </div>
  );
}
