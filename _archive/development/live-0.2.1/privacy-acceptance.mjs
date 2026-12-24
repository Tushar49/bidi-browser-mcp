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
const profile = join(repoRoot, '.temp/zen-test/live-profile');
const fixture = readFileSync(join(here, 'privacy-fixture.html'), 'utf8');
const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(fixture);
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

async function callRaw(name, args) {
  const response = await client.request('tools/call', { name, arguments: args });
  assert.equal(response.structuredContent.ok, true, JSON.stringify(response));
  return response;
}

function uidFor(snapshot, selector) {
  const element = snapshot.structuredContent.data.elements.find((item) => item.selector === selector);
  assert.ok(element, `missing ${selector} in ${JSON.stringify(snapshot)}`);
  return element.uid;
}

function assertSecretFree(response) {
  const output = JSON.stringify(response);
  assert.equal(output.includes('old-secret'), false, output);
  assert.equal(output.includes('new-secret'), false, output);
  assert.equal(Object.hasOwn(response.structuredContent.data, 'value'), false, output);
  assert.equal(response.content[0].text.includes('"value":'), false, output);
}

try {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}/privacy`;
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);

  client = new McpClient(repoRoot, {
    BIDI_PROFILE_DIR: profile,
    BIDI_TEMP_DIR: '.temp/task6-live',
  });
  await client.initialize();

  const connected = await callRaw('browser', { action: 'connect', target: profile });
  assert.equal(connected.structuredContent.data.connected, true);
  assert.equal(connected.structuredContent.data.profile.includes('alice'), false);
  assert.equal(connected.structuredContent.data.browser['moz:profile'].includes('alice'), false);
  assertSecretFree(connected);

  let response = await callRaw('page', { action: 'navigate', url: fixtureUrl, wait: 'load' });
  assertSecretFree(response);
  let snapshot = await callRaw('page', { action: 'snapshot' });
  const passwordUid = uidFor(snapshot, '#password');

  const typed = await callRaw('interact', { action: 'type', uid: passwordUid, value: 'new-secret' });
  assert.deepEqual(typed.structuredContent.data, { uid: passwordUid, valueLength: 20 });
  assertSecretFree(typed);

  const cleared = await callRaw('interact', { action: 'clear', uid: passwordUid });
  assert.deepEqual(cleared.structuredContent.data, { uid: passwordUid, cleared: true });
  assertSecretFree(cleared);

  snapshot = await callRaw('page', { action: 'snapshot', refresh: true });
  const editableUid = uidFor(snapshot, '#editable');
  const editable = await callRaw('interact', { action: 'type', uid: editableUid, value: 'new-secret' });
  assert.deepEqual(editable.structuredContent.data, { uid: editableUid, valueLength: 10 });
  assertSecretFree(editable);

  const disconnected = await callRaw('browser', { action: 'disconnect' });
  assert.equal(disconnected.structuredContent.data.connected, false);
  console.log(JSON.stringify({
    ok: true,
    privacy: 'live password/contenteditable length and clear state are secret-free in text and structuredContent',
    profile: 'managed portable profile inspected; C:\\Users\\alice redaction covered by hermetic fixtures',
    browser: connected.structuredContent.data.browser.browserVersion,
  }, null, 2));
} finally {
  if (client) await client.close().catch(() => undefined);
  await new Promise((resolveClose) => server.close(resolveClose));
  managerCall('stop');
  rmSync(join(repoRoot, '.temp/task6-live'), { recursive: true, force: true });
}
