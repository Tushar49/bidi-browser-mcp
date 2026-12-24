import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BiDiClient,
  translateBiDiError,
} from '../../connection/bidi-client.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';
import type { BiDiSocket } from '../../connection/chromium-mapper.js';

describe('BiDiClient malformed-frame handling', () => {
  let server: MockBiDiServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('rejects cleanly when an error frame lacks its error payload', async () => {
    server = new MockBiDiServer();
    const url = await server.start();

    // Gate the success response so the pending request is still open when the
    // malformed frame arrives.
    let release: (() => void) | undefined;
    server.on('session.status', () => {
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => resolve({ ready: true, message: '' });
      });
    });

    const client = new BiDiClient({ url, timeoutMs: 5_000 });
    await client.connect();
    const mock = server;
    try {
      const pending = client.request('session.status', {});

      // Only inject once the mock has actually seen the command.
      await vi.waitFor(() => {
        expect(mock?.requests.length ?? 0).toBeGreaterThanOrEqual(1);
      });

      // Regression: {"type":"error","id":1} with no error object must not
      // throw a TypeError inside the message listener.
      server.sendRawFrame(JSON.stringify({ type: 'error', id: 1 }));

      await expect(pending).rejects.toMatchObject({
        code: 'SESSION_FAILED',
      });
    } finally {
      release?.();
      await client.close();
    }
  });

  it('maps a real error payload to the documented code', async () => {
    server = new MockBiDiServer();
    const url = await server.start();

    let release: (() => void) | undefined;
    server.on('session.status', () => {
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => resolve({ ready: true, message: '' });
      });
    });

    const client = new BiDiClient({ url, timeoutMs: 5_000 });
    await client.connect();
    const mock = server;
    try {
      const pending = client.request('session.status', {});
      await vi.waitFor(() => {
        expect(mock?.requests.length ?? 0).toBeGreaterThanOrEqual(1);
      });

      server.sendRawFrame(
        JSON.stringify({
          type: 'error',
          id: 1,
          // Exact frame shape observed from real Zen (Firefox 158).
          error: 'session not created',
          message: 'Maximum number of active sessions',
        })
      );

      await expect(pending).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    } finally {
      release?.();
      await client.close();
    }
  });
});

describe('translateBiDiError (plan decisions §1)', () => {
  it('maps only the unambiguous flat codes', () => {
    expect(translateBiDiError('no such frame', undefined)).toBe('FRAME_NOT_FOUND');
    // Firefox reports an unknown browsing context as `no such frame`; the
    // method decides the taxonomy (decisions §1, verified live).
    expect(translateBiDiError('no such frame', undefined, 'browsingContext.close')).toBe(
      'CONTEXT_NOT_FOUND'
    );
    expect(translateBiDiError('no such frame', undefined, 'script.callFunction')).toBe(
      'FRAME_NOT_FOUND'
    );
    expect(translateBiDiError('no such element', undefined)).toBe('STALE_UID');
    expect(translateBiDiError('no such node', undefined)).toBe('STALE_UID');
    expect(translateBiDiError('detached shadow root', undefined)).toBe('STALE_UID');
    expect(translateBiDiError('unknown command', undefined)).toBe('UNSUPPORTED');
    expect(translateBiDiError('unsupported operation', undefined)).toBe('UNSUPPORTED');
    expect(translateBiDiError('no such request', undefined)).toBe('NETWORK_ERROR');
    expect(translateBiDiError('move target out of bounds', undefined)).toBe('NOT_INTERACTABLE');
    expect(translateBiDiError('element not interactable', undefined)).toBe('NOT_INTERACTABLE');
    expect(translateBiDiError('invalid argument', undefined)).toBe('INVALID_ARGUMENT');
    expect(translateBiDiError('invalid selector', undefined)).toBe('INVALID_ARGUMENT');
  });

  it('keeps unknown errors session-level and busy detection prose-aware', () => {
    expect(translateBiDiError('unknown error', undefined)).toBe('SESSION_FAILED');
    expect(translateBiDiError(undefined, 'no such frame happened')).toBe(
      'SESSION_FAILED'
    );
    expect(translateBiDiError('session not created', undefined)).toBe('SESSION_BUSY');
    expect(translateBiDiError(undefined, 'Maximum number of active sessions')).toBe(
      'SESSION_BUSY'
    );
  });
});

