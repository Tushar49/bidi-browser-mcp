import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from './mcp-client.mjs';
import { startBiDiProxy } from './bidi-proxy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const manager = join(repoRoot, '_archive/development/zen_test/zen_test.mjs');
const managedEndpoint = 'ws://127.0.0.1:9444/session';
const expectedAnnotations = {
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
};
let client;
let proxy;

function managerCall(action) {
  const result = spawnSync(process.execPath, [manager, action], {
    cwd: repoRoot,
    env: process.env,
    encoding: 'utf8',
    timeout: 75_000,
  });
  if (result.status !== 0) throw new Error(`${action}: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout).data;
}

async function call(name, args) {
  const response = await client.request('tools/call', { name, arguments: args });
  assert.equal(response.structuredContent.ok, true, JSON.stringify(response));
  return response.structuredContent;
}

try {
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);
  proxy = await startBiDiProxy('127.0.0.1', managedEndpoint);
  client = new McpClient(repoRoot, {
    BIDI_WS_URL: proxy.endpoint,
    BIDI_TOOLSET: 'devtools',
    BIDI_TEMP_DIR: '.temp/task9-live',
  });
  await client.initialize();

  const connected = await call('browser', { action: 'connect', target: proxy.endpoint });
  assert.equal(['firefox', 'zen'].includes(connected.data.browser.browserName), true);
  const profiles = await call('browser', { action: 'profiles' });
  const candidate = profiles.data.candidates.find((entry) => entry.endpoint === proxy.endpoint);
  assert.ok(candidate, JSON.stringify(profiles));
  assert.equal(candidate.live, true);
  assert.equal(candidate.connectable, false);
  assert.match(candidate.reason, /owns|reuse/i);
  assert.equal(candidate.browserFamily, 'firefox');
  assert.match(candidate.id, /^f-\d+$/);

  const before = proxy.methods.filter((method) => method === 'session.new').length;
  await call('browser', { action: 'connect', target: candidate.id });
  const after = proxy.methods.filter((method) => method === 'session.new').length;
  assert.equal(after, before, 'same-target reuse issued session.new');

  const { tools } = await client.request('tools/list');
  assert.equal(tools.some((tool) => tool.name === 'browser.recover'), false);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(expectedAnnotations).sort());
  for (const tool of tools) assert.deepEqual(tool.annotations, expectedAnnotations[tool.name], tool.name);

  await call('browser', { action: 'disconnect' });
  console.log(JSON.stringify({
    ok: true,
    candidate: { id: candidate.id, live: candidate.live, connectable: candidate.connectable },
    reuse: 'same-target connect issued no additional session.new',
    annotations: 'all tools/list annotations matched; no browser.recover',
  }, null, 2));
} finally {
  if (client) await client.close().catch(() => undefined);
  if (proxy) await proxy.close().catch(() => undefined);
  managerCall('stop');
  rmSync(join(repoRoot, '.temp/task9-live'), { recursive: true, force: true });
}
