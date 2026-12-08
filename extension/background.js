/* Claude Firefox Bridge: background page. Keeps a WebSocket to the local bridge and runs commands. */
"use strict";

const DEFAULTS = { token: "", port: 8765, enabled: true };
const AUDIT_MAX = 300;

let settings = { ...DEFAULTS };
let ws = null;
let connected = false;
let backoff = 1000;
let reconnectTimer = null;
let lastError = "";

// ---------------- badge / status ----------------
function setBadge() {
  let text, color;
  if (!settings.enabled) { text = "OFF"; color = "#808080"; }
  else if (connected) { text = "ON"; color = "#1a9c3a"; }
  else { text = "…"; color = "#c98a00"; }
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color });
}

function status() {
  return {
    enabled: settings.enabled,
    connected,
    port: settings.port,
    hasToken: !!settings.token,
    configSource,
    lastError,
  };
}

// ---------------- connection ----------------
function disconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) {
    const s = ws;
    ws = null;
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    try { s.close(1000, "disabled"); } catch (e) { /* ignore */ }
  }
  connected = false;
  setBadge();
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (!settings.enabled) return;
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 10000);
}

// Only plain web addresses may be opened (the bridge checks this too). Other schemes such as calculator:,
// ms-settings:, search-ms:, vscode:, file:, view-source:, moz-extension:, data: or javascript: could hand off to
// other programs or privileged pages, and Firefox would ask the user to allow it.
function webUrlOrThrow(input) {
  const s = String(input || "").trim();
  const refuse = () => { throw new Error("Only http(s) URLs are allowed. Other kinds of links (apps, files, browser pages) can't be opened."); };
  if (!s || s.includes("\\") || s.startsWith("//") || /[\u0000- \u007f]/.test(s)) refuse();
  let candidate = s;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(s)) refuse();
    candidate = `https://${s}`;
  }
  let u;
  try { u = new URL(candidate); } catch (e) { refuse(); }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) refuse();
  return u.href;
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(key, text) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(text));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (!settings.enabled) { setBadge(); return; }
  if (ws) return;
  if (!settings.token) { lastError = "No token set (open the add-on options)."; setBadge(); scheduleReconnect(); return; }
  let s;
  try {
    s = new WebSocket(`ws://127.0.0.1:${settings.port}`);
  } catch (e) {
    lastError = String(e);
    scheduleReconnect();
    return;
  }
  ws = s;
  // Login (protocol v2). Nothing is sent until the bridge's challenge arrives, the connection code itself is never
  // sent, and commands are accepted only after the bridge proves it knows the code. A program squatting on the
  // port therefore learns nothing it can reuse and can't drive the browser.
  let authed = false;
  let expectedProof = null;
  s.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (!authed) {
      if (msg.type === "challenge" && msg.v === 2 && typeof msg.nonce === "string" && /^[0-9a-f]{32,128}$/.test(msg.nonce) && !expectedProof) {
        const cnonce = randomHex(32);
        const token = settings.token;
        expectedProof = await hmacHex(token, `server|${msg.nonce}|${cnonce}`);
        const proof = await hmacHex(token, `client|${msg.nonce}|${cnonce}`);
        if (ws === s) s.send(JSON.stringify({ type: "hello", v: 2, cnonce, proof, configSource, version: browser.runtime.getManifest().version }));
        return;
      }
      if (msg.type === "welcome" && expectedProof && typeof msg.proof === "string" && msg.proof === expectedProof) {
        authed = true;
        connected = true;
        backoff = 1000;
        lastError = "";
        setBadge();
        return;
      }
      // Anything else before a verified welcome (including commands) means this isn't the real bridge.
      lastError = "Something on the port couldn't prove it knows the connection code. Close other programs using it, or change the port.";
      try { s.close(4003); } catch (e) { /* ignore */ }
      return;
    }
    if (msg.id != null && typeof msg.cmd === "string") handleRequest(s, msg);
  };
  s.onclose = (ev) => {
    if (ws !== s) return;
    ws = null;
    connected = false;
    if (ev.code === 4003 && !lastError.startsWith("Something on the port")) lastError = "The bridge didn't accept the connection code. Copy it again and give it to Claude.";
    else if (ev.code === 4000) lastError = "Replaced by another connection.";
    setBadge();
    scheduleReconnect();
  };
  s.onerror = () => { /* failed connects are normal while Claude is closed */ };
}

let configSource = "none";

