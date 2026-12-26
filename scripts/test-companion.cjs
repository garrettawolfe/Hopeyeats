/**
 * Loads the real Chrome extension in Chromium against stand-in OpenTable and
 * DoorDash pages and a stand-in app. Needs Playwright (not a project dependency):
 *   node scripts/test-companion.cjs
 * The stand-in pages are guesses at what the real ones look like: this proves the
 * extension's logic, not that it can read today's OpenTable or DoorDash.
 */
const { chromium } = require("playwright");
const http = require("http");
const https = require("https");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ext = path.join(__dirname, "..", "extension");
const KEY = `wpc_${"a".repeat(48)}`;
const D = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const DAY = D(9);

const similar = `<section><h2>Similar restaurants</h2><div><a href="/r/other-place">Other Place</a><div><a href="/booking/x">6:15 PM</a></div></div></section>`;
const ot = (h1, body, extra = "") => `<!doctype html><title>${h1}</title><main><h1>${h1}</h1><aside>
  <button aria-haspopup="listbox" aria-label="Party size selector">4 people</button><button aria-haspopup="dialog" id="d"></button><button aria-haspopup="listbox">8:00 PM</button><div id="s">Finding tables</div></aside>${extra}</main>${similar}
  <script>const q=new URLSearchParams(location.search);const [y,m,d]=(q.get("dateTime")||"2020-01-01").slice(0,10).split("-").map(Number);
  document.getElementById("d").textContent=new Date(y,m-1,d).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"});setTimeout(()=>{document.getElementById("s").innerHTML=${JSON.stringify(body)}},900)</script>`;
