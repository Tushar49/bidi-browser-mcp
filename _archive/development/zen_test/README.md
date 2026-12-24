# Disposable Zen Test Manager

Development-only process management for real-browser acceptance. The canonical lifecycle engine is `zen_test.ps1`; `zen_test.mjs` and `zen_test.py` are thin wrappers. No wrapper contains process-kill or profile-deletion logic.

## Safety contract

- Never targets the user’s normal Zen/Firefox profile or an unrelated process.
- `launch` refuses an existing unrelated or ambiguous listener. Before any MCP/WebSocket call, `status` must report `owned:true` with exactly one listener-owning `zen.exe` PID whose command line contains the exact configured profile.
- Stop/kill requires recorded state **and** current profile-process identity. State alone never authorizes termination.
- Profiles are deleted only strictly beneath `allowedProfileRoots`. The root itself, outside paths, and linked profiles are preserved.
- All live checks finish with `stop` or `cleanup` in `finally`, then verify no matching process/listener, state, or profile remains.
- TCP reachability alone is never proof of ownership.

## Configure

`config.json` contains portable repo-relative paths and launch arguments. Set the executable locally; do not commit its path:

```powershell
$env:ZEN_EXE = 'C:\path\to\zen.exe'
```

Defaults:

- profile: `.temp/zen-test/live-profile`
- allowed deletion root: `.temp/zen-test`
- state: `.temp/zen-test/state.json`
- BiDi endpoint: `ws://127.0.0.1:9444/session`
- headless launch with `-no-remote`, `--marionette`, explicit profile, and remote debugging port. Marionette is enabled only on the disposable instance; it is not a recovery fallback and must never be enabled on the user’s real browser.

Edit `launchArgs` to change launch behavior. `{profilePath}` and `{port}` placeholders are replaced with validated effective values. `--config <file>`, `--path <profile>`, and `--port <port>` overrides are available.

## Commands

Use any entry point:

```bash
node _archive/development/zen_test/zen_test.mjs <action> [--config <file>] [--path <profile>] [--port <port>]
python _archive/development/zen_test/zen_test.py <action> [--config <file>] [--path <profile>] [--port <port>]
pwsh -NoProfile -NonInteractive -File _archive/development/zen_test/zen_test.ps1 -Action <action> [-ConfigPath <file>] [-Path <profile>] [-Port <port>]
```

Actions:

| Action | Behavior |
|---|---|
| `validate` | Resolve and validate config; print sanitized effective values without launching |
| `launch` / `start` | Start or reuse the exact owned instance after listener/profile proof |
| `status` | Report stopped/running/unhealthy, ownership, listener PID, and tracked PIDs |
| `restart` | Stop with configured cleanup, then launch the same effective config |
| `stop` | Gracefully close verified processes, force only after deadline, then apply cleanup policy |
| `kill` | Require verified ownership, force-stop, and apply cleanup policy |
| `cleanup` | Verify deletion containment, stop, and verify state/profile removal |

Every action prints one JSON result. Validation failures exit `2`; operational/ownership/timeout failures exit `1`; success exits `0`.

The historical `pwsh -File _archive/development/launch_zen.ps1 -Start|-Stop` entry point remains only as a compatibility shim.

## Tests

Hermetic config/wrapper/safety tests:

```bash
node --test _archive/development/zen_test/zen_test.test.mjs
```

Real disposable-Zen acceptance (requires `ZEN_EXE`):

```bash
node _archive/development/zen_test/live-acceptance.mjs
```

The live driver proves `validate → launch → status → BiDi session.status/session.new/session.end → unrecorded-PID kill refusal → collision refusal → restart → kill → profile removal`, followed by `launch → stop → profile removal`. It records the browser-reported name/version and always attempts manager cleanup in `finally`.

CI remains hermetic. Every browser-observable 0.2.1 task additionally runs its relevant acceptance against this managed instance; pure filesystem/promotion tasks retain dedicated fixtures.
