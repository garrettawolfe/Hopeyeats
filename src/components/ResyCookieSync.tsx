"use client";

import { useState, useEffect, useRef, useCallback } from "react";

// Runs on resy.com: captures document.cookie + localStorage, POSTs to our API
const SYNC_SCRIPT =
  `(function(){` +
  `var c=document.cookie,l={};` +
  `try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);l[k]=localStorage.getItem(k);}}catch(e){}` +
  `fetch('https://hopeyeats.vercel.app/api/resy-cookies',{` +
  `method:'POST',headers:{'Content-Type':'application/json'},` +
  `body:JSON.stringify({cookies:c,localStorage:l})` +
  `}).then(function(r){return r.json();})` +
  `.then(function(d){alert(d.ok?'\\u2713 Synced to HopeYeats! ('+d.count+' cookies)':'Error: '+(d.error||'?'));})` +
  `.catch(function(e){alert('Sync failed: '+e.message);});` +
  `})();`;

interface Props {
  open: boolean;
  onClose: () => void;
}

export default function ResyCookieSync({ open, onClose }: Props) {
  const [synced, setSynced] = useState(false);
  const [cookieCount, setCookieCount] = useState(0);
  const [copied, setCopied] = useState(false);
  const [polling, setPolling] = useState(false);
  const bookmarkletRef = useRef<HTMLAnchorElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const baselineRef = useRef<string | null>(null); // syncedAt before this session opened

  // Set bookmarklet href — bypasses React's javascript: protocol sanitization
  useEffect(() => {
    if (bookmarkletRef.current) {
      bookmarkletRef.current.setAttribute("href", `javascript:${SYNC_SCRIPT}`);
    }
  }, [open]);

  const checkSync = useCallback(async () => {
    try {
      const res = await fetch("/api/resy-cookies");
      const data = await res.json() as { synced: boolean; syncedAt?: string; cookieCount?: number };
      if (data.synced && data.syncedAt && data.syncedAt !== baselineRef.current) {
        setSynced(true);
        setCookieCount(data.cookieCount ?? 0);
        setPolling(false);
      }
    } catch { /* ignore */ }
  }, []);

  // On open: record current sync baseline, open resy.com, start polling
  useEffect(() => {
    if (!open) return;
    setSynced(false);

    // Snapshot current syncedAt so we only fire on a NEW sync
    fetch("/api/resy-cookies")
      .then((r) => r.json())
      .then((d: { synced: boolean; syncedAt?: string }) => { baselineRef.current = d.syncedAt ?? null; })
      .catch(() => { baselineRef.current = null; });

    window.open("https://resy.com", "_blank");
    setPolling(true);
  }, [open]);

  // Poll every 2s while waiting
  useEffect(() => {
    if (!polling) {
      if (pollRef.current) clearInterval(pollRef.current);
      return;
    }
    pollRef.current = setInterval(checkSync, 2000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [polling, checkSync]);

  useEffect(() => {
    if (!open) setPolling(false);
  }, [open]);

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
              <span className="text-stone-600">Resy opened in a new tab — make sure you're logged in, then come back here.</span>
            </div>

            {/* Step 2 — bookmarklet drag */}
            <div className="space-y-2">
              <div className="flex items-start gap-3 text-sm">
                <span className="w-5 h-5 rounded-full bg-charcoal text-white text-xs flex items-center justify-center font-bold flex-shrink-0 mt-0.5">2</span>
                <span className="text-stone-600">Drag this button to your bookmarks bar, then click it on the Resy tab:</span>
              </div>
              <div className="ml-8">
                <a
                  ref={bookmarkletRef}
                  href="#"
                  draggable
                  onClick={(e) => e.preventDefault()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 bg-amber-50 border-2 border-dashed border-amber-300 rounded-xl text-sm font-medium text-charcoal cursor-grab active:cursor-grabbing hover:bg-amber-100 transition-colors select-none"
                >
                  🔗 Sync to HopeYeats
                </a>
                <p className="text-[10px] text-stone-400 mt-1.5">Drag → bookmarks bar → go to Resy tab → click it</p>
              </div>
            </div>

            {/* Divider */}
            <div className="relative">
              <div className="absolute inset-0 flex items-center"><div className="w-full border-t border-stone-100" /></div>
              <div className="relative flex justify-center"><span className="bg-white px-2 text-xs text-stone-400">or paste in Console</span></div>
            </div>

            {/* Console paste */}
            <div className="space-y-2">
              <p className="text-[11px] text-stone-500">Open the Resy tab → F12 → Console tab → paste:</p>
              <div className="relative">
                <pre className="bg-stone-50 rounded-lg p-3 text-[9px] font-mono text-stone-600 overflow-x-auto whitespace-pre-wrap break-all leading-relaxed max-h-20">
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
            </div>

            {/* Polling indicator */}
            <div className="flex items-center gap-2 text-sm text-stone-400 pt-1">
              <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
              </svg>
              Waiting for sync…
            </div>
          </>
        )}
      </div>
    </div>
  );
}
