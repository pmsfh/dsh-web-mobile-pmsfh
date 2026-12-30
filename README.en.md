# dsh-web-mobile-pmsfh

[简体中文](README.md) | **English**

A dedicated mobile page for DeepSeek Harness: open the main site on a mobile
device and you land in a separate interface built for narrow screens, with
sessions, conversations, attachments, and approvals in one place. The desktop
interface and the upstream repository stay untouched.

It serves a standalone mobile page at `/dsh-web-mobile-pmsfh/`, calls DSH's own
APIs directly, does not load the official frontend, and does not modify
official code.

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![topic](https://img.shields.io/badge/topic-dsh--plugin-amber)](https://github.com/topics/dsh-plugin)
[![npm](https://img.shields.io/npm/v/dsh-web-mobile-pmsfh.svg)](https://www.npmjs.com/package/dsh-web-mobile-pmsfh)
[![dsh](https://img.shields.io/badge/dsh-0.2.2%20~%200.4-5B6EF5)](https://github.com/deepseek-ai/deepseek-harness)

## Features

- **Sessions**: grouped by workspace and collapsible, plus "Ungrouped"; create,
  rename, and delete workspaces — rename and delete live behind the workspace
  row's ⋯ menu or a long-press, and deleting only removes a workspace from the
  list, keeping the directory and session records, with its sessions moving to
  "Ungrouped"; long-press a session or tap its ⋯ to open the session action
  sheet with pin / unpin and archive, and the session page's ⋯ menu pins or
  archives the open session — pinned rows float to the top of their group
  (recency still orders within each tier), the preference stays in the local
  browser, and archiving a pinned session clears its pin, including archive
  updates synced from other devices; the search box above
  the list filters sessions by title (searching overrides group folds;
  tapping a group header in search results does not rewrite the fold
  preference, and groups without matches are hidden entirely); the header
  plus and the empty-state button first ask whether to create a workspace or
  a session — a new workspace picks its folder through an inline directory
  browser and is created together with its session, while a new session only
  picks an existing workspace; permission defaults to "Workspace Write" (Read
  Only / Workspace Write / Full access; the Full access option carries the
  risk tone and requires a risk confirmation, and a disabled create button
  states why); with no workspace only the workspace path is offered; opening a
  link to an archived or missing session states why and offers a button back
  to the session list; after a run ends, a session you have not opened shows
  a steady green dot that clears once you open it (while the page is hidden
  or unfocused, a completion is not marked read automatically; it is marked
  once the session is visible and focused again)
- **Conversations**: streaming output, collapsible reasoning, a notice when
  context is compacted; markdown and code block rendering with one-tap copy
  for code blocks, stop while generating, paginated history as you scroll up,
  stick to the bottom with a one-tap return; the empty-conversation note sits
  centered in the message area
- **Slash commands**: typing `/` at the start of the composer opens this session's command catalog (name plus description, prefix filtering, Enter or tap to fill); sending a line that starts with a known command routes to command execution instead of the model; commands that do not declare attachment support refuse to send with attachments
- **Attachments**: pick files on the device, upload for a receipt, and send them
  with the next message through the official conversation attachment channel;
  8 MB per file, removable before sending, not written to the workspace
- **Approvals**: out-of-scope operations raise an approval card with allow
  once, deny, later, or a custom command of your own; the card shows the
  explanation plus the correlated tool call's command or file, with collapse
  for long content and one-tap copy
- **Pending requests**: questions and approvals count in the header no matter
  which page you are on; tap to open the conversation and handle it, and "Later"
  keeps the request available when you come back. After the page closes or the
  connection drops, DSH re-delivers unhandled requests when the page opens
  again
- **Models**: switch model and reasoning level within a session; a failed load
  shows the cause and offers retry
- **Files**: list and download workspace files, read-only
- **Interface**: Chinese and English — the browser language is used unless a
  choice was made in the settings sheet, where "Language" switches between
  中文 and English and saves it on the device (the page reloads to apply);
  light and dark follow
  the system; the composer rides above the soft keyboard, and with a mouse or
  trackpad Enter sends while Shift+Enter breaks the line; overlays share one
  focus scheme — the background is not interactive while open, Tab and Esc are
  bounded, focus returns to where it was on close, bottom sheets carry a top
  grabber that can be dragged down to dismiss, with an explicit close button
  alongside, and dialogs are named after their
  panel titles; the header shows no connection indicator while connected and
  shows a text pill (Connecting / Reconnecting / Disconnected) when the
  connection is not healthy; "Open desktop
  version" at the bottom of the list applies to this browsing session only,
  and a floating "📱" button appears in the corner after switching to return to
  the mobile page; "Font & size" in the settings sheet offers a 10–22px text
  size stepper (default 14px, adjusted with − / +) and three font families
  (system, serif, monospace) for conversation text, the session list and
  inputs; option rows inside panels scale with the size too (they stay on the
  system font), while
  the header, buttons and panel shells keep their size — and the choice is
  saved on the device;
  uses the existing DSH login state with guidance when it expires and a
  sign-out action

## Quick Start

Requirements: DSH `0.2.2` through `0.4`, prereleases included (see
Compatibility); DSH 0.3 / 0.4 itself requires Node.js ^24.22.3 or >= 26.13.1,
while the plugin requires Node.js 24 or later; pnpm is needed for the `dsh plugin` command —
enable it through corepack or install it globally:

```bash
corepack enable
```

or

```bash
npm i -g pnpm
```

Once pnpm is available, install the plugin one of two ways; after installing,
restart DSH, adjusting the restart command to how your deployment runs it.

### Option 1: Install from npm

Ready to use, with update prompts when new versions are released:

```bash
dsh plugin --profile web add dsh-web-mobile-pmsfh
```

### Option 2: Install from source

For your own modifications; keep the cloned directory, since updates are pulled
inside it:

```bash
git clone https://github.com/renlang119/dsh-web-mobile-pmsfh.git
dsh plugin --profile web add ./dsh-web-mobile-pmsfh
```

The `dsh plugin` command above installs the plugin for the server started by
`dsh web`. The DSH desktop client manages its own plugins; to use it there too,
open Settings → Plugins in the client.

If your npm points at a regional mirror and cannot find the package, append
`--registry=https://registry.npmjs.org`.

Restart command example:

```bash
sudo systemctl restart dsh-web
```

First visit: opening the main site on a mobile device redirects automatically,
or you can open `https://<domain>/dsh-web-mobile-pmsfh/` directly; if it does
not redirect, check whether "Open desktop version" was chosen in this browsing
session — that preference is session-scoped (sessionStorage) and resets when
the page is closed and reopened.

## Compatibility

| DSH | Status |
| --- | --- |
| `0.2.2` line (`0.2.2-rc.1` through `0.2.2`) | Supported; tested on `rc.1`, `rc.2`, `rc.3`, `rc.4`, `rc.5` |
| `0.2.3` line (alpha prereleases through the final release) | Inside the declared range; `0.2.3-alpha.3` tested, with the login gate now admitted by DSH's route authentication; earlier alphas and the final release are untested and get retested once released |
| `0.3` line (alpha prereleases through rc) | Inside the declared range; `0.3.0-rc.1` and `0.3.0-rc.2` passed a real temporary-instance test; later 0.3.x releases are untested individually |
| `0.4` line (alpha prereleases through rc) | Inside the declared range; `0.4.0-rc.1` adapted and passed an isolated-instance run (default 30/30, extended 33/33); other 0.4 prereleases not tested individually |
| `0.5.0` and later | Outside the declared range; endpoint signatures may change |

At install time the DSH version is checked against `engines.dsh` in
`package.json` (`>=0.2.2-rc.1 <0.5.0-0`), prereleases included; each DSH
release carries its own Node.js requirement in DSH's own manifest.

The row green dot for unread completions relies on DSH's
`sessionStatus/follow` and `sessionStatus/mark` (available from 0.2.3). DSH
0.2.2 lacks that endpoint, so the page falls back to local tracking that only
covers completions seen while the page stays open; it does not survive a
reload or a closed page.

Browser compatibility: on Chromium 125–128, the official desktop page gets
positioning fallbacks for the model menu, context-usage panel, and session
hover preview cards; Chromium 129 and later are unaffected. Chromium 124 and
earlier have no CSS anchor positioning, so the official desktop page is out
of scope there; use the mobile page or a newer browser. Other menus only lose
edge-flip fallbacks.

## Tech Stack

Node.js 24+ · DeepSeek Harness `0.2.2` ~ `0.4` · Cordis plugin · vanilla
JavaScript (no build) · markdown-it

The mobile page is a single-page vanilla JS app; it does not load the official
frontend or go through a bundler, and it has no extra runtime dependencies —
clone and run.

## Project Structure

```text
dsh-web-mobile-pmsfh/
├─ lib/
│  ├─ index.js        host half: static routes behind the login gate
│  └─ html-locale.js  first-frame HTML title and lang for both languages
├─ client/client.js   desktop client: narrow-screen redirect and legacy-browser positioning fallbacks
├─ mobile/            mobile page
│  ├─ index.html
│  ├─ app.js / app.css
│  └─ vendor/         markdown-it and CJK punctuation patch
├─ test/              automated tests (node:test)
├─ tools/
│  ├─ browser-smoke.mjs  credential-free browser smoke (CI)
│  └─ e2e/            pre-release smoke against a real DSH instance, not run in CI
├─ .github/           CI checks
├─ cordis.patch.yml   plugin mount configuration
├─ types.d.ts         protocol and data shapes
└─ tsconfig.json      type-check only, no emit
```

## Architecture

The plugin has three parts, all inside the plugin directory, with zero changes
to the main repository; `cordis.patch.yml` inserts the plugin into the
profile's layer stack:

| Part | Role |
| --- | --- |
| `lib/index.js` | Host half: static routes behind the DSH login gate — on 0.2.3+ DSH authenticates the route and hands the admitted Peer to the handler (top-level navigations to the page entries are handed to the login gate's guard, which 302s to the login page); on 0.2.2 the handler falls back to the `connection.admit` check |
| `lib/html-locale.js` | Host half: picks the first-frame HTML `lang` and title from the saved language cookie when present, otherwise `Accept-Language`, matching the page's own language choice |
| `client/client.js` | Client half: bounces narrow touch screens (coarse pointer, ≤ 768px) to the mobile page; on Chromium 125–128, adds positioning fallbacks for the official model menu, context-usage panel, and hover preview cards |
| `mobile/` | The mobile page: a vanilla JS single-page app, no official frontend, no bundler |

The mobile page talks to DSH exclusively through DSH's own wire protocol
(Typert Gateway) — there are no plugin-private endpoints:

- `POST /api/<method>`: unary RPC (sessions, workspaces, models, files, …)
- `WS /api/remote.mux`: frame-multiplexed long connection (session journal
  streams, workspace baselines, the event bus)
- `POST /api/$events/result`: approval and question answers

Five resource routes, plus a bare-path 302 redirect:

| Path | Content |
| --- | --- |
| `/dsh-web-mobile-pmsfh/` | Mobile page |
| `/dsh-web-mobile-pmsfh/app.js` | Page script |
| `/dsh-web-mobile-pmsfh/app.css` | Page styles |
| `/dsh-web-mobile-pmsfh/vendor/markdown-it.min.js` | Markdown rendering |
| `/dsh-web-mobile-pmsfh/vendor/markdown-it-cjk-friendly.min.js` | `**` handling for CJK |

Page files and vendor files are both read from disk per request (`no-cache`
with a content-hash ETag, 304 when unchanged), so a plugin update plus a
dsh-web restart takes effect immediately; updating a vendor file needs no
filename change or version parameter. When the login check or a file read
fails (401/403/405/404/500/503), the answer is plain text with `no-store`;
an unavailable check service and an unreadable file are also written to the
DSH log.

## DSH API Dependencies

The mobile page calls these internal DSH endpoints directly
(`session/follow`, `workspace/follow`, `sessionStatus/follow`, and `$events`
ride the mux connection; the rest are unary RPC):

| Endpoint | Purpose |
| --- | --- |
| `session/list`/`session/create`/`session/prompt`/`session/cancel` | List/create/prompt/stop |
| `session/selectModel` / `models/catalog` / `session/modelCatalog` | Model and reasoning level; the catalog tries `models/catalog` first and falls back to `session/modelCatalog` on older hosts |
| `session/events` / `session/follow` | Paginated history and the live journal stream |
| `workspace/create` / `workspace/rename` / `workspace/delete` | Workspace management |
| `workspace/archiveSession` / `workspace/follow` | Archive sessions; workspace baseline stream |
| `sessionStatus/follow` / `sessionStatus/mark` | Session reading state stream and read marks (source of the row green dot) |
| `directoryPicker/list` / `directoryPicker/createDirectory` | New-workspace directory browser |
| `commands/list` | Per-session command catalog (data source for the slash popup and send routing) |
| `commands/execute` | Command execution: send routing for leading-slash lines and permission preset setup |
| `fileUploads/upload` | Attachment upload; the receipt is sent with the next message |
| `workspaceFiles/list` / `workspaceFiles/readBytes` | Workspace file list and download |
| `$events/result` | Approval and question answers |

Starting with 0.4, `workspaceFiles/list` and `workspaceFiles/readBytes` take a `location` absolute-path argument (older versions use `path`); the mobile page calls the 0.4 form first and falls back to the old shape on an argument error.

The model catalog moved from `session/modelCatalog` to `models/catalog` in 0.2.3-alpha.4; the mobile page tries `models/catalog` first and only falls back to the old endpoint when it is missing (404 / not-found), not on authentication failures or timeouts.

These are DSH-internal endpoints with no stability promise: when the check
service is unavailable, the plugin returns 503 and does not let the request
through; an endpoint signature change breaks the affected features until the
plugin adapts (see Compatibility).

## Quality

- **Types**: `types.d.ts` defines the protocol and data shapes; sources use
  `@ts-check`; `tsc --noEmit` is clean
- **Syntax**: `npm test` compiles app.js and vendor files and checks CSS,
  locale keys, asset references and host routes
- **Assets**: content-hash ETags return 304 on repeat visits and take effect
  right after an upgrade
- **No build chain**: the repository is the runtime artifact; no install or
  build step

## Security

- No account system of its own: unauthenticated access to the plugin page is
  rejected by DSH's login check (401); if that check service is unavailable,
  the plugin returns 503 and does not let the request through
- When exposing the service through a reverse proxy, add authentication at the
  proxy layer (Basic Auth / OIDC / mTLS) and do not expose the DSH port
  directly to the internet
- Model output is rendered by markdown-it (`html: false`), and links are
  limited to `http/https/mailto`; HTML responses carry CSP, nosniff,
  no-referrer, and `X-Frame-Options: DENY`
- Live connections (WebSocket) rely on the browser interpreting
  `connect-src 'self'` as covering same-origin ws/wss per the CSP3
  semantics; iOS 15 and earlier WebKit do not support that interpretation,
  and when the CSP blocks the connection the page only shows the connection
  error and retries with backoff — the list and the chat view will not
  refresh on their own. The CSP is deliberately not widened to explicit
  `ws:` / `wss:` (that would allow any host); users on affected systems
  should update their browser
- Images in replies are never loaded: remote images render as plain links
  (`img-src` only allows `self` and `data:`), while same-origin/data images
  stay as raw markdown text; tracking pixels cannot leak the visitor IP to
  third-party image hosts

## Self-check & Troubleshooting

- The plugin page bounces back to the DSH login page: not signed in or the
  session expired — sign in on the main site first
- The plugin page returns 503 (body `authentication unavailable`, the same
  text as DSH's own 503): DSH's login-check service is unavailable, the plugin
  refuses to let the request through and writes one line to the DSH log —
  restore DSH itself first. A 503 on the plugin page and its static assets
  after upgrading to the `0.2.3` line, while the main site works, means the
  plugin predates the `0.2.3` adaptation — update the plugin first
- A phone opening the main site does not land on the mobile page: "Open desktop
  version" was chosen in this browsing session (session-scoped, sessionStorage);
  closing and reopening the page restores the default, and a phone switched to
  the desktop page shows a floating "📱" button to return
- The session list loads but the model list is unavailable: the DSH backend
  model service is failing — check DSH's own logs
- After a DSH upgrade the plugin page fails or misbehaves: an internal endpoint
  signature may have changed; check Compatibility for the adapted version and
  wait for the plugin to catch up

## Known limitations

- The plugin provides no network connectivity of its own: it does no port
  forwarding, NAT traversal, or traffic relay. The mobile page is served under
  the same address as DSH and listens on no separate port, so its reachability
  matches the DSH site. If DSH is reachable from the public internet, a mobile
  device on any network can open the same address; if it runs only on a private
  network, the device must join that network; if it runs only on the local
  machine, it is reachable only from that machine. When DSH is deployed locally
  or you use the desktop client, a desktop browser will not enter the mobile
  page by default; to test that page, enable device emulation or use a mobile
  emulator.
- Subagent sessions are not listed (matching the desktop sidebar)
- Pending requests are re-delivered by DSH after the page closes or the
  connection drops; reopening the page shows them again. A dsh-web restart
  aborts that turn, so it must be started again
- Attachments use the official conversation attachment channel and are not
  written to the workspace; workspace files are read-only
- Attachment uploads and workspace file downloads share an 8 MB per-file cap;
  oversized attachments are refused with a notice, and oversized workspace files
  with a reported size are marked in the list and do not start a download when
  tapped
- While a turn is running the send button becomes Stop; the next message waits
  until the turn ends, and the page does not show queue depth
- The plugin consumes DSH-internal endpoints with no stability promise: an
  endpoint signature change breaks the affected features until the plugin
  adapts
- Trusted Types are not enabled in the CSP: chat content is rendered by
  markdown-it and attached via innerHTML assignments in app.js; safety relies
  on render-time whitelisting (validateLink) and escaping rather than a
  runtime policy. require-trusted-types-for stays off until the rendering
  chain ships trusted-types support
- No one-shot screen reader announcement when a turn finishes: the message
  area carries `role=log` but live announcements are explicitly off
  (`aria-live=off`), so streaming slices do not interrupt the reader; the
  reader will not say "done" on its own and the message area must be browsed
  manually. The trigger semantics (final answer, empty turn, replayed
  history, subagents) will be revisited after real screen reader testing
- Login gates do not share one login/logout contract: the Host recognises only
  dsh-auth-gate, dsh-login, dsh-web-startup-auth, dsh-remote, dsh-auth-gateway,
  dsh-frontgate and dsh-webui-auth, and uses each gate's own routes to sign out
  and to return to its login page; for any other gate (including reverse-proxy
  authentication) the sign-out entry is hidden and an expired session reloads
  the current address for the gate to handle. Signing out ends only that gate's
  own session; logins created through a DSH access link, QR code or device
  pairing stay signed in
- Single-user use is recommended: DSH itself does not separate accounts, so a
  shared deployment needs isolation in front

## Update

Installed from npm: update to the new version and restart.

```bash
dsh plugin --profile web add dsh-web-mobile-pmsfh@latest
sudo systemctl restart dsh-web
```

Installed from source: pull the latest code in the cloned directory and
restart.

```bash
git pull
sudo systemctl restart dsh-web
```

## Uninstall

Remove the plugin from the `web` profile and restart:

```bash
dsh plugin --profile web remove dsh-web-mobile-pmsfh
sudo systemctl restart dsh-web
```

## Development

Local development uses Node.js 24 (the repo ships an `.nvmrc`, so `nvm use`
works); use a separate `DSH_HOME` and port so production data is unaffected:

```bash
DSH_HOME=~/.dsh-test dsh --profile web --no-open --port 3099
```

- No build chain: the repository is the runtime artifact; changes land after a
  dsh-web restart (page files are read from disk per request)
- Checks: `npm run typecheck` (`tsc --noEmit`; `@ts-check` applies per file),
  `npm test` (syntax, CSS, i18n keys, asset references and host routes), and
  `npm run smoke:browser` (credential-free browser smoke across 320/390 in
  light and dark, attachment sheet and approval primary-button contrast).
- Debug hooks: the page exposes `__dshwm.dispatch()`, which injects synthetic
  mux frames to rehearse approval and question cards; `__frames` records the
  most recent 200 received frame types, and `__dshwm.pending()` returns the
  pending requests
- Soft-keyboard fit: `#app` is pinned to the visualViewport height, with the
  `interactive-widget=resizes-content` meta alongside, so the composer rides
  above the keyboard
- The dictionaries live in the `T` object at the top of `mobile/app.js` —
  Chinese and English key sets side by side; update both when changing UI copy

Implementation notes: static assets get content-hash ETags and return 304 on
repeat visits; bundled dependencies use the same `no-cache` as page files.

## License

[MIT](LICENSE) © 2026 renlang119
