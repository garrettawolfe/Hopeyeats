export interface OpenTableSlot {
  time: string;
  partySize: number;
  restaurantSlug: string;
  date: string;
  token?: string;
}

// OpenTable uses DataDome bot detection; direct API calls are blocked.
// A residential proxy or DataDome bypass service is required for production use.
export async function fetchOpenTableAvailability(
  restaurantSlug: string,
  date: string,
  partySize: number,
): Promise<OpenTableSlot[]> {
  console.log(
    `[OpenTable] Availability check for ${restaurantSlug} on ${date} — not implemented (DataDome)`,
  );
  return [];
}
