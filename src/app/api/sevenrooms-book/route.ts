import { NextResponse } from "next/server";
import { bookSevenRooms } from "@/lib/sevenRoomsBooking";

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    const body = await request.json();
    const { venueId, date, time, partySize, firstName, lastName, email, phone, restaurantName } =
      body as {
        venueId?: string;
        date?: string;
        time?: string;
        partySize?: number;
        firstName?: string;
        lastName?: string;
        email?: string;
        phone?: string;
        restaurantName?: string;
      };

    console.log("[7R-Book] START", { restaurantName, date, time, partySize });

    if (!venueId || !date || !time || !firstName || !email) {
      return NextResponse.json(
        { error: "Missing required fields: venueId, date, time, firstName, email" },
        { status: 400 },
      );
    }

    const result = await bookSevenRooms({
      venueId,
      date,
      time,
      partySize: partySize ?? 4,
      firstName,
      lastName: lastName ?? "",
      email,
      phone: phone ?? "",
    });

    console.log(`[7R-Book] ${result.success ? "DONE" : "ERROR"} in ${Date.now() - t0}ms`, result);
    return NextResponse.json({ ...result, restaurantName, date, time, partySize });
  } catch (err) {
    console.error("[7R-Book] Exception", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
