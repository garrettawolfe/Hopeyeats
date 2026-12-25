/**
 * Who the server may book for with no page open, and at which restaurants.
 *
 * One Redis hash per person: the encrypted Resy login, plus one field per
 * restaurant. Every change touches only its own field, so switching a
 * restaurant (or all of it) off can never be undone by another save that was
 * under way. Without a login in the hash, booking is off.
 */

import { restaurants } from "@/data/restaurants";
import { getRedis, requireRedis } from "@/lib/redis";

export const MAX_BOOKINGS = 8;
const LOGIN = "_login";
const keyFor = (owner: string) => `wolfepack:watch:booking:${owner}`;

const bookable = new Set(
  restaurants.filter((r) => (r.reservationMethod === "resy" || r.reservationMethod === "both") && r.resyVenueId && r.resyUrl).map((r) => r.id),
);

export interface BookingList {
  sealedAuthToken: string;
  restaurantIds: string[];
}

/** Keep only restaurants that can be booked on Resy. */
export function bookableIds(input: unknown): string[] {
  return Array.isArray(input) ? [...new Set(input)].filter((id): id is string => typeof id === "string" && bookable.has(id)) : [];
}

/** null = server-side booking is off. Throws if storage cannot be read. */
export async function getBookingList(owner: string): Promise<BookingList | null> {
  const fields = await getRedis()?.hgetall<Record<string, unknown>>(keyFor(owner));
  const login = fields?.[LOGIN];
  if (!fields || typeof login !== "string") return null;
  return { sealedAuthToken: login, restaurantIds: Object.keys(fields).filter((f) => f !== LOGIN && bookable.has(f)).sort() };
}

export async function startBooking(owner: string, sealedAuthToken: string, restaurantIds: string[]): Promise<void> {
  await stopBooking(owner);
  await requireRedis().hset(keyFor(owner), { [LOGIN]: sealedAuthToken, ...Object.fromEntries(restaurantIds.map((id) => [id, 1])) });
}

export async function stopBooking(owner: string): Promise<void> {
  await requireRedis().del(keyFor(owner));
}

export async function addBookings(owner: string, ids: string[]): Promise<void> {
  if (ids.length > 0) await requireRedis().hset(keyFor(owner), Object.fromEntries(ids.map((id) => [id, 1])));
}

export async function removeBookings(owner: string, ids: string[]): Promise<void> {
  if (ids.length > 0) await requireRedis().hdel(keyFor(owner), ...ids);
}
