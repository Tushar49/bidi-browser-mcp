import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../../config.js';
import { SessionManager } from '../../session/session-manager.js';
import { main } from '../../bin.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

describe('transition cancellation and shutdown', () => {
  let server: MockBiDiServer | undefined;
  let manager: SessionManager | undefined;
  const previousExitCode = process.exitCode;
  const previousTimeout = process.env.BIDI_SHUTDOWN_TIMEOUT;

  afterEach(async () => {
    await manager?.disconnect().catch(() => undefined);
    await server?.stop();
    manager = undefined;
    server = undefined;
    process.exitCode = previousExitCode;
    if (previousTimeout === undefined) delete process.env.BIDI_SHUTDOWN_TIMEOUT;
    else process.env.BIDI_SHUTDOWN_TIMEOUT = previousTimeout;
  });

  it('cancels a queued disconnect before dequeue without sending session.end', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const gate = deferred<Record<string, unknown>>();
    server.on('session.new', () => gate.promise);
    const config = loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '25' });
    manager = new SessionManager({ config, serverVersion: '0.2.1' });
    const connecting = manager.connect();
    const controller = new AbortController();
    const disconnecting = manager.disconnect(controller.signal);
    controller.abort();
    gate.resolve({ sessionId: 'mock-session-1', capabilities: {} });

    await expect(disconnecting).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(connecting).resolves.toMatchObject({ connected: true });
    expect(server.requests.some((request) => request.method === 'session.end')).toBe(false);
  });

  it('rejects a pre-aborted targeted connect before probing', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(manager.connectTo(url, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(server.requests.some((request) => request.method === 'session.status')).toBe(false);
  });

  it('aborts a retained context list with the current lease signal', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });
    await manager.connect();
    const controller = new AbortController();
    const lease = manager.captureLease(controller.signal);
    const pending = lease.runtime!.contexts.list();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(server.requests.filter((request) => request.method === 'browsingContext.getTree')).toHaveLength(1);
  });

  it('does not try another candidate after uncertain session.new cancellation', async () => {
    server = new MockBiDiServer();
    const other = new MockBiDiServer();
    const urlA = await server.start();
    const urlB = await other.start();
    try {
      server.on('session.new', () => new Promise<Record<string, unknown>>(() => {}));
      manager = new SessionManager({
        config: loadConfig({ BIDI_SHUTDOWN_TIMEOUT: '25' }),
        serverVersion: '0.2.1',
        discover: async () => [
          { endpoint: urlA, source: 'env', browserFamily: 'firefox' },
          { endpoint: urlB, source: 'env', browserFamily: 'firefox' },
        ],
      });
      const controller = new AbortController();
      const connecting = manager.connect(controller.signal);
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (server?.requests.some((request) => request.method === 'session.new')) {
            clearInterval(timer);
            resolve();
          }
        }, 5);
      });
      controller.abort();
      await expect(connecting).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(other.requests.some((request) => request.method === 'session.new')).toBe(false);
    } finally {
      await other.stop();
    }
  });

  it('returns unknown when owned session.end fails during shutdown', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.end', () => {
      throw new Error('end failed');
    });
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '25' }),
      serverVersion: '0.2.1',
    });
    await manager.connect();
    const result = await manager.shutdown();
    expect(result.outcome).toBe('unknown');
  });

  it('aborts active connect during shutdown and rejects new transitions', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.new', () => new Promise<Record<string, unknown>>(() => {}));
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '25' }),
      serverVersion: '0.2.1',
    });
    const connecting = manager.connect();
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'session.new')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    const result = await manager.shutdown();

    expect(result.outcome).toBe('unknown');
    await expect(connecting).rejects.toBeDefined();
    await expect(manager.connect()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
  });

  it('allows a later connect after cancellation before session.new', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.status', () => new Promise<Record<string, unknown>>(() => {}));
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });
    const controller = new AbortController();
    const connecting = manager.connect(controller.signal);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'session.status')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'CANCELLED' });
    server.on('session.status', () => ({ ready: true, message: '' }));
    await expect(manager.connect()).resolves.toMatchObject({ connected: true });
  });

  it('does not mark uncertainty when session.new was not dispatched', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const controller = new AbortController();
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
      openSocket: async () => {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          const message = JSON.parse(String(data));
          if (message.method === 'session.status') {
            socket.once('message', () => controller.abort());
          }
          send(data);
        };
        return socket;
      },
    });

    await expect(manager.connect(controller.signal)).rejects.toMatchObject({
      code: 'CANCELLED',
      details: { outcome: 'not-dispatched', method: 'session.new' },
    });
    server.on('session.status', () => ({ ready: true, message: '' }));
    await expect(manager.connect()).resolves.toMatchObject({ connected: true });
  });

  it('allows reconnect after cancelled contexts.sync is confirmed ended', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('browsingContext.getTree', () => new Promise<Record<string, unknown>>(() => {}));
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });
    const controller = new AbortController();
    const connecting = manager.connect(controller.signal);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'browsingContext.getTree')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'CANCELLED' });
    server.on('browsingContext.getTree', () => ({ contexts: [] }));
    await expect(manager.connect()).resolves.toMatchObject({ connected: true });
  });

  it('aborts an active targeted connect with the linked shutdown signal', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.new', () => new Promise<Record<string, unknown>>(() => {}));
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '25' }),
      serverVersion: '0.2.1',
    });
    const connecting = manager.connectTo(url);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'session.new')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    const result = await manager.shutdown();
    expect(result.outcome).toBe('unknown');
    await expect(connecting).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('surfaces original CANCELLED with unknown outcome after dispatched session.end abort', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.end', () => new Promise<Record<string, unknown>>(() => {}));
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '25' }),
      serverVersion: '0.2.1',
    });
    await manager.connect();
    const controller = new AbortController();
    const disconnecting = manager.disconnect(controller.signal);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'session.end')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    await expect(disconnecting).rejects.toMatchObject({
      code: 'CANCELLED',
      details: { outcome: 'unknown', method: 'session.end' },
    });
  });

  it('returns unknown outcome at the hard deadline for an uncooperative discovery', async () => {
    let discoveryStartedResolve: (() => void) | undefined;
    const discoveryStarted = new Promise<void>((resolve) => {
      discoveryStartedResolve = resolve;
    });
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: 'ws://127.0.0.1:1/session', BIDI_SHUTDOWN_TIMEOUT: '25' }),
      serverVersion: '0.2.1',
      discover: () => {
        discoveryStartedResolve?.();
        return new Promise<never>(() => {});
      },
    });
    let settled = false;
    const connecting = manager.connect().finally(() => {
      settled = true;
    });
    await discoveryStarted;
    const started = Date.now();
    const result = await manager.shutdown();
    expect(result.outcome).toBe('unknown');
    expect(Date.now() - started).toBeLessThan(500);
    expect(settled).toBe(false);
    await expect(manager.connect()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    void connecting.catch(() => undefined);
  });

  it('aborts active tool work and rejects new requests after shutdown begins', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('script.evaluate', () => new Promise<Record<string, unknown>>(() => {}));
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '25' }),
      serverVersion: '0.2.1',
    });
    await manager.connect();
    const pending = manager.request('script.evaluate', { expression: '0' }, { mutation: false });
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'script.evaluate')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    const stopping = manager.shutdown();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(manager.request('session.status', {}, { mutation: false })).rejects.toMatchObject({
      code: 'CONNECTION_CLOSED',
    });
    await expect(stopping).resolves.toBeDefined();
  });

  it('reports active mutation shutdown as unknown and exits nonzero within the absolute deadline', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('input.performActions', () => new Promise<Record<string, unknown>>(() => {}));
    process.env.BIDI_SHUTDOWN_TIMEOUT = '100';
    let terminate: (() => void) | undefined;
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '100' }),
      serverVersion: '0.2.1',
      openSocket: async () => {
        const socket = new WebSocket(url);
        terminate = socket.terminate.bind(socket);
        socket.close = () => undefined;
        socket.terminate = () => undefined;
        return socket;
      },
    });
    await manager.connect();
    let exitCode: number | undefined;
    const exited = deferred<number>();
    await main([], {
      createServer: () => ({
        server: { connect: async () => undefined, close: async () => undefined },
        session: manager,
      }) as never,
      createTransport: () => ({ close: async () => undefined }) as never,
      exit: (code) => {
        exitCode = code;
        exited.resolve(code);
      },
    });
    const mutation = manager.request('input.performActions', {}, { mutation: true });
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (server?.requests.some((request) => request.method === 'input.performActions')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    const mutationOutcome = expect(mutation).rejects.toMatchObject({ details: { outcome: 'unknown' } });
    const started = Date.now();
    process.emit('SIGINT');
    const outcome = await manager.shutdown();
    const settledAt = Date.now();
    terminate?.();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(outcome.outcome).toBe('unknown');
    expect(settledAt - started).toBeLessThan(150);
    await mutationOutcome;
    expect(await exited.promise).toBe(1);
    expect(exitCode).toBe(1);
  });

  it('uses one absolute deadline instead of a second full close timeout', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.end', () => new Promise<Record<string, unknown>>(() => {}));
    let terminate: (() => void) | undefined;
    manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_SHUTDOWN_TIMEOUT: '100' }),
      serverVersion: '0.2.1',
      openSocket: async () => {
        const socket = new WebSocket(url);
        terminate = socket.terminate.bind(socket);
        socket.close = () => undefined;
        socket.terminate = () => undefined;
        return socket;
      },
    });
    await manager.connect();
    const started = Date.now();
    const result = await manager.shutdown();
    terminate?.();
    expect(result.outcome).toBe('unknown');
    expect(Date.now() - started).toBeLessThan(150);
  });

  it('terminates a real stdio child at the hard deadline with stdio held open', async () => {
    const child = spawn(process.execPath, [resolve('src/__tests__/fixtures/stdio-shutdown.mjs')], {
      env: { ...process.env, BIDI_SHUTDOWN_TIMEOUT: '50' },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    const ready = deferred<void>();
    child.stderr?.on('data', (chunk) => {
      if (String(chunk).includes('ready (stdio)')) ready.resolve();
    });
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try {
      await ready.promise;
      child.send('shutdown');
      const [code, signal] = await once(child, 'exit');
      expect(code).toBe(1);
      expect(signal).toBeNull();
    } finally {
      clearTimeout(killTimer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stdin?.destroy();
    }
  });

  it('bounds stdio shutdown and sets a nonzero outcome instead of exiting zero', async () => {
    process.env.BIDI_SHUTDOWN_TIMEOUT = '25';
    process.exitCode = 0;
    await main([], {
      createServer: () => ({
        server: { connect: async () => undefined, close: async () => undefined },
        session: { disconnect: () => new Promise<void>(() => {}) },
      }) as never,
      createTransport: () => ({ close: async () => undefined }) as never,
      exit: (code) => {
        process.exitCode = code;
      },
    });
    process.emit('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(process.exitCode).toBe(1);
  });
});
