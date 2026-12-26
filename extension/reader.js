/**
 * Runs inside an OpenTable or DoorDash restaurant page and says which times are
 * on offer for one date and party size. Must stay self-contained: Chrome copies
 * this one function into the page.
 *
 * It only ever clicks the page's date and party-size choices. It never clicks a
 * time or a reserve button, and it never answers a "are you human" check.
 * If it cannot confirm the restaurant, date and party, it says so instead of
 * reporting "no tables".
 */
export async function readPage(visit, waitMs = 15000) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const [year, month, day] = visit.date.split("-").map(Number);
  const target = `${month}-${day}`;
  const squash = (s) => (s || "").replace(/\s+/g, " ").trim();
  const plain = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0";
  };
  const labelOf = (el) => squash(`${el.innerText || el.value || ""} ${el.getAttribute("aria-label") || ""}`);
  const shown = (selector) => [...document.querySelectorAll(selector)].filter(visible);
  const off = (el) => el.disabled || el.getAttribute("aria-disabled") === "true";

  /** Every calendar date named in a text, as "month-day". */
  const datesIn = (text) => {
    const out = [];
    const t = text.toLowerCase();
    for (const m of t.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?!\d|:)/g)) out.push(`${MONTHS.indexOf(m[1]) + 1}-${+m[2]}`);
    for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})/g)) out.push(`${+m[2]}-${+m[3]}`);
    for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g)) out.push(`${+m[1]}-${+m[2]}`);
    const now = new Date();
    if (/\btoday\b/.test(t)) out.push(`${now.getMonth() + 1}-${now.getDate()}`);
    if (/\btomorrow\b/.test(t)) { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1); out.push(`${d.getMonth() + 1}-${d.getDate()}`); }
    return out;
  };
  const partyIn = (text) => {
    const m = text.toLowerCase().match(/\b(\d{1,2})\s*(?:people|persons?|guests?|diners?|covers)\b|\b(?:party(?: size)?(?: of)?|table for|guests?|people)[:\s]+(\d{1,2})\b/);
    return m ? +(m[1] || m[2]) : null;
  };
  const RESERVE = /\b(reserve|book|confirm|complete|checkout|pay|submit|sign|log ?in|notify)\b/i;
  const TIME = /^(?:(?:reserve|book|select)\b[^0-9]{0,40})?(\d{1,2}):(\d{2})\s*([ap])\.?\s?m\b/i;
  const isPicker = (el) => el.matches("select,input,[role=combobox],[aria-haspopup],[aria-expanded]");
  const CLICKABLE = "button,a[href],[role=button],[role=radio],[role=tab],[role=gridcell],[role=option],td[aria-label]";

  // ── Is this the right restaurant, or a wall? ──
  const wall = () => {
    const text = squash(document.body?.innerText).slice(0, 4000);
    const words = /verify (?:that )?you(?:'| a)re (?:a )?human|are you (?:a )?(?:robot|human)|access (?:is |was )?denied|pardon our interruption|unusual (?:traffic|activity)|press (?:&|and) hold|just a moment|attention required/i;
    if (text.length < 2500 && (words.test(document.title) || words.test(text))) return true;
    return shown("#px-captcha,iframe[src*='captcha'],iframe[src*='challenges.cloudflare.com']").some((f) => f.getBoundingClientRect().height > 60) && text.length < 2500;
  };
  const slug = new URL(visit.url).pathname.split("/").pop();
  const rightPlace = () => location.pathname.includes(slug) || [...document.querySelectorAll("h1")].some((h) => { const n = plain(h.innerText); return n.length > 2 && (n.includes(plain(visit.name)) || plain(visit.name).includes(n)); });

  /** Times under another restaurant's card ("similar places") are not ours. */
  const venueOf = (href) => { try { return new URL(href, location.href).pathname.match(/\/(?:reservations\/r|r|store|restaurant\/profile)\/([^/]+)/)?.[1] ?? null; } catch { return null; } };
  const own = new Set([slug, venueOf(location.href)]);
  const foreign = (el) => {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.querySelector?.("h1")) return false;
      const links = n.matches("a[href]") ? [n] : [...n.querySelectorAll("a[href]")];
      if (links.some((a) => { const v = venueOf(a.href); return v && !own.has(v); })) return true;
    }
    return false;
  };

  const slots = () => {
    const out = [];
    for (const el of shown("button,a[href],[role=button],[role=radio]")) {
      if (off(el) || isPicker(el) || el.closest("[role=listbox],select")) continue;
      const m = squash(el.innerText).match(TIME) || squash(el.getAttribute("aria-label")).match(TIME);
      if (!m || /notify|waitlist|wait list|alert|unavailable|sold out/i.test(labelOf(el)) || foreign(el)) continue;
      const hour = (+m[1] % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
      let href = ""; try { href = decodeURIComponent(el.getAttribute("href") || ""); } catch { /* odd link */ }
      out.push({ time: `${String(hour).padStart(2, "0")}:${m[2]}`, dates: [...datesIn(el.getAttribute("aria-label") || ""), ...datesIn(href.replace(/T\d/g, " "))], sure: /reserv|book/i.test(`${labelOf(el)} ${href}`) });
    }
    return out;
  };

  // ── Which date and party does the page show? "yes" | "no" | "unknown" ──
  const dateControls = () => shown("button,select,input,[role=combobox],[role=button],[role=tab],[role=radio],[aria-haspopup]").filter((el) => !TIME.test(squash(el.innerText)) && datesIn(labelOf(el)).length > 0);
  const chosen = (el) => ["aria-selected", "aria-pressed", "aria-checked"].some((a) => el.getAttribute(a) === "true") || (el.getAttribute("aria-current") || "false") !== "false";
  const dateState = (found) => {
    const fromSlots = found.flatMap((s) => s.dates);
    if (fromSlots.length > 0) return fromSlots.every((d) => d === target) ? "yes" : "no";
    const controls = dateControls();
    const picked = controls.filter(chosen);
    const say = picked.length > 0 ? picked : controls.filter(isPicker).length > 0 ? controls.filter(isPicker) : controls.length === 1 ? controls : [];
    if (say.length > 0) return say.some((el) => datesIn(labelOf(el)).includes(target)) ? "yes" : "no";
    return /[?&]dateTime=/.test(location.search) && decodeURIComponent(location.search).includes(visit.date) ? "yes" : "unknown";
  };
  const partyControls = () => shown("button,select,input,[role=combobox],[role=button],[aria-haspopup]").map((el) => ({ el, n: el.tagName === "SELECT" ? partyIn(squash(el.selectedOptions[0]?.innerText)) : partyIn(labelOf(el)) })).filter((c) => c.n !== null);
  const partyState = () => {
    const all = partyControls();
    if (all.length > 0) return all.some((c) => c.n === visit.partySize) ? "yes" : "no";
    return new URLSearchParams(location.search).get("covers") === String(visit.partySize) ? "yes" : "unknown";
  };

  // ── Choose the date and the party, the way a person would ──
  const choice = (test) => shown(CLICKABLE).find((el) => !off(el) && !isPicker(el) && !RESERVE.test(labelOf(el)) && !TIME.test(squash(el.innerText)) && test(el));
  const pickSelect = (test) => {
    for (const s of shown("select")) {
      const o = [...s.options].find((x) => test(squash(x.innerText)));
      if (o) { s.value = o.value; s.dispatchEvent(new Event("input", { bubbles: true })); s.dispatchEvent(new Event("change", { bubbles: true })); return true; }
    }
    return false;
  };
  const calendarDay = () => {
    const title = shown("h2,h3,h4,caption,[role=heading],[aria-live],div,span").some((el) => el.childElementCount === 0 && new RegExp(`^${MONTHS[month - 1]}[a-z]* ${year}$`, "i").test(squash(el.innerText)));
    return title ? choice((el) => squash(el.innerText) === String(day) && el.closest("table,[role=grid],[role=dialog],[role=application]")) : undefined;
  };
  const chooseDate = async () => {
    const isIt = (el) => { const d = datesIn(labelOf(el)); return d.length === 1 && d[0] === target; };
    if (pickSelect((t) => datesIn(t).includes(target))) return;
    let hit = choice(isIt);
    if (!hit) {
      const opener = dateControls().find((el) => isPicker(el) && el.tagName !== "SELECT") || (dateControls().length === 1 ? dateControls()[0] : null);
      if (opener) { opener.click(); await sleep(700); }
      for (let i = 0; i < 3 && !(hit = choice(isIt) || calendarDay()); i++) {
        const next = shown("button,[role=button]").find((el) => /^next( month)?$|next month/i.test(labelOf(el)) && !off(el));
        if (!next) break;
        next.click(); await sleep(500);
      }
    }
    if (hit) { hit.click(); await sleep(1200); }
  };
  const chooseParty = async () => {
    const isIt = (t) => partyIn(t) === visit.partySize || t === String(visit.partySize);
    if (pickSelect((t) => partyIn(t) === visit.partySize)) { await sleep(1200); return; }
    const opener = partyControls().find((c) => isPicker(c.el))?.el || partyControls()[0]?.el;
    if (opener) { opener.click(); await sleep(600); }
    const hit = choice((el) => el !== opener && isIt(squash(el.innerText)));
    if (hit) { hit.click(); await sleep(1200); }
  };

  /** What the page is built from, with every word that is not about dates, times or parties masked. */
  const outline = () => {
    const keep = /^(?:\d{1,2}|jan\w*|feb\w*|mar(?:ch)?|apr\w*|may|june?|july?|aug\w*|sept?\w*|oct\w*|nov\w*|dec\w*|mon\w*|tue\w*|wed\w*|thu\w*|fri\w*|sat\w*|sun\w*|today|tomorrow|[ap]m|people|persons?|guests?|party|size|of|for|table|tables|tonight|date|time|times|reserve|reservation|reservations|book|find|select|notify|me|alert|waitlist|no|not|available|availability|unavailable|full|fully|booked|sold|out|next|previous|month|online)$/i;
    const mask = (s) => squash(s).slice(0, 80).replace(/[\p{L}\p{N}]+/gu, (w) => (keep.test(w) ? w : "x"));
    return {
      path: location.pathname.replace(/\d{5,}/g, "#"), params: [...new URLSearchParams(location.search).keys()], h1: rightPlace(),
      items: shown("button,a[href],select,input,[role=button],[role=combobox],[role=option],[role=radio],[role=gridcell],h2,h3").slice(0, 160).map((el) => ({
        tag: el.tagName.toLowerCase(), text: mask(el.innerText), label: mask(el.getAttribute("aria-label")),
        at: [...el.attributes].filter((a) => /^(role|type|data-test|data-testid|data-anchor-id|aria-(haspopup|expanded|selected|pressed|checked|disabled|current))$/.test(a.name)).map((a) => `${a.name}=${a.value.slice(0, 40).replace(/\d{5,}/g, "#")}`),
      })),
    };
  };

  const NONE = /no (?:online )?(?:availability|tables|times|reservations)|(?:isn't|not|aren't) (?:any )?(?:online )?availab|fully booked|sold out|notify me|get notified/i;
  const end = Date.now() + waitMs;
  let last = null; let triedDate = 0; let triedParty = 0; let place = false;
  for (;;) {
    if (wall()) return { status: "blocked", times: [] };
    place = rightPlace();
    if (place) {
      const found = slots();
      const date = dateState(found);
      const party = partyState();
      if (party !== "yes" && triedParty < 2 && partyControls().length > 0) { triedParty++; last = null; await chooseParty(); continue; }
      if (date !== "yes" && triedDate < 2 && dateControls().length > 0) { triedDate++; last = null; await chooseDate(); continue; }
      if (date === "yes" && party === "yes" && found.length > 0) {
        const none = NONE.test(squash(document.body.innerText));
        // One bare time equal to the time asked for is the page's time picker, not a table.
        const real = found.length === 1 && !found[0].sure && found[0].time === visit.time ? [] : found;
        const times = [...new Set(real.map((s) => s.time))].sort();
        if (times.length > 0) {
          if (last === times.join()) return { status: "ok", times };
          last = times.join();
        } else if (none && Date.now() > end) return { status: "ok", times: [] };
      } else if (date === "yes" && party === "yes" && Date.now() > end && NONE.test(squash(document.body.innerText))) return { status: "ok", times: [] };
    }
    if (Date.now() > end) return { status: place ? "unreadable" : "wrong_page", times: [], layout: outline() };
    await sleep(700);
  }
}
