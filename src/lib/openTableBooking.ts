/** Build an OpenTable booking deep-link.
 *  When rid is known, uses the experiences-availability URL (pre-fills slot).
 *  Falls back to the /r/{slug} page with covers + datetime query params.
 */
export function buildOpenTableBookingUrl(
  slug: string,
  date: string,
  time: string,
  partySize: number,
  rid?: number | null,
): string {
  const datetime = `${date}T${time}:00`;
  if (rid) {
    return (
      `https://www.opentable.com/booking/experiences-availability` +
      `?rid=${rid}&restref=${rid}` +
      `&datetime=${encodeURIComponent(datetime)}` +
      `&covers=${partySize}&lang=en-US`
    );
  }
  // Slug-based fallback — still pre-fills covers and datetime in the booking widget
  return (
    `https://www.opentable.com/r/${slug}` +
    `?covers=${partySize}&dateTime=${encodeURIComponent(datetime)}`
  );
}
