# Master Plan — 0.2.0 → 0.3.0 “Harden, then State”

**Status:** **TASKS 1–11 IMPLEMENTATION COMPLETE**; final independent release re-review is in progress
**Current release:** 0.2.0 on `main` and npm `latest`
**Planning branch:** `dev`; releases ship only from `main`
**Supersedes:** the release ordering in `post-0.1.9-roadmap.md` §§Wave 2–3 and all earlier drafts of this master plan.

## Goal

Make the existing 0.2.0 session, script, element-action, event-output, and local-file lifecycle safe before adding stateful protocol features, then ship a context-scoped storage release as 0.3.0. A failed call, MCP cancellation, disconnect, or server shutdown must not terminate another client’s session, cross an old operation into a new session, expose secrets or local files, leave paused traffic, retain emulation, or act on an old document.

## Architecture

Keep the current attach-only, single-session design and the `ConnectionRuntimeLike` seam. Serialize server session transitions and give each tool operation an epoch lease so a resumed operation cannot issue commands through a later session. Persist recovery records atomically per session immediately after native `session.new`; destructive recovery is a separate operator-only, record-bound CLI process rather than an agent tool or an in-process server transition. Apply one MCP cancellation/outcome model across waits, transitions, mapper startup, and shutdown, with a separate operator-signal/deadline model for recovery CLI processes. Only then add context-derived storage with independent sensitive-output policy.

## Tech Stack

TypeScript, Node.js `>=20.19`, WebDriver BiDi over `ws`, `@modelcontextprotocol/sdk`, Vitest + hermetic `MockBiDiServer`, optional exact-pinned `chromium-bidi` mapper, pnpm.

## Sources

