import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../index.js';
import { loadConfig } from '../../config.js';

const EXPECTED_ANNOTATIONS = {
  ping: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  browser: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  tabs: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  console: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  observe: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  cleanup: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  page: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  interact: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  network: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  script: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  context: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  spaces: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

describe('tools/list contract', () => {
  let client: Client | undefined;
  let server: ReturnType<typeof createServer> | undefined;

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    await server?.server.close().catch(() => undefined);
    await server?.session.disconnect().catch(() => undefined);
    client = undefined;
    server = undefined;
  });

  it('exposes exact whole-tool annotations and no recovery MCP action', async () => {
    server = createServer({ config: loadConfig({ BIDI_TOOLSET: 'devtools' }) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'tools-contract-fixture', version: '0.2.1' });
    await Promise.all([
      server.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(EXPECTED_ANNOTATIONS).sort());
    expect(tools.some((tool) => tool.name === 'browser.recover')).toBe(false);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toEqual(
        EXPECTED_ANNOTATIONS[tool.name as keyof typeof EXPECTED_ANNOTATIONS]
      );
    }
    const page = tools.find((tool) => tool.name === 'page');
    expect(page?.description).toContain('navigate');
    expect(page?.description).not.toContain('Read-only');
  });
});
