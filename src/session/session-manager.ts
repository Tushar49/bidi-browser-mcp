import { BiDiClient } from '../connection/bidi-client.js';
import { openChromiumMapperSocket, type BiDiSocket } from '../connection/chromium-mapper.js';
import { discoverBrowsers, isLoopbackEndpoint } from '../connection/browser-discovery.js';
import { EventPipeline, NETWORK_SUBSCRIBED_EVENTS } from '../connection/event-pipeline.js';
import { ContextManager } from './context-manager.js';
import { SnapshotCache } from '../snapshot/cache.js';
import { EpochSessionLease } from './session-lease.js';
import {
  deleteRecoveryRecordIfMatch,
  persistRecoveryRecord,
} from './recovery-store.js';
import { resolveElement } from '../snapshot/element-resolver.js';
import { verifyElementRef } from '../snapshot/uid-verify.js';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import type {
  BiDiClientLike,
  BiDiRequestOptions,
  Config,
  ConnectionRuntimeLike,
  DiscoveryCandidate,
  ElementInfo,
  PageSnapshot,
  SessionLease,
  SessionManagerLike,
  SessionStatus,
} from '../types.js';
import { ActionableError, formatError, shouldPreserveLifecycleError } from '../utils/errors.js';
import { abortableSleep, linkedAbortSignals, throwIfAborted } from '../utils/abort.js';
import {
  fingerprintHttpPort,
  isFirefoxAgentFingerprint,
  probeBiDiHandshake,
} from '../connection/protocol-probe.js';
import { connect as tcpConnect } from 'node:net';

/** Port from a ws endpoint path (`ws://127.0.0.1:9444/…` → '9444'). */
function portOf(endpoint: string): string | undefined {
  return /:(\d{2,5})\//.exec(endpoint)?.[1];
}

/**
 * Family initial for a candidate id: `c` (Chromium/CDP), `f` (Firefox/BiDi),
 * `x` (unidentified — a port that answers but speaks neither protocol).
 */
function familyInitial(candidate: DiscoveryCandidate): string {
  if (candidate.browserFamily === 'chromium') {
    return 'c';
  }
  if (candidate.browserFamily === 'firefox') {
    return 'f';
  }
  return 'x';
}

/**
 * Stable short handles for a discovery list: family initial + port
 * (`f-9223`, `c-9222`); a repeated family/port pair gets a running index
 * suffix. The agent passes this (or a port, or the full endpoint) to
 * browser.connect's target.
 */
function assignIds(
  candidates: readonly DiscoveryCandidate[]
): readonly DiscoveryCandidate[] {
  const used = new Map<string, number>();
  return candidates.map((candidate, index) => {
    const base = `${familyInitial(candidate)}-${portOf(candidate.endpoint) ?? index}`;
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);
    return { ...candidate, id: seen === 0 ? base : `${base}-${seen}` };
  });
}

/**
 * TCP reachability probe for the candidate listing — a connect attempt with
 * a short cap, nothing else. Loopback connects answer in milliseconds; the
 * cap only bounds dead ports and firewalled hosts.
 */
