"use client";

import { useMemo, useState } from "react";

import { MANUAL_CHAPTERS, MANUAL_VERSION, searchManualChapters } from "@/domains/manual/manualContent";

// Shared hidden Manual reader for Scheduling and the Work Package
// Planner. Static versioned content (manualContent.js), chapter nav,
// and a search filter over chapter text. Phone-first: everything
// wraps, tap targets are min-h-11, and nothing has a fixed width, so
// it reads cleanly at 360px.
export default function ForgeManual() {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(MANUAL_CHAPTERS[0].id);

  const visibleChapters = useMemo(() => searchManualChapters(query), [query]);
  const selected =
    visibleChapters.find((chapter) => chapter.id === selectedId) ?? visibleChapters[0] ?? null;

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-4">
      <label className="block text-sm font-medium text-slate-700">
        Search the manual
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Try “float”, “S-curve”, “constraints”…"
          className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 px-3 py-2 text-base text-slate-900"
        />
      </label>

      {visibleChapters.length === 0 ? (
        <p className="mt-4 text-sm text-slate-600">
          No chapters match “{query}”. Try fewer or different words.
        </p>
      ) : (
        <>
          <nav aria-label="Manual chapters" className="mt-4 flex flex-wrap gap-1">
            {visibleChapters.map((chapter) => {
              const active = selected?.id === chapter.id;
              return (
                <button
                  key={chapter.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setSelectedId(chapter.id)}
                  className={
                    active
                      ? "flex min-h-11 items-center rounded-lg bg-slate-900 px-3 py-1.5 text-left text-sm font-medium text-white"
                      : "flex min-h-11 items-center rounded-lg px-3 py-1.5 text-left text-sm font-medium text-slate-600 hover:bg-slate-100"
                  }
                >
                  {chapter.title}
                </button>
              );
            })}
          </nav>

          {selected ? (
            <article className="mt-4 break-words">
              <h2 className="text-xl font-bold text-slate-900">{selected.title}</h2>
              <p className="mt-1 text-sm text-slate-600">{selected.summary}</p>
              {selected.sections.map((section) => (
                <section key={section.heading} className="mt-5">
                  <h3 className="text-base font-bold text-slate-900">{section.heading}</h3>
                  <p className="mt-1 text-sm leading-6 text-slate-800">{section.body}</p>
                  {section.bullets?.length ? (
                    <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-6 text-slate-800">
                      {section.bullets.map((bullet) => (
                        <li key={bullet}>{bullet}</li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ))}
            </article>
          ) : null}
        </>
      )}

      <p className="mt-8 text-xs text-slate-500">
        FORGE Manual version {MANUAL_VERSION}. Owner-only reference — generic project-controls
        practice, kept in the repo with the app.
      </p>
    </div>
  );
}
