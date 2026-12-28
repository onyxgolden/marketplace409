"use client";
import { useMemo } from "react";
import projectIrmaaImpact, { IRMAA_TABLE_YEAR } from "@/domains/retirement/projectIrmaaImpact";
import { useIdentityBoundPersistedState } from "@/hooks/useIdentityBoundPersistedState";
import { RETIREMENT_IRMAA_KEY } from "@/lib/retirement/retirementStorage.js";

const wholeDollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

const inputClassName =
  "w-full min-h-11 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-900 shadow-sm transition focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-500/40 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-sky-500";

const EVENT_KINDS = [
  { value: "property-sale", label: "Property sale" },
  { value: "roth-conversion", label: "Roth conversion" },
  { value: "business-sale", label: "Business sale" },
  { value: "work-stoppage", label: "Work stoppage / retirement" },
  { value: "other", label: "Other income" },
];

const DEFAULTS = {
  birthYearText: "",
  spouseBirthYearText: "",
  filingStatus: "joint",
  baseMagiText: "",
  events: [],
};

function sanitizePersisted(parsed) {
  if (!parsed || typeof parsed !== "object") return { ...DEFAULTS };
  return { ...DEFAULTS, ...parsed, events: Array.isArray(parsed.events) ? parsed.events : [] };
}

