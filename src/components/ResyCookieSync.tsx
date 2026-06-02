"use client";

import { useState, useEffect, useRef } from "react";

// Runs on resy.com: captures cookies + localStorage, injects a floating overlay
// with a textarea so the user can select-all and copy without prompt() size limits.
// No fetch() — avoids resy.com's CSP connect-src restrictions entirely.
const SYNC_SCRIPT =
  `(function(){` +
  `var c=document.cookie,l={};` +
  `try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);l[k]=localStorage.getItem(k);}}catch(e){}` +
  `var p=JSON.stringify({cookies:c,localStorage:l});` +
  `var wrap=document.createElement('div');` +
  `wrap.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:2147483647;display:flex;align-items:center;justify-content:center;';` +
  `var box=document.createElement('div');` +
  `box.style.cssText='background:#fff;border-radius:12px;padding:20px;width:520px;max-width:92vw;box-shadow:0 8px 32px rgba(0,0,0,.3);font-family:sans-serif;';` +
  `box.innerHTML='<div style="font-weight:700;font-size:15px;margin-bottom:4px">HopeYeats Cookie Sync</div><div style="font-size:12px;color:#666;margin-bottom:10px">Select all → Copy → paste into HopeYeats</div>';` +
  `var ta=document.createElement('textarea');` +
  `ta.value=p;ta.style.cssText='width:100%;height:110px;font-size:9px;font-family:monospace;border:1px solid #ddd;border-radius:6px;padding:8px;box-sizing:border-box;resize:none;';` +
  `var row=document.createElement('div');row.style.cssText='display:flex;gap:8px;margin-top:10px;';` +
  `var btn=document.createElement('button');` +
  `btn.textContent='Copy All';` +
  `btn.style.cssText='flex:1;background:#111;color:#fff;border:none;padding:9px;border-radius:7px;cursor:pointer;font-size:13px;font-weight:600;';` +
  `btn.onclick=function(){ta.select();try{navigator.clipboard.writeText(p).catch(function(){document.execCommand('copy');});}catch(e){document.execCommand('copy');}btn.textContent='Copied!';btn.style.background='#16a34a';};` +
  `var cl=document.createElement('button');` +
  `cl.textContent='Close';` +
  `cl.style.cssText='padding:9px 16px;border:1px solid #ddd;border-radius:7px;cursor:pointer;background:#fff;font-size:13px;';` +
  `cl.onclick=function(){document.body.removeChild(wrap);};` +
  `row.appendChild(btn);row.appendChild(cl);` +
  `box.appendChild(ta);box.appendChild(row);` +
  `wrap.appendChild(box);document.body.appendChild(wrap);` +
  `ta.select();` +
  `})();`;

interface Props {
  open: boolean;
  onClose: () => void;
}

