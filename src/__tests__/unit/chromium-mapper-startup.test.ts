import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import {
  MapperSocket,
  openChromiumMapperSocket,
  startMapperSession,
} from '../../connection/chromium-mapper.js';
import type { BiDiSocket, MapperModules } from '../../connection/chromium-mapper.js';

function cdpSocket(): BiDiSocket & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    readyState: 1,
    CLOSED: 3,
    send: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
  }) as unknown as BiDiSocket & EventEmitter;
}

interface FakeMapper {
  connection: { createBrowserSession: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  server: { close: ReturnType<typeof vi.fn> };
  modules: MapperModules;
}

function makeModules(options: {
  browserSession?: () => Promise<unknown>;
  start?: () => Promise<{ close: () => void }>;
} = {}): FakeMapper {
  const connection = {
    createBrowserSession: vi.fn(options.browserSession ?? (() => Promise.resolve({}))),
    close: vi.fn(),
  };
  const server = { close: vi.fn() };
  const modules = {
    MapperCdpConnection: class {
      constructor() {
        return connection;
      }
    },
    BidiServer: {
      createAndStart: vi.fn(options.start ?? (() => Promise.resolve(server))),
    },
  } as unknown as MapperModules;
  return { connection, server, modules };
}

describe('Chromium mapper startup abandonment', () => {
  it('times out createBrowserSession and terminates CDP', async () => {
    const { modules, connection } = makeModules({
      browserSession: () => new Promise<never>(() => {}),
    });
    const socket = cdpSocket();
    await expect(
      startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('cleans up when createAndStart rejects', async () => {
    const { modules, connection } = makeModules({
      start: () => Promise.reject(new Error('start failed')),
    });
    const socket = cdpSocket();
    await expect(
      startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 50 })
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('times out createAndStart and cleans resources', async () => {
    const { modules, connection } = makeModules({
      start: () => new Promise<never>(() => {}),
    });
    const socket = cdpSocket();
    await expect(
      startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('does not start mapper after a late browser-session fulfillment', async () => {
    let fulfill: (() => void) | undefined;
    const { modules, connection } = makeModules({
      browserSession: () => new Promise<unknown>((resolve) => {
        fulfill = () => resolve({});
      }),
    });
    const socket = cdpSocket();
    const pending = startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 20 });
    await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    fulfill?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(modules.BidiServer.createAndStart).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalled();
  });

  it('closes a late mapper server without adopting it', async () => {
    let fulfill: (() => void) | undefined;
    const { modules, server } = makeModules({
      start: () => new Promise<{ close: () => void }>((resolve) => {
        fulfill = () => resolve(server);
      }),
    });
    const socket = cdpSocket();
    const pending = startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 20 });
    await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    fulfill?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.close).toHaveBeenCalled();
    expect(socket.listenerCount('open')).toBe(0);
  });

  it('rejects and cleans on CDP loss during initialization', async () => {
    const { modules, connection } = makeModules({
      browserSession: () => new Promise<never>(() => {}),
    });
    const socket = cdpSocket();
    const pending = startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 100 });
    socket.emit('close');
    await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('isolates cleanup failures and preserves the startup error', async () => {
    const { modules, connection, server } = makeModules({
      start: () => Promise.reject(new Error('startup failed')),
    });
    connection.close.mockImplementation(() => {
      throw new Error('connection close failed');
    });
    server.close.mockImplementation(() => {
      throw new Error('server close failed');
    });
    const socket = cdpSocket();
    (socket.terminate as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('terminate failed');
    });
    await expect(
      startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 50 })
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('returns a MapperSocket on delayed success and closes it idempotently', async () => {
    const { modules } = makeModules({
      browserSession: () => new Promise<unknown>((resolve) => setTimeout(() => resolve({}), 5)),
    });
    const socket = cdpSocket();
    const mapped = await startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 50 });
    expect(mapped).toBeInstanceOf(MapperSocket);
    mapped.close();
    mapped.close();
  });

  it('rejects a pre-aborted call before loading modules or opening CDP', async () => {
    const controller = new AbortController();
    controller.abort();
    const factory = vi.fn();
    await expect(
      openChromiumMapperSocket({
        cdpUrl: 'ws://test',
        timeoutMs: 20,
        signal: controller.signal,
        webSocketFactory: factory,
      })
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(factory).not.toHaveBeenCalled();
  });

  it('aborts during dynamic module loading without opening CDP', async () => {
    const { modules } = makeModules();
    const controller = new AbortController();
    const loader = vi.fn(() => new Promise<MapperModules>(() => {}));
    const factory = vi.fn();
    const pending = openChromiumMapperSocket({
      cdpUrl: 'ws://test',
      timeoutMs: 100,
      signal: controller.signal,
      mapperModuleLoader: loader,
      webSocketFactory: factory,
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(loader).toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(modules.BidiServer.createAndStart).not.toHaveBeenCalled();
  });

  it('aborts immediately after CDP open and cleans startup resources', async () => {
    const { modules, connection } = makeModules({
      browserSession: () => new Promise<never>(() => {}),
    });
    const socket = cdpSocket();
    const controller = new AbortController();
    const pending = openChromiumMapperSocket({
      cdpUrl: 'ws://test',
      timeoutMs: 100,
      signal: controller.signal,
      mapperModuleLoader: async () => modules,
      webSocketFactory: () => {
        setTimeout(() => socket.emit('open'), 0);
        setTimeout(() => controller.abort(), 5);
        return socket as unknown as WebSocket;
      },
    });

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('rejects and cleans on CDP loss during createAndStart', async () => {
    const { modules, connection } = makeModules({
      start: () => new Promise<never>(() => {}),
    });
    const socket = cdpSocket();
    const pending = startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 100 });
    await vi.waitFor(() => expect(modules.BidiServer.createAndStart).toHaveBeenCalled());
    socket.emit('error', new Error('CDP dropped'));
    await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(connection.close).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('terminates CDP even when listener cleanup throws', async () => {
    const { modules } = makeModules({
      start: () => Promise.reject(new Error('startup failed')),
    });
    const socket = cdpSocket();
    socket.removeAllListeners = vi.fn(() => {
      throw new Error('listener cleanup failed');
    }) as never;
    await expect(
      startMapperSession(modules, socket, { cdpUrl: 'ws://test', timeoutMs: 50 })
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('settles close-without-error before open and terminates the socket', async () => {
    const socket = cdpSocket();
    await expect(
      openChromiumMapperSocket({
        cdpUrl: 'ws://test',
        timeoutMs: 100,
        webSocketFactory: () => {
          setTimeout(() => socket.emit('close'), 5);
          return socket as unknown as WebSocket;
        },
      })
    ).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('terminates the CDP socket on pre-open error', async () => {
    const socket = cdpSocket();
    await expect(
      openChromiumMapperSocket({
        cdpUrl: 'ws://test',
        timeoutMs: 20,
        webSocketFactory: () => {
          setTimeout(() => socket.emit('error', new Error('refused')), 0);
          return socket as unknown as WebSocket;
        },
      })
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(socket.terminate).toHaveBeenCalled();
  });
});
