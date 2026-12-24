# Zen Test Management — Design

**Date:** 2026-12-14  
**Status:** implemented and Momus-approved (2026-12-14); no remaining Part 0 blockers  
**Scope:** disposable Zen lifecycle and live acceptance infrastructure for 0.2.1. Product Task 1 is authorized under the user’s development approval.

## Intent

Every 0.2.1 development task must add a real-browser acceptance check where its behavior is browser-observable, in addition to deterministic hermetic regression tests. Centralize disposable Zen launch, status, restart, stop, kill, and cleanup so those checks cannot accidentally attach to or terminate the user’s real browser.

## Goals

- One tracked development-only home: `_archive/development/zen_test/`.
- One JSON configuration supplies executable resolution, profile/state paths, loopback host/port, launch arguments, and timeouts.
- One canonical lifecycle implementation with PowerShell, plus thin Node and Python wrappers.
- Actions: `validate`, `launch`/`start`, `status`, `restart`, `stop`, `kill`, and `cleanup`.
- Prove listener ownership before any MCP/WebSocket connection.
- Stop/kill only processes whose command line contains the exact configured disposable profile path and whose identity matches recorded state.
- Preserve the old `launch_zen.ps1` entry point as a compatibility shim only.
- Add a live-Zen acceptance expectation to every applicable 0.2.1 task and update all testing references.

## Non-goals and anti-goals

- No management of the user’s normal browser profile or unrelated Zen/Firefox processes.
- No three independent lifecycle engines.
- No new runtime/npm/Python dependency.
- No machine-specific executable path committed to the repo.
- No replacement of hermetic tests: exact timing, malformed protocol, filesystem, and workflow failures still require deterministic fixtures.
- No real-browser requirement in CI. Live tests remain opt-in/local; pure filesystem and promotion tasks need no artificial browser call.

## Approaches

### Chosen: canonical PowerShell with thin Node/Python wrappers

PowerShell already owns Windows process/profile discovery in `launch_zen.ps1`. Keeping lifecycle logic there minimizes the safety-critical rewrite. `zen_test.mjs` and `zen_test.py` only spawn `pwsh -NoProfile -NonInteractive -File zen_test.ps1`, forward arguments, stream output, and propagate exit codes.

### Rejected: canonical Node with PowerShell/Python wrappers

Node is convenient for the MCP harness but would require a new Windows process-listener ownership implementation before reaching the existing PowerShell safety level. It creates more new safety logic without improving the wrappers.

### Rejected: three native implementations

Three engines would inevitably diverge on path containment, state validation, process ownership, exit codes, and cleanup. The user requested all three entry points, not three copies of the lifecycle policy.

## Configuration

`config.json` contains only portable repo-relative defaults and environment substitution:

```json
{
  "executable": "${ZEN_EXE}",
  "profilePath": ".temp/zen-test/live-profile",
  "allowedProfileRoots": [".temp/zen-test"],
  "statePath": ".temp/zen-test/state.json",
  "host": "127.0.0.1",
  "port": 9444,
  "launchArgs": [
    "-no-remote",
    "--profile",
    "{profilePath}",
    "--remote-debugging-port={port}",
    "--headless",
    "--window-size=1400,900"
  ],
  "startTimeoutSeconds": 45,
  "stopTimeoutSeconds": 15,
  "killTimeoutSeconds": 5,
  "deleteProfileOnStop": true
}
```

- `ZEN_EXE` is required for launch; the config never contains a machine-specific absolute path.
- Relative paths resolve against the repository root. `Path`/`Port` overrides remain available for the compatibility shim and wrappers.
- Only a profile strictly beneath an allowed root may be deleted. The root itself, a path outside it, or ambiguous/symlinked containment is never deleted.
- State contains executable, profile, port, PID set, launch arguments, and start timestamp. State alone never authorizes a kill; current process command lines must also match the exact profile.

## Lifecycle and safety

1. **Validate:** parse config, substitute environment variables, resolve paths, validate port/timeouts/args, and print sanitized effective configuration without a full command line.
2. **Launch:** refuse a pre-existing listener unless it belongs to the exact tracked healthy instance. Launch `-no-remote` with configured args. Require one listener-owning PID whose process is `zen.exe` and whose command line contains the exact profile. Write state atomically only after ownership is proven.
3. **Status:** report tracked process/listener/profile state and any ambiguity; never infer ownership from TCP alone.
4. **Stop:** close only tracked profile processes gracefully, wait up to the stop deadline, then force-stop still-matching PIDs. Remove state and the profile only when allowed by containment/config.
5. **Kill:** force-stop only currently verified profile processes, then perform the same bounded state/profile cleanup policy.
6. **Restart:** stop and launch with the same effective config; never restart an unrelated process.
7. **Cleanup:** stop plus profile/state removal verification. A failed ownership check aborts destructive cleanup and reports manual intervention.
8. All actions emit structured JSON results and stable nonzero exits for validation, ownership, timeout, and operational failures. Wrappers propagate them unchanged.

## Testing

- Node’s built-in test runner checks config substitution/validation and wrapper parity without launching a browser.
- Live acceptance runs against disposable Zen only: validate → launch → status → BiDi `session.status` → restart → status → kill → profile removal; then launch → stop → profile removal.
- A pre-existing-listener fixture must abort before any WebSocket connection. No fixture terminates a process by name alone.
- All live checks run in `try/finally`; cleanup proves no matching process, no listener, and no profile directory.
- Later 0.2.1 tasks add a small live acceptance slice relevant to their behavior while keeping their hermetic matrices.

## Migration

- Replace `launch_zen.ps1` with a shim mapping `-Start` to `launch` and `-Stop` to `stop`, preserving `-Path` and `-Port`.
- Update `AGENTS.md`, `TESTING.md`, the Master, 0.2.1 Plan, issue-response report, and live harness references to use `zen_test`.
- Add Part 0 to the 0.2.1 Plan before preflight. The original Tasks 1–11 remain sequential and retain their hermetic requirements.
- Run a fresh consistency review after Part 0 and before Task 1.

## Completion Evidence

- Eleven `zen_test.test.mjs` tests pass: portable config, three-wrapper parity, invalid config, stopped status, listener collision, state-only kill rejection, outside-root refusal, unmanaged-listener cleanup refusal, recorded-PID enforcement, root/ancestor link rejection, and legacy-shim contract.
- `pnpm typecheck`, 26 unit-test files/204 tests, and `pnpm build` pass after implementation and safety fixes.
- Live acceptance passed on browser-reported `zen 1.26b` / Firefox `162.0`: launch, status, BiDi status/new/end, unrecorded-PID kill refusal, unrelated-listener collision refusal, restart, kill, second launch, and graceful stop.
- Independent cleanup verification found zero matching Zen processes, zero port-9444 listeners, and no profile or state file.
- Momus initially found three blockers (unrecorded PID termination, link-unsafe containment, and stale `TESTING.md`). All were fixed with failing-first regressions, and its focused re-review returned **APPROVE**. Oracle returned no text verdict and is not claimed as an approver.
- `AGENTS.md`, `TESTING.md`, the Master, 0.2.1 Plan, issue-response report, Task 11 references, and legacy launcher shim are aligned on the managed workflow.
