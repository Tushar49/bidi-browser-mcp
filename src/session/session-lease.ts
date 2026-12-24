import type {
  BiDiClientLike,
  BiDiRequestOptions,
  ConnectionRuntimeLike,
  DiscoveryCandidate,
  ElementInfo,
  PageSnapshot,
  SessionLease,
  SessionManagerLike,
  SessionStatus,
} from '../types.js';
import { resolveElement } from '../snapshot/element-resolver.js';
import { verifyElementRef } from '../snapshot/uid-verify.js';
import { linkedAbortSignals } from '../utils/abort.js';

export interface SessionLeaseHost extends SessionManagerLike {
  assertLeaseCurrent(epoch: number, client?: BiDiClientLike): void;
  leaseClient(): BiDiClientLike | undefined;
}

export class EpochSessionLease implements SessionLease {
  readonly epoch: number;
  readonly #host: SessionLeaseHost;
  readonly #client?: BiDiClientLike;
  readonly #signal?: AbortSignal;
  #dispose?: () => void;

  constructor(
    host: SessionLeaseHost,
    epoch: number,
    client: BiDiClientLike | undefined,
    signal?: AbortSignal,
    dispose?: () => void
  ) {
    this.#host = host;
    this.epoch = epoch;
    this.#client = client;
    this.#signal = signal;
    this.#dispose = dispose;
  }

  captureLease(signal?: AbortSignal): SessionLease {
    const linked = linkedAbortSignals([signal ?? this.#signal]);
    return new EpochSessionLease(
      this.#host,
      this.epoch,
      this.#client,
      linked.signal,
      linked.dispose
    );
  }

  dispose(): void {
    const dispose = this.#dispose;
    this.#dispose = undefined;
    dispose?.();
  }

  #assertCurrent(): void {
    this.#host.assertLeaseCurrent(this.epoch, this.#client);
  }

  get runtime(): ConnectionRuntimeLike | undefined {
    this.#assertCurrent();
    const runtime = this.#host.runtime;
    return runtime === undefined
      ? undefined
      : fenceRuntime(this.#host, this.epoch, this.#client, runtime, this.#signal);
  }

  status(): Promise<SessionStatus> {
    return this.#host.status();
  }

  profiles(): Promise<readonly DiscoveryCandidate[]> {
    return this.#host.profiles();
  }

  version(): Promise<{ serverVersion: string; browserVersion?: string }> {
    return this.#host.version();
  }

  connect(signal?: AbortSignal): Promise<SessionStatus> {
    return this.#host.connect(signal ?? this.#signal);
  }

  connectTo(target?: string, signal?: AbortSignal): Promise<SessionStatus> {
    return this.#host.connectTo(target, signal ?? this.#signal);
  }

  disconnect(signal?: AbortSignal): Promise<void> {
    return this.#host.disconnect(signal ?? this.#signal);
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    options?: BiDiRequestOptions
  ): Promise<Record<string, unknown>> {
    this.#assertCurrent();
    return this.#host.request(method, params, {
      ...options,
      signal: options?.signal ?? this.#signal,
    });
  }

  planFor(context: string, uid: string): ElementInfo | undefined {
    this.#assertCurrent();
    return this.#host.planFor(context, uid);
  }

  async verifyElement(snapshot: PageSnapshot, uid: string): Promise<void> {
    this.#assertCurrent();
    await verifyElementRef(
      (method, params, options) => this.request(method, params, options),
      resolveElement(snapshot, uid),
      snapshot.context,
      uid
    );
  }

  async verifyElementPlan(element: ElementInfo, context: string, uid: string): Promise<void> {
    this.#assertCurrent();
    await verifyElementRef((method, params, options) => this.request(method, params, options), element, context, uid);
  }

  isLoopbackConnection(): boolean {
    this.#assertCurrent();
    return this.#host.isLoopbackConnection();
  }
}

function fenceRuntime(
  host: SessionLeaseHost,
  epoch: number,
  client: BiDiClientLike | undefined,
  runtime: ConnectionRuntimeLike,
  signal?: AbortSignal
): ConnectionRuntimeLike {
  const assert = (): void => host.assertLeaseCurrent(epoch, client);
  return {
    contexts: {
      list: async (options) => {
        assert();
        return runtime.contexts.list({
          ...options,
          signal: options?.signal ?? signal,
        });
      },
      ensureContext: async (context, options) => {
        assert();
        return runtime.contexts.ensureContext(context, {
          ...options,
          signal: options?.signal ?? signal,
        });
      },
      select: async (context, options) => {
        assert();
        return runtime.contexts.select(context, {
          ...options,
          signal: options?.signal ?? signal,
        });
      },
      handleEvent: (event) => {
        assert();
        runtime.contexts.handleEvent(event);
      },
      forget: (context) => {
        assert();
        runtime.contexts.forget(context);
      },
    },
    events: {
      record: (event) => {
        assert();
        runtime.events.record(event);
      },
      events: (filter) => {
        assert();
        return runtime.events.events(filter);
      },
      addSubscription: async (events, options) => {
        assert();
        return runtime.events.addSubscription(events, {
          ...options,
          signal: options?.signal ?? signal,
        });
      },
      subscribedMethods: () => {
        assert();
        return runtime.events.subscribedMethods();
      },
      consoleEntries: (filter) => {
        assert();
        return runtime.events.consoleEntries(filter);
      },
      clearConsole: () => {
        assert();
        runtime.events.clearConsole();
      },
      stats: () => {
        assert();
        return runtime.events.stats();
      },
      detach: () => {
        assert();
        runtime.events.detach();
      },
    },
    snapshots: {
      get: (context) => {
        assert();
        return runtime.snapshots.get(context);
      },
      set: (snapshot) => {
        assert();
        runtime.snapshots.set(snapshot);
      },
      invalidate: (context) => {
        assert();
        runtime.snapshots.invalidate(context);
      },
      handleEvent: (event) => {
        assert();
        runtime.snapshots.handleEvent(event);
      },
      clear: () => {
        assert();
        runtime.snapshots.clear();
      },
      get size() {
        assert();
        return runtime.snapshots.size;
      },
    },
  };
}