// Temporary add-ons (AutoConfig install) lose storage.local at every Firefox shutdown.
// When storage has no token, seed it from extension/local-config.json if that file exists.
async function seedFromLocalConfig() {
  try {
    const res = await fetch(browser.runtime.getURL("local-config.json"));
    if (!res.ok) return false;
    const cfg = await res.json();
    if (!cfg || typeof cfg.token !== "string" || !cfg.token) return false;
    await browser.storage.local.set({
      token: cfg.token,
      port: parseInt(cfg.port, 10) || DEFAULTS.port,
      enabled: cfg.enabled !== undefined ? !!cfg.enabled : DEFAULTS.enabled,
    });
    return true;
  } catch (e) {
    return false; // no file (e.g. the signed build): normal
  }
}

function newConnectionCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadSettings() {
  let st = await browser.storage.local.get(["token", "port", "enabled"]);
  if (st.token) configSource = ["local-config.json", "generated"].includes(configSource) ? configSource : "storage";
  else if (await seedFromLocalConfig()) {
    configSource = "local-config.json";
    st = await browser.storage.local.get(["token", "port", "enabled"]);
  } else {
    // First run: create the connection code the user copies into Claude's extension settings.
    await browser.storage.local.set({ token: newConnectionCode() });
    configSource = "generated";
    st = await browser.storage.local.get(["token", "port", "enabled"]);
  }
  settings = {
    token: st.token || "",
    port: parseInt(st.port, 10) || DEFAULTS.port,
    enabled: st.enabled !== undefined ? !!st.enabled : DEFAULTS.enabled,
  };
}

browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  if (!("token" in changes || "port" in changes || "enabled" in changes)) return;
  await loadSettings();
  disconnect();
  backoff = 1000;
  if (settings.enabled) connect();
});

// ---------------- audit log ----------------
let auditChain = Promise.resolve();
function audit(entry) {
  auditChain = auditChain.then(async () => {
    const { audit: list = [] } = await browser.storage.local.get("audit");
    list.push(entry);
    if (list.length > AUDIT_MAX) list.splice(0, list.length - AUDIT_MAX);
    await browser.storage.local.set({ audit: list });
  }).catch(() => {});
}

// ---------------- helpers ----------------
function isPrivileged(url) {
  if (!url) return true;
  if (/^(about|moz-extension|view-source|chrome|resource|jar|data):/i.test(url)) return true;
  try {
    const h = new URL(url).hostname;
    if (h === "addons.mozilla.org" || h === "accounts-static.cdn.mozilla.net" || h === "support.mozilla.org") return true;
  } catch (e) { return true; }
  return false;
}

async function resolveTab(tabId) {
  if (tabId != null) return browser.tabs.get(tabId);
  let [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await browser.tabs.query({ active: true });
  if (!tab) throw new Error("No active tab found.");
  return tab;
}

function waitForComplete(tabId, timeoutMs = 15000, sawLoadingInitially = false) {
  return new Promise((resolve) => {
    let sawLoading = sawLoadingInitially;
    const done = (timedOut) => {
      clearTimeout(timer);
      clearInterval(poll);
      browser.tabs.onUpdated.removeListener(onUpd);
      resolve(timedOut);
    };
    const onUpd = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (info.status === "complete" && sawLoading) done(false);
    };
    browser.tabs.onUpdated.addListener(onUpd);
    // Fallback poll: catches fast loads and same-document navigations.
    const started = Date.now();
    const poll = setInterval(async () => {
      try {
        const t = await browser.tabs.get(tabId);
        if (t.status === "loading") sawLoading = true;
        if (t.status === "complete" && (sawLoading || Date.now() - started > 1500)) done(false);
      } catch (e) { done(false); }
    }, 250);
    const timer = setTimeout(() => done(true), timeoutMs);
  });
}

async function pageTab(tabId) {
  const tab = await resolveTab(tabId);
  if (isPrivileged(tab.url)) throw new Error(`Refusing to act on privileged page: ${tab.url}`);
  return tab;
}

// content.js is injected the first time a page (or one of its frames) doesn't answer, not before every command.
async function inject(tab, frameId) {
  const opts = { file: "content.js", matchAboutBlank: true, runAt: "document_idle" };
  try {
    await browser.tabs.executeScript(tab.id, { ...opts, allFrames: true });
  } catch (e) {
    // one frame the add-on may not enter must not block the frame we need
    await browser.tabs.executeScript(tab.id, { ...opts, frameId })
      .catch((e2) => { throw new Error(`Cannot access this page (${tab.url}): ${e2.message}`); });
  }
}

async function frameCall(tab, frameId, cmd, args) {
  const msg = { __claude: true, cmd, args };
  let res;
  try {
    res = await browser.tabs.sendMessage(tab.id, msg, { frameId });
  } catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(e && e.message))) throw e;
    await inject(tab, frameId);
    res = await browser.tabs.sendMessage(tab.id, msg, { frameId });
  }
  if (!res) throw new Error("No response from page.");
  if (!res.ok) throw new Error(res.error);
  return res.result;
}

