export function buildOpenTableBookingUrl(
  rid: number,
  date: string,
  time: string,
  partySize: number,
): string {
  const datetime = `${date}T${time}:00`;
  return (
    `https://www.opentable.com/booking/experiences-availability` +
    `?rid=${rid}&restref=${rid}` +
    `&datetime=${encodeURIComponent(datetime)}` +
    `&covers=${partySize}&lang=en-US`
  );
}