describe('BiDiClient failure details (plan decisions §1)', () => {
  let server: MockBiDiServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('stamps details.method and biDiCode on mapped error frames', async () => {
    server = new MockBiDiServer();
    const url = await server.start();

    let release: (() => void) | undefined;
    server.on('script.callFunction', () => {
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => resolve({});
      });
    });

    const client = new BiDiClient({ url, timeoutMs: 5_000 });
    await client.connect();
    const mock = server;
    try {
      const pending = client.request('script.callFunction', {});
      await vi.waitFor(() => {
        expect(mock?.requests.length ?? 0).toBeGreaterThanOrEqual(1);
      });

      server.sendRawFrame(
        JSON.stringify({ type: 'error', id: 1, error: 'no such frame', message: 'No such frame' })
      );

      await expect(pending).rejects.toMatchObject({
        // Not a browsingContext.* method, so the frame code stays.
        code: 'FRAME_NOT_FOUND',
        details: {
          method: 'script.callFunction',
          biDiCode: 'no such frame',
        },
      });
    } finally {
      release?.();
      await client.close();
    }
  });

  it('maps no such frame from browsingContext methods to CONTEXT_NOT_FOUND', async () => {
    server = new MockBiDiServer();
    const url = await server.start();

    let release: (() => void) | undefined;
    server.on('browsingContext.getTree', () => {
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => resolve({ contexts: [] });
      });
    });

    const client = new BiDiClient({ url, timeoutMs: 5_000 });
    await client.connect();
    const mock = server;
    try {
      const pending = client.request('browsingContext.getTree', {});
      await vi.waitFor(() => {
        expect(mock?.requests.length ?? 0).toBeGreaterThanOrEqual(1);
      });

      server.sendRawFrame(
        JSON.stringify({ type: 'error', id: 1, error: 'no such frame', message: 'Browsing Context with id deadbeef not found' })
      );

      await expect(pending).rejects.toMatchObject({
        code: 'CONTEXT_NOT_FOUND',
        details: {
          method: 'browsingContext.getTree',
          biDiCode: 'no such frame',
        },
      });
    } finally {
      release?.();
      await client.close();
    }
  });

  it('stamps details.method on timeouts', async () => {
    server = new MockBiDiServer();
    const url = await server.start();

    let release: (() => void) | undefined;
    server.on('session.status', () => {
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => resolve({ ready: true, message: '' });
      });
    });

    const client = new BiDiClient({ url, timeoutMs: 40 });
    await client.connect();
    try {
      await expect(client.request('session.status', {})).rejects.toMatchObject({
        code: 'TIMEOUT',
        details: { method: 'session.status' },
      });
    } finally {
      release?.();
      await client.close();
    }
  });

  it('stamps details.method when the socket closes under pending requests', async () => {
    server = new MockBiDiServer();
    const url = await server.start();

    let release: (() => void) | undefined;
    server.on('session.status', () => {
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => resolve({ ready: true, message: '' });
      });
    });

    const client = new BiDiClient({ url, timeoutMs: 5_000 });
    await client.connect();
    try {
      const pending = client.request('session.status', {});
      // Attach the expectation before closing: #failPending rejects while
      // close() is still awaiting the socket event, and an unobserved
      // rejection would surface as an unhandled error.
      const assertion = expect(pending).rejects.toMatchObject({
        code: 'CONNECTION_CLOSED',
        details: { method: 'session.status' },
      });
      await client.close();
      await assertion;
    } finally {
      release?.();
      await client.close();
    }
  });
});

