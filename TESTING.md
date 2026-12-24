# Testing `bidi-browser-mcp`

## Hermetic tests

Run the complete unit and promotion-fixture suite before every commit:

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm verify:package
```

Tests use `MockBiDiServer`, fake transports/mappers, temporary directories, disposable git repositories, and SDK in-memory transports. They do not require a browser and are the CI acceptance baseline. Integration and benchmark configurations are local opt-in only.

## Public endpoint smoke

The public smoke command performs only `session.status` against a browser endpoint you choose. It does not create a session, navigate, type, upload, or close the browser.

Start Firefox or Zen yourself with remote debugging enabled:

```powershell
& "C:\Program Files\Mozilla Firefox\firefox.exe" --remote-debugging-port=9223
```

Then run:

```powershell
$env:BIDI_WS_URL = 'ws://127.0.0.1:9223/session'
pnpm build
pnpm smoke
```

Expected output is a successful `session.status` response. `pnpm detect` is a separate read-only discovery diagnostic; it is not an ownership check and must not select a browser for write-path testing.

For MCP-level verification, point your local client at `dist/bin.js`, restart it after every build, and call `ping.status`. Keep write-path acceptance on the development branch’s managed environment instead of your normal profile.

## Development-only managed acceptance

On the `dev` branch, use the development-only live acceptance guide and disposable-Zen manager documentation. Those guides define executable configuration, collision refusal, listener/profile ownership proof, exact recovery checks, and mandatory cleanup. They are intentionally not shipped on `main`; follow them only from a development checkout.

The manager is the only supported way to launch, restart, stop, kill, or clean a real test browser. Never use the normal browser profile, never terminate processes by name, and never treat TCP reachability as ownership evidence. Every managed scenario ends with acknowledged session end where possible, bounded MCP child shutdown, manager cleanup, and independent zero-process/zero-listener/state/profile checks.

## Common failures

| Symptom | Meaning / fix |
|---|---|
| `OWNERSHIP_CONFLICT` | The managed test port is occupied by an unrelated or ambiguous process. Do not attach to it. |
| `OWNERSHIP_REQUIRED` | Managed state and current process identity disagree. Do not force cleanup. |
| `START_TIMEOUT` | The managed browser did not expose its owned listener in time. Inspect it and run manager cleanup. |
| `SESSION_BUSY` | Another BiDi client owns the browser session. Do not automatically recover or terminate a live peer. |
| `UNSUPPORTED` during recovery | This session has no dedicated recovery socket. Preserve the record; only an operator-controlled disposable-browser restart can free the BiDi-only orphan. |
| `about:debugging` is connected | That is DevTools, not the WebDriver BiDi endpoint used by this server. |
