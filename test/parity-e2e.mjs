// Live check of the pointer, typing, frame, screenshot and batch behaviour against the real add-on, in a throwaway
// Firefox profile (web-ext run). The test page is served locally; nothing leaves this computer.
// Usage: node parity-e2e.mjs <empty scratch dir>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scratch = process.argv[2];
if (!scratch) { console.error("usage: node parity-e2e.mjs <empty scratch dir>"); process.exit(2); }
const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = path.join(here, "..", "plugin", "server", "bridge.js");
const CODE = "e2e-test-token-not-real";
const BRIDGE_PORT = "18766";
const PAGE_PORT = 18801;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, cond, info = "") => { results.push(!!cond); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${info ? "  (" + String(info).replace(/\s+/g, " ").slice(0, 220) + ")" : ""}`); };
const txt = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

// ---- test pages ----
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Parity test</title>
<style>body{font:14px sans-serif;margin:8px} .row{margin:6px 0} #sel{position:relative;width:200px;height:30px;border:1px solid #888}
#sel input{width:190px;height:24px;border:0} #sel .item{position:absolute;inset:0;line-height:30px;padding-left:6px;background:#fff}
#cover{position:absolute;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.2)} #coverbox{position:relative;width:220px;height:34px}
#track{position:relative;width:300px;height:20px;background:#ddd} #knob{position:absolute;left:0;top:0;width:20px;height:20px;background:#36c}
#drop{width:120px;height:40px;border:2px dashed #888;display:inline-block}</style></head><body>
<div id="log">log:</div>
<div class="row"><div id="sel"><span><input id="selin" role="combobox" aria-label="Floor" readonly></span><span class="item" id="selitem">Pick a floor</span></div>
  <div id="dd" hidden><div role="option" class="opt">Floor A</div><div role="option" class="opt">Floor B</div></div></div>
<div class="row"><input id="passScore" name="passScore" aria-label="Pass score"> <input name="expiryDate" aria-label="Expiry date">
  <input name="cardnumber" aria-label="Card number"> <input type="password" aria-label="Secret"></div>
<div class="row"><input id="_r_1c_" type="search" autocomplete="new-password" role="combobox" aria-expanded="false" aria-haspopup="listbox" aria-autocomplete="list" readonly title="Lib search"> <input type="search" autocomplete="off" role="combobox" title="Plain search"> <input type="text" autocomplete="new-password" title="Shown secret"></div>
<div class="row"><input id="full" aria-label="Prefilled" value="old text here"> <button id="mod">Modifier button</button> <span id="hov">Hover zone</span></div>
<div class="row" id="coverbox"><button id="under">Covered button</button><div id="cover" title="Overlay layer"></div></div>
<div class="row"><div id="track"><div id="knob" title="Knob"></div></div></div>
<div class="row"><span id="chip" draggable="true">Drag chip</span> <span id="drop" title="Drop zone"></span></div>
<div class="row"><button id="late">Load late content</button> <a id="nav" href="/page2">Go to page two</a> <button id="count">Counter</button></div>
<div class="row"><iframe id="fr" title="Other-site frame" src="http://localhost:${PAGE_PORT}/frame" width="320" height="90"></iframe></div>
<div style="height:1600px"></div><button id="far">Far away button</button>
<div class="row" id="stickybox" style="height:120px;overflow:auto;border:1px solid #888;width:260px"><div style="position:sticky;top:0;height:40px;background:#ccd" title="Sticky bar">bar</div><div style="height:30px"></div><button id="understicky" style="height:20px;display:block">Sticky target</button><div style="height:400px"></div></div>
<script>
document.getElementById("stickybox").scrollTop = 45;
document.getElementById("understicky").addEventListener("click", () => log("sticky-clicked"));
const log = (s) => { document.getElementById("log").textContent += " " + s; };
const sel = document.getElementById("sel"), dd = document.getElementById("dd");
// Like a component-library select: the visible label lies over the input, and the list opens on mousedown on the label.
sel.addEventListener("mousedown", (e) => { if (e.target.id === "selitem") { e.preventDefault(); dd.hidden = !dd.hidden; log("select-open"); } });
dd.addEventListener("mousedown", (e) => e.preventDefault());
dd.addEventListener("click", (e) => { if (e.target.classList.contains("opt")) { document.getElementById("selitem").textContent = e.target.textContent; dd.hidden = true; log("picked"); } });
// A field that accepts digits only, enforced the way frameworks do it: by cancelling beforeinput.
document.getElementById("passScore").addEventListener("beforeinput", (e) => { if (e.data && /\\D/.test(e.data)) e.preventDefault(); });
document.getElementById("mod").addEventListener("click", (e) => log("mod:" + (e.ctrlKey ? "ctrl" : "") + (e.shiftKey ? "shift" : "")));
document.getElementById("hov").addEventListener("mouseover", () => log("hovered"));
document.getElementById("under").addEventListener("click", () => log("under-clicked"));
document.getElementById("cover").addEventListener("click", () => log("cover-clicked"));
let n = 0; document.getElementById("count").addEventListener("click", () => { document.getElementById("count").textContent = "Counter " + (++n); });
const knob = document.getElementById("knob"); let startX = null;
knob.addEventListener("mousedown", (e) => { startX = e.clientX; });
document.addEventListener("mousemove", (e) => { if (startX != null && e.buttons === 1) knob.style.left = Math.max(0, e.clientX - startX) + "px"; });
document.addEventListener("mouseup", () => { if (startX != null) { log("knob:" + parseInt(knob.style.left || "0", 10)); startX = null; } });
const chip = document.getElementById("chip"), drop = document.getElementById("drop");
chip.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", "chip-data"));
drop.addEventListener("dragover", (e) => e.preventDefault());
drop.addEventListener("drop", (e) => { e.preventDefault(); log("dropped:" + e.dataTransfer.getData("text/plain")); });
document.getElementById("late").addEventListener("click", () => { [100, 250, 400].forEach((ms, i) => setTimeout(() => log(i === 2 ? "LATE-DONE" : "late" + i), ms)); });
document.getElementById("far").addEventListener("click", () => log("far-clicked"));
</script></body></html>`;
const frame = `<!doctype html><html><body style="margin:4px;font:14px sans-serif"><button id="fb">Frame button</button>
<input id="fi" aria-label="Frame field"><div id="fo">frame idle</div>
<script>document.getElementById("fb").addEventListener("click", () => { document.getElementById("fo").textContent = "frame clicked " + document.getElementById("fi").value; });</script></body></html>`;
const srv = http.createServer((q, s) => {
  if (q.url.startsWith("/api/")) {
    // echoes what arrived, so the request tool's checks can see it
    let b = "";
    q.on("data", (c) => { b += c; });
    q.on("end", () => {
      if (q.url.startsWith("/api/away")) { s.writeHead(302, { Location: `http://localhost:${PAGE_PORT}/api/echo`, "Access-Control-Allow-Origin": "*" }); s.end(); return; }
      s.writeHead(q.url.startsWith("/api/missing") ? 404 : 200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      s.end(JSON.stringify({ method: q.method, url: q.url, body: b, type: q.headers["content-type"] || "", custom: q.headers["x-test"] || "", cookie: q.headers.cookie || "" }));
    });
    return;
  }
  s.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": ["sid=parity; HttpOnly", "csrf=tok%3D1"] });
  s.end(q.url.startsWith("/frame") ? frame : q.url.startsWith("/page2") ? "<title>Page two</title><h1>PAGE TWO ARRIVED</h1>" : page);
});
await new Promise((r) => srv.listen(PAGE_PORT, "127.0.0.1", r));

// ---- a copy of the add-on that connects to this test's bridge, in an empty profile ----
const extDir = path.join(scratch, "ext"), profDir = path.join(scratch, "profile");
fs.cpSync(path.join(here, "..", "extension"), extDir, { recursive: true });
fs.writeFileSync(path.join(extDir, "local-config.json"), JSON.stringify({ token: CODE, port: Number(BRIDGE_PORT), enabled: true }));
fs.mkdirSync(profDir, { recursive: true });
const wx = spawn("npx", ["--yes", "web-ext", "run", "--source-dir", extDir, "--firefox-profile", profDir, "--no-reload",
  "--firefox", "\"C:/Program Files/Mozilla Firefox/firefox.exe\"", "--start-url", "about:blank"], { stdio: ["ignore", "pipe", "pipe"], shell: true });
const wxLog = fs.createWriteStream(path.join(scratch, "web-ext.log"));
wx.stdout.pipe(wxLog); wx.stderr.pipe(wxLog);
const cleanup = () => {
  try { execSync(`taskkill /PID ${wx.pid} /T /F`, { stdio: "ignore" }); } catch {}
  // web-ext's Firefox can outlive its parent; only instances started with web-ext's debugger flag are touched.
  try { execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='firefox.exe'\\" | Where-Object { $_.CommandLine -match 'start-debugger-server' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F }"`, { stdio: "ignore" }); } catch {}
};
const watchdog = setTimeout(() => { console.log("FAIL  overall timeout"); cleanup(); process.exit(2); }, 240000);

const client = new Client({ name: "parity", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [bridge],
  env: { ...process.env, FF_BRIDGE_PORT: BRIDGE_PORT, FF_BRIDGE_TOKEN: CODE }, stderr: "ignore" }));
const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 40000 });

try {
  let r, ok = false;
  for (let i = 0; i < 120 && !ok; i++) { r = await call("tabs_list"); ok = !r.isError; if (!ok) await sleep(500); }
  if (!ok) throw new Error("the add-on never connected: " + txt(r));
  r = await call("tab_open", { url: `http://127.0.0.1:${PAGE_PORT}/` });
  const tabId = JSON.parse(txt(r)).tabId;
  const refOf = async (query) => (txt(await call("find", { query, tabId })).match(/\[(f?\d*r\d+)\]/) || [])[1];
  const logText = async () => (txt(await call("get_page_text", { tabId })).match(/log:[^\n]*/) || [""])[0];

  // --- pointer goes to what is on top ---
  r = await call("click", { ref: await refOf("Floor"), tabId });
  check("select: clicking the hidden input's ref opens the list (the label on top gets the mousedown)", /select-open/.test(await logText()), txt(r));
  r = await call("click", { ref: await refOf("Floor B"), tabId });
  check("select: clicking an option picks it", /picked/.test(await logText()) && /Floor B/.test(txt(await call("read_page", { tabId, filter: "all" }))), txt(r));
  r = await call("click", { ref: await refOf("Covered button"), tabId });
  let lg = await logText();
  check("covered element: the overlay gets the click, and the reply says so", /cover-clicked/.test(lg) && !/under-clicked/.test(lg) && /lies on top of ref/.test(txt(r)), txt(r));
  r = await call("click", { ref: await refOf("Modifier button"), modifiers: "ctrl+shift", tabId });
  check("click with modifiers", /mod:ctrlshift/.test(await logText()), txt(r));
  r = await call("hover", { ref: await refOf("Hover zone"), tabId });
  check("hover fires mouseover", !r.isError && /hovered/.test(await logText()), txt(r));

  r = await call("click", { ref: await refOf("Sticky target"), tabId });
  check("sticky header: a ref hidden under a sticky bar is moved clear of it and gets the click", /sticky-clicked/.test(await logText()) && !/lies on top of ref/.test(txt(r)), txt(r));
  r = await call("batch", { actions: [{ name: "find", arguments: { query: "Sticky target", tabId } }, { name: "find", arguments: { query: "Sticky bar", tabId } }] });
  check("batch: text results come as one block with a line per step", r.content.length === 1 && /\n\[2\/2\] find:/.test(txt(r)), JSON.stringify(r.content).slice(0, 160));
  // --- typing ---
  r = await call("type", { ref: await refOf("Pass score"), text: "8a5", tabId });
  const tree = txt(await call("read_page", { tabId }));
  check("type: a field named passScore isn't treated as a password field", !r.isError, txt(r));
  check("type: the page's own input filter is respected (beforeinput cancelled for 'a')", /"Pass score" \(85\)/.test(tree), tree.split("\n").find((l) => /Pass score/.test(l)));
  r = await call("type", { ref: await refOf("Pass score"), text: "7", replace: true, tabId });
  check("type: replace swaps the field's content", !r.isError && /"Pass score" \(7\)/.test(txt(await call("read_page", { tabId }))), txt(r));
  r = await call("type", { ref: await refOf("Pass score"), text: "", replace: true, tabId });
  check("type: replace with empty text clears the field", !r.isError && !/"Pass score" \(/.test(txt(await call("read_page", { tabId }))), txt(r));
  r = await call("type", { ref: await refOf("Lib search"), text: "", tabId });
  check("type: a component-library select input (type=search, readonly, combobox) isn't treated as sensitive", !r.isError, txt(r));
  r = await call("type", { ref: await refOf("Shown secret"), text: "x", tabId });
  check("type: a text field with autocomplete=new-password (a revealed password) is still refused", r.isError && /new-password/.test(txt(r)), txt(r));
  r = await call("type", { ref: await refOf("Plain search"), text: "q", tabId });
  check("type: a plain search box isn't treated as sensitive", !r.isError, txt(r));
  r = await call("type", { ref: await refOf("Expiry date"), text: "2027", tabId });
  check("type: expiryDate field allowed", !r.isError, txt(r));
  r = await call("type", { ref: await refOf("Card number"), text: "4111", tabId });
  check("type: card-number field still refused", r.isError, txt(r));
  r = await call("type", { ref: await refOf("Secret"), text: "x", tabId });
  check("type: password field still refused", r.isError && /disabled/.test(txt(r)), txt(r));
  const pre = await refOf("Prefilled");
  r = await call("batch", { actions: [
    { name: "click", arguments: { ref: pre, clicks: 3, tabId } },
    { name: "type", arguments: { text: "new", tabId } },
    { name: "read_page", arguments: { tabId } },
  ] });
  check("batch: triple-click selects the field, typing replaces it, read_page shows it", !r.isError && r.content.length === 1 && /"Prefilled" \(new\)/.test(txt(r)), txt(r).slice(0, 200));
  r = await call("batch", { actions: [{ name: "click", arguments: { ref: "r99999", tabId } }, { name: "wait", arguments: { seconds: 5 } }] });
  check("batch: stops at the first failing step", r.isError && /1 later step was not run/.test(txt(r)), txt(r));
  r = await call("batch", { actions: [{ name: "batch", arguments: { actions: [] } }] });
  check("batch: can't be nested", r.isError, txt(r));
  r = await call("click", { ref: await refOf("Counter"), tabId });
  await call("key", { keys: "Enter", repeat: 3, tabId });
  check("key: repeat", /Counter 4/.test(txt(await call("get_page_text", { tabId }))));

  // --- drag ---
  r = await call("drag", { from_ref: await refOf("Knob"), to_x: 208, to_y: 300, tabId });
  lg = await logText();
  check("drag: mouse drag moves a slider knob", /knob:(1[5-9]\d|2\d\d)/.test(lg), `${txt(r)} | ${lg}`);
  r = await call("drag", { from_ref: await refOf("Drag chip"), to_ref: await refOf("Drop zone"), tabId });
  check("drag: HTML drag and drop delivers the data", /dropped:chip-data/.test(await logText()), txt(r));

  // --- waiting for the page ---
  r = await call("click", { ref: await refOf("Load late content"), tabId });
  check("click waits until the page stops changing", /LATE-DONE/.test(await logText()), txt(r));

  // --- frames from another site ---
  const all = txt(await call("read_page", { tabId }));
  const frameLine = all.split("\n").find((l) => /Frame button/.test(l)) || "";
  const fref = (frameLine.match(/\[(f\d+r\d+)\]/) || [])[1];
  check("read_page lists a cross-origin frame's elements under the iframe", !!fref && /^\s{2,}/.test(frameLine), frameLine);
  r = await call("type", { ref: await refOf("Frame field"), text: "hi", tabId });
  check("type into a field inside the frame", !r.isError, txt(r));
  r = await call("click", { ref: fref, tabId });
  check("click by ref inside the frame", /frame clicked hi/.test(txt(await call("get_page_text", { tabId }))), txt(r));
  await call("type", { ref: await refOf("Frame field"), text: "!", tabId });
  const [, fx, fy] = frameLine.match(/@(-?\d+),(-?\d+)/).map(Number);
  r = await call("click", { x: fx, y: fy, tabId });
  check("click by page coordinates lands inside the frame", /frame clicked hi!/.test(txt(await call("get_page_text", { tabId }))), txt(r));
  r = await call("read_page", { ref: fref, tabId });
  check("read_page with a ref lists only that element", !r.isError && txt(r).trim().split("\n").length === 1, txt(r));

  // --- screenshots ---
  r = await call("screenshot", { tabId });
  const dims = (res) => { const b = Buffer.from(res.content.find((c) => c.type === "image").data, "base64"); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
  const [vw, vh] = txt(r).match(/viewport (\d+)x(\d+)/).slice(1).map(Number);
  let [w, h] = dims(r);
  check("screenshot: image size equals the viewport", Math.abs(w - vw) <= 1 && Math.abs(h - vh) <= 1, `png ${w}x${h}, viewport ${vw}x${vh}`);
  fs.writeFileSync(path.join(scratch, "page.png"), Buffer.from(r.content[0].data, "base64"));
  r = await call("screenshot", { tabId, scale: 0.5 });
  [w, h] = dims(r);
  check("screenshot: scale 0.5 halves the image", Math.abs(w - vw / 2) <= 1 && /divide image coordinates by 0.5/.test(txt(r)), `png ${w}x${h}`);
  r = await call("screenshot", { tabId, region: [0, 0, 200, 100] });
  [w, h] = dims(r);
  check("screenshot: region is enlarged (zoom)", w >= 400 && Math.abs(w / h - 2) < 0.05 && /region \[0, 0, 200, 100\]/.test(txt(r)), `png ${w}x${h}; ${txt(r)}`);
  fs.writeFileSync(path.join(scratch, "zoom.png"), Buffer.from(r.content[0].data, "base64"));
  const other = JSON.parse(txt(await call("tab_open", { url: `http://127.0.0.1:${PAGE_PORT}/page2` }))).tabId;
  r = await call("screenshot", { tabId });
  const active = JSON.parse(txt(await call("tabs_list"))).find((t) => t.active && t.windowId != null);
  [w, h] = r.isError ? [0, 0] : dims(r);
  const bytes = r.isError ? 0 : r.content[0].data.length;
  check("screenshot of a background tab works without bringing it to the front", !r.isError && Math.abs(w - vw) <= 1 && bytes > 4000 && active.tabId === other, r.isError ? txt(r) : `png ${w}x${h}, ${bytes} b64 chars, active tab ${active.tabId}`);
  if (!r.isError) fs.writeFileSync(path.join(scratch, "background.png"), Buffer.from(r.content[0].data, "base64"));
  await call("tab_close", { tabId: other });

  // --- scrolling, speed, navigation ---
  r = await call("scroll_to", { ref: await refOf("Far away button"), tabId });
  const scrolled = /scrollY [1-9]\d{2,}/.test(txt(await call("read_page", { tabId })));
  check("scroll_to brings a far element into view", !r.isError && scrolled, txt(r));
  // --- request: the tab's own site only ---
  r = await call("request", { path: "/api/echo?x=1", tabId });
  check("request: GET on the tab's site carries its cookies, HttpOnly ones too", !r.isError && /^HTTP 200/.test(txt(r)) && /"method":"GET"/.test(txt(r)) && /sid=parity/.test(txt(r)), txt(r).slice(0, 300));
  r = await call("request", { path: "/api/echo", method: "POST", body: '{"a":1}', headers: { "X-Test": "yes" }, tabId });
  check("request: POST sends the body, a JSON content type by default and extra headers", !r.isError && /"method":"POST"/.test(txt(r)) && /a\\":1/.test(txt(r)) && /"type":"application\/json"/.test(txt(r)) && /"custom":"yes"/.test(txt(r)), txt(r).slice(0, 300));
  r = await call("request", { path: "/api/missing", tabId });
  check("request: an error status is reported, not thrown", !r.isError && /^HTTP 404/.test(txt(r)), txt(r).slice(0, 120));
  r = await call("request", { path: `http://localhost:${PAGE_PORT}/api/echo`, tabId });
  check("request: another origin is refused", r.isError && /Only the tab's own site/.test(txt(r)), txt(r));
  r = await call("request", { path: "/api/away", tabId });
  check("request: a redirect to another origin is not shown", r.isError && !/"method"/.test(txt(r)), txt(r));
  r = await call("request", { path: "/api/echo", method: "POST", body: "{}", headers: { "X-Test": { fromCookie: "csrf" } }, tabId });
  check("request: a header can be filled from a readable cookie, URL-decoded", !r.isError && /"custom":"tok=1"/.test(txt(r)), txt(r).slice(0, 300));
  r = await call("request", { path: "/api/echo", headers: { "X-Test": { fromCookie: "sid" } }, tabId });
  check("request: an HttpOnly cookie can't be copied into a header", r.isError && /HttpOnly/.test(txt(r)) && !/parity/.test(txt(r)), txt(r));
  r = await call("request", { path: "/api/echo", headers: { Authorization: "Bearer x" }, tabId });
  check("request: the Authorization header can't be set", r.isError && /Authorization header can't be set/.test(txt(r)), txt(r));
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) await call("read_page", { tabId });
  const per = (Date.now() - t0) / 20;
  check("read_page round trip is quick", per < 150, `${per.toFixed(1)} ms each over 20 calls`);
  r = await call("click", { ref: await refOf("Go to page two"), tabId });
  const after = txt(await call("get_page_text", { tabId }));
  check("click on a link waits for the new page and reports it", /page loaded: .*\/page2/.test(txt(r)) && /PAGE TWO ARRIVED/.test(after), txt(r));
} catch (e) { check("parity run", false, e.stack || e.message); }
finally { clearTimeout(watchdog); cleanup(); srv.close(); await client.close().catch(() => {}); }
const failed = results.filter((x) => !x).length;
console.log(failed ? `${failed} of ${results.length} FAILED` : `ALL ${results.length} PASSED`);
process.exit(failed ? 1 : 0);
