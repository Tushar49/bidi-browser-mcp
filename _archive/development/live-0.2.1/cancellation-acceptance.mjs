import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from './mcp-client.mjs';
import { startBiDiProxy } from './bidi-proxy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const manager = join(repoRoot, '_archive/development/zen_test/zen_test.mjs');
const endpoint = 'ws://127.0.0.1:9444/session';
let client;
let server;
let proxy;
const mcpMessages = [];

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

try {
  let releaseSlowResponse;
  const slowRequest = new Promise((resolve) => { releaseSlowResponse = resolve; });
  server = http.createServer((_request, response) => {
    releaseSlowResponse?.();
    setTimeout(() => response.end('slow'), 5_000);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const slowUrl = `http://127.0.0.1:${server.address().port}/slow`;
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);
  proxy = await startBiDiProxy('127.0.0.1', endpoint);
  client = new McpClient(repoRoot, {
    BIDI_WS_URL: proxy.endpoint,
    BIDI_TEMP_DIR: '.temp/task4-live',
  });
  client.onMessage = (message) => mcpMessages.push(message);
  await client.initialize();
  let result = await client.callTool('browser', { action: 'connect', target: proxy.endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));

  const waitController = new AbortController();
  const waiting = client.callTool(
    'script',
    { action: 'waitFor', selector: '#never', timeout: 30_000 },
    30_000,
    { signal: waitController.signal }
  );
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (proxy.methods.includes('script.callFunction')) {
        clearInterval(timer);
        resolve();
      }
    }, 5);
  });
  const pollsAtAbort = proxy.methods.filter((method) => method === 'script.callFunction').length;
  waitController.abort();
  const waitResult = await waiting.catch((error) => error);
  assert.match(String(waitResult), /CANCELLED/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(
    proxy.methods.filter((method) => method === 'script.callFunction').length,
    pollsAtAbort,
    'selector polling continued after cancellation'
  );
  const serverCancelled = mcpMessages.find((message) =>
    message.result?.structuredContent?.action === 'waitFor' &&
    message.result.structuredContent.ok === false
  );
  if (serverCancelled) {
    assert.equal(serverCancelled.result.structuredContent.error.code, 'CANCELLED');
  }
  const afterWait = await client.callTool('browser', { action: 'status' });
  assert.equal(afterWait.data.connected, true, JSON.stringify(afterWait));

  const navigateController = new AbortController();
  const navigating = client.callTool(
    'page',
    { action: 'navigate', url: slowUrl, wait: 'load' },
    30_000,
    { signal: navigateController.signal }
  );
  await slowRequest;
  navigateController.abort();
  const navigationResult = await navigating.catch((error) => error);
  if (navigationResult instanceof Error) {
    assert.match(navigationResult.message, /CANCELLED/);
  } else {
    assert.equal(navigationResult.ok, false, JSON.stringify(navigationResult));
    assert.equal(navigationResult.error.code, 'CANCELLED', JSON.stringify(navigationResult));
    assert.equal(navigationResult.error.details.outcome, 'unknown', JSON.stringify(navigationResult));
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  const afterNavigation = await client.callTool('browser', { action: 'status' });
  assert.equal(afterNavigation.data.connected, false, JSON.stringify(afterNavigation));
  const busy = await client.callTool('browser', { action: 'connect', target: proxy.endpoint });
  assert.equal(busy.ok, false, JSON.stringify(busy));
  assert.equal(busy.error.code, 'CONNECTION_CLOSED', JSON.stringify(busy));
  assert.equal(busy.error.details.outcome, 'unknown', JSON.stringify(busy));

  console.log(JSON.stringify({ ok: true, cancellation: 'polling stopped; navigation outcome unknown; orphan not replayed' }, null, 2));
} finally {
  if (client) await client.close().catch(() => undefined);
  if (proxy) await proxy.close().catch(() => undefined);
  if (server) await new Promise((resolve) => server.close(resolve));
  managerCall('stop');
  rmSync(join(repoRoot, '.temp/task4-live'), { recursive: true, force: true });
}
