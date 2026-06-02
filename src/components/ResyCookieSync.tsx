"use client";

import { useState, useEffect, useRef } from "react";

// Runs on resy.com: captures cookies + localStorage. Auth token cannot be extracted
// programmatically (stored HTTP-only / in request headers only), so we skip the
// api.resy.com fetch that returns 419. User gets cookies here; token via DevTools separately.
const SYNC_SCRIPT =
  `(function(){` +
  `var c=document.cookie,l={};` +
  `try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);l[k]=localStorage.getItem(k);}}catch(e){}` +
  `var p=JSON.stringify({cookies:c,localStorage:l});` +
  `var wrap=document.createElement('div');` +
  `wrap.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:2147483647;display:flex;align-items:center;justify-content:center;';` +
  `var box=document.createElement('div');` +
  `box.style.cssText='background:#fff;border-radius:12px;padding:20px;width:520px;max-width:92vw;box-shadow:0 8px 32px rgba(0,0,0,.3);font-family:sans-serif;';` +
  `box.innerHTML='<div style="font-weight:700;font-size:15px;margin-bottom:4px">HopeYeats — Session Cookies</div>' +` +
  `'<div style="font-size:12px;color:#78716c;margin-bottom:10px">Click Copy All, then paste into HopeYeats to sync your session cookies.</div>';` +
  `var ta=document.createElement('textarea');` +
  `ta.value=p;ta.style.cssText='width:100%;height:90px;font-size:9px;font-family:monospace;border:1px solid #ddd;border-radius:6px;padding:8px;box-sizing:border-box;resize:none;';` +
  `var row=document.createElement('div');row.style.cssText='display:flex;gap:8px;margin-top:10px;';` +
  `var btn=document.createElement('button');btn.textContent='Copy All';` +
  `btn.style.cssText='flex:1;background:#111;color:#fff;border:none;padding:9px;border-radius:7px;cursor:pointer;font-size:13px;font-weight:600;';` +
  `btn.onclick=function(){ta.select();try{navigator.clipboard.writeText(p).catch(function(){document.execCommand('copy');});}catch(e){document.execCommand('copy');}btn.textContent='Copied!';btn.style.background='#16a34a';};` +
  `var cl=document.createElement('button');cl.textContent='Close';` +
  `cl.style.cssText='padding:9px 16px;border:1px solid #ddd;border-radius:7px;cursor:pointer;background:#fff;font-size:13px;';` +
  `cl.onclick=function(){document.body.removeChild(wrap);};` +
  `row.appendChild(btn);row.appendChild(cl);box.appendChild(ta);box.appendChild(row);wrap.appendChild(box);document.body.appendChild(wrap);ta.select();` +
  `})();`;

interface Props {
  open: boolean;
  onClose: () => void;
  onAuthToken?: (token: string) => Promise<void>;
}

