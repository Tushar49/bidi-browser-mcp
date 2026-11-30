import { BiDiClient } from '../connection/bidi-client.js';
import { openChromiumMapperSocket } from '../connection/chromium-mapper.js';
import {
  discoverBrowsers,
  endpointAllowed,
} from '../connection/browser-discovery.js';
import { EventPipeline, NETWORK_SUBSCRIBED_EVENTS } from '../connection/event-pipeline.js';
import { ContextManager } from './context-manager.js';
import { SnapshotCache } from '../snapshot/cache.js';
import { resolveElement } from '../snapshot/element-resolver.js';
import { verifyElementRef } from '../snapshot/uid-verify.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import type {
  Config,
  ConnectionRuntimeLike,
  DiscoveryCandidate,
  ElementInfo,
  PageSnapshot,
  SessionManagerLike,
  SessionStatus,
} from '../types.js';
import { ActionableError, formatError } from '../utils/errors.js';
import {
  fingerprintHttpPort,
  isFirefoxAgentFingerprint,
  probeBiDiHandshake,
} from '../connection/protocol-probe.js';
import { connect as tcpConnect } from 'node:net';

interface PersistedSession {
  sessionId: string;
  endpoint: string;
}

/** Disk record so a later process can end a session this one left behind. */
const LAST_SESSION_FILE = 'last-bidi-session.json';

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
    // The handshake also proves the family for the speculative port-probe
    // source: an endpoint that answers BiDi is a Firefox Remote Agent.
    return {
      ...withPort,
      reachable: true,
      connectable: true,
      browserFamily: candidate.browserFamily ?? 'firefox',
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
}

/**
 * Owns the single BiDi session for this MCP server process.
 * It never relaunches, mutates, or closes the user's browser.
 */
