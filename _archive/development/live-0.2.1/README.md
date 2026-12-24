# Managed 0.2.1 live acceptance

Development-only acceptance against a fresh disposable Zen. Never attach these scripts to the user’s browser. The canonical manager owns every launch/restart/stop/kill and requires the exact configured profile plus listener PID before any MCP or WebSocket connection.

## Setup

```powershell
$env:ZEN_EXE = 'C:\path\to\zen.exe'  # local only; never commit this value
pnpm build
node _archive/development/zen_test/zen_test.mjs validate
```

Both scenarios first bind a temporary non-browser listener on port 9444 and prove `launch` refuses the collision. After the blocker closes, `launch` starts the disposable profile. `status` must then report `owned:true`, the exact `.temp/zen-test/live-profile`, one positive `listenerPid`, and that PID in the verified `pids` list. Any zero/multiple/mismatched/ambiguous owner aborts before MCP A/B starts.

The MCP clients are separate Node processes running `dist/bin.js`, with newline-JSON stdio and a shared isolated `BIDI_TEMP_DIR`. Browser endpoint: `ws://127.0.0.1:9444/session`. Recovery records are per-session files at `recovery/<sha256(endpoint)>/<session-id>.json`; tests compute the exact path with `recoveryRecordPath` rather than reading a legacy shared record.

## Scenario 1 — live peer preservation

```powershell
node _archive/development/live-0.2.1/peer-preservation.mjs
```

Assertions:

1. A connects and its exact record exists. B receives `SESSION_BUSY`; B’s disconnect without ownership does not delete A’s record. A still performs `tabs.list` successfully and stays alive throughout. No recovery command is invoked.
2. A navigates to the loopback password fixture (`#ready`, password initialized to `old-secret`). Ungated `script.waitFor` for the visible selector succeeds; the arbitrary password-reading expression returns `UNSUPPORTED`.
3. Typing `new-secret` returns exactly `{uid,valueLength:20}`. Neither secret nor a raw `value` field appears in MCP text or `structuredContent`.
4. A’s acknowledged `session.end` deletes its record. Both MCP children and the HTTP server close; manager `stop` removes the disposable profile. Final checks prove no matching managed process, no test-port listener, no state file, and no profile directory.

## Scenario 2 — dead-owner recovery

```powershell
node _archive/development/live-0.2.1/dead-owner-recovery.mjs
```

Assertions:

1. Repeat collision refusal and listener/profile ownership proof. A connects and its exact record exists. B receives `SESSION_BUSY`; B’s ownership-free disconnect preserves A’s record.
2. Kill only A’s harness-spawned Node PID and await confirmed exit. Do not attempt recovery while A is alive. Read the exact record, then run:

   ```powershell
   node dist/bin.js recover --endpoint <record.endpoint> --session-id <record.sessionId> --approve
   ```

   CLI exit codes are `0` for acknowledged exact-session end plus record deletion, `1` for operational/uncertain failure, `2` for validation, `130` for SIGINT, and `143` for SIGTERM. This BiDi-only Zen orphan must return exit `1`, `UNSUPPORTED`, `outcome:'unknown'`, preserve A’s record, emit no MCP `ready (stdio)` listener, and use no Marionette fallback.
3. Restart only the disposable browser through `zen_test restart`; repeat ownership proof before deleting the obsolete A record. B connects, creates a different session and independent record, and performs `tabs.list`. A’s cleanup must not affect B.
4. B’s acknowledged `session.end` deletes B’s record. Repeat MCP/process/manager cleanup and final no-process/no-listener/no-state/no-profile checks.

CI remains hermetic. These scripts are local, opt-in, managed-browser acceptance only.
