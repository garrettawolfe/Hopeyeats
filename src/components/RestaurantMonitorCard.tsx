"use client";

import type { Restaurant } from "@/data/restaurants";
import type { AvailabilitySlot } from "@/lib/resyApi";
import type { ExternalSlot } from "@/lib/externalMonitor";
import { doorDashReservationUrl, openTableRestaurantUrl, sevenRoomsBookingUrl } from "@/lib/externalMonitor";
import type { CompanionResult } from "@/lib/useCompanion";

function formatTime12(time24: string): string {
  if (!time24) return "";
  const [h, m] = time24.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${ampm}`;
}

function formatDate(dateStr: string): string {
  if (!dateStr) return "";
  return new Date(dateStr + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

/** How the last check of this restaurant went (Resy or external platform). */
export interface CardCheckState {
  status: "ok" | "partial" | "failed" | "blocked" | "error" | "unknown_venue";
  failure?: "blocked" | "rate_limited" | "venue_not_found" | "error";
  message?: string;
  checkedAt: string;
  windowEnd?: string | null;
  /** dates the platform says have tables that were not opened this poll */
  moreAvailableDates?: string[];
}

interface Props {
  restaurant: Restaurant;
  slots: AvailabilitySlot[];
  externalSlots?: ExternalSlot[];
  newSlotIds: Set<string>;
  isMonitored: boolean;
  autoBookEnabled: boolean;
  isAuthenticated: boolean;
  onToggleMonitor: (id: string) => void;
  onToggleAutoBook: (id: string) => void;
  onBook: (slot: AvailabilitySlot) => void;
  bookingInProgress: string | null;
  check: CardCheckState | null;
  partySize: number;
  /** what the Chrome companion saw on OpenTable or DoorDash, already filtered */
  companion?: CompanionResult;
  /** where to go to book/check on the platform itself (non-Resy restaurants) */
  platformLinks: Array<{ label: string; url: string }>;
}

const PLATFORM: Record<string, { label: string; className: string } | undefined> = {
  opentable: { label: "OpenTable", className: "text-red-800 bg-red-50 border-red-200" },
  sevenrooms: { label: "SevenRooms", className: "text-purple-800 bg-purple-50 border-purple-200" },
  doordash: { label: "DoorDash", className: "text-orange-800 bg-orange-50 border-orange-200" },
};

const clockTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function groupByDate<T extends { date: string }>(items: T[]): Array<[string, T[]]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const list = map.get(item.date);
    if (list) list.push(item);
    else map.set(item.date, [item]);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

/** The one line that says what we actually know about this restaurant right now. */
function statusLine(restaurant: Restaurant, check: CardCheckState | null, isExternal: boolean, hasSlots: boolean): { text: string; tone: "muted" | "warn" } {
  if (restaurant.reservationMethod === "doordash") {
    return { text: "Not monitored — DoorDash has no availability feed this app can read. Check in the DoorDash app.", tone: "warn" };
  }
  if (!check) return { text: "In the queue for its first check…", tone: "muted" };
  const at = new Date(check.checkedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const platform = isExternal ? PLATFORM[restaurant.reservationMethod]?.label ?? "The platform" : "Resy";

  if (check.status === "ok") {
    const source = restaurant.reservationMethod === "sevenrooms" ? " on SevenRooms (DoorDash may list different tables)" : "";
    return { text: hasSlots ? `Checked ${at}${source}` : `No openings in your windows${source} · checked ${at}`, tone: "muted" };
  }
  if (check.status === "partial") {
    return { text: `Partly checked ${at} — more dates may have tables than shown.`, tone: "warn" };
  }
  if (check.status === "unknown_venue" || check.failure === "venue_not_found") {
    return { text: check.message ?? `${platform} does not recognise this restaurant's id — it cannot be checked until the data is fixed.`, tone: "warn" };
  }
  if (check.status === "blocked" || check.failure === "blocked" || check.failure === "rate_limited") {
    return {
      text: check.message ?? `Could not check — ${platform} refused the request${check.failure === "rate_limited" ? " (rate limit)" : " (bot protection)"}.${hasSlots ? " Tables shown are from the last successful check." : " This does not mean it is fully booked."}`,
      tone: "warn",
    };
  }
  return { text: check.message ?? `Could not check (${platform} error). This does not mean it is fully booked.`, tone: "warn" };
}