async function portReachable(endpoint: string, timeoutMs = 600): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0) {
    return false;
  }
  return new Promise((resolve) => {
    const socket = tcpConnect({ host: url.hostname, port });
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

/** Listing probe budget: loopback answers in milliseconds; this bounds hangs. */
const PROBE_TIMEOUT_MS = 1500;

/**
 * Enrich one discovery candidate for the listing: port, TCP reachability,
 * and a connectability verdict.
 *
 * Chromium candidates are never WebSocket-probed: attaching to their browser
 * endpoint may require the user to approve a new debugging client, and the
 * handshake blocks until granted — a listing must not pop that dialog or
 * hang on it. The DevToolsActivePort record plus TCP reachability is the
 * verdict, and a port that now answers with Firefox's httpd.js fingerprint
 * proves the record is stale (§6).
 *
 * BiDi-shaped candidates get a real `session.status` handshake — a TCP port
 * being open proves nothing about the protocol, and `session.status` never
 * creates a session, so probing cannot take Firefox's single-session slot.
 */
async function enrichCandidate(
  candidate: DiscoveryCandidate
): Promise<DiscoveryCandidate> {
  const port = portOf(candidate.endpoint);
  const portNumber = port === undefined ? undefined : Number(port);
  const withPort = {
    ...candidate,
    ...(portNumber === undefined ? {} : { port: portNumber }),
  };
  const unreachable = `no listener on port ${port ?? candidate.endpoint}`;

  if (candidate.browserFamily === 'chromium') {
    const reachable = await portReachable(candidate.endpoint);
    if (!reachable) {
      return { ...withPort, reachable: false, connectable: false, reason: unreachable };
    }
    const fingerprint = await fingerprintHttpPort(portNumber ?? 0, PROBE_TIMEOUT_MS);
    if (isFirefoxAgentFingerprint(fingerprint)) {
      return {
        ...withPort,
        reachable: true,
        connectable: false,
        reason:
          'port now serves a Firefox Remote Agent — the recorded DevToolsActivePort is stale',
      };
    }
    return { ...withPort, reachable: true, connectable: true };
  }

  const reachable = await portReachable(candidate.endpoint);
  if (!reachable) {
    return { ...withPort, reachable: false, connectable: false, reason: unreachable };
  }

  const handshake = await probeBiDiHandshake(candidate.endpoint, PROBE_TIMEOUT_MS);
  if (handshake.ok && handshake.ready !== false) {
    // A BiDi-shaped reply proves protocol support, not browser family.
    return {
      ...withPort,
      reachable: true,
      connectable: true,
    };
  }
  return {
    ...withPort,
    reachable: true,
    connectable: false,
    reason:
      handshake.ready === false
        ? `BiDi endpoint reports it is not accepting sessions (${handshake.error ?? 'not ready'})`
        : `port answers but not with WebDriver BiDi (${handshake.error ?? 'no BiDi reply'})`,
  };
}

/** Expand a leading `~` — the redacted form of the home directory in tool
 * output — so an agent can pass a listed profile path back to connect. */
export function expandHomeTilde(path: string): string {
  if (path === '~') {
    return homedir();
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

/** Path equality: case-insensitive on Windows, exact elsewhere. */
function samePath(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (platform() !== 'win32') {
    return false;
  }
  return a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
}

/**
 * The mapper reports CDP-shaped capabilities: `browserName` is a product
 * string ("Chrome/153.0.8010.53"), `browserVersion` is the CDP revision, and
 * unused fields are empty strings. Normalize to the BiDi shape tools expect.
 */
export function normalizeChromiumCapabilities(
  capabilities: Record<string, unknown>
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...capabilities };
  const product =
    typeof normalized.browserName === 'string' ? normalized.browserName : '';
  const [name, version] = product.split('/');
  if (name !== undefined && name !== '') {
    normalized.browserName = name.toLowerCase();
  }
  if (version !== undefined && version !== '') {
    normalized.browserVersion = version;
  } else if (
    typeof normalized.browserVersion === 'string' &&
    normalized.browserVersion.startsWith('@')
  ) {
    // A bare CDP revision is not a browser version.
    delete normalized.browserVersion;
  }
  for (const key of ['platformName', 'webSocketUrl']) {
    if (normalized[key] === '') {
      delete normalized[key];
    }
  }
  return normalized;
}

export interface SessionManagerOptions {
  readonly config: Config;
  readonly serverVersion: string;
  /** Test-only discovery injection; production uses discoverBrowsers. */
  readonly discover?: (config: Config) => Promise<readonly DiscoveryCandidate[]>;
  /** Optional transport opener used by lifecycle tests and the Chromium mapper. */
  readonly openSocket?: (signal?: AbortSignal) => Promise<BiDiSocket>;
}

/**
 * Owns the single BiDi session for this MCP server process.
 * It never relaunches, mutates, or closes the user's browser.
 */
export class SessionManager implements SessionManagerLike {
  readonly #config: Config;
  readonly #serverVersion: string;
  readonly #discover: (config: Config) => Promise<readonly DiscoveryCandidate[]>;
  readonly #openSocket?: (signal?: AbortSignal) => Promise<BiDiSocket>;
  readonly #shutdownController = new AbortController();
  #shuttingDown = false;
  #shutdownPromise?: Promise<{ outcome: 'ended' | 'unknown' }>;
  #shutdownDeadline?: number;
  #connectingClient?: BiDiClient;
  #sessionCreationUncertain = false;
  #failedSessionEndConfirmed = false;
  #activeMutations = 0;
  #client?: BiDiClient;
  #sessionId?: string;
  #capabilities?: Record<string, unknown>;
  #profile?: string;
  #epoch = 0;
  #transitionTail: Promise<void> = Promise.resolve();
  #runtime?: ConnectionRuntimeLike;
  /**
   * uid → element plans per context, indexed on every snapshot set. Interact
   * consults these when the snapshot cache was invalidated by a previous
   * dispatch: the plan is only a resolution hint, and live verification
   * (§3) still guards every dispatch.
   */
  readonly #plans = new Map<string, Map<string, ElementInfo>>();

  /** Live-session services (events, contexts); undefined when disconnected. */
  get runtime(): ConnectionRuntimeLike | undefined {
    return this.#runtime;
  }

  constructor(options: SessionManagerOptions) {
    this.#config = options.config;
    this.#serverVersion = options.serverVersion;
    this.#discover = options.discover ?? discoverBrowsers;
    this.#openSocket = options.openSocket;
  }

  /** Capture a lease whose work is cancelled by either its caller or shutdown. */
  captureLease(signal?: AbortSignal): SessionLease {
    const linked = linkedAbortSignals([signal, this.#shutdownController.signal]);
    return new EpochSessionLease(this, this.#epoch, this.#client, linked.signal, linked.dispose);
  }

  leaseClient(): BiDiClientLike | undefined {
    return this.#client;
  }

  assertLeaseCurrent(epoch: number, client?: BiDiClientLike): void {
    if (epoch !== this.#epoch || client !== this.#client) {
      throw new ActionableError('STALE_SESSION', 'The browser session changed during this operation.', {
        fix: 'Take a fresh page.snapshot and retry the action against the current session.',
        details: { expectedEpoch: epoch, currentEpoch: this.#epoch },
      });
    }
  }

  isLoopbackConnection(): boolean {
    return this.#client !== undefined && isLoopbackEndpoint(this.#client.url);
  }

  #enqueueTransition<T>(
    operation: (signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    allowShutdown = false
  ): Promise<T> {
    if (this.#shuttingDown && !allowShutdown) {
      throw new ActionableError('CONNECTION_CLOSED', 'The session manager is shutting down.');
    }
    throwIfAborted(signal);
    const linked = allowShutdown
      ? { signal, dispose: () => undefined }
      : linkedAbortSignals([signal, this.#shutdownController.signal]);
    const run = this.#transitionTail.then(async () => {
      if (this.#shuttingDown && !allowShutdown) {
        throw new ActionableError('CONNECTION_CLOSED', 'The session manager is shutting down.');
      }
      throwIfAborted(linked.signal);
      return operation(linked.signal);
    });
    this.#transitionTail = run.then(
      () => undefined,
      () => undefined
    );
    return run.finally(linked.dispose);
  }

  async #connectNow(signal?: AbortSignal): Promise<SessionStatus> {
    const existing = this.#status();
    return existing.connected ? existing : this.#connectOnce(undefined, signal);
  }

  planFor(context: string, uid: string): ElementInfo | undefined {
    return this.#plans.get(context)?.get(uid);
  }

  #indexPlans(snapshot: PageSnapshot): void {
    const plans = new Map<string, ElementInfo>();
    for (const element of snapshot.elements) {
      plans.set(element.uid, element);
    }
    this.#plans.set(snapshot.context, plans);
  }

  async connect(_signal?: AbortSignal): Promise<SessionStatus> {
    return this.#enqueueTransition((signal) => this.#connectNow(signal), _signal);
  }

  async disconnect(_signal?: AbortSignal): Promise<void> {
    const outcome = await this.#enqueueTransition((signal) => this.#disconnectNow(signal), _signal);
    if (outcome === 'unknown') {
      throw new ActionableError('CONNECTION_CLOSED', 'Could not confirm session.end.', {
        details: { outcome: 'unknown' },
      });
    }
  }

  async #disconnectNow(signal?: AbortSignal): Promise<'ended' | 'unknown'> {
    throwIfAborted(signal);
    const client = this.#client;
    if (client === undefined) {
      return this.#sessionCreationUncertain ? 'unknown' : 'ended';
    }
    this.#epoch += 1;
    const sessionId = this.#sessionId;
    const hadOwnedSession = sessionId !== undefined;
    let confirmedEnd = false;
    let closeFailed = false;
    let endError: unknown;
    try {
      if (this.#sessionId !== undefined) {
        try {
          await client.request('session.end', {}, { signal, mutation: true });
          confirmedEnd = true;
        } catch (error) {
          endError = error;
          // The record is retained for operator recovery when end is uncertain.
        }
      }
    } finally {
      this.#sessionId = undefined;
      this.#capabilities = undefined;
      this.#profile = undefined;
      if (confirmedEnd && sessionId !== undefined) {
        deleteRecoveryRecordIfMatch(this.#config.tempDir, {
          endpoint: client.url,
          sessionId,
        });
      }
      this.#runtime?.events.detach();
      this.#runtime = undefined;
      this.#client = undefined;
      if (client !== undefined) {
        try {
          await client.close({
            timeoutMs: this.#shutdownDeadline === undefined
              ? this.#config.shutdownTimeoutMs
              : Math.max(1, this.#shutdownDeadline - Date.now()),
          });
        } catch {
          closeFailed = true;
        }
      }
    }
    if (shouldPreserveLifecycleError(endError)) {
      this.#sessionCreationUncertain = true;
      throw endError;
    }
    if (confirmedEnd && !closeFailed) {
      this.#sessionCreationUncertain = false;
      return 'ended';
    }
    this.#sessionCreationUncertain = true;
    return confirmedEnd || (!hadOwnedSession && !closeFailed) ? 'ended' : 'unknown';
  }

  async shutdown(): Promise<{ outcome: 'ended' | 'unknown' }> {
    if (this.#shutdownPromise !== undefined) {
      return this.#shutdownPromise;
    }
    this.#shuttingDown = true;
    if (this.#activeMutations > 0) {
      this.#sessionCreationUncertain = true;
    }
    this.#shutdownController.abort();
    this.#shutdownDeadline = Date.now() + this.#config.shutdownTimeoutMs;
    const remaining = (): number => Math.max(1, (this.#shutdownDeadline ?? Date.now()) - Date.now());
    this.#shutdownPromise = (async () => {
      const cleanup = this.#enqueueTransition(() => this.#disconnectNow(), undefined, true).then(
        (outcome) => ({
          outcome: this.#sessionCreationUncertain || outcome === 'unknown' ? 'unknown' as const : 'ended' as const,
        }),
        () => ({ outcome: 'unknown' as const })
      );
      const result = await Promise.race([
        cleanup,
        abortableSleep(remaining()).then(() => ({ outcome: 'unknown' as const })),
      ]);
      if (result.outcome === 'unknown') {
        const client = this.#connectingClient ?? this.#client;
        if (client !== undefined) {
          await client.close({ timeoutMs: remaining() }).catch(() => undefined);
        }
      }
      return result;
    })();
    return this.#shutdownPromise;
  }

  async status(): Promise<SessionStatus> {
    return this.#status();
  }

  /** Send a BiDi command on the live session. */
  async request(
    method: string,
    params: Record<string, unknown> = {},
    _options?: BiDiRequestOptions
  ): Promise<Record<string, unknown>> {
    if (this.#shuttingDown) {
      throw new ActionableError('CONNECTION_CLOSED', 'The session manager is shutting down.');
    }
    throwIfAborted(_options?.signal, { method, outcome: 'not-dispatched' });
    const client = this.#client;
    if (client === undefined || this.#sessionId === undefined) {
      throw new ActionableError('CONNECTION_FAILED', 'No live browser session.', {
        fix: 'Call browser.connect first.',
      });
    }
    const linked = linkedAbortSignals([_options?.signal, this.#shutdownController.signal]);
    const mutation = _options?.mutation ?? true;
    if (mutation) {
      this.#activeMutations += 1;
    }
    try {
      return await client.request(method, params, {
        ..._options,
        signal: linked.signal,
        closeTimeout: () => this.#shutdownDeadline === undefined
          ? undefined
          : Math.max(1, this.#shutdownDeadline - Date.now()),
      });
    } catch (error) {
      if (mutation && error instanceof ActionableError && error.details?.outcome === 'unknown') {
        this.#sessionCreationUncertain = true;
      }
      throw error;
    } finally {
      if (mutation) {
        this.#activeMutations -= 1;
      }
      linked.dispose();
    }
  }

  /**
   * Enriched discovery: protocol classification, connectability verdicts,
   * and stable ids — the single source both the listing and connect-target
   * resolution use, so an id shown by profiles() always resolves.
   */
  async #discoverEnriched(): Promise<readonly DiscoveryCandidate[]> {
    const candidates = await this.#discover(this.#config);
    const enriched = await Promise.all(
      candidates.map((candidate) => enrichCandidate(candidate))
    );
    return assignIds(enriched);
  }

  /**
   * Auto-connect order, skipping endpoints the listing already proved dead
   * or non-BiDi. When nothing survives the filter, fall back to the full
   * list so the final error carries each attempt's real failure.
   */
  async #autoConnectCandidates(): Promise<readonly DiscoveryCandidate[]> {
    const enriched = await this.#discoverEnriched();
    const viable = enriched.filter((candidate) => candidate.connectable !== false);
    return viable.length > 0 ? viable : enriched;
  }

  async profiles(): Promise<readonly DiscoveryCandidate[]> {
    const enriched = await this.#discoverEnriched();
    const connectedEndpoint = this.#client?.url;

    return enriched.map((candidate) => ({
      ...candidate,
      ...(connectedEndpoint === candidate.endpoint
        ? {
            live: true,
            connectable: false,
            reason: 'this server owns the live session; connecting to the same target reuses it',
          }
        : {}),
    }));
  }

  /**
   * Connect to a specific discovered browser: candidate id ('f-9444'), a
   * port ('9444'), an exact endpoint, or a profile/user-data path (the
   * redacted `~\…` form from profiles works). Undefined keeps the default
   * ordered auto-connect. Switching ends the current session first — tabs
   * stay open (the browser itself is never closed or restarted).
   */
  async connectTo(target?: string, _signal?: AbortSignal): Promise<SessionStatus> {
    return this.#enqueueTransition(async (signal) => {
      if (target === undefined || target.trim() === '') {
        return this.#connectNow(signal);
      }

      const candidates = await this.#discoverEnriched();
      if (candidates.length === 0) {
        throw new ActionableError(
          'DISCOVERY_FAILED',
          'No reachable browser endpoint was found.',
          { fix: 'Start Firefox or Zen with --remote-debugging-port, or set BIDI_WS_URL.' }
        );
      }

      const needle = target.trim();
      const chosen = this.#resolveTarget(candidates, needle);
      if (chosen === undefined) {
        throw new ActionableError(
          'INVALID_ARGUMENT',
          `No discovery candidate matches "${needle}".`,
          {
            fix: `Pick one of: ${candidates
              .map((entry) => `${entry.id} (${entry.endpoint})`)
              .join(', ')}.`,
          }
        );
      }

      if (this.#client?.url === chosen.endpoint) {
        return this.status();
      }
      if (this.#client !== undefined) {
        const outcome = await this.#disconnectNow(signal);
        if (outcome === 'unknown') {
          throw new ActionableError('CONNECTION_CLOSED', 'Could not confirm the previous session.end.', {
            details: { outcome: 'unknown' },
          });
        }
      }
      return this.#connectOnce([chosen], signal);
    }, _signal);
  }

  /** Resolve a connect target string against the discovery list. */
  #resolveTarget(
    candidates: readonly DiscoveryCandidate[],
    needle: string
  ): DiscoveryCandidate | undefined {
    const endpoint = needle.startsWith('ws://') ? needle : undefined;
    const port = /^\d{2,5}$/.test(needle) ? needle : undefined;
    const pathNeedle = expandHomeTilde(needle);
    return (
      candidates.find((entry) => entry.endpoint === endpoint) ??
      candidates.find((entry) => port !== undefined && portOf(entry.endpoint) === port) ??
      candidates.find((entry) => entry.id === needle) ??
      candidates.find(
        (entry) =>
          entry.profilePath !== undefined && samePath(entry.profilePath, pathNeedle)
      )
    );
  }

  async version(): Promise<{ serverVersion: string; browserVersion?: string }> {
    const status = this.#status();
    const browserVersion = status.browser?.browserVersion;
    return {
      serverVersion: this.#serverVersion,
      ...(browserVersion === undefined ? {} : { browserVersion }),
    };
  }

  /**
   * Re-resolve a snapshot uid in the live page before dispatching input
   * commands (plan §3). Silent when the element still matches; otherwise the
   * mapped actionable error (UID_NOT_FOUND / ELEMENT_NOT_FOUND / STALE_UID).
   */
  async verifyElement(snapshot: PageSnapshot, uid: string): Promise<void> {
    await verifyElementRef(
      (method, params, options) => this.request(method, params, options),
      resolveElement(snapshot, uid),
      snapshot.context,
      uid
    );
  }

  /**
   * Verify a known element plan against the live page in the given context
   * (interact's plan-cache fallback). Same verdicts as verifyElement (§3):
   * the plan is only a resolution hint, verification is the safety.
   */
  async verifyElementPlan(element: ElementInfo, context: string, uid: string): Promise<void> {
    await verifyElementRef((method, params, options) => this.request(method, params, options), element, context, uid);
  }

  async #connectOnce(
    only?: readonly DiscoveryCandidate[],
    signal?: AbortSignal
  ): Promise<SessionStatus> {
    if (this.#sessionCreationUncertain) {
      throw new ActionableError('CONNECTION_CLOSED', 'A previous session outcome is uncertain.', {
        details: { outcome: 'unknown' },
      });
    }
    throwIfAborted(signal);
    const candidates = only ?? (await this.#autoConnectCandidates());
    if (candidates.length === 0) {
      throw new ActionableError(
        'DISCOVERY_FAILED',
        'No reachable browser endpoint was found.',
        {
          fix:
            'Start Firefox or Zen with --remote-debugging-port, start a Chromium browser' +
            ' with --remote-debugging-port, or set BIDI_WS_URL (BIDI_CHROMIUM_DATA_DIR' +
            ' for portable Chromium installs).',
        }
      );
    }

    const result = await this.#tryCandidates(candidates, signal);
    if (result.ok) {
      return result.status;
    }
    if (result.error instanceof ActionableError && result.error.details?.outcome === 'unknown') {
      throw result.error;
    }
    if (result.busy && result.error instanceof ActionableError && result.error.code === 'SESSION_BUSY') {
      throw new ActionableError('SESSION_BUSY', result.error.message, {
        fix: 'End the owning client. If it is gone, use the exact per-session record with the operator recovery CLI.',
        cause: result.error,
        details: result.error.details,
      });
    }
    const lastError = result.error;

    throw new ActionableError(
      'DISCOVERY_FAILED',
      'No reachable browser endpoint accepted a session.',
      {
        fix:
          'Start Firefox or Zen with --remote-debugging-port, start a Chromium browser' +
          ' with --remote-debugging-port, or set BIDI_WS_URL.' +
          ' If a previous client died holding a Firefox session, Firefox frees it only on browser restart.' +
          ' For Chromium, approve the debugging permission dialog in the browser.',
        ...(lastError === undefined
          ? {}
          : { details: { lastError: formatError(lastError) } }),
      }
    );
  }

  async #tryCandidates(
    candidates: readonly DiscoveryCandidate[],
    signal?: AbortSignal
  ): Promise<
    { ok: true; status: SessionStatus } | { ok: false; busy: boolean; error: unknown }
  > {
    let lastError: unknown;
    let busyError: unknown;
    let sawBusy = false;

    for (const candidate of candidates) {
      const client = new BiDiClient({
        url: candidate.endpoint,
        timeoutMs: this.#config.timeoutMs,
        // Chromium serves CDP only: host the mapper in-process so the rest of
        // the stack still speaks BiDi.
        ...(this.#openSocket !== undefined
          ? { openSocket: this.#openSocket }
          : candidate.browserFamily === 'chromium'
            ? {
                openSocket: (mapperSignal?: AbortSignal) =>
                  openChromiumMapperSocket({
                    cdpUrl: candidate.endpoint,
                    timeoutMs: this.#config.timeoutMs,
                    signal: mapperSignal,
                  }),
              }
            : {}),
      });
      this.#connectingClient = client;
      this.#failedSessionEndConfirmed = false;
      let sessionNewDispatched = false;
      try {
        await client.connect(signal);

        // Confirm the endpoint before taking a session.
        await client.request('session.status', {}, { signal, mutation: false });

        sessionNewDispatched = true;
        // Firefox/Zen assert that `capabilities` is present.
        const result = await client.request('session.new', { capabilities: {} }, { signal, mutation: true });
        const sessionId =
          typeof result.sessionId === 'string' ? result.sessionId : undefined;
        const rawCapabilities = (result.capabilities ?? {}) as Record<
          string,
          unknown
        >;
        const capabilities =
          candidate.browserFamily === 'chromium'
            ? normalizeChromiumCapabilities(rawCapabilities)
            : rawCapabilities;

        if (candidate.browserFamily !== 'chromium') {
          if (sessionId === undefined) {
            await this.#endFailedSession(
              client,
              sessionId,
              candidate.endpoint,
              new ActionableError('SESSION_FAILED', 'Native session.new returned no session id.'),
              false
            );
          }
          const nativeSessionId = sessionId as string;
          try {
            // Persist before any subscription/context initialization so a failed
            // setup cannot lose the only recovery handle for the native session.
            persistRecoveryRecord(this.#config.tempDir, {
              endpoint: candidate.endpoint,
              sessionId: nativeSessionId,
            });
          } catch (error) {
            await this.#endFailedSession(client, sessionId, candidate.endpoint, error, false);
          }
        }

        const pipeline = new EventPipeline({
          allowSensitiveOutput: this.#config.allowSensitiveOutput,
        });
        const contexts = new ContextManager(client, {
          requestOptions: { signal, mutation: false },
        });
        const snapshots = new SnapshotCache((snapshot) => this.#indexPlans(snapshot));        pipeline.registerSink((event) => {
          contexts.handleEvent(event);
          snapshots.handleEvent(event);
        });
        try {
          await pipeline.attach(client, { signal, mutation: true });
          if (this.#config.enableNetwork) {
            // Network waits match traffic buffered since the subscription
            // point, so subscribing at connect (not first wait) makes the
            // common trigger-then-wait flow work. Failure here is fine — the
            // tool re-subscribes and surfaces the error when actually used.
            await pipeline.addSubscription(NETWORK_SUBSCRIBED_EVENTS, { signal, mutation: true }).catch(() => undefined);
          }
          await contexts.sync();
        } catch (error) {
          await this.#endFailedSession(client, sessionId, candidate.endpoint, error, true);
        }

        // Commit a new epoch with the adopted client. Leases captured before
        // this point cannot issue follow-up commands through it.
        this.#epoch += 1;
        this.#connectingClient = undefined;
        this.#client = client;
        this.#sessionId = sessionId;
        this.#capabilities = capabilities;
        this.#profile = candidate.profilePath;
        this.#runtime = { events: pipeline, contexts, snapshots };

        // A dropped socket must not leave a ghost session behind: clear the
        // adopted state so status() reports honestly and the next connect()
        // can recover via the persisted session id.
        client.onClose(() => {
          if (this.#client === client) {
            this.#epoch += 1;
            this.#client = undefined;
            this.#sessionId = undefined;
            this.#capabilities = undefined;
            this.#profile = undefined;
            this.#runtime?.events.detach();
            this.#runtime = undefined;
          }
        });

        return { ok: true, status: this.#status() };
      } catch (error) {
        if (error instanceof ActionableError &&
          (error.code === 'CANCELLED' || error.details?.outcome === 'unknown')) {
          if (sessionNewDispatched && !this.#failedSessionEndConfirmed && error.details?.outcome !== 'not-dispatched') {
            this.#sessionCreationUncertain = true;
          }
          if (this.#connectingClient === client) {
            this.#connectingClient = undefined;
          }
          await client.close({ timeoutMs: this.#config.shutdownTimeoutMs }).catch(() => undefined);
          throw error;
        }
        // Firefox allows one BiDi session per process - never leave a socket
        // behind for a candidate we are not keeping, and roll back any
        // partially adopted state so status() cannot report a ghost session.
        if (this.#client === client) {
          this.#client = undefined;
          this.#sessionId = undefined;
          this.#capabilities = undefined;
          this.#profile = undefined;
          this.#runtime = undefined;
        }
        if (this.#connectingClient === client) {
          this.#connectingClient = undefined;
        }
        await client.close({ timeoutMs: this.#config.shutdownTimeoutMs }).catch(() => {});
        if (error instanceof ActionableError && error.code === 'SESSION_BUSY') {
          // Preserve the first busy error even when later candidates are dead
          // or fail their handshakes.
          if (!sawBusy) {
            busyError = error;
          }
          sawBusy = true;
        } else {
          lastError = error;
        }
      }
    }

    return { ok: false, busy: sawBusy, error: sawBusy ? busyError : lastError };
  }

  async #endFailedSession(
    client: BiDiClient,
    sessionId: string | undefined,
    endpoint: string,
    cause: unknown,
    recoveryRecordPersisted: boolean
  ): Promise<never> {
    let confirmedEnd = false;
    try {
      await client.request('session.end', {});
      confirmedEnd = true;
    } catch {
      // An uncertain end must retain the exact record for operator recovery.
    }
    if (confirmedEnd && sessionId !== undefined) {
      deleteRecoveryRecordIfMatch(this.#config.tempDir, { endpoint, sessionId });
      this.#failedSessionEndConfirmed = true;
      this.#sessionCreationUncertain = false;
    }
    if (!confirmedEnd) {
      throw new ActionableError(
        'SESSION_FAILED',
        'Session setup failed and session.end was not confirmed.',
        {
          cause,
          details: {
            outcome: 'unknown',
            endpoint,
            sessionId,
            recoveryRecordPersisted,
          },
        }
      );
    }
    throw cause;
  }

  #status(): SessionStatus {
    if (this.#client === undefined || this.#sessionId === undefined) {
      return { connected: false };
    }

    return {
      connected: true,
      sessionId: this.#sessionId,
      browser: this.#capabilities,
      ...(this.#profile === undefined ? {} : { profile: this.#profile }),
    };
  }
}