export default function ResyCookieSync({ open, onClose }: Props) {
  const [synced, setSynced] = useState(false);
  const [cookieCount, setCookieCount] = useState(0);
  const [copied, setCopied] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pasteError, setPasteError] = useState("");
  const bookmarkletRef = useRef<HTMLAnchorElement>(null);

  // Set bookmarklet href — bypasses React's javascript: protocol sanitization
  useEffect(() => {
    if (bookmarkletRef.current) {
      bookmarkletRef.current.setAttribute("href", `javascript:${SYNC_SCRIPT}`);
    }
  }, [open]);

  // Open resy.com when modal opens
  useEffect(() => {
    if (!open) return;
    setSynced(false);
    setPasteValue("");
    setPasteError("");
    window.open("https://resy.com", "_blank");
  }, [open]);

  async function handleSubmit() {
    setPasteError("");
    let parsed: { cookies: string; localStorage: Record<string, string> };
    try {
      parsed = JSON.parse(pasteValue.trim());
      if (typeof parsed.cookies !== "string") throw new Error("missing cookies");
    } catch {
      setPasteError("Invalid data — copy the full text from the prompt dialog.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/resy-cookies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies: parsed.cookies, localStorage: parsed.localStorage ?? {} }),
      });
      const data = await res.json() as { ok: boolean; count?: number; error?: string };
      if (data.ok) {
        setSynced(true);
        setCookieCount(data.count ?? 0);
      } else {
        setPasteError(data.error ?? "Sync failed");
      }
    } catch (e) {
      setPasteError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />

      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-5">
        {/* Header */}
        <div className="flex items-center justify-between">
          <h2 className="font-serif text-lg text-charcoal">Sync Resy Session</h2>
          <button onClick={onClose} className="text-stone-400 hover:text-stone-600 text-lg leading-none">×</button>
        </div>

        {synced ? (
          /* ── Success state ── */
          <div className="text-center space-y-3 py-2">
            <div className="text-5xl">✓</div>
            <p className="font-medium text-emerald-700 text-lg">{cookieCount} cookies synced</p>
            <p className="text-sm text-stone-500 leading-relaxed">
              Your Resy session cookies are now active for notify requests. They expire in 24 hours.
            </p>
            <button
              onClick={onClose}
              className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors"
            >
              Done
            </button>
          </div>
        ) : (
          /* ── Waiting state ── */
          <>
            {/* Step 1 */}
            <div className="flex items-start gap-3 text-sm">
              <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">1</span>
              <span className="text-stone-600">Resy opened in a new tab — make sure you&apos;re logged in, then come back here.</span>
            </div>

            {/* Step 2 — bookmarklet or console */}
            <div className="space-y-2">
              <div className="flex items-start gap-3 text-sm">
                <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">2</span>
                <span className="text-stone-600">On the Resy tab, open the browser Console (F12 → Console), paste this script, and press Enter — a copy box will appear:</span>
              </div>
              <div className="ml-8 space-y-1.5">
                <div className="relative">
                  <pre className="bg-stone-50 rounded-lg p-3 text-[9px] font-mono text-stone-600 overflow-x-auto whitespace-pre-wrap break-all leading-relaxed max-h-16">
                    {SYNC_SCRIPT}
                  </pre>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(SYNC_SCRIPT);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    }}
                    className="absolute top-2 right-2 text-[10px] bg-white border border-stone-200 rounded px-2 py-1 hover:bg-stone-50 transition-colors"
                  >
                    {copied ? "✓" : "Copy"}
                  </button>
                </div>
                <p className="text-[10px] text-stone-400">Or drag the bookmarklet to your bar and click it on the Resy tab:</p>
                <a
                  ref={bookmarkletRef}
                  href="#"
                  draggable
                  onClick={(e) => e.preventDefault()}
                  className="inline-flex items-center gap-2 px-3 py-2 bg-amber-50 border-2 border-dashed border-amber-300 rounded-xl text-xs font-medium text-charcoal cursor-grab active:cursor-grabbing hover:bg-amber-100 transition-colors select-none"
                >
                  🔗 Sync to HopeYeats
                </a>
              </div>
            </div>

            {/* Step 3 — paste result */}
            <div className="space-y-2">
              <div className="flex items-start gap-3 text-sm">
                <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">3</span>
                <span className="text-stone-600">Click <strong>Copy All</strong> in the overlay, then paste it below:</span>
              </div>
              <div className="ml-8 space-y-2">
                <textarea
                  value={pasteValue}
                  onChange={(e) => setPasteValue(e.target.value)}
                  placeholder='Paste the copied text here…'
                  rows={3}
                  className="w-full text-[10px] font-mono border border-stone-200 rounded-lg p-2 resize-none focus:outline-none focus:ring-2 focus:ring-charcoal/20 placeholder-stone-300"
                />
                {pasteError && (
                  <p className="text-[11px] text-red-500">{pasteError}</p>
                )}
                <button
                  onClick={handleSubmit}
                  disabled={submitting || !pasteValue.trim()}
                  className="w-full py-2 bg-charcoal text-white rounded-xl text-sm font-medium disabled:opacity-40 hover:bg-charcoal/90 transition-colors"
                >
                  {submitting ? "Syncing…" : "Sync Cookies"}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
