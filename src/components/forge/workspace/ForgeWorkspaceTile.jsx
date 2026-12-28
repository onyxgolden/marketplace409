import Link from "next/link";
import { ArrowRight } from "lucide-react";

// Name + one-line detail card for the application chooser, tappable to open
// it. No preview surfaces, no expandable content. The detail line is what
// tells look-alike cards apart (Financial Position vs Property Portfolio),
// so it must render -- modules already pass it (Jason, Dec 27 2026).
export default function ForgeWorkspaceTile({ title, detail, href }) {
  const card = (
    <span className="flex items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition hover:-translate-y-0.5 hover:border-amber-400 hover:shadow-lg dark:border-slate-700 dark:bg-slate-900">
      <span className="min-w-0">
        <span className="block text-xl font-black text-slate-950 dark:text-white">
          {title}
        </span>
        {detail ? (
          <span className="mt-1 block text-sm leading-5 text-slate-500 dark:text-slate-400">
            {detail}
          </span>
        ) : null}
      </span>
      {href ? (
        <ArrowRight
          aria-hidden="true"
          className="h-5 w-5 shrink-0 text-slate-400"
        />
      ) : null}
    </span>
  );

  if (!href) {
    return <div data-workspace-tile>{card}</div>;
  }

  return (
    <Link href={href} data-workspace-tile className="block">
      {card}
    </Link>
  );
}