// A ref names its frame: r12 is in the top page, f7r3 in frame 7.
function frameOfRef(ref) {
  const m = /^\[?f(\d+)r\d+\]?$/.exec(String(ref == null ? "" : ref));
  return m ? parseInt(m[1], 10) : 0;
}

// Run a page command in the right frame. When the pointer or the focus is on a frame element, that frame's own
// content script takes the command over (the page answers with __delegate).
async function pageCmd(tab, cmd, args) {
  let frameId = frameOfRef(args.ref != null ? args.ref : args.from_ref);
  for (let hop = 0; hop < 6; hop++) {
    const r = await frameCall(tab, frameId, cmd, args);
    if (!r || !r.__delegate) return { result: r, frameId };
    frameId = r.__delegate.frameId;
    args = r.__delegate.args;
  }
  throw new Error("Frames are nested too deeply.");
}

const indent = (text, depth) => text.split("\n").filter(Boolean).map((l) => "  ".repeat(depth) + l).join("\n");

// read_page, find and get_page_text: ask the frame, then each visible frame inside it, and join the answers.
async function collect(tab, cmd, args) {
  const max = args.max_chars || (cmd === "get_page_text" ? 20000 : 50000);
  const walk = async (frameId, a, level) => {
    const r = await frameCall(tab, frameId, cmd, a);
    let text = r.text;
    for (const f of r.frames) {
      let sub = "";
      if (level < 5) {
        try { sub = await walk(f.frameId, { ...a, ref: undefined, origin: { x: f.x, y: f.y } }, level + 1); }
        catch (e) { sub = cmd === "read_page" ? "(this frame's content can't be read)" : ""; }
      }
      if (cmd === "read_page") text = text.replace(f.marker, () => indent(sub, f.depth));
      else if (sub) text += cmd === "find" ? `\n${sub}` : `\n\n[frame]\n${sub}`;
    }
    return text;
  };
  let text = await walk(frameOfRef(args.ref), args, 0);
  if (cmd !== "get_page_text") text = text.split("\n").filter((l) => l.trim()).join("\n");
  if (cmd === "find" && !text) return `No visible elements match "${String(args.query).slice(0, 100)}".`;
  return text.length > max ? `${text.slice(0, max)}\n… [truncated at ${max} characters]` : text;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Actions: run the command, then wait for what it set off, so the next read sees the result. If the page started
// loading, wait for the load; otherwise wait until the page has stopped changing (at most about 1.5 s).
async function act(tab, cmd, args) {
  let loading = false;
  const onUpd = (id, info) => { if (id === tab.id && info.status === "loading") loading = true; };
  browser.tabs.onUpdated.addListener(onUpd);
  try {
    const { result, frameId } = await pageCmd(tab, cmd, args);
    if (!loading) {
      // a frame that navigates away never answers, so don't wait on it for long
      // typing and key presses rarely set off more than a re-render, so they get a shorter quiet period than clicks
      const quiet = cmd === "type" || cmd === "key" ? 80 : 250;
      await Promise.race([frameCall(tab, frameId, "settle", { quiet }), sleep(2500)]).catch(() => { loading = true; });
    }
    if (!loading) return result;
    const timedOut = await waitForComplete(tab.id, 10000, true);
    const now = await browser.tabs.get(tab.id);
    return `${result}\npage ${timedOut ? "still loading" : "loaded"}: ${now.url}`;
  } finally {
    browser.tabs.onUpdated.removeListener(onUpd);
  }
}

// ---------------- commands ----------------
const commands = {
  async tabs_list() {
    const tabs = await browser.tabs.query({});
    return tabs.map((t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId }));
  },

  async tab_open({ url }) {
    const safe = webUrlOrThrow(url);
    const t = await browser.tabs.create({ url: safe, active: true });
    await browser.windows.update(t.windowId, { focused: true }).catch(() => {});
    const timedOut = await waitForComplete(t.id);
    const now = await browser.tabs.get(t.id);
    return { tabId: t.id, url: now.url, title: now.title, ...(timedOut ? { note: "load not complete after 15 s" } : {}) };
  },

  async tab_select({ tabId }) {
    const t = await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(t.windowId, { focused: true }).catch(() => {});
    return { tabId: t.id, title: t.title, url: t.url };
  },

  async tab_close({ tabId }) {
    await browser.tabs.remove(tabId);
    return { closed: tabId };
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    const target = String(url).trim();
    const wait = waitForComplete(tab.id);
    if (target === "back") await browser.tabs.goBack(tab.id);
    else if (target === "forward") await browser.tabs.goForward(tab.id);
    else await browser.tabs.update(tab.id, { url: webUrlOrThrow(target) });
    const timedOut = await wait;
    const now = await browser.tabs.get(tab.id);
    return { tabId: now.id, url: now.url, title: now.title, ...(timedOut ? { note: "load not complete after 15 s" } : {}) };
  },

  // Firefox renders the requested rectangle at the requested scale itself (scale 1 = one image pixel per CSS pixel),
  // also for a tab in the background, so the tab isn't brought to the front and nothing is re-encoded here.
  async screenshot({ tabId, scale, region }) {
    const tab = await pageTab(tabId);
    const vp = await frameCall(tab, 0, "viewport", {});
    let rect = { x: vp.scrollX, y: vp.scrollY, width: vp.width, height: vp.height };
    let s = scale || 1;
    if (region) {
      const x0 = Math.max(0, region[0]), y0 = Math.max(0, region[1]);
      const x1 = Math.min(vp.width, region[2]), y1 = Math.min(vp.height, region[3]);
      if (!(x1 > x0 && y1 > y0)) throw new Error("region must be [x0, y0, x1, y1] inside the viewport, with x1 > x0 and y1 > y0.");
      region = [x0, y0, x1, y1];
      rect = { x: vp.scrollX + x0, y: vp.scrollY + y0, width: x1 - x0, height: y1 - y0 };
      if (!scale) s = Math.min(4, Math.max(1, vp.width / rect.width)); // enlarge a small region so it's readable
    }
    const dataUrl = await browser.tabs.captureTab(tab.id, { format: "png", rect, scale: s });
    return {
      data: dataUrl.split(",")[1], width: Math.round(rect.width * s), height: Math.round(rect.height * s),
      scale: s, region: region || null, viewport: { width: vp.width, height: vp.height }, tabId: tab.id, url: tab.url,
    };
  },
};

