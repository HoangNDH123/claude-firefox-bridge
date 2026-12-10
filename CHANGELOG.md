# Changelog

All notable changes to Firefox MCP Connect (the Claude plugin and its bridge) and Claude MCP Connect (the Firefox add-on).

## Plugin 1.0.12 and add-on 1.0.14 (CSRF headers for `request`)

- **A header can be filled from a cookie.** Many sites refuse a write unless a header repeats a cookie, such as `X-XSRF-TOKEN` and the `XSRF-TOKEN` cookie. Pass the header as `{ "fromCookie": "XSRF-TOKEN" }` and the add-on copies the URL-decoded cookie into it. The value goes into the request only and is never returned. Only cookies the page's own scripts can read are available, so an HttpOnly session cookie can't be copied.

## Plugin 1.0.11 and add-on 1.0.13 (calling a site's API)

- **New tool `request`.** It sends an HTTP request from a tab to that tab's own site, as the page's scripts do, so the call carries the user's sign-in cookies. Another origin is refused, also after a redirect. The `Cookie`, `Authorization` and `Host` headers can't be set. The reply is the status, the content type and up to 100,000 characters of the body.
- **Firefox 140 or newer is required** (142 on Android), up from 115. The manifest's data-collection declaration needs that version, and the lint warned about the mismatch.
- The action log records the method, the path, the header names and the body's length, never the body or header values.

## Plugin 1.0.10 and add-on 1.0.11 (sticky headers, batch replies)

- **A click by ref gets out from under a sticky header.** When something unrelated lies on top of the ref although it is in view, the ref is moved to the middle of the view and checked again before the click. If it is still covered, the click goes to what is on top, as before, and the reply says so.
- **Batch replies put each step on its own line.** Step results used to arrive as separate text blocks, which some apps showed run together.

## Plugin 1.0.9 and add-on 1.0.10 (filling fields faster)

- **`type` can replace a field's content.** With `replace: true` the text replaces what the field holds, and an empty text clears it. No click or select-all is needed first, so a suggestion popup lying over the next field can no longer take the click meant for it.
- **Shorter wait after typing and key presses.** They wait for 80 ms without page changes instead of 250 ms. Clicks keep the longer wait.

## Add-on 1.0.9 (dropdowns that carry a password autofill hint)

- **Dropdown search inputs are no longer refused.** Some sites set `autocomplete="new-password"` on a select's search input to stop browser autofill. The add-on treated that as a password field. An input with `role="combobox"` or `type="search"` is now exempt from that one hint; card and one-time-code hints still apply to it, and a plain text field with a password hint is still refused.
- **A refusal says why.** The message for a refused field names the rule that matched.
- The add-on ID changed for this fork, so it installs beside the original rather than over it.

## Plugin 1.0.8 and add-on 1.0.7 (acts more like a real browser)

Update both the add-on and the plugin: the new tools need add-on 1.0.7.

### Behaviour
- **Clicks go to what is on top.** A click by ref used to send its events to that element even when another one covered it. Now it goes to the element a real mouse would hit at that point. Dropdowns from component libraries such as Ant Design, where a label lies over the real input, open as they do for a person. When the element on top isn't the ref itself, the reply says so.
- **Full pointer sequence.** A click now moves the pointer first, focuses what was clicked (or removes focus, when the click lands on nothing focusable), and no longer fires a second click as a fallback.
- **Typing uses the browser's editor.** Text is inserted with the editing command first, so pages get `beforeinput` and `input` events, undo works, and a page's own input filter is respected. The old way of setting the value is the fallback.
- **Actions wait for the page.** `click`, `type`, `key`, `drag` and `form_input` return once the page has loaded or stopped changing (at most about 1.5 s when nothing loads). A click that loads a page reports the new address.
- **Fewer fields are refused as sensitive.** The words `pass`, `exp` and `pin` inside longer names (`passScore`, `expiryDate`) no longer block a field. Password, card, security-code and one-time-code fields are refused as before, and Vietnamese password labels (`mật khẩu`) are now recognized.
- **Embedded frames are reachable**, including frames from other sites. `read_page`, `find` and `get_page_text` include them, refs inside a frame look like `f7r3`, and clicks by coordinates land inside the frame under the pointer. The sensitive-field check applies inside frames too.

