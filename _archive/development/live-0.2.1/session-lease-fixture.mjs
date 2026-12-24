import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SessionManager } from '../../../dist/session/session-manager.js';
import { ToolRegistry } from '../../../dist/tools/registry.js';
import { browserTool } from '../../../dist/tools/browser.js';
import { defineTool } from '../../../dist/tools/base-tool.js';
import { ok } from '../../../dist/utils/result.js';
import { toToolResult } from '../../../dist/utils/result.js';

const config = {
  ...(await import('../../../dist/config.js')).loadConfig(process.env),
};
const session = new SessionManager({ config, serverVersion: '0.2.1-live' });
const ctx = { version: '0.2.1-live', config, startedAt: Date.now(), session };
const registry = new ToolRegistry();
registry.register(browserTool);
registry.register(defineTool({
  name: 'fixture',
  title: 'Lifecycle fixture',
  description: 'Development-only blocked operation',
  toolset: 'core',
  actions: ['blocked'],
  inputSchema: {
    type: 'object',
    properties: { url: { type: 'string' } },
    required: ['url'],
  },
  handler: async (args, leasedCtx) => {
    const leased = leasedCtx.session;
    const runtime = leased.runtime;
    const context = await runtime.contexts.ensureContext();
    await leased.request('session.status', {});
    process.send?.({ type: 'entered', context });
    await new Promise((resolve) => {
      const listener = (message) => {
        if (message.type === 'release') {
          process.off('message', listener);
          resolve();
        }
      };
      process.on('message', listener);
    });
    await leased.request('browsingContext.navigate', {
      context,
      url: args.url,
      wait: 'none',
    });
    return ok('blocked', { navigated: true });
  },
}));

const server = new Server(
  { name: 'session-lease-fixture', version: '0.2.1-live' },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: registry.toolsFor(config.toolset).map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const result = await registry.dispatch(
    request.params.name,
    request.params.arguments ?? {},
    ctx,
    extra.signal,
  );
  return toToolResult(result, config.maxInlineLen, config.outputMode);
});
await server.connect(new StdioServerTransport());
process.send?.({ type: 'ready' });