- Current implementation and tests on `dev` at 0.2.0 (`9ffd813`).
- 0.2.0 implementation/architecture review and independently reproduced live-candidate defect.
- Independent **“revise before approval”** verdict received 2026-12-03, plus the 2026-12-07 report-consistency verdict removing obsolete in-process recovery queue requirements; their recovery, epoch, cancellation, confidentiality, acceptance-harness, promotion, and 0.3.0 storage requirements are incorporated here and in the approved subplan.
- `post-0.1.9-roadmap.md`, `improvement-backlog.md`, `ToBeImplemented.md`, and `findings-firefox-158-probe.md` in this archive.
- [W3C WebDriver BiDi, 2026-11-26](https://www.w3.org/TR/webdriver-bidi/): storage cookies, user contexts, partitions, and emulation commands.
- [Firefox 161 release notes](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/161), released 2026-11-24, plus Firefox 149–160 BiDi changes recorded in the research notes.
- Subplan: [`2026-12-02-v0.2.1-safety-lifecycle.md`](./2026-12-02-v0.2.1-safety-lifecycle.md).

## Global Constraints

Every task and release inherits all of these:

- **Attach-only:** never launch, close, restart, or mutate the user’s real browser. Discovery and listing are read-only.
- **Disposable live tests only:** use the canonical manager in `_archive/development/zen_test/` and its `config.json`; the legacy `launch_zen.ps1` is only a compatibility shim. Refuse any pre-existing unrelated test-port listener and require exactly one listener-owning `zen.exe` PID whose command line proves the exact configured disposable profile before starting MCP or opening WebSockets. Finish with `session.end`, manager `stop`/`cleanup`, zero matching processes/listeners, and allowed-profile removal in the same task. TCP reachability alone is not ownership evidence.
- **Live acceptance per task:** every browser-observable 0.2.1 task adds a managed-Zen acceptance check in addition to deterministic hermetic regressions. Pure filesystem/promotion tasks retain dedicated fixtures. CI remains hermetic; live tests are local/opt-in.
- **No new runtime dependency:** runtime remains `ws` + `@modelcontextprotocol/sdk`; `chromium-bidi` remains exact-pinned and optional.
- **One BiDi session per server process:** no multi-session emulation and no takeover of another process’s live session.
- **Operator approval for destructive recovery:** an agent-supplied `confirm:true` is not human authorization and is not used for recovery. Recovery requires an operator CLI invocation bound to the exact persisted endpoint and session id.
- **No silent mutating replay:** after a socket drop, timeout, cancellation, or reconnect, never repeat an input, storage, emulation, download, extension, upload, or intercept mutation without an explicit user/agent call.
- **Uncertain mutations report `outcome:"unknown"`:** a cancelled/timed-out mutation whose browser-side result cannot be known is never reported as clean success or clean rollback.
- **Profile data is read-only:** no writes to `containers.json`, Zen session stores, `prefs.js`, or other browser-owned files. Recovery metadata lives only in the configured server temp directory.
- **Secrets are output-sensitive by default:** no password values, cookie/web-storage values by default, raw Cookie/Authorization headers, arbitrary local-file uploads, inline profiler/screencast data, or unbounded bodies.
- **Capability-gated, not browser-assumed:** unsupported commands return `UNSUPPORTED` with the relevant family/version alternative. Never probe support by issuing a mutating command. Unknown browser families fail closed for Firefox-only mutations.
- **Hermetic CI:** unit tests never require a real browser. Live Firefox/Chromium matrices are opt-in and local, never CI prerequisites.
- **Minimal code:** reuse `ActionableError`, `ok`/`fail`, `defineTool`, `ConnectionRuntimeLike`, and existing config/redaction helpers. Add shared abstractions only on the second real use.
- **Conventional commits and green gates:** every task commit needs just-in-time user confirmation and `pnpm typecheck` immediately beforehand. Release also requires `pnpm test`, `pnpm build`, `pnpm verify:release`, and `pnpm verify:package`.
- **Independent review:** fresh read-only review after every safety-critical task, one cross-file lifecycle review after the connection/mapper work, and an independent final release reviewer.

## Baseline Reality

0.2.0 already ships protocol-aware discovery, targeted connect, snapshots/navigation, `interact`, gated `script.evaluate`, `script.waitFor`, network metadata waits, Firefox containers/Zen spaces, and in-process Chromium mapping. It has 26 hermetic test files / 204 tests and successful npm/GitHub releases.

The reviews found defects that invalidate assumptions needed by stateful waves:

1. `script.waitFor` executes arbitrary JavaScript outside `BIDI_ALLOW_SCRIPT_EVAL`, and its falsy semantics are incomplete.
2. Persisted orphan recovery can terminate another live process’s session; its shared record can also be overwritten or deleted by unrelated managers and is written too late after initialization.
3. `connectTo()` bypasses connection serialization, and queued transitions alone cannot stop an older tool operation issuing its next request through a new session.
4. A pre-open close can leave connect pending forever; late opener/mapper settlement can interfere with a newer attempt; mapper startup lacks complete abandonment and cleanup handling.
5. `interact.type`/`clear` echo field values; `browser.connect` misses profile redaction; `observe.events` can expose raw Cookie/Authorization data; `interact.upload` accepts arbitrary local paths.
6. MCP cancellation is not propagated, queued transitions have no admission-cancellation policy, and stdio shutdown can wait indefinitely.
7. Element plans outlive document/session boundaries, and tag+size is not unique node identity.
8. Network waits can repeat historical events; SPA invalidation is not subscribed to a same-document navigation event.
9. Connected-candidate semantics conflate “can open a new session” with “this server already owns one”; a BiDi reply alone must not assign Firefox family to an unknown implementation.
10. `page`, `script`, `console.clear`, and `observe.drain` have incorrect safety annotations; nested iframes are not recursive; fingerprint reads are unbounded.
11. `promote.yml` can hide real removal failures or leave tracked/untracked dev-only files; release CI does not run the unit suite.

These are prerequisites, not side work.

## Decision Records

### ADR-M1 — Harden before adding state

0.2.1 closes script policy, recovery approval/persistence, epoch/cancellation, connection/mapper lifecycle, secret/file exfiltration, discovery semantics, annotations, and release-workflow defects. 0.2.2 addresses document/event/UID correctness before emulation.

Storage-first and Firefox-depth-first were rejected for this release line.

### ADR-M2 — Free-form JavaScript has one policy boundary

Common waits use constrained selector/text/URL conditions with computed visibility semantics. Arbitrary JavaScript expressions require the same explicit policy as `script.evaluate`. Empty/orphaned arguments are invalid, and the MCP schema expresses the alternatives with `oneOf`/conditional rules while handlers retain runtime validation.

A boolean-only result is not a security boundary.

### ADR-M3 — Recovery is a separate operator-only CLI bound to an exact record

There is **no `browser.recover` MCP action** and no in-process `SessionManager.recover()` transition. The only destructive recovery entry point is:

```bash
node dist/bin.js recover --endpoint <ws-endpoint> --session-id <id> --approve
```

`bin.ts` parses and validates recovery arguments before `createServer()` or `StdioServerTransport` construction, so recovery never starts an MCP listener, automatic browser discovery, or a server session-transition queue. The operator supplies the endpoint and session id from the exact per-session record under `BIDI_TEMP_DIR`; the CLI does not select a “latest” record, scan for a live owner, or infer process death.

Immediately before dialing, the CLI rereads the exact record and requires both fields to match the approved arguments. It validates a `ws:`/`wss:` endpoint with `endpointAllowed`, accepts only session ids matching `[A-Za-z0-9_-]{1,128}`, and targets only `/session/<validated-id>`. It sends `session.end` once, preserves the record on every failure or uncertain outcome, and deletes only the exact matching per-session record after acknowledged success.

CLI usage/argument/record-validation failures exit `2`; operational failures and uncertain outcomes exit `1`; acknowledged end plus exact-record removal exits `0`. SIGINT/SIGTERM use the CLI’s own `AbortController`, bounded startup/end/close deadlines, and exit `130`/`143`; they are not MCP cancellation. If `session.end` was possibly dispatched, signal/timeout output states `outcome:"unknown"` and retains the record.

**BiDi-only limitation:** this server’s BiDi-only sessions do not expose a dedicated recovery socket on the tested Zen/Firefox 162 path. `/session/<id>` returns 404 and a sessionless `/session` returns `invalid session id`. Map that case to `UNSUPPORTED` with `outcome:"unknown"` and preserve the record. Do not use Marionette’s binary protocol or add a driver as a fallback. The CLI never restarts a browser. Live acceptance proves this failure, then performs an operator-controlled restart only of the disposable test browser before B connects.

### ADR-M4 — One server transition queue plus an epoch lease

Ordinary connect, targeted connect, switching, transition-scoped discovery, and disconnect share one server transition mechanism, including connected-status fast paths. Recovery is explicitly outside this queue. Every MCP tool call captures a `SessionLease` at start. Each subsequent request, runtime access, and element-plan verification checks the captured epoch/client identity and rejects an obsolete lease with `STALE_SESSION` before any command can reach the new session. Add `STALE_SESSION` and `CANCELLED` to `ActionableErrorCode` and cover both codes in tool output-schema and `tools/list` contract tests.

### ADR-M5 — Cancellation has explicit outcomes and bounded terminal cleanup

For MCP operations, `AbortSignal` flows through dispatch, polling waits, server transitions, and mapper startup. Admission cancellation before dispatch is distinct from cancellation after a BiDi mutation was sent. The latter closes/bounds the affected transport and returns `CANCELLED` with `details.outcome === 'unknown'` when the browser result is unknowable. `CANCELLED`, `STALE_SESSION`, and every error carrying `details.outcome === 'unknown'` bypass tool-specific recoding unchanged, including navigation/script wrappers. `BiDiClient.close()` and stdio shutdown have hard deadlines and terminate fallbacks. Recovery CLI cancellation is the separate operator-signal model in ADR-M3, not MCP request cancellation.

### ADR-M6 — Context-derived scope and a pure capability manifest

Tools initially accept a tab `context`; the server derives partition/emulation/event scope from it. A pure manifest describes family/version/mapper constraints; runtime `unknown command`/`unsupported operation` remains the fallback. Known source-derived family is preserved, but unknown implementations stay unidentified until capabilities establish them.

### ADR-M7 — Recovery records are per-session, atomic, immediate, and exactly deleted

Persist `{ endpoint, sessionId }` immediately after native `session.new`, before event/context initialization. Use `recovery/<sha256(endpoint)>/<session-id>.json`, a temp file + rename in the same directory, and delete only that exact session file after revalidating its contents. A late cleanup for session A therefore cannot delete session B’s newer record, even across a compare/delete race. Failed initialization after `session.new` leaves the id available for operator recovery; different endpoints and successive session ids cannot overwrite one another’s records. The legacy shared `last-bidi-session.json` is never used for automatic or operator recovery.

### ADR-M8 — Profiles are not BiDi user contexts

Full Firefox profiles remain process-level attach/discovery targets selected with `browser.connect`. BiDi user contexts are isolated storage partitions managed through standard `context` operations. Firefox profile-name joining and Zen spaces remain separate Firefox-only metadata behavior. Do not promise profile create/rename/switch APIs.

### ADR-M9 — No persistent manually-resumed interception in this roadmap

Future interception starts as one-shot, context+URL-scoped fail/mock rules that settle every paused request and remove themselves on match, timeout, cancellation, or disconnect. Observation buffers are not interception coordinators.

### ADR-M10 — Artifact handling precedes advanced Firefox depth

Bounded file output lands before screenshots/PDF/profiler/screencast. Debugger work is last and requires breakpoint ownership plus guaranteed resume on cancellation and shutdown.

### ADR-M11 — Sensitive output is projected and independently gated

Network events are sanitized at ingestion so raw Cookie/Authorization/post bodies never reach buffers or MCP text/structured output by default. `BIDI_ALLOW_SENSITIVE_OUTPUT=1` independently enables sensitive output where supported, but sensitive events remain bounded to `16_384` characters per string and `65_536` serialized param characters per event with explicit truncation metadata. Default `network.wait.urlPattern` matching operates on the **projected** origin+path URL after credentials, query, and fragment are stripped; matching raw URLs would create a boolean oracle for stripped secrets. Query/fragment filters therefore require the sensitive-output gate, while `network.wait` output remains projected even in sensitive mode. These compatibility changes must be documented and tested. Uploads require `BIDI_ALLOW_UPLOAD=1` plus configured `BIDI_UPLOAD_ROOTS`, realpath containment, regular-file validation, and loopback operation.

### ADR-M12 — New-session connectability and owned-session reuse are distinct

`DiscoveryCandidate.connectable` answers only “can this endpoint establish a **new** session now?” `DiscoveryCandidate.live` answers “does this server own the endpoint’s current session and can it reuse that session without `session.new`?” A live Firefox endpoint normally remains `connectable:false` because Firefox reports its single slot as occupied; this is not contradictory and must not be hidden by forcing `connectable:true`. A BiDi-shaped reply alone does not establish Firefox family: preserve source-derived family, otherwise leave the implementation unidentified until capabilities establish it.

## Release Map

| Release | Theme | Required outcome | Exit gate |
|---|---|---|---|
| **0.2.1** | Safety and lifecycle | Part 0 shared disposable-Zen manager; script policy closed; separate operator-only record-bound recovery CLI; per-session atomic persistence; server transition queue + epoch lease; bounded MCP and CLI cancellation/shutdown; client/mapper abandonment fixed; secret/network/upload paths gated; discovery semantics and annotations corrected; promotion and release CI hardened | All regression tests and per-task managed-Zen acceptance checks pass; manager launch/restart/stop/kill/cleanup passes; two-process peer-preservation and dead-owner recovery harnesses pass; cross-process record-isolation, cancellation, epoch, and mapper matrices pass; disposable profile removed; independent lifecycle and release reviews approve |
| **0.2.2** | Document and event correctness | UID plans invalidate and replacement/reorder cases fail closed; network waits advance; SPA/nested-frame snapshots correct; fingerprint reads bounded; idle-socket and navigate-commit investigations have evidence and minimal proven fixes | Replacement/reordering/reconnect tests pass; sequential/concurrent waits pass; SPA and nested iframe fixtures pass |
| **0.3.0** | Storage and containers | Standard user-context operations are separated from Firefox metadata joins; cookie CRUD passes BiDi partitions unchanged; fixed-helper web storage has sensitive-output policy and full isolation matrix | Cookie and web-storage isolation proven for origin×tab×userContext on disposable Firefox; supported subset verified through Chromium mapper; no values returned by default |
| **0.3.1 (preview)** | Narrow emulation | Locale/timezone/geolocation set/reset/status with session-owned ledger and tested null resets | No override remains after reset/cleanup; cross-family reset matrix passes |
| **0.4+ (preview)** | Files, dialogs, downloads, network control, Firefox depth | Bounded files first; then dialogs/downloads, one-shot interception, collectors/headers, extensions/preload/profiler/screencast; debugger last | Each wave has its own approved subplan and cleanup matrix |

Version numbers after 0.3.0 are directional, not commitments.

## 0.3.0 Storage Contract

### Standard user-context operations

Split `context.ts` behavior:

- `list`, `new`, `remove`, and `tabs-in` use standard BiDi user-context commands and are attempted on supported Chromium sessions rather than rejected wholesale.
- Profile-name/icon/color joins and `spaces` remain Firefox/Zen-specific and fail closed on unknown/non-Firefox families.
- `context.remove` remains destructive and confirmed; its annotation describes tab/storage deletion accurately.

### Cookie partitions

- Pass the BiDi partition `{ type: 'context', context }` through unchanged.
- Echo the browser-returned partition key and effective `userContext` when available. Do not invent a cross-family `storageKey` conversion.
- Values are omitted by default and require `BIDI_ALLOW_SENSITIVE_OUTPUT=1` to include.
- Mutations require an explicit target context and precise broad-delete confirmation rules; outputs and errors are bounded/sanitized.
- After uncertain timeout/cancellation, report `outcome:"unknown"`; persistent storage is not rolled back or replayed by session cleanup.

### Web storage

- Use fixed tool-internal helpers only, never arbitrary caller JavaScript and no IndexedDB.
- `localStorage` is origin + userContext scoped; `sessionStorage` is additionally tab scoped.
- Values receive the same default omission and independent sensitive-output gate as cookies.
- Isolation matrix covers same-origin/different-tab and same-origin/different-userContext cases, not merely default-vs-created-container smoke checks.

## Non-Functional Requirements

- **Safety:** no other process’s session is terminated without exact operator-approved record matching; no old tool operation can issue a request through a new epoch.
- **Confidentiality:** sensitive values and local files require explicit trusted configuration, not incidental tool arguments or page instructions.
- **Reliability:** every connect/startup/close path settles or has a hard deadline; late fulfillment cannot attach resources after abandonment; cleanup is idempotent and per-resource fault-isolated.
- **Cancellation:** before-dispatch and after-dispatch outcomes are distinguishable; after-dispatch unknown outcomes are never described as rolled back.
- **Performance:** discovery stays parallel and bounded; buffers and fingerprint reads have hard caps; no unbounded body/profile output enters MCP responses.
- **Maintainability:** no backend rewrite, no global mutable registries, no new runtime dependency, and no broad abstraction until a second consumer exists.
- **Operability:** failures retain `details.method`/`details.biDiCode` where available; recovery leaves an actionable explanation rather than claiming clean teardown after ignored errors.

## Test Strategy

### Hermetic

Every changed behavior starts with a failing test, proves failure, implements minimally, and verifies pass. Required 0.2.1 matrices include live-peer preservation; per-session record isolation across different endpoints and successive sessions on the same endpoint; cross-process replacement proving that ending A cannot affect B’s record; failed-initialization persistence; immediate CLI record revalidation before dialing; epoch fencing; MCP cancellation before/after dispatch; CLI SIGINT/SIGTERM and bounded startup/end/close deadlines; close-before-open; late opener/mapper settlement including stale response/event frames; CDP loss during startup; cleanup failures; wrapper-preservation of every unknown mutation error; secret fields and file-content sentinels; raw network headers and bounded sensitive-mode bodies; projected-URL filters and always-projected wait summaries; upload roots/symlinks; cancellation-safe network waits; and every dev-only promotion path in tracked/absent/untracked/dangling-symlink forms. There are no queued-recovery or process-local connected-check tests because the standalone CLI cannot share the running server’s queue or state. Sequential/concurrent network-cursor correctness remains a 0.2.2 matrix, not a 0.2.1 claim.

### Live disposable matrix

- Firefox-family: current stable Firefox where available; Zen/Firefox 161 is the current reference, with Firefox 158 retained only as a compatibility data point.
- Chromium-family: current Brave/Chromium through the mapper; mapper-pin changes require their own full matrix.
- Use a temporary two-process harness: (1) keep A alive and prove B cannot end it; (2) abruptly terminate only A without `session.end`, assert the operator CLI returns `UNSUPPORTED` and preserves the record on the BiDi-only path, then restart only the disposable browser and prove B connects.
- Include a local password fixture and exact MCP/CLI assertions, with `try/finally` session/disposable-profile cleanup.
- Never run write-path tests against the user’s real Zen or Brave instances.

### Release verification

`pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm verify:release vX.Y.Z`, `pnpm verify:package`, clean tarball install/import, MCP smoke, successful main CI/guard checks, then promotion/tag and npm/GitHub Release verification. Add `pnpm test` to `release.yml` because the tag publishes artifacts.

## Archive and Documentation Maintenance

When these releases land:

- Point `post-0.1.9-roadmap.md` here for sequencing.
- Correct stale ChromeDriver-required and “do not build Chrome support” assumptions in `06-cross-browser-bidi.md` and `improvement-backlog.md`.
- Update `risk-register.md` for operator-only recovery, epoch/cancellation outcomes, raw network data, upload policy, and current Firefox cadence.
- Keep broker/multi-client, launch/close, Safari, stealth, raw CDP, and speculative profile parsers parked in `ToBeImplemented.md`.
- Update README tool surface/config, CHANGELOG for every user-facing change, and AGENTS.md whenever structure/workflow/version guidance changes.

## Execution Approach

**Native sequential implementation with fresh independent reviewers.** One native implementer handles transition/epoch/cancellation/client/mapper work sequentially to preserve lifecycle invariants. Script-condition and promotion tasks may be isolated after plan approval, but no parallel edits to lifecycle files. No implementation subagent receives real-browser, push, tag, or release authority. Operator-controlled release work gets an independent final release reviewer.

The original Master, eleven-task 0.2.1 subplan, and issue-response report passed focused final Momus and Oracle reviews on 2026-12-12. Baseline typecheck, 26 test files/204 tests, build, release metadata, and package verification passed. On 2026-12-14 the user directed Part 0 shared Zen management plus per-task live acceptance; that infrastructure is implemented and reviewed before Task 1. Task commits, live browser tests beyond the current Part 0 authorization, promotion, tags, and release operations retain separate just-in-time gates.

## Final 0.3.0 Acceptance

- No known session-takeover, cross-epoch command, unbounded-shutdown, script-gate, secret/file-exfiltration, or stale-document action defects remain.
- Storage uses unchanged BiDi partitions with the full origin×tab×userContext isolation matrix and independent sensitive-output policy.
- Cancellation and cleanup outcomes are honest on success, failure, and uncertain paths.
- Documentation distinguishes profiles from containers and matches actual gates, annotations, and outputs.
- npm and main contain the reviewed release, and the working `dev` tree is clean after promotion.