### New tools and options
- `hover`, `drag` (mouse drags and HTML drag and drop) and `scroll_to`.
- `batch` runs several tools in one call and stops at the first error.
- `click`: `clicks` (1 to 3; a triple click selects the field's text) and `modifiers` (`ctrl`, `shift`, `alt`, `meta`).
- `screenshot`: `region` captures part of the viewport enlarged, and `scale` returns a smaller image.
- `read_page`: `ref` reads one part of the page, `depth` limits nesting, and `max_chars` replaces the 1500-line cap.
- `key`: `repeat`.

### Speed
- The page script is injected only when a page doesn't answer, instead of being checked before every command. That removes one or two round trips per call.
- `screenshot` lets Firefox render the wanted size directly instead of decoding and re-encoding the image, and no longer brings a background tab to the front.

### Tests
- New `test/parity-e2e.mjs`: 29 live checks against the real add-on in a throwaway Firefox profile, on a local test page.
- The selftest expects 22 tools.

## Plugin 1.0.7 and add-on 1.0.6 (local folders)

- **New `open_local` tool** (off by default). In the add-on, the user switches on **Local folders** (toolbar popup) and lists the folders Claude may open (Options). Claude can then show a file from those folders, such as a viewer page, in a new tab.
  - **Why it's served over http:** Firefox add-ons can't open `file://` addresses, so the bridge serves the file read-only at `http://127.0.0.1:<port>/local/<random key>/...`.
  - **Parameters:** paths given as parameters become addresses too, so a page can load other approved files.
- **Safety:**
  - Only the user can approve folders: Claude can't open the add-on's pages.
  - Serving stops within seconds of switching it off.
  - Requests for other host names are refused, which blocks DNS rebinding.
  - The address carries a key that changes on every start.
  - Paths are resolved with symlinks followed and must stay inside an approved folder.
  - There are no folder listings, and only GET/HEAD are allowed.
- **The http(s)-only rule for `tab_open` and `navigate` is unchanged.**
- **Tests:** the selftest now runs 70 checks, 11 of them new for local folders.

## Plugin 1.0.6 and add-on 1.0.5: October 23, 2026 (security update)

Found by a penetration test run from Claude Cowork, which attacked the latest builds through the tools themselves. Update both the add-on and the plugin. Details are in [SECURITY-AUDIT.md](SECURITY-AUDIT.md), Audit 2.

### Security
- **Only web addresses can be opened (SEC-13, medium).** `tab_open` and `navigate` used to accept app links such as `calculator:`, `ms-settings:`, `search-ms:` and `vscode:`. Firefox then asked "Allow Claude MCP Connect to open this link with …?", so one click, or the "Always allow" box ticked once, would let a prompt-injected page start Windows programs. Now only `http` and `https` are allowed. The bridge checks this, and the add-on checks it again. This also closes `view-source:` and `moz-extension:` tabs (SEC-14).
- **Links to apps or mail can't be clicked (SEC-15).** Clicking an in-page link that uses another scheme, such as `calculator:`, `ms-settings:` or `mailto:`, is refused. Ordinary `javascript:` in-page links still work.
- **No keys reach a protected field (SEC-16).** While a password, payment-card or one-time-code field is focused, every key is refused, including shortcuts like Ctrl+V. Before, only plain typing was.
- **Re-pairing can't break a working connection (SEC-17).** A code pasted into `connect_firefox` is now saved only after the add-on has logged in with it. A wrong or garbled code leaves the working code in place and says so.

### Tests
- The selftest now runs 59 checks: 16 refused address types, verify-before-save pairing, and status.
- The live attack suite now runs 30 checks: app and file addresses (refused by the bridge, and by the add-on on its own), link clicks, and keys on a focused password field.

## Plugin 1.0.5: October 23, 2026

- New `connection_status` tool. It reports the bridge version, whether Firefox is connected, the add-on's version and login type, and whether the add-on is up to date. It also tells the user how to update an outdated add-on, such as one still using the old login from version 1.0.3 or earlier. Before this, Claude had no way to tell which versions it was running.
- The add-on was unchanged in this release.

## 1.0.4: October 23, 2026 (security update)

Recommended for everyone. Update both the add-on and the plugin. Full details, evidence and test results are in [SECURITY-AUDIT.md](SECURITY-AUDIT.md).

### Security
- **The add-on now obeys only the real bridge (SEC-1, high).** Before, a program listening on the bridge's port could send the add-on commands. The add-on now ignores every message until the bridge has proved it knows your connection code.
- **The connection code is never sent any more (SEC-2).** The add-on and the bridge now log in with a challenge-response (HMAC-SHA256), so a program squatting on the port learns nothing it can reuse. Bridge copies that relay through each other verify the same way.
- **Pages can no longer hijack Claude's typing (SEC-3).** Element references now live only inside the add-on, so a page can't see them or plant an element that answers to one.
- **Better blocking of sensitive fields (SEC-4).** Typing is now refused in more password, payment-card and one-time-code fields: those with card-number, CVV, expiry or PIN names and labels, password-style masking, and fields inside shadow DOM.
- **The bridge resists floods before login (SEC-5).** Messages before login are capped at 8 KB, and at most 16 connections may wait to log in.
- **Commands are matched only by their own names (SEC-6).** Built-in names such as `constructor` are no longer accepted.
- **The action log no longer stores typed text (SEC-7).** It records only how many characters were typed.
- **Error messages no longer echo unlimited input (SEC-8).**
- The repository's `main` branch is now protected, and private vulnerability reporting is on ([SECURITY.md](SECURITY.md)).

### Compatibility
- The 1.0.4 bridge still accepts the old login from add-on 1.0.3 and earlier, so nothing breaks while the add-on update rolls out. A later release will remove the old login.

### Tests
- New `test/security-e2e.mjs`: a malicious page and a port squatter tested against the real add-on in a throwaway Firefox.
- `test/selftest.mjs` adds security cases and now runs 49 checks.

## 1.0.3: October 23, 2026
- First public release: the plugin for Claude Code and Cowork, a one-click desktop extension, and the add-on on addons.mozilla.org.
- Pair by pasting the connection code in the chat (`connect_firefox`), for Claude apps that can't show plugin settings, such as Cowork.
- Welcome page that copies the connection code and has a "Back to Claude" button.
- Dependency-free bridge; several bridge copies share one Firefox connection.
