import { readPage } from "./reader.js";

/** Between ordinary pages. One page at a time, at the pace of someone browsing. */
const PACE_MS = 80_000;
const PACE_JITTER_MS = 20_000;
/** While a restaurant is releasing its tables. */
const DROP_PACE_MS = 12_000;
const DROP_WINDOW_MS = 3 * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Chrome stops an idle worker after 30 s; asking it something keeps it awake. */
async function waitUntil(at) {
  while (Date.now() < at) {
    await chrome.runtime.getPlatformInfo();
    await sleep(Math.min(at - Date.now(), 15_000));
  }
}

const load = () => chrome.storage.local.get({ url: "https://hopeyeats-production.up.railway.app", key: "", paused: false, openTab: true, windowId: null, tabId: null, nextAt: 0, wakeAt: 0, status: "Not paired yet." });
const save = (x) => chrome.storage.local.set(x);

async function api(cfg, method, body) {
  const res = await fetch(`${cfg.url}/api/companion`, {
    method, credentials: "omit",
    headers: { Authorization: `Bearer ${cfg.key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) throw new Error("The app does not know this key. Pair again in the app's Settings.");
  if (!res.ok) throw new Error(`The app answered with an error (${res.status}).`);
  return res.json();
}

/** Wait until the tab has finished loading a page of the site we sent it to. */
async function loaded(tabId, url, ms = 30_000) {
  const end = Date.now() + ms;
  await sleep(400);
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete" && tab.url && new URL(tab.url).origin === new URL(url).origin) return;
    await sleep(300);
  }
}

/** The companion's own small window, reused for every check. */
async function show(url) {
  const { tabId } = await load();
  if (tabId !== null && (await chrome.tabs.get(tabId).catch(() => null))) {
    await chrome.tabs.update(tabId, { url });
    await loaded(tabId, url);
    return tabId;
  }
  const win = await chrome.windows.create({ url, focused: false, width: 1100, height: 800 });
  const id = win.tabs[0].id;
  await save({ windowId: win.id, tabId: id });
  await loaded(id, url);
  return id;
}

async function read(tabId, visit) {
  const [out] = await chrome.scripting.executeScript({ target: { tabId }, func: readPage, args: [visit] });
  return out?.result ?? { status: "unreadable", times: [] };
}

/** A table opened: put its page in front of the person, date and party already chosen. */
async function present(visit, url) {
  const tab = await chrome.tabs.create({ url, active: true });
  if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  chrome.notifications.create({ type: "basic", iconUrl: "icon.png", title: `${visit.name}: table open`, message: "The page is open in Chrome. Pick your time and finish booking there.", priority: 2 });
  await loaded(tab.id, url);
  await read(tab.id, visit).catch(() => {});
}

const NAMES = { opentable: "OpenTable", doordash: "DoorDash" };
const SAID = { ok: "read", blocked: "asked if a human was there, so it rests for an hour", unreadable: "could not be understood", wrong_page: "showed a different page" };

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    let cfg = await load();
    if (cfg.paused || !cfg.key) return;
    if (Date.now() < cfg.nextAt && !(cfg.wakeAt && Date.now() >= cfg.wakeAt)) return;
    let plan = await api(cfg, "GET");
    while (plan.next) {
      const visit = plan.next;
      const drop = typeof visit.at === "number";
      if (drop) await waitUntil(visit.at);
      const started = Date.now();
      let seen;
      try {
        seen = await read(await show(visit.url), visit);
      } catch {
        // An error page, or the window was closed under us.
        seen = { status: "unreadable", times: [] };
      }
      const { layout, ...result } = seen;
      const base = { platform: visit.platform, restaurantId: visit.restaurantId, date: visit.date, partySize: visit.partySize };
      const answer = await api(cfg, "POST", { ...base, ...result });
      if (layout) await api(cfg, "POST", { name: `${visit.platform}:${result.status.replace("_", "")}`, layout }).catch(() => {});
      await save({ status: `${visit.name}, ${visit.date} on ${NAMES[visit.platform]}: ${SAID[result.status]}${result.status === "ok" ? ` (${result.times.length} time${result.times.length === 1 ? "" : "s"})` : ""}.`, lastAt: Date.now() });
      if (answer.alerted > 0 && cfg.openTab) await present(visit, answer.url || visit.url);
      cfg = await load();
      plan = { next: null, wakeAt: answer.wakeAt };
      if (!drop || cfg.paused || Date.now() > visit.at + DROP_WINDOW_MS) break;
      await waitUntil(started + DROP_PACE_MS);
      plan = await api(cfg, "GET");
      if (typeof plan.next?.at !== "number") break;
    }
    if (plan.reason) await save({ status: plan.reason });
    await save({ nextAt: Date.now() + PACE_MS + Math.random() * PACE_JITTER_MS, wakeAt: plan.wakeAt || 0 });
  } catch (err) {
    await save({ status: err instanceof Error ? err.message : "Something went wrong.", nextAt: Date.now() + 5 * 60_000, wakeAt: 0 });
  } finally {
    running = false;
  }
}

chrome.alarms.onAlarm.addListener(() => void tick());
const arm = () => chrome.alarms.create("tick", { periodInMinutes: 0.5 });
chrome.runtime.onInstalled.addListener(() => { arm(); chrome.runtime.openOptionsPage(); });
chrome.runtime.onStartup.addListener(async () => { arm(); await save({ tabId: null, windowId: null, nextAt: 0 }); });
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener((m) => { if (m === "go") void save({ nextAt: 0 }).then(tick); });