describe('BiDiClient cancellation and bounded close', () => {
  let server: MockBiDiServer | undefined;
  let client: BiDiClient | undefined;

  afterEach(async () => {
    await client?.close();
    await server?.stop();
    client = undefined;
    server = undefined;
  });

  function facade(send: (data: string) => void = () => undefined): BiDiSocket & EventEmitter {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      readyState: 1,
      CLOSED: 3,
      send,
      close: () => undefined,
      terminate: () => undefined,
    }) as unknown as BiDiSocket & EventEmitter;
  }

  it('rejects pre-dispatch cancellation without sending or unknown mutation outcome', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    client = new BiDiClient({ url, timeoutMs: 100 });
    await client.connect();
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.request('input.performActions', {}, { signal: controller.signal, mutation: true })
    ).rejects.toMatchObject({
      code: 'CANCELLED',
      details: { outcome: 'not-dispatched', method: 'input.performActions' },
    });
    expect(server.requests.some((request) => request.method === 'input.performActions')).toBe(false);
  });

  it('rejects a dispatched mutation with unknown outcome and closes after abort', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('input.performActions', () => new Promise<Record<string, unknown>>(() => {}));
    client = new BiDiClient({ url, timeoutMs: 1_000 });
    await client.connect();
    const controller = new AbortController();
    const pending = client.request('input.performActions', {}, {
      signal: controller.signal,
      mutation: true,
    });
    await vi.waitFor(() => {
      expect(server?.requests.some((request) => request.method === 'input.performActions')).toBe(true);
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: 'CANCELLED',
      details: { outcome: 'unknown', method: 'input.performActions' },
    });
    expect(client.state).toBe('disconnected');
  });

  it('reports unknown mutation outcome on timeout and closes the transport', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('input.performActions', () => new Promise<Record<string, unknown>>(() => {}));
    client = new BiDiClient({ url, timeoutMs: 25 });
    await client.connect();

    await expect(
      client.request('input.performActions', {}, { mutation: true })
    ).rejects.toMatchObject({
      code: 'TIMEOUT',
      details: { outcome: 'unknown', method: 'input.performActions' },
    });
    expect(client.state).toBe('disconnected');
  });

  it('keeps a read-only request connected after cancellation without a mutation outcome', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.status', () => new Promise<Record<string, unknown>>(() => {}));
    client = new BiDiClient({ url, timeoutMs: 1_000 });
    await client.connect();
    const controller = new AbortController();
    const pending = client.request('session.status', {}, {
      signal: controller.signal,
      mutation: false,
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: 'CANCELLED',
      details: { method: 'session.status' },
    });
    expect(client.state).toBe('connected');
  });

  it('cleans pending state and reports unknown outcome on synchronous send failure', async () => {
    const socket = facade(() => {
      throw new Error('send failed');
    });
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 100,
      openSocket: async () => {
        setTimeout(() => socket.emit('open'), 0);
        return socket;
      },
    });
    await client.connect();

    await expect(
      client.request('input.performActions', {}, { mutation: true })
    ).rejects.toMatchObject({ details: { outcome: 'unknown' } });
    expect(client.state).toBe('disconnected');
  });

  it('closes the transport on a read-only synchronous send failure without unknown outcome', async () => {
    const socket = facade(() => {
      throw new Error('read-only send failed');
    });
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 100,
      openSocket: async () => {
        setTimeout(() => socket.emit('open'), 0);
        return socket;
      },
    });
    await client.connect();

    await expect(
      client.request('session.status', {}, { mutation: false })
    ).rejects.toMatchObject({
      code: 'CONNECTION_FAILED',
      details: { method: 'session.status' },
    });
    expect(client.state).toBe('disconnected');
  });

  it('terminates a socket that never emits close within the close deadline', async () => {
    const socket = facade();
    const terminate = vi.fn();
    Object.assign(socket, { terminate });
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 100,
      openSocket: async () => {
        setTimeout(() => socket.emit('open'), 0);
        return socket;
      },
    });
    await client.connect();

    const started = Date.now();
    await client.close({ timeoutMs: 25 });
    expect(Date.now() - started).toBeLessThan(200);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('rejects close-before-open promptly without waiting for the full timeout', async () => {
    const socket = facade();
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 5_000,
      openSocket: async () => {
        setTimeout(() => socket.emit('close'), 5);
        return socket;
      },
    });

    await expect(client.connect()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(client.state).toBe('disconnected');
  });

  it('ignores a late opener rejection and stale messages after a replacement connects', async () => {
    let rejectA: ((error: Error) => void) | undefined;
    const socketA = facade();
    const socketB = facade();
    let attempt = 0;
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 50,
      openSocket: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<BiDiSocket>((_resolve, reject) => {
            rejectA = reject;
          });
        }
        setTimeout(() => socketB.emit('open'), 0);
        return Promise.resolve(socketB);
      },
    });
    const first = client.connect();
    await expect(first).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    await client.connect();

    let events = 0;
    client.onEvent(() => { events += 1; });
    const pending = client.request('session.status', {}, { mutation: false });
    let settled = false;
    void pending.finally(() => { settled = true; });
    rejectA?.(new Error('late A rejection'));
    socketA.emit('message', JSON.stringify({ type: 'success', id: 999, result: { ready: true } }));
    socketA.emit('message', JSON.stringify({ type: 'event', method: 'log.entryAdded', params: { text: 'stale' } }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    expect(events).toBe(0);
    expect(client.state).toBe('connected');
    socketB.emit('message', JSON.stringify({ type: 'success', id: 1, result: { ready: true } }));
    await expect(pending).resolves.toMatchObject({ ready: true });
  });

  it('rejects an in-flight connect when close is called before open', async () => {
    const socket = facade();
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 5_000,
      openSocket: async () => socket,
    });
    const connecting = client.connect();
    await client.close();
    await expect(connecting).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
  });

  it('does not open a socket when connect is pre-aborted', async () => {
    const openSocket = vi.fn();
    const controller = new AbortController();
    controller.abort();
    client = new BiDiClient({
      url: 'ws://127.0.0.1:1/session',
      timeoutMs: 100,
      openSocket,
    });

    await expect(client.connect(controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(openSocket).not.toHaveBeenCalled();
  });
});
