<p align="center">
  <h1 align="center">BiDi Browser MCP Server</h1>
  <p align="center">
    <strong>Control your real Firefox over the W3C standard protocol.</strong><br>
    Keep your cookies. Keep your sessions. Keep your containers.
  </p>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.2.1-blue" alt="Version">
  <img src="https://img.shields.io/badge/status-connect-orange" alt="Status">
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen" alt="Node">
  <img src="https://img.shields.io/badge/license-MIT-yellow" alt="License">
</p>

---

## Status

v0.2.1 — safety/lifecycle release. The stdio MCP server exposes `ping`,
`browser`, `tabs`, `page`, `interact`, `console`, `observe`, `context`
(containers), `spaces` (Zen), `cleanup`, `script`, and opt-in `network`.
Socket drops clear session state honestly; reconnect is explicit and no
mutation is replayed. Exact per-session records support a standalone operator
recovery CLI. Chromium browsers are supported without chromedriver: the
`chromium-bidi` mapper runs inside this server and translates BiDi to CDP,
with Firefox-only tools gated by a clear `UNSUPPORTED` error.

v1 attaches to a Firefox you start; it does not launch, profile-manage, or close
the browser. Launch/private/incognito control is future work.

The full design and protocol research ship on the `dev` branch. `main` carries
product code and release artifacts only.

## Why BiDi

Firefox removed CDP in Firefox 141. WebDriver BiDi is the W3C standard that
replaced it, and it is native in Firefox 129+ — no driver binary, no
Puppeteer/Playwright, no browser download.

Firefox-family browsers such as Zen, LibreWolf, Waterfox, and Floorp should work
once their Remote Agent is enabled; profile discovery still needs testing per
browser.

This server connects to an **already-running Firefox** over its native BiDi
WebSocket. Your logins, cookies, extensions, and containers stay intact.

## Tool surface

Eleven tools in `core`, plus `network` (visible with `BIDI_TOOLSET=network`
or `devtools`): `ping` · `browser` · `tabs` · `page` · `interact` · `console`
· `observe` · `context` · `spaces` · `cleanup` · `script` · `network`.

- `page` — snapshot (uid element map), readable text, and `navigate`
  (`wait: none | domContentLoaded | load`; failures map to
  `NAVIGATION_FAILED`).
- `interact` — act on snapshot uids: `click` `type` `clear` `press` `check`
  `select` `scroll` `upload`. Every action re-verifies the uid against the
  live page first (`ELEMENT_NOT_FOUND` / `STALE_UID` when the page moved on);
  clicks hit-test and refuse covered targets with `NOT_INTERACTABLE` (iframe
  and shadow crossings get boundary-specific fix text); input release is
  best-effort after ordinary dispatch outcomes and is not replayed after stale,
  cancelled, or uncertain work. The snapshot cache is dropped after dispatch.
  `type` returns only `valueLength`; `clear` returns only `cleared`, never field
  contents. `upload` returns `fileCount` and requires
  **`BIDI_ALLOW_UPLOAD=1`**, nonempty **`BIDI_UPLOAD_ROOTS`**, and a loopback
  session; every candidate must realpath to a regular file inside a trusted root.
  Read-write: `readOnlyHint: false`, `destructiveHint: true`, `openWorldHint: true`.
- `script` — `waitFor` polls constrained selector/text/URL/presence/visibility
  conditions without a gate (250 ms interval, 120 s cap). Arbitrary `waitFor`
  expressions and `evaluate` are credential-unsafe and gated by
  **`BIDI_ALLOW_SCRIPT_EVAL=1`**; the refusal names the flag.
- `network` — read-only waits for projected request/response metadata
  (`until: request|response`, `method`, `urlPattern`). URLs contain only origin
  plus pathname; credentials, query, fragment, headers, cookies, bodies, and raw
  errors are omitted. `urlPattern` matches that projected URL, so stripped
  secrets cannot be probed. Requires **`BIDI_ENABLE_NETWORK=1`**.
  **`BIDI_ALLOW_SENSITIVE_OUTPUT=1`** independently permits bounded raw event
  params through `observe.events` and raw-URL matching; `network.wait` output
  remains projected. Limits: 16,384 chars/string and 65,536 serialized
  chars/event with truncation metadata. `readOnlyHint: true`,
  `idempotentHint: false`.

