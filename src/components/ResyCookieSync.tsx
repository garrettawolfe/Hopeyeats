"use client";

import { useEffect, useId, useRef, useState } from "react";
import { apiFetch } from "@/lib/clientApi";

// Run in the resy.com console: copies document.cookie to the clipboard (or shows it to copy).
const COPY_SCRIPT = `copy(document.cookie); console.log("Copied " + document.cookie.split(";").length + " cookies — paste them into HopeYeats.");`;

interface Props {
  open: boolean;
  onClose: () => void;
}

/**
 * Optional: save the cookies the user's browser holds for resy.com, to be sent
 * along with "Notify Me" requests. Copy-and-paste only, so nothing here needs
 * cross-site access.
 */
export default function ResyCookieSync({ open, onClose }: Props) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  // A ref, because the parent passes a new function each render and re-running the effect would wipe the paste.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPaste("");
    setMessage(null);
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    let cookies = paste.trim();
    if (cookies.startsWith("{")) {
      try {
        const parsed = JSON.parse(cookies) as { cookies?: unknown };
        if (typeof parsed.cookies !== "string") throw new Error("missing");
        cookies = parsed.cookies;
      } catch {
        setMessage({ ok: false, text: "That does not look like cookie text. Paste the output of document.cookie." });
        return;
      }
    }
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiFetch("/api/resy-cookies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; count?: number; error?: string };
      if (res.ok && data.ok) {
        setMessage({ ok: true, text: `Saved ${data.count} cookies for 24 hours.` });
        setPaste("");
      } else {
        setMessage({ ok: false, text: data.error ?? `Save failed (HTTP ${res.status}).` });
      }
    } catch {
      setMessage({ ok: false, text: "Network error." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 id={titleId} className="font-serif text-lg text-charcoal">Sync resy.com cookies</h2>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close" className="w-10 h-10 flex items-center justify-center text-stone-600 hover:bg-stone-100 rounded-lg">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <p className="text-xs text-stone-700 leading-relaxed">
          <strong>Optional and unproven.</strong> The cookies your browser holds for resy.com are sent along with &quot;Notify Me&quot; requests from this server, which may make Resy less likely to refuse them.
          A script cannot read HttpOnly cookies, so this is only part of your browser session. It is not needed for monitoring or booking. Kept for 24 hours.
        </p>

        <ol className="text-sm text-stone-700 space-y-3 list-decimal list-inside">
          <li>
            Open <a href="https://resy.com" target="_blank" rel="noopener noreferrer" className="underline font-medium">resy.com</a> in a desktop browser and sign in.
          </li>
          <li>
            Open DevTools → Console, paste this and press Enter:
            <div className="mt-1.5 flex items-start gap-2">
              <code className="flex-1 block bg-stone-100 rounded-lg p-2 text-[11px] break-all">{COPY_SCRIPT}</code>
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(COPY_SCRIPT).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }).catch(() => {})}
                className="shrink-0 px-3 py-2 text-xs border border-stone-300 rounded-lg hover:bg-stone-50"
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </li>
          <li>
            <label htmlFor="resy-cookie-paste">Paste the result here:</label>
            <textarea
              id="resy-cookie-paste"
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              rows={3}
              spellCheck={false}
              className="mt-1.5 w-full text-[11px] font-mono border border-stone-300 rounded-lg p-2 focus:outline-none focus:ring-2 focus:ring-gold/60"
            />
          </li>
        </ol>

        {message && <p role={message.ok ? "status" : "alert"} className={`text-sm ${message.ok ? "text-emerald-700" : "text-red-600"}`}>{message.text}</p>}

        <div className="flex gap-2">
          <button
            type="button"
            onClick={submit}
            disabled={busy || !paste.trim()}
            className="flex-1 py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium disabled:opacity-50 hover:bg-charcoal/90"
          >
            {busy ? "Saving…" : "Save cookies"}
          </button>
          <button type="button" onClick={onClose} className="px-4 py-2.5 border border-stone-300 rounded-xl text-sm">
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
