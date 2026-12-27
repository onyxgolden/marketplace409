"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

// Within-Scheduling nav. Rendered by the Scheduling server layout only
// for the household actor, so the hidden Manual tab never reaches a
// non-owner's page at all. showManual defaults false as a second lock:
// even if this bar is ever rendered for everyone, the Manual link
// stays hidden until the server layout passes the prop.
export default function SchedulingNavBar({ showManual = false }) {
  const pathname = usePathname();
  const links = [
    { href: "/forge/scheduling", label: "Projects" },
    ...(showManual ? [{ href: "/forge/scheduling/manual", label: "Manual" }] : []),
  ];

  return (
    <nav aria-label="Scheduling" className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-1 px-4 py-2">
        {links.map((link) => {
          const active =
            link.href === "/forge/scheduling"
              ? pathname === "/forge/scheduling"
              : pathname.startsWith(link.href);
          return (
            <Link
              key={link.href}
              href={link.href}
              aria-current={active ? "page" : undefined}
              className={
                active
                  ? "flex min-h-11 items-center rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-medium text-white"
                  : "flex min-h-11 items-center rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100"
              }
            >
              {link.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