export default function ResyCookieSync({ open, onClose, onAuthToken }: Props) {
  const [phase, setPhase] = useState<"sync" | "token" | "done">("sync");
  const [cookieCount, setCookieCount] = useState(0);
  const [copied, setCopied] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [tokenValue, setTokenValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [tokenSubmitting, setTokenSubmitting] = useState(false);
  const [pasteError, setPasteError] = useState("");
  const [tokenError, setTokenError] = useState("");
  const bookmarkletRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    if (bookmarkletRef.current) {
      bookmarkletRef.current.setAttribute("href", `javascript:${SYNC_SCRIPT}`);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setPhase("sync");
    setPasteValue("");
    setPasteError("");
    setTokenValue("");
    setTokenError("");
    window.open("https://resy.com", "_blank");
  }, [open]);

  async function handleSyncSubmit() {
    setPasteError("");
    let parsed: { cookies: string; localStorage: Record<string, string> };
    try {
      parsed = JSON.parse(pasteValue.trim());
      if (typeof parsed.cookies !== "string") throw new Error("missing cookies");
    } catch {
      setPasteError("Invalid data — click Copy All in the overlay on resy.com, then paste the full text.");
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
      if (!data.ok) { setPasteError(data.error ?? "Sync failed"); return; }
      setCookieCount(data.count ?? 0);
      // Move to token phase if callback provided, otherwise done
      setPhase(onAuthToken ? "token" : "done");
    } catch (e) {
      setPasteError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleTokenSubmit() {
    const token = tokenValue.trim();
    if (!token || !onAuthToken) return;
    setTokenSubmitting(true);
    setTokenError("");
    try {
      await onAuthToken(token);
      setPhase("done");
    } catch (e) {
      setTokenError(e instanceof Error ? e.message : String(e));
    } finally {
      setTokenSubmitting(false);
    }
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />

      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="font-serif text-lg text-charcoal">Sync Resy Session</h2>
          <button onClick={onClose} className="text-stone-400 hover:text-stone-600 text-lg leading-none">×</button>
        </div>

        {phase === "done" && (
          <div className="text-center space-y-3 py-2">
            <div className="text-5xl">✓</div>
            <p className="font-medium text-emerald-700 text-lg">{cookieCount} cookies synced</p>
            <p className="text-sm text-stone-500">Session cookies are active for notify requests. They expire in 24 hours.</p>
            <button onClick={onClose} className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors">
              Done
            </button>
          </div>
        )}

        {phase === "sync" && (
          <>
            {/* Step 1 */}
            <div className="flex items-start gap-3 text-sm">
              <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">1</span>
              <span className="text-stone-600">Resy opened in a new tab — make sure you&apos;re logged in.</span>
            </div>

            {/* Step 2 */}
            <div className="space-y-2">
              <div className="flex items-start gap-3 text-sm">
                <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">2</span>
                <span className="text-stone-600">On the Resy tab: F12 → Console → paste this script → Enter:</span>
              </div>
              <div className="ml-8 space-y-1.5">
                <div className="relative">
                  <pre className="bg-stone-50 rounded-lg p-3 text-[9px] font-mono text-stone-600 overflow-x-auto whitespace-pre-wrap break-all leading-relaxed max-h-16">{SYNC_SCRIPT}</pre>
                  <button
                    onClick={() => { navigator.clipboard.writeText(SYNC_SCRIPT); setCopied(true); setTimeout(() => setCopied(false), 2000); }}
                    className="absolute top-2 right-2 text-[10px] bg-white border border-stone-200 rounded px-2 py-1 hover:bg-stone-50 transition-colors"
                  >
                    {copied ? "✓" : "Copy"}
                  </button>
                </div>
                <p className="text-[10px] text-stone-400">Or drag the bookmarklet:</p>
                <a ref={bookmarkletRef} href="#" draggable onClick={(e) => e.preventDefault()}
                  className="inline-flex items-center gap-2 px-3 py-2 bg-amber-50 border-2 border-dashed border-amber-300 rounded-xl text-xs font-medium text-charcoal cursor-grab active:cursor-grabbing hover:bg-amber-100 transition-colors select-none">
                  🔗 Sync to HopeYeats
                </a>
              </div>
            </div>

            {/* Step 3 */}
            <div className="space-y-2">
              <div className="flex items-start gap-3 text-sm">
                <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">3</span>
                <span className="text-stone-600">Click <strong>Copy All</strong> in the overlay, then paste below:</span>
              </div>
              <div className="ml-8 space-y-2">
                <textarea
                  value={pasteValue}
                  onChange={(e) => setPasteValue(e.target.value)}
                  placeholder="Paste the copied text here…"
                  rows={3}
                  className="w-full text-[10px] font-mono border border-stone-200 rounded-lg p-2 resize-none focus:outline-none focus:ring-2 focus:ring-charcoal/20 placeholder-stone-300"
                />
                {pasteError && <p className="text-[11px] text-red-500">{pasteError}</p>}
                <button
                  onClick={handleSyncSubmit}
                  disabled={submitting || !pasteValue.trim()}
                  className="w-full py-2 bg-charcoal text-white rounded-xl text-sm font-medium disabled:opacity-40 hover:bg-charcoal/90 transition-colors"
                >
                  {submitting ? "Syncing…" : "Sync Cookies"}
                </button>
              </div>
            </div>
          </>
        )}

        {phase === "token" && (
          <>
            <div className="flex items-center gap-2 text-sm">
              <span className="text-emerald-600 font-medium">✓ {cookieCount} cookies saved</span>
            </div>

            <div className="bg-stone-50 rounded-xl p-4 space-y-2">
              <p className="text-sm font-medium text-charcoal">Now connect your Resy account</p>
              <p className="text-[11px] text-stone-500 leading-relaxed">
                Get your auth token from the Resy tab:
              </p>
              <ol className="text-[11px] text-stone-600 space-y-1 list-decimal pl-4">
                <li>F12 → <strong>Network</strong> tab → check <strong>Preserve log</strong></li>
                <li>Click any link on resy.com to trigger a request</li>
                <li>Filter by <code className="bg-stone-200 px-1 rounded">api.resy.com</code></li>
                <li>Click any request → <strong>Headers</strong> → copy <code className="bg-stone-200 px-1 rounded">x-resy-auth-token</code></li>
              </ol>
            </div>

            <div className="space-y-2">
              <textarea
                value={tokenValue}
                onChange={(e) => setTokenValue(e.target.value)}
                placeholder="Paste x-resy-auth-token value here…"
                rows={2}
                className="w-full text-[10px] font-mono border border-stone-200 rounded-lg p-2 resize-none focus:outline-none focus:ring-2 focus:ring-charcoal/20 placeholder-stone-300"
              />
              {tokenError && <p className="text-[11px] text-red-500">{tokenError}</p>}
              <button
                onClick={handleTokenSubmit}
                disabled={tokenSubmitting || !tokenValue.trim()}
                className="w-full py-2 bg-charcoal text-white rounded-xl text-sm font-medium disabled:opacity-40 hover:bg-charcoal/90 transition-colors"
              >
                {tokenSubmitting ? "Connecting…" : "Connect Account"}
              </button>
              <button onClick={() => setPhase("done")} className="w-full py-1.5 text-xs text-stone-400 hover:text-stone-600">
                Skip — I&apos;ll connect later
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
