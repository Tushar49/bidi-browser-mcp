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
const fixture = readFileSync(join(here, 'network-privacy-fixture.html'), 'utf8');
const sentinels = [
  'token=secret',
  'fragment',
  'cookie-secret',
  'authorization-secret',
  'post-secret',
  'response-secret',
  'EVENT_SENTINEL',
];
const server = http.createServer((request, response) => {
  request.resume();
  if (request.url.startsWith('/data') || request.url.startsWith('/large')) {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('response-secret');
    return;
  }
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'set-cookie': 'session=cookie-secret; Path=/; SameSite=Lax',
  });
  response.end(fixture);
});
server.on('clientError', (_error, socket) => {
  socket.end('HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n');
});
let client;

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

async function startClient(env) {
  const next = new McpClient(repoRoot, {
    BIDI_WS_URL: endpoint,
    BIDI_TOOLSET: 'network',
    BIDI_TEMP_DIR: '.temp/task7-live',
    ...env,
  });
  await next.initialize();
  return next;
}

async function call(name, args) {
  const response = await client.request('tools/call', { name, arguments: args });
  assert.equal(response.structuredContent.ok, true, JSON.stringify(response));
  return response;
}

function assertSecretFree(response) {
  const output = JSON.stringify(response);
  for (const sentinel of sentinels) {
    assert.equal(output.includes(sentinel), false, `${sentinel} leaked in ${output}`);
  }
}

async function navigateAndWait(path, urlPattern, rawMatch = false) {
  const origin = `http://127.0.0.1:${server.address().port}`;
  await call('page', { action: 'navigate', url: `${origin}/${path}`, wait: 'load' });
  const matched = await call('network', {
    action: 'wait',
    until: rawMatch ? 'request' : 'response',
    urlPattern,
    timeout: 5_000,
  });
  return matched;
}

try {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);

  client = await startClient({ BIDI_ENABLE_NETWORK: '1' });
  await call('browser', { action: 'connect', target: endpoint });
  const origin = `http://127.0.0.1:${server.address().port}`;
  await call('page', { action: 'navigate', url: `${origin}/default`, wait: 'load' });
  const defaultWait = await client.request('tools/call', {
    name: 'network',
    arguments: { action: 'wait', until: 'response', urlPattern: 'token=secret', timeout: 100 },
  });
  assert.equal(defaultWait.structuredContent.ok, false);
  assert.equal(defaultWait.structuredContent.error.code, 'TIMEOUT');
  assertSecretFree(defaultWait);

  const projected = await call('network', {
    action: 'wait', until: 'response', urlPattern: '/data', timeout: 100,
  });
  assert.equal(projected.structuredContent.data.url.endsWith('/data'), true);
  assertSecretFree(projected);
  const defaultEvents = await call('observe', {
    action: 'events',
    methods: ['network.beforeRequestSent', 'network.responseStarted', 'network.responseCompleted', 'network.fetchError'],
  });
  assertSecretFree(defaultEvents);

  await call('browser', { action: 'disconnect' });
  await client.close();
  client = undefined;

  client = await startClient({
    BIDI_ENABLE_NETWORK: '1',
    BIDI_ALLOW_SENSITIVE_OUTPUT: '1',
  });
  await call('browser', { action: 'connect', target: endpoint });
  const sensitiveWait = await navigateAndWait('sensitive', 'token=secret');
  assert.equal(sensitiveWait.structuredContent.data.url.endsWith('/data'), true);
  assertSecretFree(sensitiveWait);

  const largeWait = await navigateAndWait('sensitive-large', '/large', true);
  assert.equal(largeWait.structuredContent.data.url.endsWith('/large'), true);
  assertSecretFree(largeWait);
  const sensitiveEvents = await call('observe', {
    action: 'events', methods: ['network.beforeRequestSent'],
  });
  const records = sensitiveEvents.structuredContent.data.events;
  const large = records.find((record) => String(record.params.request?.url).includes('/large?'));
  assert.ok(large, JSON.stringify(sensitiveEvents));
  assert.equal(large.truncated, true, JSON.stringify(large));
  assert.ok(large.observedChars > 65_536, JSON.stringify(large));
  assert.ok(JSON.stringify(large.params).length <= 65_536);
  assert.equal(JSON.stringify(large).includes('EVENT_SENTINEL'), false);
  assert.equal(JSON.stringify(records).includes('token=secret'), true);

  await call('browser', { action: 'disconnect' });
  console.log(JSON.stringify({
    ok: true,
    network: 'default outputs and filters are secret-free; raw matching and bounded cloning require the independent sensitive gate',
    sensitive: { observedChars: large.observedChars, retainedChars: JSON.stringify(large.params).length },
  }, null, 2));
} finally {
  if (client) await client.close().catch(() => undefined);
  await new Promise((resolveClose) => server.close(resolveClose));
  managerCall('stop');
  rmSync(join(repoRoot, '.temp/task7-live'), { recursive: true, force: true });
}
