const $ = (id) => document.getElementById(id);
const DEFAULTS = { url: "https://hopeyeats-production.up.railway.app", key: "", paused: false, openTab: true, status: "Not paired yet.", lastAt: 0 };

async function show() {
  const s = await chrome.storage.local.get(DEFAULTS);
  $("status").textContent = `${s.status}${s.lastAt ? ` Last page at ${new Date(s.lastAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : ""}`;
  return s;
}
show().then((s) => { $("key").value = s.key; $("url").value = s.url; $("openTab").checked = s.openTab; $("paused").checked = s.paused; });
chrome.storage.onChanged.addListener(show);

$("save").addEventListener("click", async () => {
  const key = $("key").value.trim();
  let url;
  try { url = new URL($("url").value.trim()).origin; } catch { $("status").textContent = "That app address is not valid."; return; }
  if (!/^wpc_[0-9a-f]{48}$/.test(key)) { $("status").textContent = "That is not a pairing key. Copy it again from the app."; return; }
  await chrome.storage.local.set({ key, url, openTab: $("openTab").checked, paused: $("paused").checked, status: $("paused").checked ? "Paused." : "Saved. Starting…" });
  chrome.runtime.sendMessage("go");
});
