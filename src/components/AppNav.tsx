"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/", label: "Live", active: "bg-white/20 text-white" },
  { href: "/snipe", label: "Snipe", active: "bg-red-600 text-white" },
  { href: "/notify", label: "Notify", active: "bg-orange-600 text-white" },
] as const;

export default function AppNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Sections" className="border-t border-stone-700 bg-charcoal">
      <div className="max-w-7xl mx-auto flex items-center gap-1 px-3 sm:px-6 lg:px-8 py-2">
        {TABS.map(({ href, label, active }) => {
          const isActive = href === "/" ? pathname === "/" : pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              aria-current={isActive ? "page" : undefined}
              className={`px-4 py-2 rounded-lg text-sm font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${
                isActive ? active : "text-stone-300 hover:text-white hover:bg-white/10"
              }`}
            >
              {label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