function parseNumber(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function Field({ label, hint, children }) {
  return (
    <label className="block">
      <span className="text-xs font-bold text-slate-600 dark:text-slate-300">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">{hint}</span> : null}
    </label>
  );
}

export default function IrmaaPlannerSection() {
  // Identity-bound persistence: inputs are stored only under the signed-in
  // user's key, never loaded before auth, and dropped on account switch.
  const [persisted, update] = useIdentityBoundPersistedState(RETIREMENT_IRMAA_KEY, sanitizePersisted);

  const result = useMemo(
    () =>
      projectIrmaaImpact({
        birthYear: parseNumber(persisted.birthYearText),
        spouseBirthYear: parseNumber(persisted.spouseBirthYearText),
        filingStatus: persisted.filingStatus,
        baseMagi: parseNumber(persisted.baseMagiText) ?? 0,
        events: persisted.events.map((event) => ({
          ...event,
          year: parseNumber(event.yearText),
          magiImpact: parseNumber(event.amountText) ?? 0,
        })),
      }),
    [persisted],
  );
  const projectedById = new Map(result.events.map((event) => [event.id, event]));
  // Same-year events stack into one MAGI total and one tier, so each
  // same-year row repeats that year's combined surcharge -- say so on the
  // row instead of letting it read as a per-event charge to add up.
  const eventsPerYear = new Map();
  for (const event of result.events) {
    eventsPerYear.set(event.year, (eventsPerYear.get(event.year) ?? 0) + 1);
  }

  const addEvent = () =>
    update({
      events: [
        ...persisted.events,
        {
          id: `event-${Date.now()}-${persisted.events.length}`,
          label: "",
          kind: "property-sale",
          yearText: "",
          amountText: "",
        },
      ],
    });
  const patchEvent = (id, patch) =>
    update({ events: persisted.events.map((event) => (event.id === id ? { ...event, ...patch } : event)) });
  const removeEvent = (id) => update({ events: persisted.events.filter((event) => event.id !== id) });

  return (
    <div className="mt-5 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
      <p className="text-sm font-bold text-slate-800 dark:text-slate-200">Medicare / IRMAA timing</p>
      <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
        Medicare premiums in a year are set by your income (MAGI) from two years earlier. Income at age 63 sets
        your first premiums at 65; income at 62 sets premiums for a year before your Medicare starts. Each spouse
        has their own clock: an older spouse can already be on Medicare before you turn 63, so income in those
        years can still raise the older spouse&apos;s premiums two years later even though it never touches yours.
        Figures below use the {IRMAA_TABLE_YEAR} CMS tier table held flat as an estimate — thresholds and premiums
        are republished every year — with the same baseline MAGI applied to every event year, and the surcharge
        charged per person on Medicare in the premium year.
      </p>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Your birth year">
          <input
            type="number"
            inputMode="numeric"
            className={`mt-1 ${inputClassName}`}
            value={persisted.birthYearText}
            onChange={(event) => update({ birthYearText: event.target.value })}
            placeholder="e.g. 1963"
          />
        </Field>
        <Field label="Spouse birth year (optional)">
          <input
            type="number"
            inputMode="numeric"
            className={`mt-1 ${inputClassName}`}
            value={persisted.spouseBirthYearText}
            onChange={(event) => update({ spouseBirthYearText: event.target.value })}
            placeholder="e.g. 1965"
          />
        </Field>
        <Field label="Filing status">
          <select
            className={`mt-1 ${inputClassName}`}
            value={persisted.filingStatus}
            onChange={(event) => update({ filingStatus: event.target.value })}
          >
            <option value="joint">Married filing jointly</option>
            <option value="single">Single</option>
          </select>
        </Field>
        <Field
          label="Baseline MAGI in event years ($/yr)"
          hint="Income before the planned events below — wages, rentals, Social Security."
        >
          <input
            type="number"
            inputMode="decimal"
            min="0"
            step="1000"
            className={`mt-1 ${inputClassName}`}
            value={persisted.baseMagiText}
            onChange={(event) => update({ baseMagiText: event.target.value })}
            placeholder="e.g. 150000"
          />
        </Field>
      </div>

      {result.markers.length > 0 ? (
        <ul className="mt-3 space-y-1.5">
          {result.markers.map((marker) => (
            <li
              key={marker.person}
              className="rounded-xl bg-white px-3 py-2.5 text-sm font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"
            >
              {marker.person === "you" ? "You" : "Spouse"}: age-63 lookback year {marker.lookbackYear} → Medicare
              at 65 in {marker.medicareYear}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-xs font-medium text-slate-500 dark:text-slate-400">
          Enter a birth year to see the age-63 lookback and age-65 Medicare years.
        </p>
      )}

      <p className="mt-4 text-xs font-bold text-slate-600 dark:text-slate-300">Planned one-time income events</p>
      <div className="mt-2 space-y-3">
        {persisted.events.map((event) => {
          const projected = projectedById.get(event.id);
          return (
            <div key={event.id} className="rounded-xl bg-white p-3 ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Label">
                  <input
                    type="text"
                    className={`mt-1 ${inputClassName}`}
                    value={event.label}
                    onChange={(e) => patchEvent(event.id, { label: e.target.value })}
                    placeholder="e.g. Sell Highland"
                  />
                </Field>
                <Field label="Kind">
                  <select
                    className={`mt-1 ${inputClassName}`}
                    value={event.kind}
                    onChange={(e) => patchEvent(event.id, { kind: e.target.value })}
                  >
                    {EVENT_KINDS.map((kind) => (
                      <option key={kind.value} value={kind.value}>
                        {kind.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Year of income">
                  <input
                    type="number"
                    inputMode="numeric"
                    className={`mt-1 ${inputClassName}`}
                    value={event.yearText}
                    onChange={(e) => patchEvent(event.id, { yearText: e.target.value })}
                    placeholder="e.g. 2028"
                  />
                </Field>
                <Field label="Added MAGI that year ($)">
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="1000"
                    className={`mt-1 ${inputClassName}`}
                    value={event.amountText}
                    onChange={(e) => patchEvent(event.id, { amountText: e.target.value })}
                    placeholder="e.g. 200000"
                  />
                </Field>
              </div>
              {projected ? (
                <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  {projected.personsOnMedicare === 0 ? (
                    <>
                      Hits {projected.premiumYear} premiums — before either of you is on Medicare, so no IRMAA
                      surcharge from this event.
                    </>
                  ) : projected.tierIndex === 0 ? (
                    <>
                      Hits {projected.premiumYear} premiums at MAGI {wholeDollars.format(projected.totalMagi)} —
                      standard premium, no surcharge ({IRMAA_TABLE_YEAR} table estimate).
                    </>
                  ) : (
                    <>
                      Hits {projected.premiumYear} premiums at MAGI {wholeDollars.format(projected.totalMagi)} —
                      IRMAA tier {projected.tierIndex}, about {wholeDollars.format(projected.annualSurcharge)}/yr
                      extra for {projected.personsOnMedicare}{" "}
                      {projected.personsOnMedicare === 1 ? "person" : "people"} on Medicare (
                      {IRMAA_TABLE_YEAR} table estimate).
                    </>
                  )}{" "}
                  {(eventsPerYear.get(projected.year) ?? 0) > 1
                    ? `Events in ${projected.year} share one MAGI total: any surcharge shown is that year's combined annual total, repeated on each ${projected.year} event — not an extra charge per event, so don't add the rows together. `
                    : ""}
                  {projected.ssa44Appealable
                    ? "Work stoppage qualifies for an SSA-44 appeal to use current income instead."
                    : "This kind of income does not qualify for an SSA-44 appeal."}
                </p>
              ) : null}
              <button
                type="button"
                onClick={() => removeEvent(event.id)}
                className="mt-2 min-h-11 rounded-xl px-3 text-sm font-bold text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
              >
                Delete event
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={addEvent}
        className="mt-3 min-h-11 rounded-xl bg-sky-600 px-4 text-sm font-black text-white hover:bg-sky-500"
      >
        Add income event
      </button>

      <p className="mt-3 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
        SSA-44 in plain words: if income drops because you retired or stopped work, you can ask Social Security to
        set premiums from current income instead of the two-year-old return. A house sale or Roth conversion does
        not qualify — that surcharge year stands. Facts and dates only, not advice.
      </p>
    </div>
  );
}
