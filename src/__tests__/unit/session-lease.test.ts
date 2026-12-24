import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../config.js';
import { SessionManager } from '../../session/session-manager.js';
import { ToolRegistry } from '../../tools/registry.js';
import { defineTool } from '../../tools/base-tool.js';
import { interactTool } from '../../tools/interact.js';
import { ok } from '../../utils/result.js';
import type { Config, ElementInfo, PageSnapshot, ServerContext } from '../../types.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';

function portOf(url: string): number {
  return Number(/:(\d{2,5})\//.exec(url)?.[1]);
}

function discoveryConfig(rootA: string, rootB: string, temp: string): Config {
  return loadConfig({
    BIDI_DISCOVERY_ROOTS: `${rootA};${rootB}`,
    BIDI_TEMP_DIR: join(temp, 'recovery'),
  });
}

function writeDiscovery(root: string, url: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'WebDriverBiDiServer.json'),
    JSON.stringify({ ws_host: '127.0.0.1', ws_port: portOf(url) })
  );
}

const ELEMENT: ElementInfo = {
  uid: 'e1',
  role: 'button',
  name: 'Run',
  tag: 'button',
  bounds: [0, 0, 10, 10],
  selector: '#run',
};

const SNAPSHOT: PageSnapshot = {
  context: 'mock-context',
  url: 'https://example.test',
  title: 'Example',
  text: '',
  elements: [ELEMENT],
  builtAt: 1,
};

function verificationResponse(): Record<string, unknown> {
  const number = (value: number) => ({ type: 'number', value });
  return {
    type: 'success',
    result: {
      type: 'object',
      value: [
        ['found', { type: 'boolean', value: true }],
        ['tag', { type: 'string', value: 'button' }],
        ['rect', { type: 'array', value: [0, 0, 10, 10].map(number) }],
        ['matches', number(1)],
        ['reason', { type: 'null' }],
      ],
    },
  };
}

function expectStaleSync(operation: () => unknown): void {
  let thrown: unknown;
  try {
    operation();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ code: 'STALE_SESSION' });
}

