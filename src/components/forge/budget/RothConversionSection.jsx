"use client";
import { useMemo } from "react";
import planRothConversions, {
  TAX_BRACKETS_2026,
  TAX_TABLE_YEAR,
} from "@/domains/retirement/planRothConversions";
import { IRMAA_TABLE_YEAR } from "@/domains/retirement/projectIrmaaImpact";

import { useIdentityBoundPersistedState } from "@/hooks/useIdentityBoundPersistedState";
import { RETIREMENT_ROTH_KEY } from "@/lib/retirement/retirementStorage.js";

const wholeDollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

const inputClassName =
  "w-full min-h-11 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-900 shadow-sm transition focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-500/40 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-sky-500";

const DEFAULTS = {
  birthYearText: "",
  spouseBirthYearText: "",
  filingStatus: "joint",
  preTaxBalanceText: "",
  currentMarginalRateText: "",
  targetRateText: "22",
  workStopAgeText: "",
  ssClaimAgeText: "70",
  rmdAgeText: "",
  rentalTaxableText: "",
  otherIncomeText: "",
};

function sanitizePersisted(parsed) {
  if (!parsed || typeof parsed !== "object") return { ...DEFAULTS };
  return { ...DEFAULTS, ...parsed };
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

export default function RothConversionSection() {
  // Identity-bound persistence: inputs are stored only under the signed-in
  // user's key, never loaded before auth, and dropped on account switch.
  const [persisted, update] = useIdentityBoundPersistedState(RETIREMENT_ROTH_KEY, sanitizePersisted);

  const result = useMemo(
    () =>
      planRothConversions({
        birthYear: parseNumber(persisted.birthYearText),
        spouseBirthYear: parseNumber(persisted.spouseBirthYearText),
        filingStatus: persisted.filingStatus,
        preTaxBalance: parseNumber(persisted.preTaxBalanceText),
        currentMarginalRatePct: parseNumber(persisted.currentMarginalRateText),
        targetRatePct: parseNumber(persisted.targetRateText),
        workStopAge: parseNumber(persisted.workStopAgeText),
        ssClaimAge: parseNumber(persisted.ssClaimAgeText) ?? 70,
        rmdAge: parseNumber(persisted.rmdAgeText),
        rentalTaxableIncomeAnnual: parseNumber(persisted.rentalTaxableText) ?? 0,
        otherIncomeAnnual: parseNumber(persisted.otherIncomeText) ?? 0,
      }),
    [persisted],
  );

  const numberField = (label, key, props = {}) => (
    <Field label={label} hint={props.hint}>
      <input
        type="number"
        inputMode={props.inputMode ?? "decimal"}
        min={props.min}
        step={props.step}
        className={`mt-1 ${inputClassName}`}
        value={persisted[key]}
        onChange={(event) => update({ [key]: event.target.value })}
        placeholder={props.placeholder}
      />
    </Field>
  );

  return (
    <div className="mt-5 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
      <p className="text-sm font-bold text-slate-800 dark:text-slate-200">Roth-conversion window</p>
      <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
        Between stopping work and Social Security / required minimum distributions (RMDs) starting, income often
        drops — leaving room in a tax bracket. Each year below, the room left in your target bracket after rental
        and other income is the most that can convert at or below that rate. Figures use the {TAX_TABLE_YEAR}{" "}
        federal brackets and standard deduction as an estimate, held flat every year.
      </p>

      {parseNumber(persisted.spouseBirthYearText) != null ? (
        <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
          Spouse timing: spouse Medicare starts at 65 in {parseNumber(persisted.spouseBirthYearText) + 65}, set by
          income from {parseNumber(persisted.spouseBirthYearText) + 63} (spouse age 63) onward. An older spouse can
          be on Medicare before you turn 63, so conversions in those years can raise the spouse&apos;s premiums
          two years later — the per-year Medicare notes below count whoever will actually be enrolled.
        </p>
      ) : null}

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {numberField("Your birth year", "birthYearText", { inputMode: "numeric", placeholder: "e.g. 1963" })}
        {numberField("Spouse birth year (optional)", "spouseBirthYearText", {
          inputMode: "numeric",
          placeholder: "e.g. 1965",
          hint: "Used for the Medicare surcharge count below.",
        })}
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
        {numberField("Pre-tax balance — 401k / IRA ($)", "preTaxBalanceText", {
          min: "0",
          step: "1000",
          placeholder: "e.g. 750000",
        })}
        {numberField("Current marginal bracket (%)", "currentMarginalRateText", {
          min: "0",
          step: "1",
          placeholder: "e.g. 24",
          hint: "Your top rate today, for comparison.",
        })}
        <Field label="Target bracket to fill">
          <select
            className={`mt-1 ${inputClassName}`}
            value={persisted.targetRateText}
            onChange={(event) => update({ targetRateText: event.target.value })}
          >
            {TAX_BRACKETS_2026.map((bracket) => (
              <option key={bracket.ratePct} value={bracket.ratePct}>
                {bracket.ratePct}% bracket
              </option>
            ))}
          </select>
        </Field>
        {numberField("Work-stop age", "workStopAgeText", { inputMode: "numeric", placeholder: "e.g. 62" })}
        {numberField("Social Security claiming age", "ssClaimAgeText", {
          inputMode: "numeric",
          hint: "The window ends the year before this age or RMD age, whichever is first.",
        })}
        {numberField("RMD age (blank = by birth year)", "rmdAgeText", {
          inputMode: "numeric",
          placeholder: result.rmdAge ? String(result.rmdAge) : "73 or 75",
          hint: "73 if born 1951–1959, 75 if born 1960 or later.",
        })}
        {numberField("Rental taxable income after depreciation ($/yr)", "rentalTaxableText", {
          step: "1000",
          placeholder: "e.g. 40000",
          hint: "Taxable income, not cash flow — can be negative after depreciation.",
        })}
        {numberField("Other income ($/yr)", "otherIncomeText", { step: "1000", placeholder: "e.g. 0" })}
      </div>

      {!result.valid ? (
        <p className="mt-3 text-xs font-medium text-slate-500 dark:text-slate-400">
          Enter a birth year, pre-tax balance, and work-stop age to see the conversion window.
        </p>
      ) : result.years.length === 0 ? (
        <p className="mt-3 text-xs font-medium text-slate-500 dark:text-slate-400">
          No window: work-stop age {result.windowStartAge} is not before Social Security / RMD start at{" "}
          {result.windowEndAge} (RMD age {result.rmdAge}).
        </p>
      ) : (
        <>
          <p className="mt-3 text-sm font-semibold text-slate-700 dark:text-slate-200">
            Window: ages {result.windowStartAge}–{result.windowEndAge - 1} (RMD age {result.rmdAge}) · convert up
            to {wholeDollars.format(result.cumulativeConvertible)} total · estimated federal tax{" "}
            {wholeDollars.format(result.totalEstimatedTax)}
            {result.taxAtCurrentRate != null
              ? ` · same conversions at your current ${result.currentMarginalRatePct}% marginal rate would be about ${wholeDollars.format(result.taxAtCurrentRate)}`
              : ""}
            {result.remainingPreTaxBalance > 0
              ? ` · ${wholeDollars.format(result.remainingPreTaxBalance)} of pre-tax balance left unconverted`
              : ""}
          </p>
          {result.roomInBracketPerYear === 0 ? (
            <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              No room at the {persisted.targetRateText}% rate: rental and other income already fill that bracket
              every window year. That is a real outcome, not an error — a higher target bracket would show room.
            </p>
          ) : null}
          <ul className="mt-3 space-y-1.5">
            {result.years.map((row) => (
              <li
                key={row.year}
                className="rounded-xl bg-white px-3 py-2.5 text-sm font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"
              >
                {row.year} (age {row.age}): convert up to {wholeDollars.format(row.conversion)} · est. tax{" "}
                {wholeDollars.format(row.estimatedTax)}
                {row.irmaa?.flagged ? (
                  <span className="mt-1 block text-xs font-bold text-amber-700 dark:text-amber-400">
                    Medicare flag: this conversion raises {row.irmaa.premiumYear} premiums to IRMAA tier{" "}
                    {row.irmaa.tierIndex} (from tier {row.irmaa.tierWithoutConversion}), about{" "}
                    {wholeDollars.format(row.irmaa.annualSurcharge)}/yr extra for {row.irmaa.personsOnMedicare}{" "}
                    {row.irmaa.personsOnMedicare === 1 ? "person" : "people"} on Medicare ({IRMAA_TABLE_YEAR} table
                    estimate). A Roth conversion does not qualify for an SSA-44 appeal.
                  </span>
                ) : row.irmaa && row.irmaa.personsOnMedicare > 0 ? (
                  <span className="mt-1 block text-xs font-medium text-slate-500 dark:text-slate-400">
                    Sets {row.irmaa.premiumYear} Medicare premiums at IRMAA tier {row.irmaa.tierIndex} — no tier
                    increase from this conversion ({IRMAA_TABLE_YEAR} table estimate).
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}

      <p className="mt-3 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
        Estimate only: {TAX_TABLE_YEAR} federal brackets and the {IRMAA_TABLE_YEAR} IRMAA table held flat, no
        balance growth, no state tax, no extra 65+ or senior deductions, and rental/other income held flat every
        year. A conversion sets Medicare premiums two years later for whoever is on Medicare that premium year —
        that can include an older spouse even in years before you turn 63; only conversions whose premium year
        has nobody enrolled raise no premiums. Facts and dates only, not advice.
      </p>
    </div>
  );
}
