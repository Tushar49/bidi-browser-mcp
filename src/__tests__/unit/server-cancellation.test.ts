import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../index.js';
import { loadConfig } from '../../config.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';

describe('MCP cancellation', () => {
  let mock: MockBiDiServer | undefined;
  let client: Client | undefined;
  let server: ReturnType<typeof createServer> | undefined;

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    await server?.server.close().catch(() => undefined);
    await server?.session.disconnect().catch(() => undefined);
    await mock?.stop();
    client = undefined;
    server = undefined;
    mock = undefined;
  });

  it('passes extra.signal through dispatch and aborts polling', async () => {
    mock = new MockBiDiServer();
    const url = await mock.start();
    mock.on('script.callFunction', () => ({ type: 'success', result: { type: 'boolean', value: false } }));
    const config = loadConfig({ BIDI_WS_URL: url, BIDI_TIMEOUT: '1000' });
    server = createServer({ config });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'cancellation-fixture', version: '0.2.1' });
    await Promise.all([
      server.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const connected = await client.callTool({
      name: 'browser',
      arguments: { action: 'connect' },
    });
    expect(connected.isError).not.toBe(true);

    const controller = new AbortController();
    const pending = client.callTool(
      {
        name: 'script',
        arguments: { action: 'waitFor', selector: '#never', timeout: 30_000 },
      },
      undefined,
      { signal: controller.signal }
    );
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (mock?.requests.some((request) => request.method === 'script.callFunction')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    controller.abort();

    const outcome = await Promise.race([
      pending.then(
        () => 'settled',
        () => 'settled'
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ]);
    expect(outcome).toBe('settled');
    const callsAtAbort = mock.requests.filter((request) => request.method === 'script.callFunction').length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(mock.requests.filter((request) => request.method === 'script.callFunction')).toHaveLength(callsAtAbort);
  }, 5_000);
});
