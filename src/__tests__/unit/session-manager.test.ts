import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../config.js';
import { SessionManager, expandHomeTilde } from '../../session/session-manager.js';
import { recoveryRecordPath } from '../../session/recovery-store.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';
import { ActionableError } from '../../utils/errors.js';
import { contextTool } from '../../tools/context.js';
import type { DiscoveryCandidate, ServerContext } from '../../types.js';

describe('SessionManager', () => {
  let server: MockBiDiServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('connects once, reports status, and disconnects cleanly', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({ BIDI_WS_URL: url });
    const manager = new SessionManager({ config, serverVersion: '0.1.4' });

    const status = await manager.connect();
    expect(status.connected).toBe(true);
    expect(status.sessionId).toContain('mock-session-');

    const statusAgain = await manager.connect();
    expect(statusAgain.connected).toBe(true);

    await manager.disconnect();
    const disconnected = await manager.status();
    expect(disconnected).toEqual({ connected: false });
  });

  it('reports discovery candidates from BIDI_WS_URL', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({ BIDI_WS_URL: url });
    const manager = new SessionManager({ config, serverVersion: '0.1.4' });

    const profiles = await manager.profiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ endpoint: url, source: 'env' });
  });

  it('profiles report connectability verdicts and family-correct ids', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({ BIDI_WS_URL: url });
    const manager = new SessionManager({ config, serverVersion: '0.2.0' });

    const [candidate] = await manager.profiles();
    expect(candidate).toMatchObject({
      endpoint: url,
      source: 'env',
      reachable: true,
      connectable: true,
      browserFamily: 'firefox',
    });
    expect(candidate.id).toMatch(/^f-\d+$/);
    expect(candidate.port).toBe(Number(/:(\d{2,5})\//.exec(url)?.[1]));
    expect(candidate.reason).toBeUndefined();
  });

  it('preserves known source family on busy replies without inferring family for unknown sources', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const port = /:(\d{2,5})\//.exec(url)?.[1] as string;
    const knownManager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });
    server.on('session.status', () => ({ ready: false, message: 'occupied' }));
    const [known] = await knownManager.profiles();
    expect(known).toMatchObject({ browserFamily: 'firefox', connectable: false });
    expect(known.id).toBe(`f-${port}`);

    const unknownManager = new SessionManager({
      config: loadConfig({ BIDI_PORT: port }),
      serverVersion: '0.2.1',
    });
    const unknownBusy = (await unknownManager.profiles()).find((candidate) => candidate.port === Number(port));
    expect(unknownBusy).toMatchObject({ connectable: false });
    expect(unknownBusy?.browserFamily).toBeUndefined();
    expect(unknownBusy?.id).toBe(`x-${port}`);

    server.on('session.status', () => ({ ready: true, message: '' }));
    const unknownReady = (await unknownManager.profiles()).find((candidate) => candidate.port === Number(port));
    expect(unknownReady).toMatchObject({ connectable: true });
    expect(unknownReady?.browserFamily).toBeUndefined();
    expect(unknownReady?.id).toBe(`x-${port}`);
  });

  it('marks a dead endpoint not connectable, with the reason', async () => {
    const config = loadConfig({ BIDI_WS_URL: 'ws://127.0.0.1:1/session' });
    const manager = new SessionManager({ config, serverVersion: '0.2.0' });

    const [candidate] = await manager.profiles();
    expect(candidate).toMatchObject({
      reachable: false,
      connectable: false,
      // The env URL is a BiDi endpoint by construction, dead or not: the id
      // stays stable across listings.
      browserFamily: 'firefox',
    });
    expect(candidate.reason).toContain('no listener');
  });

  it('marks a port that answers with something else unidentified', async () => {
    const http = createServer((_request, response) => {
      response.writeHead(404, { 'content-type': 'text/html' });
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const port = (http.address() as AddressInfo).port;
    try {
      const config = loadConfig({ BIDI_PORT: String(port) });
      const manager = new SessionManager({ config, serverVersion: '0.2.0' });

      const stranger = (await manager.profiles()).find(
        (candidate) => candidate.port === port
      );
      expect(stranger).toBeDefined();
      expect(stranger).toMatchObject({ reachable: true, connectable: false });
      expect(stranger?.id).toMatch(/^x-/);
      expect(stranger?.reason).toContain('not with WebDriver BiDi');
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  }, 20000);

  it('profiles enrich candidates with id, reachability, and the live one', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({ BIDI_WS_URL: url });
    const manager = new SessionManager({ config, serverVersion: '0.1.6' });

    const before = await manager.profiles();
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ endpoint: url, reachable: true });
    expect(before[0].id).toMatch(/^f-\d+$/);
    expect(before[0].live).toBeUndefined();

    await manager.connect();
    const after = await manager.profiles();
    const live = after.find((candidate) => candidate.endpoint === url);
    expect(live).toMatchObject({
      live: true,
      reachable: true,
      connectable: false,
      reason: expect.stringMatching(/owned|reuse/i),
    });
  });

  it('connectTo targets by endpoint and by port, and rejects unknown ids', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({ BIDI_WS_URL: url });
    const manager = new SessionManager({ config, serverVersion: '0.1.6' });

    // By exact endpoint.
    const byEndpoint = await manager.connectTo(url);
    expect(byEndpoint.connected).toBe(true);

    // Already connected to that target: no reconnect or second session.new.
    const sessionCreates = server.requests.filter((request) => request.method === 'session.new').length;
    const again = await manager.connectTo(url);
    expect(again.connected).toBe(true);
    expect(server.requests.filter((request) => request.method === 'session.new')).toHaveLength(sessionCreates);

    // By port.
    const port = /:(\d{2,5})\//.exec(url)?.[1];
    expect(port).toBeDefined();
    const byPort = await manager.connectTo(port as string);
    expect(byPort.connected).toBe(true);

    // Unknown id → INVALID_ARGUMENT whose fix lists the real candidates.
    await expect(manager.connectTo('f-99999')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      fix: expect.stringContaining(url),
    });

    await manager.disconnect();
  });

  it('connectTo resolves a profile path target (cdp-parity path selector)', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const port = Number(/:(\d{2,5})\//.exec(url)?.[1]);
    const profileDir = mkdtempSync(join(tmpdir(), 'bidi-connect-path-'));
    writeFileSync(
      join(profileDir, 'WebDriverBiDiServer.json'),
      JSON.stringify({ ws_host: '127.0.0.1', ws_port: port })
    );
    try {
      const config = loadConfig({ BIDI_PROFILE_DIR: profileDir });
      const manager = new SessionManager({ config, serverVersion: '0.2.0' });

      const status = await manager.connectTo(profileDir);
      expect(status.connected).toBe(true);
      await manager.disconnect();
    } finally {
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it('expands the redacted home prefix in connect targets', () => {
    expect(expandHomeTilde('~')).toBe(homedir());
    expect(expandHomeTilde('~/foo/bar')).toBe(join(homedir(), 'foo/bar'));
    expect(expandHomeTilde('~\\foo')).toBe(join(homedir(), 'foo'));
    expect(expandHomeTilde('C:\\elsewhere')).toBe('C:\\elsewhere');
  });

  it('fails closed for Firefox-only mutations when family is missing or unknown', async () => {
    server = new MockBiDiServer();
    server.on('session.new', () => ({
      sessionId: 'unknown-session',
      capabilities: {
        acceptInsecureCerts: false,
        browserVersion: 'unknown',
        platformName: process.platform,
        setWindowRect: true,
        userAgent: 'unknown-bidi',
        proxy: {},
      },
    }));
    const url = await server.start();
    const port = /:(\d{2,5})\//.exec(url)?.[1] as string;
    const config = loadConfig({ BIDI_PORT: port });
    const manager = new SessionManager({ config, serverVersion: '0.2.1' });
    await manager.connectTo(url);
    const ctx: ServerContext = { version: '0.2.1', config, startedAt: Date.now(), session: manager };

    await expect(contextTool.handler({ action: 'new' }, ctx)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
    await expect(contextTool.handler({
      action: 'remove', userContext: 'aaaaaaaa-1111-4222-8333-444444444444', confirm: true,
    }, ctx)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(server.requests.some((request) =>
      request.method === 'browser.createUserContext' || request.method === 'browser.removeUserContext'
    )).toBe(false);
    await manager.disconnect();
  });

  it('returns SESSION_BUSY without attempting automatic recovery', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.new', () => {
      throw new Error('Maximum number of active sessions');
    });

    const config = loadConfig({
      BIDI_WS_URL: url,
      BIDI_TEMP_DIR: '.temp/test-conflict',
    });
    const manager = new SessionManager({ config, serverVersion: '0.1.7' });

    await expect(manager.connect()).rejects.toMatchObject({
      code: 'SESSION_BUSY',
    });
    expect(server.requests.some((r) => r.method === 'session.end')).toBe(false);
  });

  it('awaits an in-flight connect before tearing down', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({ BIDI_WS_URL: url });
    const manager = new SessionManager({ config, serverVersion: '0.1.4' });

    const connecting = manager.connect();
    await manager.disconnect();

    await expect(connecting).resolves.toMatchObject({ connected: true });
    expect(await manager.status()).toEqual({ connected: false });
    expect(server.requests.some((r) => r.method === 'session.end')).toBe(true);
  });

  it('persists native session.new before subscriptions and match-deletes on clean disconnect', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const temp = mkdtempSync(join(tmpdir(), 'bidi-persist-early-'));
    const record = recoveryRecordPath(temp, url, 'mock-session-1');
    let existedAtSubscribe = false;
    server.on('session.subscribe', () => {
      existedAtSubscribe = existsSync(record);
      return { type: 'success', result: {} };
    });
    const manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_TEMP_DIR: temp }),
      serverVersion: '0.2.1',
    });
    try {
      await manager.connect();
      expect(existedAtSubscribe).toBe(true);
      expect(existsSync(record)).toBe(true);
      await manager.disconnect();
      expect(existsSync(record)).toBe(false);
    } finally {
      await manager.disconnect();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('deletes the exact record when failed initialization is followed by acknowledged end', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const temp = mkdtempSync(join(tmpdir(), 'bidi-init-end-'));
    const record = recoveryRecordPath(temp, url, 'mock-session-1');
    server.on('session.subscribe', () => {
      throw new Error('subscription failed');
    });
    const manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_TEMP_DIR: temp }),
      serverVersion: '0.2.1',
    });
    try {
      await expect(manager.connect()).rejects.toBeDefined();
      expect(server.requests.some((request) => request.method === 'session.end')).toBe(true);
      expect(existsSync(record)).toBe(false);
    } finally {
      await manager.disconnect();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('preserves the exact record with unknown outcome when initialization and end both fail', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const temp = mkdtempSync(join(tmpdir(), 'bidi-init-fail-end-'));
    const record = recoveryRecordPath(temp, url, 'mock-session-1');
    server.on('session.subscribe', () => {
      throw new Error('subscription failed');
    });
    server.on('session.end', () => {
      throw new Error('end failed');
    });
    const manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_TEMP_DIR: temp }),
      serverVersion: '0.2.1',
    });
    try {
      await expect(manager.connect()).rejects.toMatchObject({
        details: { outcome: 'unknown' },
      });
      expect(existsSync(record)).toBe(true);
    } finally {
      await manager.disconnect().catch(() => undefined);
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('does not adopt when recovery persistence fails and reports uncertainty if end also fails', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const temp = mkdtempSync(join(tmpdir(), 'bidi-persist-fail-'));
    const notDirectory = join(temp, 'not-a-directory');
    writeFileSync(notDirectory, 'x');
    server.on('session.end', () => {
      throw new Error('end failed');
    });
    const manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_TEMP_DIR: notDirectory }),
      serverVersion: '0.2.1',
    });
    try {
      await expect(manager.connect()).rejects.toMatchObject({
        details: { outcome: 'unknown', recoveryRecordPersisted: false },
      });
      expect((await manager.status()).connected).toBe(false);
      expect(server.requests.some((request) => request.method === 'session.end')).toBe(true);
    } finally {
      await manager.disconnect().catch(() => undefined);
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('reports honest state and does not automatically recover after the socket drops', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const config = loadConfig({
      BIDI_WS_URL: url,
      BIDI_TEMP_DIR: '.temp/test-drop',
    });
    const manager = new SessionManager({ config, serverVersion: '0.1.8' });

    await manager.connect();
    expect((await manager.status()).connected).toBe(true);
    expect(manager.runtime).toBeDefined();

    // The browser (or network) drops the socket without a close frame.
    server.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // State is honest immediately; the mock's session slot is still held.
    expect(await manager.status()).toEqual({ connected: false });
    expect(manager.runtime).toBeUndefined();

    await expect(manager.connect()).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(server.requests.some((r) => r.method === 'session.end')).toBe(false);
  });

  it('preserves a live peer and its record when another manager fails and disconnects', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const temp = mkdtempSync(join(tmpdir(), 'bidi-live-peer-'));
    const config = loadConfig({ BIDI_WS_URL: url, BIDI_TEMP_DIR: temp });
    const owner = new SessionManager({ config, serverVersion: '0.2.1' });
    const peer = new SessionManager({ config, serverVersion: '0.2.1' });
    try {
      const owned = await owner.connect();
      const record = recoveryRecordPath(temp, url, owned.sessionId as string);
      expect(existsSync(record)).toBe(true);

      await expect(peer.connect()).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      await peer.disconnect();

      expect(existsSync(record)).toBe(true);
      expect(server.requests.some((r) => r.method === 'session.end')).toBe(false);
      await expect(owner.request('session.status')).resolves.toMatchObject({ ready: false });
      expect((await owner.status()).connected).toBe(true);
    } finally {
      await owner.disconnect();
      await peer.disconnect();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('preserves the first busy error through later candidate failures', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const temp = mkdtempSync(join(tmpdir(), 'bidi-busy-candidates-'));
    const owner = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url, BIDI_TEMP_DIR: temp }),
      serverVersion: '0.2.1',
      discover: async () => [{ endpoint: url, source: 'env', browserFamily: 'firefox' }],
    });
    const candidates: DiscoveryCandidate[] = [
      { endpoint: url, source: 'profile-file', browserFamily: 'firefox' },
      {
        endpoint: 'ws://127.0.0.1:1/session',
        source: 'profile-file',
        browserFamily: 'firefox',
      },
    ];
    const manager = new SessionManager({
      config: loadConfig({ BIDI_TEMP_DIR: temp }),
      serverVersion: '0.2.1',
      discover: async () => candidates,
    });
    try {
      await owner.connect();
      await expect(manager.connect()).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      expect(server.requests.some((request) => request.method === 'session.end')).toBe(false);
    } finally {
      await owner.disconnect();
      await manager.disconnect();
      rmSync(temp, { recursive: true, force: true });
    }
  }, 60_000);

  it('serializes targeted connect followed by disconnect', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });

    const pending = manager.connectTo(url);
    await manager.disconnect();

    await expect(pending).resolves.toMatchObject({ connected: true });
    expect(await manager.status()).toEqual({ connected: false });
    expect(server.requests.some((r) => r.method === 'session.end')).toBe(true);
    await manager.disconnect();
  });

  it('queues a later connect behind an intervening disconnect', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    const manager = new SessionManager({
      config: loadConfig({ BIDI_WS_URL: url }),
      serverVersion: '0.2.1',
    });

    const first = manager.connect();
    const disconnecting = manager.disconnect();
    const last = manager.connect();
    await Promise.all([first, disconnecting, last]);

    expect((await manager.status()).connected).toBe(true);
    expect(server.requests.filter((r) => r.method === 'session.new')).toHaveLength(2);
    expect(server.requests.filter((r) => r.method === 'session.end')).toHaveLength(1);
    await manager.disconnect();
  });

  it('fails with DISCOVERY_FAILED when no endpoint is reachable', async () => {
    server = new MockBiDiServer();
    const config = loadConfig({ BIDI_WS_URL: 'ws://127.0.0.1:1/session' });
    const manager = new SessionManager({ config, serverVersion: '0.1.4' });

    await expect(manager.connect()).rejects.toBeInstanceOf(ActionableError);
  });
});
