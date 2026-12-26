"use client";

import { restaurants } from "@/data/restaurants";
import { doorDashReservationUrl, ON_DOORDASH, openTableRestaurantUrl, platformLinks, sevenRoomsBookingUrl } from "@/lib/externalMonitor";

interface Props {
  partySize: number;
  /** "<platform>:<restaurant id>" for every alert the person says they switched on */
  done: string[];
  onChange: (done: string[]) => void;
}

const sevenRooms = restaurants.filter((r) => r.reservationMethod === "sevenrooms" && r.sevenRoomsVenueId);
const openTable = restaurants.filter((r) => r.reservationMethod === "opentable");

const PLATFORMS = [
  {
    key: "opentable",
    name: "OpenTable",
    how: "Open the restaurant, pick your party, date and time, and tap \"Notify me\" when it is full. It works even when the Chrome companion is not running.",
    list: openTable,
    link: (r: (typeof restaurants)[number], party: number) => (r.openTableSlug ? openTableRestaurantUrl(r.openTableSlug) : platformLinks(r, party)[0]?.url),
  },
  {
    key: "sevenrooms",
    name: "SevenRooms",
    how: "On a full date, tap \"Alert Me\". This app also watches these and sends you a push, so it is a second chance.",
    list: sevenRooms,
    link: (r: (typeof restaurants)[number], party: number) => sevenRoomsBookingUrl(r.sevenRoomsVenueId!, undefined, party),
  },
  {
    key: "doordash",
    name: "DoorDash",
    how: "Tap \"Notify\" on a full restaurant. DoorDash can have tables SevenRooms does not show, and DashPass members see extra ones.",
    list: sevenRooms.filter((r) => ON_DOORDASH.has(r.sevenRoomsVenueId!)),
    link: (r: (typeof restaurants)[number]) => doorDashReservationUrl(r.sevenRoomsVenueId!),
  },
] as const;

/**
 * A checklist for switching on OpenTable's, SevenRooms' and DoorDash's own
 * alerts, which work when the Chrome companion is not running.
 */
export default function PlatformAlerts({ partySize, done, onChange }: Props) {
  const set = new Set(done);
  const toggle = (id: string) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    onChange([...next]);
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-stone-700 leading-relaxed">
        As a backup, switch on each platform's own alerts, one per restaurant, and tick them off here.
      </p>
      {PLATFORMS.map((p) => {
        const count = p.list.filter((r) => set.has(`${p.key}:${r.id}`)).length;
        return (
          <details key={p.key} className="bg-stone-50 rounded-xl">
            <summary className="p-3 text-sm font-medium text-charcoal cursor-pointer">
              {p.name} <span className="font-normal text-xs text-stone-600">({count} of {p.list.length} alerts set)</span>
            </summary>
            <div className="px-3 pb-3">
              <p className="text-xs text-stone-700 leading-relaxed mb-1">{p.how}</p>
              <ul>
                {p.list.map((r) => {
                  const id = `${p.key}:${r.id}`;
                  return (
                    <li key={id} className="flex items-center justify-between gap-3">
                      <label className="flex items-center gap-2 py-2 text-sm text-charcoal">
                        <input type="checkbox" checked={set.has(id)} onChange={() => toggle(id)} className="w-4 h-4" />
                        {r.name}
                      </label>
                      <a href={p.link(r, partySize)} target="_blank" rel="noopener noreferrer" className="text-xs underline text-stone-700 px-2 py-2 shrink-0">
                        Open<span className="sr-only"> {r.name} on {p.name} in a new tab</span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          </details>
        );
      })}
    </div>
  );
}
