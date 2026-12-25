/** Runs once when the server starts (Next.js convention). */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV !== "production") return;
  const { startBackgroundWatch } = await import("@/lib/backgroundWatch");
  startBackgroundWatch();
}