export default function RestaurantMonitorCard({
  restaurant,
  slots,
  externalSlots = [],
  newSlotIds,
  isMonitored,
  autoBookEnabled,
  isAuthenticated,
  onToggleMonitor,
  onToggleAutoBook,
  onBook,
  bookingInProgress,
  check,
  partySize,
  companion,
  platformLinks,
}: Props) {
  const method = restaurant.reservationMethod;
  const isExternal = method === "opentable" || method === "sevenrooms" || method === "doordash";
  const platform = PLATFORM[method];
  const seen = companion?.slots ?? [];
  const hasSlots = isExternal ? externalSlots.length > 0 || seen.length > 0 : slots.length > 0;
  const newCount = slots.filter((s) => newSlotIds.has(s.id)).length;
  const line = !isMonitored
    ? null
    : companion?.platform === "opentable" && companion.checkedAt
      ? { text: `${seen.length > 0 ? "Checked" : "No openings in your windows on the dates seen so far"} in your Chrome, last at ${clockTime(companion.checkedAt)}`, tone: "muted" as const }
      : companion?.platform === "opentable" && companion.problem
        ? { text: "Your Chrome opened this page but could not read it. This does not mean it is fully booked.", tone: "warn" as const }
        : statusLine(restaurant, check, isExternal, externalSlots.length > 0);
  const links: Array<[string, string | null]> = [
    ["Menu", restaurant.menuUrl],
    ["Instagram", restaurant.instagramUrl],
    ["Website", restaurant.website],
    ["Map", restaurant.mapsUrl],
  ];

  return (
    <article
      aria-label={restaurant.name}
      className={`h-full rounded-2xl border overflow-hidden transition-all ${
        hasSlots ? "border-emerald-300 bg-white shadow-md" : isMonitored ? "border-stone-200 bg-white shadow-sm" : "border-stone-200 bg-stone-50"
      }`}
    >
      <div className="px-3 sm:px-5 py-3 sm:py-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="text-base font-semibold text-charcoal break-words">{restaurant.name}</h2>
              {platform && (
                <span className={`shrink-0 text-[11px] font-semibold border px-1.5 py-0.5 rounded ${platform.className}`}>{platform.label}</span>
              )}
              {newCount > 0 && (
                <span className="shrink-0 text-[11px] font-bold text-emerald-800 bg-emerald-100 px-1.5 py-0.5 rounded-full">+{newCount} NEW</span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-stone-600">
              {restaurant.neighborhood} · {restaurant.cuisine}
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5">
              {restaurant.michelinStar && (
                <span className="text-[11px] font-medium text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded">Michelin star</span>
              )}
              {links.filter(([, url]) => url).map(([label, url]) => (
                <a key={label} href={url!} target="_blank" rel="noopener noreferrer" className="text-xs text-stone-600 hover:text-charcoal underline py-1">
                  {label}
                  <span className="sr-only"> for {restaurant.name} (opens in a new tab)</span>
                </a>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {/* A bolt that is on is always shown and can always be switched off, on any device. */}
            {(isMonitored || autoBookEnabled) && !isExternal && (
              <button
                type="button"
                onClick={() => onToggleAutoBook(restaurant.id)}
                disabled={!isAuthenticated && !autoBookEnabled}
                aria-pressed={autoBookEnabled}
                aria-label={`Auto-book ${restaurant.name}`}
                title={autoBookEnabled ? "Auto-book is ON — click to turn off" : !isAuthenticated ? "Connect your Resy account to use auto-book" : "Turn on auto-book"}
                className={`w-10 h-10 rounded-lg flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-charcoal ${
                  autoBookEnabled ? "bg-emerald-600 text-white" : !isAuthenticated ? "bg-stone-100 text-stone-400 cursor-not-allowed" : "bg-stone-100 text-stone-600 hover:bg-stone-200"
                }`}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
              </button>
            )}
            <button
              type="button"
              onClick={() => onToggleMonitor(restaurant.id)}
              aria-pressed={isMonitored}
              aria-label={`Monitor ${restaurant.name}`}
              title={isMonitored ? "Monitoring — click to stop" : "Not monitored — click to start"}
              className={`w-10 h-10 rounded-lg flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-charcoal ${
                isMonitored ? "bg-charcoal text-white" : "bg-stone-100 text-stone-600 hover:bg-stone-200"
              }`}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                {isMonitored ? (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                ) : (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                )}
              </svg>
            </button>
          </div>
        </div>
      </div>

      {/* OpenTable / SevenRooms slots: links out to the platform */}
      {isExternal && externalSlots.length > 0 && (
        <div className="border-t border-stone-100 px-3 sm:px-5 py-3 bg-stone-50/60">
          <p className="text-xs font-medium text-emerald-800 mb-2">
            {externalSlots.length} slot{externalSlots.length !== 1 ? "s" : ""} for {partySize} — opens {platform?.label} to book
          </p>
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {groupByDate(externalSlots).map(([date, dateSlots]) => (
              <div key={date}>
                <p className="text-[11px] font-semibold text-stone-600 uppercase tracking-wide mb-1">{formatDate(date)}</p>
                <div className="flex flex-wrap gap-1.5">
                  {dateSlots.map((slot) => {
                    const href = method === "opentable" && restaurant.openTableSlug
                      ? openTableRestaurantUrl(restaurant.openTableSlug, date, slot.time, partySize)
                      : method === "sevenrooms" && restaurant.sevenRoomsVenueId
                        ? sevenRoomsBookingUrl(restaurant.sevenRoomsVenueId, date, partySize, slot.time)
                        : platformLinks[0]?.url ?? "#";
                    return (
                      <a
                        key={`${date}-${slot.time}`}
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={slot.label}
                        className="inline-flex items-center min-h-[36px] px-2.5 py-1.5 rounded-md text-sm border bg-white border-stone-300 text-charcoal hover:bg-stone-50"
                      >
                        {formatTime12(slot.time)}
                        <span className="sr-only"> on {formatDate(date)}, opens {platform?.label} in a new tab</span>
                      </a>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Seen by the Chrome companion */}
      {companion && seen.length > 0 && (
        <div className="border-t border-stone-100 px-3 sm:px-5 py-3 bg-stone-50/60">
          <p className="text-xs font-medium text-emerald-800 mb-2">
            {seen.length} slot{seen.length !== 1 ? "s" : ""} for {partySize} on {PLATFORM[companion.platform]!.label}, seen in your Chrome
          </p>
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {groupByDate(seen).map(([date, dateSlots]) => (
              <div key={date}>
                <p className="text-[11px] font-semibold text-stone-600 uppercase tracking-wide mb-1">
                  {formatDate(date)} <span className="font-normal normal-case">at {clockTime(dateSlots[0].seenAt)}</span>
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {dateSlots.map((slot) => (
                    <a
                      key={slot.time}
                      href={companion.platform === "opentable" ? openTableRestaurantUrl(restaurant.openTableSlug!, date, slot.time, partySize) : doorDashReservationUrl(restaurant.sevenRoomsVenueId!)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center min-h-[36px] px-2.5 py-1.5 rounded-md text-sm border bg-white border-stone-300 text-charcoal hover:bg-stone-50"
                    >
                      {formatTime12(slot.time)}
                      <span className="sr-only"> on {formatDate(date)}, opens {PLATFORM[companion.platform]!.label} in a new tab</span>
                    </a>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Resy slots */}
      {!isExternal && hasSlots && (
        <div className="border-t border-stone-100 px-3 sm:px-5 py-3 bg-stone-50/60">
          <div className="flex items-center justify-between gap-2 mb-2">
            <p className="text-xs font-medium text-emerald-800">
              {slots.length} slot{slots.length !== 1 ? "s" : ""} · {isAuthenticated ? "tap a time to book" : "tap a time to open Resy"}
            </p>
            {autoBookEnabled && isAuthenticated && (
              <span className="text-[11px] text-emerald-800 bg-emerald-100 px-1.5 py-0.5 rounded">Auto-book ON</span>
            )}
          </div>
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {groupByDate(slots).map(([date, dateSlots]) => (
              <div key={date}>
                <p className="text-[11px] font-semibold text-stone-600 uppercase tracking-wide mb-1">{formatDate(date)}</p>
                <div className="flex flex-wrap gap-1.5">
                  {dateSlots.map((slot) => {
                    const isNew = newSlotIds.has(slot.id);
                    const isBooking = bookingInProgress === slot.id;
                    const className = `inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1.5 rounded-md text-sm border transition-colors ${
                      isBooking ? "bg-amber-50 border-amber-400 text-amber-800"
                        : isNew ? "bg-emerald-50 border-emerald-400 text-emerald-800 hover:bg-emerald-100"
                          : "bg-white border-stone-300 text-charcoal hover:bg-stone-50"
                    }`;
                    const content = (
                      <>
                        {isNew && <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 shrink-0" aria-hidden="true" />}
                        <span className="font-medium">{formatTime12(slot.time)}</span>
                        <span className="text-xs text-stone-600">{slot.tableType}</span>
                        {isNew && <span className="sr-only"> (new)</span>}
                        {isBooking && <span className="text-xs font-medium">Booking…</span>}
                      </>
                    );
                    return isAuthenticated ? (
                      <button
                        key={slot.id}
                        type="button"
                        disabled={bookingInProgress !== null}
                        onClick={() => onBook(slot)}
                        aria-label={`Book ${restaurant.name} ${formatDate(date)} at ${formatTime12(slot.time)}, ${slot.tableType}`}
                        className={`${className} disabled:opacity-60`}
                      >
                        {content}
                      </button>
                    ) : (
                      <a key={slot.id} href={slot.resyUrl} target="_blank" rel="noopener noreferrer" className={className}>
                        {content}
                        <span className="sr-only"> on {formatDate(date)}, opens Resy in a new tab</span>
                      </a>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Dates with tables that this poll did not open */}
      {!isExternal && check?.status !== "failed" && (check?.moreAvailableDates?.length ?? 0) > 0 && restaurant.resyUrl && (
        <div className="border-t border-stone-100 px-3 sm:px-5 py-2.5">
          <p className="text-xs text-stone-700">
            Resy also lists tables on {check!.moreAvailableDates!.slice(0, 6).map(formatDate).join(", ")}
            {check!.moreAvailableDates!.length > 6 ? ` and ${check!.moreAvailableDates!.length - 6} more days` : ""} (times not loaded).{" "}
            <a href={`${restaurant.resyUrl}?seats=${partySize}`} target="_blank" rel="noopener noreferrer" className="underline font-medium py-1">
              Open on Resy<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
        </div>
      )}

      {/* What we actually know */}
      {line && (
        <div className={`border-t px-3 sm:px-5 py-2.5 ${line.tone === "warn" ? "border-amber-200 bg-amber-50" : "border-stone-100"}`}>
          <p className={`text-xs ${line.tone === "warn" ? "text-amber-900" : "text-stone-600"}`}>{line.text}</p>
          {isExternal && platformLinks.length > 0 && (
            <p className="mt-1 text-xs text-charcoal">
              Open {restaurant.name} on{" "}
              {platformLinks.map((link, i) => (
                <span key={link.label}>
                  {i > 0 && " or "}
                  <a href={link.url} target="_blank" rel="noopener noreferrer" className="font-medium underline py-1">
                    {link.label}
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </span>
              ))}
            </p>
          )}
        </div>
      )}
    </article>
  );
}