// Local folders: off unless the user turns them on, and only the folders the user typed into Options.
commands.local_config = async () => {
  const { localEnabled = false, localFolders = [] } = await browser.storage.local.get(["localEnabled", "localFolders"]);
  return { enabled: !!localEnabled, folders: localEnabled ? localFolders : [] };
};

// Page-level commands handled by content.js
for (const c of ["read_page", "get_page_text", "find"]) commands[c] = async (args) => collect(await pageTab(args.tabId), c, args);
for (const c of ["click", "type", "key", "form_input", "drag"]) commands[c] = async (args) => act(await pageTab(args.tabId), c, args);
for (const c of ["scroll", "hover", "scroll_to", "request"]) commands[c] = async (args) => (await pageCmd(await pageTab(args.tabId), c, args)).result;

function summarize(cmd, args, result) {
  const a = { ...args };
  if (typeof a.text === "string") a.text = `(${a.text.length} characters)`; // never store what was typed
  if (typeof a.body === "string") a.body = `(${a.body.length} characters)`; // nor what was sent
  if (a.headers && typeof a.headers === "object") a.headers = Object.keys(a.headers); // header names only
  let s = JSON.stringify(a);
  if (s === "{}") s = "";
  if (cmd === "screenshot" && result) s += ` → ${result.width}x${result.height}`;
  return s.slice(0, 200);
}

async function handleRequest(sock, msg) {
  const { id, cmd, args = {} } = msg;
  // For the action log only, so it runs alongside the command instead of delaying it.
  const urlP = resolveTab(args.tabId).then((t) => t.url, () => "");
  try {
    const fn = Object.hasOwn(commands, cmd) ? commands[cmd] : null;
    if (!fn) throw new Error(`Unknown command: ${cmd}`);
    const result = await fn(args);
    if (cmd !== "local_config") audit({ time: new Date().toISOString(), cmd, url: await urlP, summary: summarize(cmd, args, result) });
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ id, ok: true, result }));
  } catch (e) {
    const error = (e && e.message) || String(e);
    audit({ time: new Date().toISOString(), cmd, url: await urlP, summary: `ERROR: ${error}`.slice(0, 200) });
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ id, ok: false, error }));
  }
}

// ---------------- popup messaging ----------------
browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "status") return Promise.resolve(status());
  if (msg && msg.type === "new-code") {
    const token = newConnectionCode();
    configSource = "generated";
    return browser.storage.local.set({ token }).then(() => ({ token }));
  }
  return undefined;
});

// ---------------- first install: open the welcome page that copies the connection code ----------------
browser.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") browser.tabs.create({ url: browser.runtime.getURL("welcome.html") });
});

// ---------------- start ----------------
(async () => {
  await loadSettings();
  setBadge();
  connect();
})();