describe('SessionLease and transition fencing', () => {
  let servers: MockBiDiServer[] = [];
  let manager: SessionManager | undefined;
  let temp: string | undefined;

  afterEach(async () => {
    await manager?.disconnect().catch(() => undefined);
    await Promise.all(servers.map((server) => server.stop()));
    servers = [];
    manager = undefined;
    if (temp !== undefined) rmSync(temp, { recursive: true, force: true });
    temp = undefined;
  });

  async function setupTwo() {
    servers = [new MockBiDiServer(), new MockBiDiServer()];
    const [urlA, urlB] = await Promise.all(servers.map((server) => server.start()));
    temp = mkdtempSync(join(tmpdir(), 'bidi-lease-'));
    const rootA = join(temp, 'profile-a');
    const rootB = join(temp, 'profile-b');
    writeDiscovery(rootA, urlA);
    writeDiscovery(rootB, urlB);
    const config = discoveryConfig(rootA, rootB, temp);
    manager = new SessionManager({ config, serverVersion: '0.2.1' });
    return { urlA, urlB, config };
  }

  it('forwards mutation:false through manager and retained-lease verification', async () => {
    const { urlA } = await setupTwo();
    const session = manager!;
    servers[0].on('script.callFunction', verificationResponse);
    await session.connectTo(urlA);
    const original = session.request.bind(session);
    let managerMutation: boolean | undefined;
    session.request = async (method, params, options) => {
      if (method === 'script.callFunction') managerMutation = options?.mutation;
      return original(method, params, options);
    };
    await session.verifyElement(SNAPSHOT, 'e1');
    expect(managerMutation).toBe(false);

    const lease = session.captureLease();
    const originalLeaseRequest = lease.request.bind(lease);
    let leaseMutation: boolean | undefined;
    lease.request = async (method, params, options) => {
      if (method === 'script.callFunction') leaseMutation = options?.mutation;
      return originalLeaseRequest(method, params, options);
    };
    await lease.verifyElementPlan(ELEMENT, 'mock-context', 'e1');
    expect(leaseMutation).toBe(false);
  });

  it('preserves the original dispatch outcome when fenced cache cleanup becomes stale', async () => {
    const { urlA, config } = await setupTwo();
    const session = manager!;
    servers[0].on('script.callFunction', verificationResponse);
    servers[0].on('input.performActions', () => new Promise<Record<string, unknown>>(() => {}));
    await session.connectTo(urlA);
    session.runtime?.snapshots.set(SNAPSHOT);
    const registry = new ToolRegistry();
    registry.register(interactTool);
    const ctx: ServerContext = { version: '0.2.1', config, startedAt: Date.now(), session };
    const controller = new AbortController();
    const pending = registry.dispatch('interact', {
      action: 'type', uid: 'e1', value: 'x',
    }, ctx, controller.signal);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (servers[0].requests.some((request) => request.method === 'input.performActions')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    controller.abort();

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'CANCELLED',
        details: { outcome: 'unknown', method: 'input.performActions' },
      },
    });
  });

  it('prevents a blocked old tool operation from reaching the replacement session', async () => {
    const { urlA, urlB, config } = await setupTwo();
    const session = manager!;
    await session.connectTo(urlA);
    const [serverA, serverB] = servers;

    let enteredResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseResolve: (() => void) | undefined;
    const release = new Promise<void>((resolve) => { releaseResolve = resolve; });
    const registry = new ToolRegistry();
    registry.register(defineTool({
      name: 'blocked-operation',
      title: 'Blocked operation',
      description: 'Test fixture',
      toolset: 'core',
      actions: ['run'],
      inputSchema: { type: 'object' },
      handler: async (_args, ctx) => {
        const leased = ctx.session!;
        await leased.request('session.status', {});
        enteredResolve?.();
        await release;
        await leased.request('input.performActions', { context: 'mock-context', actions: [] });
        return ok('run');
      },
    }));
    const ctx: ServerContext = {
      version: '0.2.1',
      config,
      startedAt: Date.now(),
      session,
    };

    const pending = registry.dispatch('blocked-operation', { action: 'run' }, ctx);
    await entered;
    await session.disconnect();
    await session.connectTo(urlB);
    releaseResolve?.();
    const result = await pending;

    expect(result).toMatchObject({ ok: false, error: { code: 'STALE_SESSION' } });
    expect(serverA.requests.some((request) => request.method === 'session.status')).toBe(true);
    expect(serverB.requests.some((request) => request.method === 'input.performActions')).toBe(false);
  });

  it('fences every retained runtime and element operation after a session switch', async () => {
    const { urlA, urlB } = await setupTwo();
    const session = manager!;
    await session.connectTo(urlA);
    const lease = session.captureLease();
    const runtime = lease.runtime;
    expect(runtime).toBeDefined();

    await session.disconnect();
    await session.connectTo(urlB);
    const [serverA, serverB] = servers;

    await expect(lease.request('session.status')).rejects.toMatchObject({ code: 'STALE_SESSION' });
    await expect(runtime!.contexts.list()).rejects.toMatchObject({ code: 'STALE_SESSION' });
    await expect(runtime!.events.addSubscription(['network.fetchError'])).rejects.toMatchObject({ code: 'STALE_SESSION' });
    expectStaleSync(() => runtime!.events.events());
    expectStaleSync(() => runtime!.snapshots.get('mock-context'));
    expectStaleSync(() => runtime!.snapshots.set(SNAPSHOT));
    expectStaleSync(() => lease.planFor('mock-context', 'e1'));
    await expect(lease.verifyElement(SNAPSHOT, 'e1')).rejects.toMatchObject({ code: 'STALE_SESSION' });
    await expect(lease.verifyElementPlan(ELEMENT, 'mock-context', 'e1')).rejects.toMatchObject({
      code: 'STALE_SESSION',
    });
    expect(serverB.requests.some((request) => request.method === 'input.performActions')).toBe(false);
    expect(serverA).toBeDefined();
  });

  it('stops a switch and later connect after an unconfirmed session.end', async () => {
    const { urlA, urlB } = await setupTwo();
    const session = manager!;
    const [serverA, serverB] = servers;
    await session.connectTo(urlA);
    serverA.on('session.end', () => {
      throw new Error('end failed');
    });

    await expect(session.connectTo(urlB)).rejects.toMatchObject({
      code: 'CONNECTION_CLOSED',
      details: { outcome: 'unknown' },
    });
    expect(serverB.requests.some((request) => request.method === 'session.new')).toBe(false);
    await expect(session.connect()).rejects.toMatchObject({
      code: 'CONNECTION_CLOSED',
      details: { outcome: 'unknown' },
    });
  });

  it('serializes two targeted connects and leaves only the last session live', async () => {
    const { urlA, urlB } = await setupTwo();
    const session = manager!;
    const [serverA, serverB] = servers;

    const first = session.connectTo(urlA);
    const second = session.connectTo(urlB);
    await Promise.all([first, second]);

    const profiles = await session.profiles();
    expect(profiles.find((candidate) => candidate.live === true)?.endpoint).toBe(urlB);
    expect(serverA.requests.some((request) => request.method === 'session.end')).toBe(true);
    expect(serverB.requests.filter((request) => request.method === 'session.new')).toHaveLength(1);
  });
});
