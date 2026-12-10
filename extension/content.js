/* Claude Firefox Bridge: content script, injected on demand into the page and its frames. */
(() => {
  "use strict";
  if (window.__claudeBridgeLoaded) return;
  window.__claudeBridgeLoaded = true;

  // This frame's id, so a ref says which frame it lives in: r12 in the top page, f7r3 in frame 7.
  const FRAME_ID = (() => {
    try { const id = browser.runtime.getFrameId(window); return id > 0 ? id : 0; } catch (e) { return 0; }
  })();
  const REF_PREFIX = FRAME_ID ? `f${FRAME_ID}` : "";
  const FRAME_TAGS = /^(IFRAME|FRAME)$/;
  // Where this frame's viewport sits in the top page's viewport. The background page sends it when it walks into a
  // frame, so the coordinates reported from a frame match the screenshot.
  let origin = { x: 0, y: 0 };

  // Refs live only inside this content script. Nothing is written to the page's DOM, so a page can neither see
  // which elements Claude picked nor plant an element that answers to a ref.
  const refs = new Map(); // "r12" -> Element
  const refOf = new WeakMap(); // Element -> "r12"
  let refCounter = 0;

  // ---------------- element helpers ----------------
  function refFor(el) {
    let r = refOf.get(el);
    if (r && refs.get(r) === el) return r;
    r = `${REF_PREFIX}r${++refCounter}`;
    refOf.set(el, r);
    refs.set(r, el);
    return r;
  }

  function byRef(ref) {
    const key = String(ref).replace(/^\[|\]$/g, "");
    const el = refs.get(key);
    if (!el) throw new Error(`Unknown ref "${String(ref).slice(0, 40)}". Call read_page or find again.`);
    if (!el.isConnected) throw new Error(`The element for ref "${key}" is no longer on the page. Call read_page or find again.`);
    return el;
  }

  // Every element, including those inside open shadow roots.
  function* allElements(root) {
    if (!root) return;
    for (const el of root.querySelectorAll("*")) {
      yield el;
      if (el.shadowRoot) yield* allElements(el.shadowRoot);
    }
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (parseFloat(cs.opacity) === 0) return false;
    return true;
  }

  const INTERACTIVE_SEL = [
    "a[href]", "a", "button", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=checkbox]",
    "[role=radio]", "[role=switch]", "[role=option]", "[role=combobox]", "[role=textbox]", "[role=searchbox]",
    "[contenteditable]:not([contenteditable=false])", "[onclick]",
  ].join(",");

  const isInteractive = (el) => el.matches(INTERACTIVE_SEL);

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case "a": return el.hasAttribute("href") ? "link" : "a";
      case "button": return "button";
      case "select": return "combobox";
      case "textarea": return "textbox";
      case "img": return "img";
      case "summary": return "button";
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return `heading${tag[1]}`;
      case "input": {
        const t = (el.type || "text").toLowerCase();
        if (["button", "submit", "reset", "image"].includes(t)) return "button";
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "search") return "searchbox";
        if (t === "range") return "slider";
        return `textbox[${t}]`;
      }
      default:
        if (el.isContentEditable) return "textbox[editable]";
        return tag;
    }
  }

  const clean = (s, n = 80) => {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  };

  function nameOf(el) {
    let n = el.getAttribute("aria-label");
    if (!n) {
      const lb = el.getAttribute("aria-labelledby");
      if (lb) n = lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
    }
    if (!n && !["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) n = el.innerText;
    if (!n && el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) n = el.value;
    if (!n && el.labels && el.labels.length) n = el.labels[0].innerText;
    if (!n) n = el.getAttribute("placeholder");
    if (!n) n = el.getAttribute("title");
    if (!n) n = el.getAttribute("alt");
    return clean(n);
  }

  function valueOf(el) {
    if (el.tagName === "INPUT") {
      const t = (el.type || "").toLowerCase();
      if (t === "checkbox" || t === "radio") return el.checked ? "checked" : "unchecked";
      if (t === "password") return el.value ? "••••" : "";
      if (["button", "submit", "reset"].includes(t)) return "";
      return clean(el.value, 60);
    }
    if (el.tagName === "TEXTAREA") return clean(el.value, 60);
    if (el.tagName === "SELECT") return clean(el.selectedOptions[0]?.text || el.value, 60);
    const checked = el.getAttribute("aria-checked") || el.getAttribute("aria-selected");
    return checked ? `${el.hasAttribute("aria-checked") ? "checked" : "selected"}=${checked}` : "";
  }

  // Center in this frame's viewport.
  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }

  // A point in this frame, as the top page's viewport sees it.
  const top = (x, y) => `${Math.round(x + origin.x)},${Math.round(y + origin.y)}`;

  function line(el, depth) {
    const { x, y } = center(el);
    const v = valueOf(el);
    return `${"  ".repeat(depth)}[${refFor(el)}] ${roleOf(el)} "${nameOf(el)}"${v ? ` (${v})` : ""} @${top(x, y)}`;
  }

  function hasOwnText(el) {
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) return true;
    return false;
  }

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "SVG", "PATH"]);

  function childrenOf(el) {
    const kids = [...el.children];
    if (el.shadowRoot) kids.push(...el.shadowRoot.children);
    return kids;
  }

  // ---------------- frames ----------------
  function frameIdOf(el) {
    try { const id = browser.runtime.getFrameId(el); return Number.isInteger(id) && id > 0 ? id : -1; } catch (e) { return -1; }
  }

  // Where a frame element's content starts, in this frame's viewport.
  function contentBox(el) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { x: r.left + el.clientLeft + (parseFloat(cs.paddingLeft) || 0), y: r.top + el.clientTop + (parseFloat(cs.paddingTop) || 0) };
  }

  function frameOrigin(el) {
    const b = contentBox(el);
    return { x: Math.round(origin.x + b.x), y: Math.round(origin.y + b.y) };
  }

  function childFrames() {
    const list = [];
    for (const el of allElements(document)) {
      if (!FRAME_TAGS.test(el.tagName) || !isVisible(el)) continue;
      const id = frameIdOf(el);
      if (id > 0) list.push({ frameId: id, ...frameOrigin(el) });
    }
    return list;
  }

  // Hands a command on to the frame under a point (or the focused frame). The background page re-sends it there.
  function delegate(frameEl, args, x, y) {
    const id = frameIdOf(frameEl);
    if (id <= 0) return null;
    const b = contentBox(frameEl);
    const out = { ...args, ref: undefined, origin: frameOrigin(frameEl) };
    if (x != null) { out.x = x - b.x; out.y = y - b.y; }
    return { __delegate: { frameId: id, args: out } };
  }

  // ---------------- reading ----------------
  function read_page({ filter = "interactive", ref, depth, max_chars = 50000 }) {
    const out = [];
    const frames = [];
    const maxDepth = Number.isInteger(depth) ? depth : Infinity;
    let size = 0;
    let truncated = false;
    const push = (s) => {
      if (size + s.length > max_chars) { truncated = true; return false; }
      out.push(s);
      size += s.length + 1;
      return true;
    };
    const walk = (el, d) => {
      if (truncated || SKIP_TAGS.has(el.tagName.toUpperCase())) return;
      let cs;
      try { cs = getComputedStyle(el); } catch (e) { return; }
      if (cs.display === "none") return; // whole subtree hidden
      const visible = isVisible(el);
      if (FRAME_TAGS.test(el.tagName)) {
        if (!visible || d > maxDepth) return;
        push(line(el, d));
        const id = frameIdOf(el);
        const marker = `\u0000frame ${id}\u0000`;
        if (id > 0 && push(marker)) frames.push({ frameId: id, depth: d + 1, marker, ...frameOrigin(el) });
        return;
      }
      let include = false;
      if (visible) {
        if (filter === "all") include = isInteractive(el) || hasOwnText(el) || /^(IMG|H[1-6]|VIDEO)$/.test(el.tagName);
        else include = isInteractive(el);
      }
      if (include) {
        if (d > maxDepth) return;
        push(line(el, d));
      }
      for (const c of childrenOf(el)) walk(c, include ? d + 1 : d);
    };
    const root = ref != null ? byRef(ref) : document.body || document.documentElement;
    if (root) walk(root, 0);
    const header = FRAME_ID === 0 && ref == null
      ? [`${document.title} | ${location.href} | viewport ${innerWidth}x${innerHeight} scrollY ${Math.round(scrollY)}`]
      : [];
    const tail = truncated ? [`… truncated at ${max_chars} characters; pass ref or depth to read one part`] : [];
    return { text: [...header, ...out, ...tail].join("\n"), frames };
  }

  function get_page_text({ max_chars = 20000 }) {
    const t = ((document.body || document.documentElement)?.innerText || "").replace(/[ \t\f\v ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
    const text = t.length > max_chars ? t.slice(0, max_chars) + `\n… [truncated, ${t.length} chars total]` : t;
    return { text, frames: childFrames() };
  }

  function find({ query }) {
    const q = String(query || "").toLowerCase().trim();
    if (!q) throw new Error("Empty query.");
    const hits = [];
    const attrs = ["aria-label", "placeholder", "title", "alt", "name", "value"];
    for (const el of allElements(document.body || document.documentElement)) {
      if (SKIP_TAGS.has(el.tagName.toUpperCase())) continue;
      if (!isVisible(el)) continue;
      let matched = attrs.some((a) => (el.getAttribute(a) || "").toLowerCase().includes(q));
      if (!matched) {
        const txt = (el.innerText || "").toLowerCase();
        if (txt.includes(q)) {
          // keep the deepest match unless the element is interactive
          const childHas = [...el.children].some((c) => (c.innerText || "").toLowerCase().includes(q));
          matched = isInteractive(el) || !childHas;
        }
      }
      if (matched) hits.push(el);
    }
    hits.sort((a, b) => isInteractive(b) - isInteractive(a));
    const lines = hits.slice(0, 50).map((el) => line(el, 0));
    return { text: lines.join("\n") + (hits.length > 50 ? `\n… ${hits.length - 50} more` : ""), frames: childFrames() };
  }

  // ---------------- pointer ----------------
  // The element a real mouse would hit at x,y: the topmost one, inside open shadow roots too.
  function deepHit(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function modifiers(s) {
    const m = String(s || "").toLowerCase().split("+").map((k) => k.trim());
    return {
      ctrlKey: m.includes("ctrl") || m.includes("control"), shiftKey: m.includes("shift"), altKey: m.includes("alt"),
      metaKey: m.some((k) => ["meta", "cmd", "win", "windows"].includes(k)),
    };
  }

  function fire(el, type, x, y, o = {}) {
    const isPointer = type.startsWith("pointer");
    const Ctor = isPointer && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    const button = o.button || 0;
    const noBubble = /enter|leave/.test(type);
    return el.dispatchEvent(new Ctor(type, {
      bubbles: !noBubble, cancelable: !noBubble, composed: true, view: window,
      clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY,
      button, buttons: o.buttons ?? (/down/.test(type) ? (button === 2 ? 2 : 1) : 0),
      detail: o.detail ?? (/click|down|up/.test(type) ? 1 : 0), relatedTarget: o.related || null,
      ...(o.mods || {}),
      ...(isPointer ? { pointerId: 1, pointerType: "mouse", isPrimary: true } : {}),
    }));
  }

  // Move the virtual mouse onto el: out/leave on the element it was over, over/enter on the new one, then move.
  let hovered = null;
  function moveTo(el, x, y, o = {}) {
    if (hovered !== el) {
      const prev = hovered && hovered.isConnected ? hovered : null;
      if (prev) for (const t of ["pointerout", "pointerleave", "mouseout", "mouseleave"]) fire(prev, t, x, y, { ...o, related: el });
      for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter"]) fire(el, t, x, y, { ...o, related: prev });
      hovered = el;
    }
    fire(el, "pointermove", x, y, o);
    fire(el, "mousemove", x, y, o);
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
  }

  // Where the pointer goes: the center of the ref (scrolled into view if needed), or x,y. Like a real mouse, the
  // event goes to whatever is on top at that point, which may be an overlay rather than the ref itself.
  function resolveTarget({ ref, x, y }) {
    if (ref != null) {
      const el = byRef(ref);
      if (!inViewport(el)) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const aim = () => {
        const c = center(el);
        const target = deepHit(c.x, c.y) || el;
        return { el: target, x: c.x, y: c.y, under: target === el || el.contains(target) || target.contains(el) ? null : el };
      };
      let t = aim();
      if (t.under) {
        // covered while "in view": usually a sticky header or footer, so move the ref to the middle and look again
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        t = aim();
      }
      return t;
    }
    if (x == null || y == null) throw new Error("Pass a ref or x,y.");
    const el = deepHit(x, y);
    if (!el) throw new Error(`Nothing at ${x},${y} (outside the viewport?).`);
    return { el, x, y, under: null };
  }

  const FOCUSABLE = "a[href],button,input,select,textarea,iframe,summary,[tabindex],[contenteditable]:not([contenteditable=false])";

  // What a real mousedown does when the page doesn't cancel it: focus the clicked control, or blur the current one.
  function focusFor(el) {
    const f = el.closest && el.closest(FOCUSABLE);
    if (f && !f.disabled) {
      try { f.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      return;
    }
    const a = document.activeElement;
    if (a && a !== document.body && typeof a.blur === "function") a.blur();
  }

  function selectBlock(el) {
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && typeof el.select === "function") { el.select(); return; }
    const block = el.closest("p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,div") || el;
    const r = document.createRange();
    r.selectNodeContents(block);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }

  function describe(t, verb) {
    return `${verb} ${roleOf(t.el)} "${nameOf(t.el)}" at ${top(t.x, t.y)}` +
      (t.under ? ` (it lies on top of ref ${refFor(t.under)}, so it got the event, as with a real mouse)` : "");
  }

  function click(args) {
    const t = resolveTarget(args);
    if (FRAME_TAGS.test(t.el.tagName)) { const d = delegate(t.el, args, t.x, t.y); if (d) return d; }
    const { el, x, y } = t;
    // Links may lead only to web pages (or run the page's own javascript: handlers). mailto:, app links such as
    // calculator: or ms-settings:, and file: links are refused, so a click can't hand off to another program.
    const link = el.closest && el.closest("a[href], area[href]");
    if (link) {
      let proto = "";
      try { proto = new URL(link.getAttribute("href"), document.baseURI).protocol; } catch (e) { proto = ""; }
      if (proto && !["http:", "https:", "javascript:"].includes(proto)) {
        throw new Error(`Only links to web pages can be clicked. This link uses "${proto}", which would open another program or a non-web page.`);
      }
    }
    const button = args.button === "right" ? 2 : 0;
    const mods = modifiers(args.modifiers);
    const count = button === 2 ? 1 : args.clicks || (args.double ? 2 : 1);
    moveTo(el, x, y, { mods });
    for (let n = 1; n <= count; n++) {
      fire(el, "pointerdown", x, y, { button, detail: n, mods });
      const downOk = fire(el, "mousedown", x, y, { button, detail: n, mods });
      if (downOk && n === 1) focusFor(el);
      fire(el, "pointerup", x, y, { button, detail: n, mods });
      fire(el, "mouseup", x, y, { button, detail: n, mods });
      if (button === 2) { fire(el, "contextmenu", x, y, { button: 2, mods }); break; }
      fire(el, "click", x, y, { detail: n, mods }); // a dispatched click also follows links and toggles checkboxes
      if (n === 2) fire(el, "dblclick", x, y, { detail: 2, mods });
    }
    if (count === 3) selectBlock(el);
    const kind = button === 2 ? " (right)" : count === 2 ? " (double)" : count === 3 ? " (triple)" : "";
    return describe(t, "clicked") + kind;
  }

  function hover(args) {
    const t = resolveTarget(args);
    if (FRAME_TAGS.test(t.el.tagName)) { const d = delegate(t.el, args, t.x, t.y); if (d) return d; }
    moveTo(t.el, t.x, t.y);
    return describe(t, "hovering over") + ". Page scripts see the pointer; CSS :hover styles don't apply to simulated pointers.";
  }

  function scroll_to({ ref }) {
    const el = byRef(ref);
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const c = center(el);
    return `scrolled ${roleOf(el)} "${nameOf(el)}" into view; now @${top(c.x, c.y)}`;
  }

  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  async function drag(args) {
    const a = resolveTarget({ ref: args.from_ref, x: args.from_x, y: args.from_y });
    if (FRAME_TAGS.test(a.el.tagName)) {
      if (args.to_ref != null) throw new Error("To drag inside a frame, give the end point as to_x,to_y.");
      const d = delegate(a.el, { ...args, from_ref: undefined }, a.x, a.y);
      if (d) {
        const b = contentBox(a.el);
        const da = d.__delegate.args;
        Object.assign(da, { from_x: da.x, from_y: da.y, to_x: args.to_x - b.x, to_y: args.to_y - b.y, x: undefined, y: undefined });
        return d;
      }
    }
    const endEl = args.to_ref != null ? byRef(args.to_ref) : null;
    const end = endEl ? center(endEl) : { x: args.to_x, y: args.to_y };
    if (end.x == null || end.y == null) throw new Error("Pass to_ref, or both to_x and to_y.");
    const src = a.el;
    const draggable = src.closest && src.closest('[draggable="true"]');
    if (draggable) {
      // HTML drag and drop: simulated mouse moves never start a native drag, so send the drag events directly.
      const dt = new DataTransfer();
      const over = deepHit(end.x, end.y) || endEl || document.body;
      const dragEv = (el, type, p) => el.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, composed: true, clientX: p.x, clientY: p.y, dataTransfer: dt,
      }));
      moveTo(src, a.x, a.y);
      fire(src, "pointerdown", a.x, a.y);
      fire(src, "mousedown", a.x, a.y);
      dragEv(draggable, "dragstart", a);
      dragEv(over, "dragenter", end);
      const accepted = !dragEv(over, "dragover", end); // a drop target says yes by cancelling dragover
      if (accepted) dragEv(over, "drop", end);
      dragEv(draggable, "dragend", end);
      return `dragged ${roleOf(draggable)} "${nameOf(draggable)}" to ${roleOf(over)} "${nameOf(over)}" (HTML drag and drop${accepted ? "" : "; the target didn't accept the drop"})`;
    }
    moveTo(src, a.x, a.y);
    fire(src, "pointerdown", a.x, a.y);
    if (fire(src, "mousedown", a.x, a.y)) focusFor(src);
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      const x = a.x + ((end.x - a.x) * i) / steps;
      const y = a.y + ((end.y - a.y) * i) / steps;
      moveTo(deepHit(x, y) || src, x, y, { buttons: 1 });
      await pause(16); // one frame per step, for libraries that track movement over time
    }
    const drop = deepHit(end.x, end.y) || src;
    fire(drop, "pointerup", end.x, end.y);
    fire(drop, "mouseup", end.x, end.y);
    return `dragged from ${top(a.x, a.y)} to ${top(end.x, end.y)}, released over ${roleOf(drop)} "${nameOf(drop)}"`;
  }

  // ---------------- typing ----------------
  // Fields Claude must never type into: passwords, payment details and one-time codes. Detected from the field's
  // type, autocomplete, masking, and its name, id, label, placeholder and ARIA text. Best effort: a page can still
  // disguise a field, so the skill also tells Claude to leave these to the user. Bare words such as "pass", "exp"
  // and "pin" inside longer names (passScore, expiryDate, pinned) don't count: they blocked ordinary fields.
  const SENSITIVE_HINT = new RegExp([
    "\\bpass(word|wd|code|phrase)\\b", "m[ậa]t kh[ẩa]u", "\\bpin( ?code| ?number)?\\b",
    "\\bcard ?(number|no|num)\\b", "\\bcc ?(number|num|csc|cvc|cvv|exp)", "\\bcvv2?\\b", "\\bcvc\\b", "\\bcsc\\b",
    "security ?code", "\\b(card|cc) ?exp", "\\bexp(iry|iration)? ?(month|year|mm|yy)\\b", "\\bmm ?/ ?yy\\b",
    "\\botp\\b", "one ?time ?(code|pass)", "verification ?code", "auth(entication)? ?code", "\\b2fa\\b", "\\bmfa\\b",
    "\\bssn\\b", "social security", "\\biban\\b", "routing ?number", "account ?number",
  ].join("|"), "i");

  function hintText(el) {
    const parts = ["name", "id", "aria-label", "placeholder", "title"].map((a) => el.getAttribute(a) || "");
    try { if (el.labels) for (const l of el.labels) parts.push(l.textContent || ""); } catch (e) { /* not labelable */ }
    const lb = el.getAttribute("aria-labelledby");
    if (lb) for (const id of lb.split(/\s+/)) parts.push((el.getRootNode().getElementById?.(id) || document.getElementById(id))?.textContent || "");
    // "cardNumber", "card_number" and "card-number" all become "card number"
    return parts.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.[\]]+/g, " ").slice(0, 2000);
  }

  // Why a field is off limits, or "" when it isn't. The reason goes into the refusal, so a wrong match can be
  // seen and reported instead of guessed at.
  function sensitiveReason(el) {
    if (!el || !el.getAttribute) return "";
    const type = (el.getAttribute("type") || "").toLowerCase();
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (el.tagName === "INPUT" && type === "password") return "it is a password field";
    // Sites put autocomplete="new-password" on dropdown search inputs to stop browser autofill; those hold no secret.
    const picker = el.getAttribute("role") === "combobox" || type === "search";
    const acHit = /\bcc-[a-z-]*|one-time-code/.exec(ac) || (!picker && /[a-z-]*password/.exec(ac));
    if (acHit) return `its autocomplete is "${acHit[0]}"`;
    try {
      const masking = getComputedStyle(el).getPropertyValue("-webkit-text-security");
      if (masking && masking !== "none") return "its text is masked like a password"; // a text field drawn as dots
    } catch (e) { /* ignore */ }
    const editable = el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable ||
      (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color", "hidden"].includes(type));
    const hit = editable && SENSITIVE_HINT.exec(hintText(el));
    return hit ? `its name or label contains "${hit[0].trim().slice(0, 30)}"` : "";
  }
  const isSensitive = (el) => !!sensitiveReason(el);
  const refused = (el) => `Typing into password/payment fields is disabled: this field is refused because ${sensitiveReason(el)}. Ask the user to fill it in.`;

  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  const nativeSetter = (el) =>
    Object.getOwnPropertyDescriptor(el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set;

  function keyInit(ch) {
    let code = "";
    if (/^[a-z]$/i.test(ch)) code = `Key${ch.toUpperCase()}`;
    else if (/^[0-9]$/.test(ch)) code = `Digit${ch}`;
    else if (ch === " ") code = "Space";
    return { key: ch, code, bubbles: true, cancelable: true, composed: true };
  }

  // Fallback when the editor command is refused: set the value the way React and similar libraries notice.
  function insertIntoField(el, str) {
    const set = nativeSetter(el);
    let start = null, end = null;
    try { start = el.selectionStart; end = el.selectionEnd; } catch (e) { /* type without selection API */ }
    let v = el.value;
    if (start != null && end != null) v = v.slice(0, start) + str + v.slice(end);
    else v += str;
    set.call(el, v);
    if (start != null) { try { el.setSelectionRange(start + str.length, start + str.length); } catch (e) { /* ignore */ } }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: str }));
  }

  // Insert text as the browser's own editor does (beforeinput/input events, undo history, the page's input filters).
  function insertText(el, str, isField) {
    let ok = false;
    try {
      ok = str === "\n" && !isField
        ? document.execCommand("insertParagraph")
        : document.execCommand("insertText", false, str);
    } catch (e) { ok = false; }
    if (!ok && isField) insertIntoField(el, str);
  }

  function focusedFrame(args) {
    const a = deepActive();
    return a && FRAME_TAGS.test(a.tagName) ? delegate(a, args) : null;
  }

  function type({ text, ref, replace }) {
    if (ref == null) { const d = focusedFrame({ text, replace }); if (d) return d; }
    const el = ref != null ? byRef(ref) : deepActive();
    if (ref != null) {
      if (!inViewport(el)) el.scrollIntoView({ block: "center", behavior: "instant" });
      el.focus();
    }
    if (isSensitive(el)) throw new Error(refused(el));
    const isField = el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "image"].includes(el.type)));
    const editable = el && el.isContentEditable;
    if (!isField && !editable) throw new Error(`Focused element is not editable (${el ? roleOf(el) : "none"}). Click a field first or pass a ref.`);
    if (replace) {
      // select what is there, so the first inserted character replaces it; with no text, delete it
      if (isField) el.select(); else document.execCommand("selectAll");
      if (!String(text).length) { try { document.execCommand("delete"); } catch (e) { /* ignore */ } }
    }
    for (const ch of String(text)) {
      const init = ch === "\n" ? { key: "Enter", code: "Enter", bubbles: true, cancelable: true, composed: true } : keyInit(ch);
      const ok = el.dispatchEvent(new KeyboardEvent("keydown", init)) && el.dispatchEvent(new KeyboardEvent("keypress", init));
      if (ok && !(ch === "\n" && isField && el.tagName !== "TEXTAREA")) insertText(el, ch, isField);
      el.dispatchEvent(new KeyboardEvent("keyup", init));
    }
    if (isField) el.dispatchEvent(new Event("change", { bubbles: true }));
    return `${replace ? "replaced the content with" : "typed"} ${String(text).length} chars ${replace ? "in" : "into"} ${roleOf(el)} "${nameOf(el)}"`;
  }

  const KEY_ALIASES = {
    enter: "Enter", return: "Enter", tab: "Tab", escape: "Escape", esc: "Escape", backspace: "Backspace",
    delete: "Delete", del: "Delete", space: " ", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft",
    arrowright: "ArrowRight", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
    home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
  };

  function focusables() {
    return [...document.querySelectorAll("a[href],button,input:not([type=hidden]),select,textarea,[tabindex],[contenteditable]:not([contenteditable=false]),summary")]
      .filter((e) => !e.disabled && e.tabIndex >= 0 && isVisible(e));
  }

  function pressOne(combo) {
    const parts = combo.split("+").filter(Boolean);
    let keyName = parts.pop() || "";
    const mods = parts.map((p) => p.toLowerCase());
    const ctrlKey = mods.includes("ctrl") || mods.includes("control");
    const shiftKey = mods.includes("shift");
    const altKey = mods.includes("alt");
    const metaKey = mods.includes("meta") || mods.includes("cmd") || mods.includes("win");
    const key = KEY_ALIASES[keyName.toLowerCase()] || (keyName.length === 1 ? keyName : keyName[0].toUpperCase() + keyName.slice(1));
    const el = deepActive() || document.body;
    // No key at all (not even shortcuts like ctrl+v) reaches a password, payment or one-time-code field.
    if (isSensitive(el)) throw new Error(`Keys can't be sent while a password, payment or one-time-code field is focused (${sensitiveReason(el)}). Ask the user to fill it in.`);
    const code = key === " " ? "Space" : key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /[0-9]/.test(key) ? `Digit${key}` : "") : key;
    const init = { key, code, ctrlKey, shiftKey, altKey, metaKey, bubbles: true, cancelable: true, composed: true };
    if (key === "Enter") Object.assign(init, { keyCode: 13, which: 13 });
    const ok = el.dispatchEvent(new KeyboardEvent("keydown", init));
    const printable = key.length === 1 || key === "Enter";
    let pressOk = ok;
    if (ok && printable && !ctrlKey && !metaKey) pressOk = el.dispatchEvent(new KeyboardEvent("keypress", init));

    const isField = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (ok && pressOk) {
      if (key === "Enter") {
        if (el.tagName === "TEXTAREA") insertText(el, "\n", true);
        else if (el.tagName === "INPUT" && el.form) {
          if (typeof el.form.requestSubmit === "function") el.form.requestSubmit(); else el.form.submit();
        } else if (el.matches && el.matches("a[href],button,[role=button],[role=link],summary")) el.click();
      } else if (key === "Tab") {
        const list = focusables();
        const i = list.indexOf(el);
        const next = list[(i + (shiftKey ? -1 : 1) + list.length) % list.length];
        if (next) next.focus();
      } else if (key.toLowerCase() === "a" && (ctrlKey || metaKey)) {
        if (isField && typeof el.select === "function") el.select();
        else if (el.isContentEditable) document.execCommand("selectAll");
        else getSelection().selectAllChildren(document.body);
      } else if (key === "Backspace" && isField) {
        const set = nativeSetter(el);
        let s = null, e2 = null;
        try { s = el.selectionStart; e2 = el.selectionEnd; } catch (x) { /* ignore */ }
        if (s != null) {
          const from = s === e2 ? Math.max(0, s - 1) : s;
          set.call(el, el.value.slice(0, from) + el.value.slice(e2));
          el.setSelectionRange(from, from);
        } else set.call(el, el.value.slice(0, -1));
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      } else if (key === "Backspace" && el.isContentEditable) {
        document.execCommand("delete");
      } else if (key.length === 1 && !ctrlKey && !metaKey && !altKey && isField) {
        insertText(el, key, true);
      } else if (!isField && !el.isContentEditable) {
        const scrolls = { PageDown: innerHeight * 0.9, PageUp: -innerHeight * 0.9, " ": shiftKey ? -innerHeight * 0.9 : innerHeight * 0.9, ArrowDown: 40, ArrowUp: -40 };
        if (key === "Home") scrollTo({ top: 0, behavior: "instant" });
        else if (key === "End") scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        else if (scrolls[key] && el === document.body) scrollBy({ top: scrolls[key], behavior: "instant" });
      }
    }
    el.dispatchEvent(new KeyboardEvent("keyup", init));
    return combo;
  }

  function key({ keys, repeat = 1 }) {
    const d = focusedFrame({ keys, repeat });
    if (d) return d;
    const list = String(keys).trim().split(/\s+/).filter(Boolean);
    if (!list.length) throw new Error("No keys given.");
    const done = [];
    for (let i = 0; i < repeat; i++) done.push(...list.map(pressOne));
    const a = deepActive();
    return `pressed ${done.join(" ")}; focus now ${a ? `${roleOf(a)} "${nameOf(a)}"` : "none"}`;
  }

  function scrollableAncestor(el) {
    for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight;
      const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && e.scrollWidth > e.clientWidth;
      if (canY || canX) return e;
    }
    return null;
  }

  function scroll(args) {
    const { direction, amount = 3, x, y } = args;
    const px = Number(amount) * 100;
    const dx = direction === "left" ? -px : direction === "right" ? px : 0;
    const dy = direction === "up" ? -px : direction === "down" ? px : 0;
    let target = null;
    if (x != null && y != null) {
      const el = deepHit(x, y);
      if (el && FRAME_TAGS.test(el.tagName)) { const d = delegate(el, args, x, y); if (d) return d; }
      target = el && scrollableAncestor(el);
    }
    if (target) {
      target.scrollBy({ left: dx, top: dy, behavior: "instant" });
      return `scrolled element ${roleOf(target)} by ${dx},${dy}; now at ${Math.round(target.scrollLeft)},${Math.round(target.scrollTop)}`;
    }
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
    return `scrolled window by ${dx},${dy}; now scrollY ${Math.round(scrollY)} of ${document.documentElement.scrollHeight - innerHeight}`;
  }

  function form_input({ ref, value }) {
    const el = byRef(ref);
    if (isSensitive(el)) throw new Error(refused(el));
    if (el.tagName === "SELECT") {
      const v = String(value);
      const opt = [...el.options].find((o) => o.value === v) || [...el.options].find((o) => o.text.trim().toLowerCase() === v.toLowerCase());
      if (!opt) throw new Error(`No option "${v.slice(0, 80)}". Options: ${[...el.options].map((o) => o.text.trim() || o.value).slice(0, 30).join(" | ")}`);
      el.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `selected "${opt.text.trim()}"`;
    }
    const isCheck = el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio");
    const isAriaCheck = /^(checkbox|radio|switch)$/.test(el.getAttribute("role") || "");
    if (isCheck || isAriaCheck) {
      const want = !(value === false || value === 0 || /^(false|0|off|no|unchecked)$/i.test(String(value)));
      const cur = isCheck ? el.checked : el.getAttribute("aria-checked") === "true";
      if (cur !== want) el.click(); // click toggles state and fires input/change natively
      if (isCheck && el.checked !== want) {
        el.checked = want;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return `${roleOf(el)} now ${isCheck ? (el.checked ? "checked" : "unchecked") : el.getAttribute("aria-checked")}`;
    }
    throw new Error(`form_input supports select, checkbox and radio; got ${roleOf(el)}. Use click for custom dropdowns and type for text fields.`);
  }

  // Resolves once the page has stopped changing for `quiet` ms, or after `max` ms on pages that never stop.
  function settle({ quiet = 250, max = 1500 }) {
    return new Promise((resolve) => {
      const started = Date.now();
      let timer = null;
      const done = () => { obs.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve(Date.now() - started); };
      const obs = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, quiet); });
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      timer = setTimeout(done, quiet);
      const cap = setTimeout(done, max);
    });
  }

  // Calls the tab's own site the way the page's scripts do: same cookies, same CORS rules. Never another site.
  async function request({ method = "GET", path, body, headers = {} }) {
    const url = new URL(path, location.href);
    if (url.origin !== location.origin) throw new Error(`Only the tab's own site (${location.origin}) can be called, not ${url.origin}. Open a tab on that site first.`);
    const names = Object.keys(headers);
    const bad = names.find((k) => /^(cookie|authorization|host)$/i.test(k));
    if (bad) throw new Error(`The ${bad} header can't be set. The browser sends the tab's own cookies.`);
    const h = {};
    for (const k of names) {
      const v = headers[k];
      if (v && typeof v === "object") {
        // { fromCookie: name }: the CSRF pattern, where a header must repeat a cookie the page's scripts can read.
        // The value goes into the request only; it is never returned. HttpOnly cookies are not in document.cookie.
        const name = String(v.fromCookie || "");
        const hit = name && document.cookie.split("; ").find((c) => c.startsWith(`${name}=`));
        if (!hit) throw new Error(`No cookie named "${name}" that this page's scripts can read (HttpOnly cookies can't be copied into a header).`);
        const raw = hit.slice(name.length + 1);
        try { h[k] = decodeURIComponent(raw); } catch (e) { h[k] = raw; }
      } else h[k] = String(v);
    }
    if (body != null && !names.some((k) => /^content-type$/i.test(k))) h["Content-Type"] = "application/json";
    // content.fetch is the page's own fetch; plain fetch in a content script has the add-on's cross-site rights
    const pageFetch = typeof content !== "undefined" && content.fetch ? content.fetch.bind(content) : null;
    if (!pageFetch) throw new Error("This page doesn't allow requests from the add-on.");
    const init = { method, headers: h, credentials: "same-origin" };
    if (body != null) init.body = String(body);
    const res = await pageFetch(url.href, cloneInto(init, content));
    if (new URL(res.url).origin !== location.origin) throw new Error(`The request was redirected to another site (${new URL(res.url).origin}); its reply is not shown.`);
    const type = res.headers.get("content-type") || "";
    const head = `HTTP ${res.status} ${res.statusText}`.trim() + `\ncontent-type: ${type || "(none)"}` + (res.redirected ? `\nredirected to: ${res.url}` : "");
    if (/^(image|audio|video|font)\/|octet-stream|pdf|zip/i.test(type)) return `${head}\n\n(binary body not shown)`;
    const text = await res.text();
    const MAX = 100000;
    return `${head}\n\n${text.length > MAX ? `${text.slice(0, MAX)}\n[cut: ${text.length} characters in all]` : text}`;
  }

  const handlers = {
    viewport: () => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY }),
    read_page, get_page_text, find, click, hover, drag, scroll_to, type, key, scroll, form_input, settle, request,
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.__claude) return undefined;
    const args = msg.args || {};
    if (args.origin && Number.isFinite(args.origin.x) && Number.isFinite(args.origin.y)) origin = { x: args.origin.x, y: args.origin.y };
    return Promise.resolve()
      .then(() => {
        const fn = Object.hasOwn(handlers, msg.cmd) ? handlers[msg.cmd] : null;
        if (!fn) throw new Error(`Unknown page command ${msg.cmd}`);
        return fn(args);
      })
      .then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: (e && e.message) || String(e) }));
  });
})();
