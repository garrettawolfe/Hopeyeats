"use client";

import AppNav from "@/components/AppNav";
import { useSession } from "@/components/AuthGate";

interface Props {
  /** small line under the title */
  subtitle?: React.ReactNode;
  /** controls shown at the right of the title row */
  actions?: React.ReactNode;
  /** rendered inside the sticky header, under the nav (e.g. a progress bar) */
  belowNav?: React.ReactNode;
  children: React.ReactNode;
  maxWidth?: string;
}

/** Shared page frame: title bar, sign-out, tab navigation. */
export default function AppShell({ subtitle, actions, belowNav, children, maxWidth = "max-w-7xl" }: Props) {
  const { user, signOut } = useSession();
  return (
    <div className="min-h-screen bg-cream">
      <header className="sticky top-0 z-30 bg-charcoal text-white">
        <div className={`${maxWidth} mx-auto px-3 sm:px-6 lg:px-8 py-3 sm:py-4 flex items-center justify-between gap-3`}>
          <div className="min-w-0">
            <p className="font-serif text-xl sm:text-2xl tracking-tight">WolfePack Eats</p>
            <p className="text-stone-300 text-xs mt-0.5 truncate">
              <span>{user}</span>
              {subtitle && <> · {subtitle}</>}
            </p>
          </div>
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {actions}
            <button
              type="button"
              onClick={() => signOut()}
              aria-label="Sign out"
              title="Sign out"
              className="w-10 h-10 flex items-center justify-center rounded-lg text-stone-300 hover:text-white hover:bg-white/10 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
            </button>
          </div>
        </div>
        <AppNav />
        {belowNav}
      </header>
      {children}
    </div>
  );
}
