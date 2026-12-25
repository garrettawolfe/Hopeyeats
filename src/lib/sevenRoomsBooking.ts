export interface SevenRoomsBookingRequest {
  venueId: string;
  date: string;
  time: string;
  partySize: number;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export interface SevenRoomsBookingResult {
  success: boolean;
  reservationId?: string;
  error?: string;
}

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export async function bookSevenRooms(
  req: SevenRoomsBookingRequest,
): Promise<SevenRoomsBookingResult> {
  try {
    const res = await fetch("https://www.sevenrooms.com/api-yoa/reservations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        Referer: `https://www.sevenrooms.com/reservations/${req.venueId}`,
        "x-origin": "https://www.sevenrooms.com",
        "x-requested-with": "XMLHttpRequest",
        Accept: "application/json",
      },
      body: JSON.stringify({
        venue: req.venueId,
        arrival_time: req.time,
        party_size: req.partySize,
        day: req.date,
        first_name: req.firstName,
        last_name: req.lastName,
        email: req.email,
        phone_number: req.phone.replace(/\D/g, ""),
        country_code: "US",
        channel: "SEVENROOMS_SEARCH",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && (data?.id || data?.reservation_id || data?.status === "booked")) {
      return {
        success: true,
        reservationId: data.id ?? data.reservation_id ?? "confirmed",
      };
    }
    return {
      success: false,
      error: data?.error_message ?? data?.message ?? data?.error ?? `HTTP ${res.status}`,
    };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}