Later — state and environment:

- `storage` — cookies first, then web storage
- `emulate` — locale, timezone, geolocation (tested null-reset only)
- network intercepts with scoped, auto-removed handlers
- `extensions` — Firefox, install gated by `BIDI_ALLOW_EXTENSION_INSTALL`
- opt-in `devtools` — `moz:debugging` (Firefox 153+) and `moz:profiler`
  (Firefox 154+), screencast (Firefox 154+), preload scripts and realms
- `BIDI_OUTPUT_MODE=file`, health monitor

Firefox-specific capabilities:

- **User contexts** - isolated containers / storage (not the same as a private
  window)
- **Web extension install/list/uninstall** (install is opt-in and path-gated)
- **Preload scripts** and script realms
- **Debugger and profiler** - `moz:debugging` (Firefox 153+) and
  `moz:profiler` (Firefox 154+), opt-in `devtools` toolset
- **Screencast** - Firefox 154+

Not available in BiDi (compared with CDP): full accessibility tree, CSS domain,
heap snapshots, network/CPU throttling, touch emulation. Debugger and profiler
are Firefox vendor modules, not part of the core W3C command set, and do not
exist in every browser.

## Cross-browser roadmap

Firefox-family browsers expose a native BiDi endpoint; this server attaches to
it directly. Chromium browsers (Chrome, Brave, Edge, Vivaldi, Chromium) expose
CDP only, so this server hosts the
[chromium-bidi mapper](https://github.com/GoogleChromeLabs/chromium-bidi)
in-process — no chromedriver and no driver binary. Safari is experimental and
partial, and is not supported yet.

## Requirements

- Node.js 20.19+
- Firefox 129+ for the core surface; 153 ESR recommended; 158+ for the full
  surface (debugger, profiler, screencast, newer emulation)
- Two runtime dependencies: `ws`, `@modelcontextprotocol/sdk`
- Optional: `chromium-bidi` for Chromium support. Its own `engines` range is
  Node 20.19+, 21.x, or 22.12+ (22.0–22.11 are excluded); Firefox works on the
  wider Node range either way.

## Chromium browsers (Chrome, Brave, Edge, …)

Chromium does not speak WebDriver BiDi natively: `--remote-debugging-port`
exposes CDP, a different protocol. When this server discovers a Chromium
endpoint it starts the **chromium-bidi mapper inside its own process**, hands
it a CDP connection, and keeps speaking BiDi to the tool layer. No chromedriver,
no extension, no browser restart.

1. Launch Chromium with `--remote-debugging-port=<port>`.
2. Approve the debugging permission dialog in the browser window when the
   server connects (Chromium asks once per connection).
3. The optional mapper is installed together with this package. If it is
   missing — an install that omitted optional dependencies, or Node outside
   the mapper's range — Chromium sessions fail with `MISSING_DEPENDENCY` and
   the fix names the exact command. npm users can install it beside the
   server:

   ```bash
   npm install -g chromium-bidi@158.0.8123-0   # global npm server
   npm install chromium-bidi@158.0.8123-0      # project npm server
   ```

   pnpm isolates global packages, so a separately installed global
   `chromium-bidi` is not visible to the server; reinstall the server itself
   (`pnpm add -g bidi-browser-mcp`) or run it through `pnpm dlx` instead.
   The version is pinned because the mapper's deep import is a build artifact.
   It also pulls `devtools-protocol` (about 30 MB on disk).

Discovery finds a running Chromium browser two ways: it reads
`DevToolsActivePort` from the standard Chrome, Brave, Edge, Chromium, and
Vivaldi user-data directories, and it resolves the `--user-data-dir` of a
running Chromium process — so portable installs work with no configuration.
`BIDI_CHROMIUM_DATA_DIR` adds directories explicitly (`;`-separated), and
`BIDI_WS_URL` can name the browser's
`ws://127.0.0.1:<port>/devtools/browser/<id>` URL. Chromium ports are never
probed as BiDi `/session` endpoints (they always answer 403).

`ping`, `browser`, `tabs`, `page`, `console`, `observe`, and `cleanup` work
through the mapper. Firefox-family features (`context`, `spaces`) refuse with
a clear `UNSUPPORTED` error on non-Firefox sessions. Firefox endpoints are
preferred when both browser families are running; set `BIDI_WS_URL` to force a
specific browser.

## Discovery and connect

`browser.profiles` lists every browser the server can find — Firefox-family
endpoints from profile discovery files, process command lines, and port probes;
Chromium endpoints from `DevToolsActivePort` records and running processes. Each
candidate carries:

| Field | Meaning |
| --- | --- |
| `id` | Stable handle for `browser.connect` — `f-<port>` (Firefox/BiDi), `c-<port>` (Chromium/CDP), `x-<port>` (unidentified port) |
| `endpoint` | The WebSocket the server would attach to |
| `browserFamily` / `port` | Source-derived `firefox` or `chromium`, plus the endpoint's port; unidentified implementations omit family |
| `reachable` | TCP: something is listening on the port |
| `connectable` | A **new** session can be established. A live Firefox endpoint normally remains `false` |
| `reason` | Why the endpoint is not connectable, including owned/reusable live state |
| `live` | This server owns the current session; connecting to the same target reuses it without another `session.new` |

Probing stays read-only and side-effect-free: the BiDi check is a real
`session.status` handshake, which never creates a session, so listing cannot
take Firefox's single-session slot. Chromium is **never** WebSocket-probed by
the listing — attaching may require approving the browser's debugging prompt,
and that handshake blocks until granted; the connect attempt is where that
error surfaces, with the approval step in its fix text.

`browser.connect` takes any of: a candidate `id` (`c-9222`), a port (`9222`),
an exact `ws://` endpoint, or a profile/user-data path (the redacted `~\…`
form shown in the listing works). Omit the target for ordered auto-connect,
which skips endpoints the listing already proved dead or non-BiDi.

```json
{
  "candidates": [
    { "id": "f-9223", "endpoint": "ws://127.0.0.1:9223/session", "source": "profiles-ini",
      "browserFamily": "firefox", "port": 9223, "reachable": true, "connectable": true },
    { "id": "c-9222", "endpoint": "ws://127.0.0.1:9222/devtools/browser/<id>", "source": "chromium-devtools-port",
      "browserFamily": "chromium", "port": 9222, "reachable": true, "connectable": true }
  ]
}
```

## Start Firefox with BiDi

```powershell
# Windows
& "C:\Program Files\Mozilla Firefox\firefox.exe" --remote-debugging-port=9222
```

```bash
# macOS / Linux
firefox --remote-debugging-port=9222
```

BiDi endpoint: `ws://127.0.0.1:9222/session`

Firefox sets `navigator.webdriver === true` whenever the Remote Agent is
enabled. This is not a stealth or anti-detection tool; some sites may challenge
the session. There is no spoofing layer.

## Test it now

For a quick endpoint check, use [`TESTING.md`](./TESTING.md). Short version:

```powershell
& "C:\Program Files\Mozilla Firefox\firefox.exe" --remote-debugging-port=9223
pnpm build
pnpm smoke
```

The smoke script calls `session.status` only; it does not take over the session.
`about:debugging` is not used by this MCP server.

To see whether a running Firefox-family process has the Remote Agent on:

```powershell
pnpm detect
```

## Install

Install v0.2.1 globally with npm or pnpm:

```bash
npm install -g bidi-browser-mcp
pnpm add -g bidi-browser-mcp
```

A global install is the simplest MCP setup. For Chromium, avoid
`--omit=optional` (see Chromium browsers above).

Or reference it from an MCP client without a global install:

```json
{
  "mcpServers": {
    "bidi-browser": {
      "command": "npx",
      "args": ["-y", "bidi-browser-mcp@latest"]
    }
  }
}
```

The pnpm equivalent:

```json
{
  "mcpServers": {
    "bidi-browser": {
      "command": "pnpm",
      "args": ["dlx", "bidi-browser-mcp@latest"]
    }
  }
}
```

The published package contains only compiled `dist/` plus `README`, `LICENSE`,
and `package.json`. Repository docs, tests, and build scripts are not installed.

## Setup

One-shot install/build/test/verify:

```bash
pnpm setup
```

If Firefox or Zen is running with `--remote-debugging-port`, this also probes the
BiDi endpoint automatically. No env vars are required for the common case.

Process-based discovery finds a running Firefox or Zen without env vars. There
is no supported in-browser toggle to start the Remote Agent.

## Build from source

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

Point your MCP client at `dist/bin.js` while developing. Use an absolute path in
your local client config; do not commit it:

```json
{
  "mcpServers": {
    "bidi-browser": {
      "command": "node",
      "args": ["<absolute-path-to-repo>/dist/bin.js"]
    }
  }
}
```

After `pnpm build`, restart the MCP server so it loads the new `dist/`. Once the
package is published, replace the dev entry with
`pnpm dlx bidi-browser-mcp@latest` (or a global install).

## Troubleshooting

- **`MISSING_DEPENDENCY` on Chromium** — the optional `chromium-bidi` mapper is
  not resolvable from the server. npm: install the exact pin beside the server
  (`npm install -g chromium-bidi@158.0.8123-0`) or reinstall without
  `--omit=optional`. pnpm: reinstall the server itself (`pnpm add -g
  bidi-browser-mcp`) or use `pnpm dlx`; pnpm's global installs are isolated.
- **Chromium connect times out / hangs** — approve the in-browser debugging
  permission dialog; Chromium stalls the connection until it is allowed.
- **`SESSION_BUSY` on Firefox/Zen** — Firefox allows one BiDi session. Close the
  other client (another MCP server, a test script, DevTools) and retry; the
  session is not released until the browser or the client ends it.
- **No Firefox endpoint found** — start the browser with
  `--remote-debugging-port=9222` (Firefox/Zen) or set `BIDI_WS_URL`.

## Session recovery and cancellation

Native Firefox `session.new` ids are persisted atomically under
`BIDI_TEMP_DIR/recovery/<sha256(endpoint)>/<session-id>.json` immediately after
creation and deleted only after acknowledged exact-session end. Recovery is an
operator-only CLI, never an MCP tool or an automatic `SessionManager` action:

```bash
node dist/bin.js recover --endpoint <ws-endpoint> --session-id <id> --approve
```

Validation exits `2`; operational or uncertain failure exits `1`; acknowledged
end plus exact-record deletion exits `0`; SIGINT/SIGTERM use `130`/`143`. The
command validates the exact record and allowed endpoint before dialing and does
not start an MCP stdio listener. On Zen’s BiDi-only orphan path, `/session/<id>`
is unavailable, so recovery returns `UNSUPPORTED`, preserves the record, and
requires an operator-controlled disposable-browser restart. There is no
Marionette fallback.

MCP cancellation uses the request’s cancellation signal. Mutation outcomes are
conservative: if dispatch may have occurred but no result was confirmed,
`details.outcome` is `unknown`; there is no silent replay or rollback. An
unknown creation/end outcome blocks later candidate iteration, switching, and
new connections until ownership is resolved. Shutdown and disconnect are
bounded and report uncertainty instead of claiming clean completion.

## Configuration

`BIDI_OUTPUT_MODE=file` is not implemented yet and is rejected at startup.

| Variable | Default | Description |
|---|---|---|
| `BIDI_HOST` | `127.0.0.1` | BiDi WebSocket host |
| `BIDI_PORT` | `9222` | BiDi WebSocket port |
| `BIDI_WS_URL` | auto | Override full WebSocket URL |
| `BIDI_PROFILE_DIR` | auto | Firefox profile directory for discovery |
| `BIDI_APP_DATA_ROOT` | `%APPDATA%` | App-data root used for profile discovery |
| `BIDI_LOCAL_APP_DATA_ROOT` | `%LOCALAPPDATA%` | Local app-data root used to find Chromium user-data dirs |
| `BIDI_CHROMIUM_DATA_DIR` | auto | Extra Chromium user-data dirs (one or more, `;`-separated) for `DevToolsActivePort` discovery |
| `BIDI_TIMEOUT` | `30000` | Command timeout (ms) |
| `BIDI_SHUTDOWN_TIMEOUT` | `5000` | Bounded close/shutdown timeout (ms) |
| `BIDI_TOOLSET` | `core` | `core`, `network`, or `devtools` |
| `BIDI_OUTPUT_MODE` | `full` | `full` (no inline cut; snapshots capped at 1 MiB) or `inline` (fit `BIDI_MAX_INLINE_LEN`); `file` is rejected |
| `BIDI_MAX_INLINE_LEN` | `60000` | Max inline response chars |
| `BIDI_TEMP_DIR` | `.temp` | Exact per-session recovery-record root |
| `BIDI_ALLOW_EXTENSION_INSTALL` | `false` | Gate extension install |
| `BIDI_ALLOW_BROWSER_CLOSE` | `false` | Gate `browser.close` |
| `BIDI_ALLOW_REMOTE` | `false` | Permit non-loopback endpoints; does not relax upload policy |
| `BIDI_ENABLE_NETWORK` | `false` | Subscribe to network events and enable `network.wait` |
| `BIDI_ALLOW_SENSITIVE_OUTPUT` | `false` | Independently retain bounded raw network params and permit raw-URL matching |
| `BIDI_ALLOW_SCRIPT_EVAL` | `false` | Opt in to arbitrary script evaluation/expression waits; constrained waits need no flag |
| `BIDI_ALLOW_UPLOAD` | `false` | Operator approval for uploads; also requires trusted roots and loopback |
| `BIDI_UPLOAD_ROOTS` | empty | Trusted upload directories (`;`, `,`, or newline separated); realpath containment required |

## Safety limits

- Snapshots never read live field values. `interact.type` returns only effective
  length and `interact.clear` only empty state; field contents stay out of MCP
  text and structured output. Connect/status/profile paths redact home prefixes.
- Network events are projected before sinks and buffers. Sensitive raw params
  require a separate gate and retain hard per-string/per-event budgets.
- `tabs.new` opens `http:`, `https:`, and `about:blank` only. `file:`, `data:`,
  `javascript:`, and `blob:` are rejected — they would turn the browser into a
  local-file or script reader.
- `context.remove` needs `confirm: true`; it deletes the container with its
  tabs, cookies, and storage.
- Non-loopback endpoints need `BIDI_ALLOW_REMOTE=1` — the gate covers every
  discovered candidate, including profile files.
- Uploads require independent operator approval, trusted roots, and a loopback
  session. Missing, outside-root, non-regular, and escaping-link targets fail
  before any browser command; paths and file contents are never echoed.

## Architecture

```
src/
├── bin.ts          # CLI entry (shebang) → dist/bin.js
├── index.ts        # public API: createServer(), VERSION
├── config.ts       # env-based config (only env reader)
├── types.ts        # shared contracts
├── connection/     # BiDi client, discovery, event/network projection, Chromium mapper
├── session/        # transition manager, leases, contexts, recovery store
├── snapshot/       # JS DOM snapshots, cache, refs, token optimizer
├── tools/          # defineTool registry and all tool handlers/policies
├── utils/          # errors, result envelope, abort, redaction, argument guards
└── __tests__/      # hermetic unit tests + MockBiDiServer
```

Firefox allows only one BiDi session at a time, so the server reuses a single
session instead of copying CDP's multi-session model. A second client gets
`SESSION_BUSY`, not a retry loop. All tools in **one server process** share
the session; separate MCP server processes need the future broker. BiDi has no
full accessibility-tree API, so snapshots are built with `script.evaluate` plus
DOM traversal.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [AGENTS.md](./AGENTS.md). Work
happens on `dev`; PRs target `dev`, and releases are cut from `main`.

## License

MIT © 2026 Tushar Agarwal