const dd = `<!doctype html><title>Pearl Box</title><h1>Pearl Box</h1><a href="/reservations/r/pearlbox">Share</a>
  <select id="p">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${n === 2 ? "selected" : ""}>${n} ${n === 1 ? "person" : "people"}</option>`).join("")}</select>
  <button id="d" aria-haspopup="dialog">Today</button><div id="cal" role="dialog" hidden><h3 id="mon"></h3><button id="nx" aria-label="Next month">&gt;</button><div role="grid" id="g"></div></div><div id="s"></div><button id="r">Reserve now</button>
  <script>const $=(i)=>document.getElementById(i);let cur=new Date();cur=new Date(cur.getFullYear(),cur.getMonth(),1);let day=new Date();
  function cal(){$("mon").textContent=cur.toLocaleDateString("en-US",{month:"long",year:"numeric"});$("g").innerHTML="";const n=new Date(cur.getFullYear(),cur.getMonth()+1,0).getDate();for(let i=1;i<=n;i++){const b=document.createElement("button");b.setAttribute("role","gridcell");b.textContent=i;b.onclick=()=>{day=new Date(cur.getFullYear(),cur.getMonth(),i);$("d").textContent=day.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"});$("cal").hidden=true;times()};$("g").append(b)}}
  function times(){const t=day.toDateString()===new Date().toDateString();$("s").innerHTML="";setTimeout(()=>{$("s").innerHTML=t?"<button>5:00 PM</button>":($("p").value==="4"?"<button>7:15 PM</button><button>9:30 PM</button><button disabled>8:00 PM</button><button>8:30 PM Notify</button>":"<button>6:00 PM</button>")},400)}
  $("d").onclick=()=>{$("cal").hidden=false;cal()};$("nx").onclick=()=>{cur=new Date(cur.getFullYear(),cur.getMonth()+1,1);cal()};$("p").onchange=times;$("r").onclick=()=>{document.title="CLICKED RESERVE"};times()</script>`;
const wall = `<!doctype html><title>Just a moment...</title><p>Verify you are human by pressing and holding.</p>`;
const slot = (t) => `<a href="/booking/details?dateTime=${DAY}T${t}&covers=4" aria-label="Reserve table at ${t}">${((+t.slice(0, 2) + 11) % 12) + 1}:${t.slice(3)} PM</a>`;

const visits = [
  { platform: "opentable", restaurantId: "don-angie", name: "Don Angie", url: `https://www.opentable.com/r/don-angie-new-york?covers=4&dateTime=${DAY}T20%3A00`, expect: { status: "ok", times: ["19:30", "21:00"] } },
  { platform: "opentable", restaurantId: "faux", name: "Faux", url: `https://www.opentable.com/r/faux-new-york?covers=4&dateTime=${DAY}T20%3A00`, expect: { status: "ok", times: [] } },
  { platform: "opentable", restaurantId: "graciela", name: "Graciela", url: `https://www.opentable.com/r/graciela-new-york?covers=4&dateTime=${DAY}T20%3A00`, expect: { status: "unreadable", times: [] } },
  { platform: "doordash", restaurantId: "pearlbox", name: "Pearl Box", url: "https://www.doordash.com/reservations/r/pearlbox", expect: { status: "ok", times: ["19:15", "21:30"] }, alert: true },
  { platform: "doordash", restaurantId: "oresh", name: "Or'esh", url: "https://www.doordash.com/reservations/r/450wbroadway", expect: { status: "blocked", times: [] } },
].map((v) => ({ date: DAY, time: "20:00", partySize: 4, ...v }));
const page = (u) => u.includes("don-angie") ? ot("Don Angie", slot("19:30") + slot("21:00"))
  : u.includes("faux") ? ot("Faux", "At the moment, there's no online availability within 2.5 hours of 8:00 PM.")
  : u.includes("graciela") ? ot("Graciela", "Loading")
  : u.includes("pearlbox") ? dd : wall;

(async () => {
  const got = []; const layouts = []; let i = 0; let badAuth = 0;
  const app = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
      res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "*"); res.setHeader("Content-Type", "application/json");
      if (req.method === "OPTIONS") return res.end();
      if (req.headers.authorization !== `Bearer ${KEY}`) { badAuth++; res.statusCode = 401; return res.end("{}"); }
      if (req.method === "GET") { const { expect, alert, ...next } = visits[i] ?? {}; return res.end(JSON.stringify(visits[i] ? { next } : { next: null, reason: "done" })); }
      const body = JSON.parse(raw);
      if (body.layout) { layouts.push(body); return res.end('{"ok":true}'); }
      got.push(body); const v = visits[i++];
      res.end(JSON.stringify({ ok: true, alerted: v.alert ? 1 : 0, url: v.url }));
    });
  }).listen(0);
  const port = app.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "companion-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`, "-days", "1", "-subj", "/CN=test"], { stdio: "ignore" });
  const sites = https.createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) }, (req, res) => { res.setHeader("Content-Type", "text/html"); res.end(page(req.url.replace("450wbroadway", "wall"))); }).listen(0);
  await new Promise((r) => sites.once("listening", r));
  const ctx = await chromium.launchPersistentContext(path.join(dir, "profile"), { executablePath: process.env.CHROMIUM ?? "/opt/pw-browsers/chromium", headless: false, args: ["--headless=new", "--no-sandbox", "--no-proxy-server", "--ignore-certificate-errors", `--host-resolver-rules=MAP www.opentable.com 127.0.0.1:${sites.address().port},MAP www.doordash.com 127.0.0.1:${sites.address().port}`, `--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${sw.url().split("/")[2]}/options.html`);
  await opts.fill("#key", "nonsense"); await opts.click("#save");
  const refused = await opts.textContent("#status");
  await opts.fill("#key", KEY); await opts.fill("#url", `http://localhost:${port}`); await opts.click("#save");
  const end = Date.now() + 100_000;
  while (got.length < visits.length && Date.now() < end) {
    await opts.waitForTimeout(400);
    // Skip the minute and a half between pages.
    await opts.evaluate(() => { chrome.storage.local.set({ nextAt: 0 }); chrome.runtime.sendMessage("go"); });
  }
  let bad = 0;
  const check = (name, ok, more = "") => { if (!ok) bad++; console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : more}`); };
  visits.forEach((v, n) => {
    const g = got[n] ?? {};
    check(`${v.name}: ${v.expect.status} [${v.expect.times}]`, g.restaurantId === v.restaurantId && g.status === v.expect.status && JSON.stringify(g.times) === JSON.stringify(v.expect.times), JSON.stringify(g));
  });
  check("a wrong key is refused before it is saved", /not a pairing key/.test(refused), refused);
  check("the unreadable page's outline is sent once, masked", layouts.length === 1 && !/Graciela|Other Place/.test(JSON.stringify(layouts)), JSON.stringify(layouts).slice(0, 400));
  const opened = ctx.pages().filter((p) => p.url().includes("pearlbox"));
  await opts.waitForTimeout(500);
  check("the table's page is opened with the date and party chosen", opened.length >= 1 && (await opened.at(-1).$eval("#p", (e) => e.value)) === "4" && !/Today/.test(await opened.at(-1).textContent("#d")), String(opened.length));
  check("nothing pressed Reserve", !(await Promise.all(ctx.pages().map((p) => p.title()))).includes("CLICKED RESERVE"));
  check("the app was always called with the key", badAuth === 0);
  console.log("status:", await opts.textContent("#status"));
  await ctx.close(); app.close(); sites.close(); sites.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
