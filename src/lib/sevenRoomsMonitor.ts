export interface SevenRoomsSlot {
  time: string;
  partySize: number;
  venueId: string;
  date: string;
  token?: string;
}

export async function fetchSevenRoomsAvailability(
  venueId: string,
  date: string,
  partySize: number,
): Promise<SevenRoomsSlot[]> {
  const params = new URLSearchParams({
    venue_id: venueId,
    party_size: String(partySize),
    start_date: date,
    end_date: date,
    start_time: "17:00",
    end_time: "23:00",
    client_id: "widget",
  });

  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: "https://www.sevenrooms.com",
    Referer: "https://www.sevenrooms.com/",
  };

  const res = await fetch(
    `https://api.sevenrooms.com/2_4/availability/widget?${params.toString()}`,
    { headers },
  );
  if (!res.ok) return [];

  const data = await res.json();
  const slots: SevenRoomsSlot[] = [];

  const availabilities =
    (data?.data?.availability ?? data?.availability ?? []) as Array<{
      time_slots?: Array<{ time_iso?: string; token?: string }>;
    }>;

  for (const a of availabilities) {
    for (const slot of a?.time_slots ?? []) {
      if (slot?.time_iso) {
        slots.push({
          time: slot.time_iso.slice(11, 16),
          partySize,
          venueId,
          date,
          token: slot.token,
        });
      }
    }
  }

  return slots;
}
