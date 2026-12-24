import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from './mcp-client.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const manager = join(repoRoot, '_archive/development/zen_test/zen_test.mjs');
const endpoint = 'ws://127.0.0.1:9444/session';
const fixture = readFileSync(join(here, 'wait-for-fixture.html'), 'utf8');
const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(fixture);
});
let client;
let gateClient;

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

async function startClient(env = {}) {
  const next = new McpClient(repoRoot, {
    BIDI_WS_URL: endpoint,
    BIDI_TEMP_DIR: '.temp/task1-live',
    ...env,
  });
  await next.initialize();
  return next;
}

async function waitFor(client, args, expectedCode) {
  const result = await client.callTool('script', { action: 'waitFor', ...args });
  if (expectedCode === undefined) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.value, true, JSON.stringify(result));
    return result;
  }
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, expectedCode, JSON.stringify(result));
  return result;
}

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const fixtureUrl = `http://127.0.0.1:${address.port}/wait-fixture`;
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);

  client = await startClient();
  let result = await client.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));
  result = await client.callTool('page', { action: 'navigate', url: fixtureUrl, wait: 'load' });
  assert.equal(result.ok, true, JSON.stringify(result));

  await waitFor(client, { selector: '#ready', state: 'visible' });
  await waitFor(client, { selector: '#hidden', state: 'attached' });
  await waitFor(client, { selector: '#hidden', state: 'visible', timeout: 25 }, 'TIMEOUT');
  await waitFor(client, { selector: '#collapsed', state: 'visible', timeout: 25 }, 'TIMEOUT');
  await waitFor(client, { selector: '#zero', state: 'visible', timeout: 25 }, 'TIMEOUT');
  await waitFor(client, { selector: '#detached', state: 'visible', timeout: 25 }, 'TIMEOUT');
  await waitFor(client, { selector: '#hidden', state: 'hidden' });
  await waitFor(client, { selector: '#missing', state: 'hidden' });
  await waitFor(client, { selector: '#slow', state: 'visible', timeout: 2_000 });
  await waitFor(client, { text: 'Ready now' });
  await waitFor(client, { text: 'Missing', present: false });
  await waitFor(client, { urlPattern: '/wait-fixture' });
  await waitFor(client, { state: 'visible' }, 'INVALID_ARGUMENT');
  await waitFor(
    client,
    { expression: "document.querySelector('#password').value" },
    'UNSUPPORTED'
  );

  result = await client.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));
  await client.close();
  client = undefined;

  gateClient = await startClient({ BIDI_ALLOW_SCRIPT_EVAL: '1' });
  result = await gateClient.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));
  for (const expression of ['0', "''", 'NaN', '-0', '0n']) {
    await waitFor(gateClient, { expression, timeout: 25 }, 'TIMEOUT');
  }
  for (const expression of ["'NaN'", "'-0'"]) {
    const truthy = await gateClient.callTool('script', { action: 'waitFor', expression, timeout: 100 });
    assert.equal(truthy.ok, true, JSON.stringify(truthy));
    assert.equal(truthy.data.value, expression.slice(1, -1));
  }
  const version = await gateClient.callTool('browser', { action: 'version' });
  result = await gateClient.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));

  console.log(JSON.stringify({ ok: true, browser: version.data, waitFor: 'live selector/text/URL/visibility/falsy/gate checks passed' }, null, 2));
} finally {
  if (client) await client.close().catch(() => undefined);
  if (gateClient) await gateClient.close().catch(() => undefined);
  await new Promise((resolve) => server.close(resolve));
  managerCall('stop');
  rmSync(join(repoRoot, '.temp/task1-live'), { recursive: true, force: true });
}