export class SessionManager implements SessionManagerLike {
  readonly #config: Config;
  readonly #serverVersion: string;
  #client?: BiDiClient;
  #sessionId?: string;
  #capabilities?: Record<string, unknown>;
  #profile?: string;
  #connecting?: Promise<SessionStatus>;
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
  }

  /** The recorded plan for a uid, even after the snapshot cache was dropped. */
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

  async connect(): Promise<SessionStatus> {
    const existing = this.#status();
    if (existing.connected) {
      return existing;
    }

    if (this.#connecting !== undefined) {
      return this.#connecting;
    }

    this.#connecting = this.#connectOnce();
    try {
      return await this.#connecting;
    } finally {
      this.#connecting = undefined;
    }
  }

  async disconnect(): Promise<void> {
    // A concurrent client may still be connecting; wait for it so the session
    // is guaranteed to be torn down rather than silently left open.
    if (this.#connecting !== undefined) {
      try {
        await this.#connecting;
      } catch {
        // Connect failed; nothing to tear down.
      }
    }

    const client = this.#client;
    try {
      if (client !== undefined && this.#sessionId !== undefined) {
        // Best effort: the socket may already be dead. Recovery must not
        // depend on session.end succeeding.
        try {
          await client.request('session.end', {});
        } catch {
          // Session already gone — proceed with teardown below.
        }
      }
    } finally {
      this.#sessionId = undefined;
      this.#capabilities = undefined;
      this.#profile = undefined;
      this.#clearLastSession();
      this.#runtime?.events.detach();
      this.#runtime = undefined;

      if (client !== undefined) {
        await client.close();
      }
      this.#client = undefined;
    }
  }

  async status(): Promise<SessionStatus> {
    return this.#status();
  }

  /** Send a BiDi command on the live session. */
  async request(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const client = this.#client;
    if (client === undefined || this.#sessionId === undefined) {
      throw new ActionableError('CONNECTION_FAILED', 'No live browser session.', {
        fix: 'Call browser.connect first.',
      });
    }
    return client.request(method, params);
  }

  /**
   * Enriched discovery: protocol classification, connectability verdicts,
   * and stable ids — the single source both the listing and connect-target
   * resolution use, so an id shown by profiles() always resolves.
   */
  async #discoverEnriched(): Promise<readonly DiscoveryCandidate[]> {
    const candidates = await discoverBrowsers(this.#config);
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
      ...(connectedEndpoint === candidate.endpoint ? { live: true } : {}),
    }));
  }

  /**
   * Connect to a specific discovered browser: candidate id ('f-9444'), a
   * port ('9444'), an exact endpoint, or a profile/user-data path (the
   * redacted `~\…` form from profiles works). Undefined keeps the default
   * ordered auto-connect. Switching ends the current session first — tabs
   * stay open (the browser itself is never closed or restarted).
   */
  async connectTo(target?: string): Promise<SessionStatus> {
    if (target === undefined || target.trim() === '') {
      return this.connect();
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
      // Explicit switch: end the owned session (tabs stay open), then attach
      // to the requested candidate through the same busy/recovery flow.
      await this.disconnect();
    }
    return this.#connectOnce([chosen]);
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
      (method, params) => this.request(method, params),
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
    await verifyElementRef((method, params) => this.request(method, params), element, context, uid);
  }

  async #connectOnce(only?: readonly DiscoveryCandidate[]): Promise<SessionStatus> {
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

    let lastError: unknown;

    // SESSION_BUSY means a previous process left a session behind. If we know
    // its id we can reattach via its dedicated path and end it, then retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1) {
        const recovered = await this.#attemptRecovery();
        if (!recovered) {
          break;
        }
      }

      const result = await this.#tryCandidates(candidates);
      if (result.ok) {
        return result.status;
      }
      lastError = result.error;
      if (!(result.busy && attempt === 0)) {
        break;
      }
    }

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
    candidates: readonly DiscoveryCandidate[]
  ): Promise<
    { ok: true; status: SessionStatus } | { ok: false; busy: boolean; error: unknown }
  > {
    let lastError: unknown;
    let sawBusy = false;

    for (const candidate of candidates) {
      const client = new BiDiClient({
        url: candidate.endpoint,
        timeoutMs: this.#config.timeoutMs,
        // Chromium serves CDP only: host the mapper in-process so the rest of
        // the stack still speaks BiDi.
        ...(candidate.browserFamily === 'chromium'
          ? {
              openSocket: () =>
                openChromiumMapperSocket({
                  cdpUrl: candidate.endpoint,
                  timeoutMs: this.#config.timeoutMs,
                }),
            }
          : {}),
      });
      try {
        await client.connect();

        // Confirm the endpoint before taking a session.
        await client.request('session.status', {});

        // Firefox/Zen assert that `capabilities` is present.
        const result = await client.request('session.new', { capabilities: {} });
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

        const pipeline = new EventPipeline();
        const contexts = new ContextManager(client);
        const snapshots = new SnapshotCache((snapshot) => this.#indexPlans(snapshot));        pipeline.registerSink((event) => {
          contexts.handleEvent(event);
          snapshots.handleEvent(event);
        });
        try {
          await pipeline.attach(client);
          if (this.#config.enableNetwork) {
            // Network waits match traffic buffered since the subscription
            // point, so subscribing at connect (not first wait) makes the
            // common trigger-then-wait flow work. Failure here is fine — the
            // tool re-subscribes and surfaces the error when actually used.
            await pipeline.addSubscription(NETWORK_SUBSCRIBED_EVENTS).catch(() => undefined);
          }
          await contexts.sync();
        } catch (error) {
          // The session exists but the session services failed: end it so it
          // does not leak in the browser (a dead WebSocket cannot end it later).
          await client.request('session.end', {}).catch(() => {});
          throw error;
        }

        // Commit the adopted session only when everything is in place.
        this.#client = client;
        this.#sessionId = sessionId;
        this.#capabilities = capabilities;
        this.#profile = candidate.profilePath;
        this.#runtime = { events: pipeline, contexts, snapshots };
        if (sessionId !== undefined && candidate.browserFamily !== 'chromium') {
          // The mapper reports a synthetic session id and holds no
          // browser-side session, so there is nothing to recover.
          this.#persistLastSession(sessionId, candidate.endpoint);
        }

        // A dropped socket must not leave a ghost session behind: clear the
        // adopted state so status() reports honestly and the next connect()
        // can recover via the persisted session id.
        client.onClose(() => {
          if (this.#client === client) {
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
        await client.close().catch(() => {});
        if (error instanceof ActionableError && error.code === 'SESSION_BUSY') {
          // The busy error is the meaningful one; a later candidate's
          // handshake failure must not mask it.
          lastError = error;
          sawBusy = true;
        } else {
          lastError = error;
        }
      }
    }

    return { ok: false, busy: sawBusy, error: lastError };
  }

  /** Remember the live session so a later process can end it if we die. */
  #persistLastSession(sessionId: string, endpoint: string): void {
    try {
      const file = join(this.#config.tempDir, LAST_SESSION_FILE);
      mkdirSync(this.#config.tempDir, { recursive: true });
      const record: PersistedSession = { sessionId, endpoint };
      writeFileSync(file, JSON.stringify(record), 'utf8');
    } catch {
      // Persistence is best-effort; recovery simply stays unavailable.
    }
  }

  #clearLastSession(): void {
    try {
      rmSync(join(this.#config.tempDir, LAST_SESSION_FILE), { force: true });
    } catch {
      // Best-effort.
    }
  }

  #readLastSession(): PersistedSession | undefined {
    try {
      const file = join(this.#config.tempDir, LAST_SESSION_FILE);
      if (!existsSync(file)) {
        return undefined;
      }
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedSession>;
      if (typeof parsed.sessionId !== 'string' || typeof parsed.endpoint !== 'string') {
        return undefined;
      }
      return { sessionId: parsed.sessionId, endpoint: parsed.endpoint };
    } catch {
      return undefined;
    }
  }

  /**
   * End a session left behind by a dead process: reattach through its
   * dedicated WebSocket path (`/session/<id>`) and send `session.end`.
   * Firefox registers that path only for sessions that expose `webSocketUrl`;
   * when it does not exist the orphan can only be freed by a browser restart.
   */
  async #attemptRecovery(): Promise<boolean> {
    const persisted = this.#readLastSession();
    if (persisted === undefined) {
      return false;
    }

    let origin: URL;
    try {
      origin = new URL(persisted.endpoint);
    } catch {
      return false;
    }
    const recoveryUrl = `${origin.protocol}//${origin.host}/session/${persisted.sessionId}`;

    // The persisted file is user-writable data: apply the same loopback /
    // BIDI_ALLOW_REMOTE gate discovery uses before dialing it.
    if (!endpointAllowed(this.#config, recoveryUrl)) {
      return false;
    }

    const client = new BiDiClient({
      url: recoveryUrl,
      timeoutMs: Math.min(this.#config.timeoutMs, 5000),
    });
    try {
      await client.connect();
      await client.request('session.end', {});
      this.#clearLastSession();
      return true;
    } catch {
      return false;
    } finally {
      await client.close().catch(() => {});
    }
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
