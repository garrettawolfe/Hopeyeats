import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "WolfePack Eats — Restaurant Reservation Monitor",
  description:
    "Watch hot New York restaurants for open tables and book Resy at the moment reservations drop.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#1C1C1C",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#FAF7F2] font-sans antialiased">
        {children}
      </body>
    </html>
  );
}
