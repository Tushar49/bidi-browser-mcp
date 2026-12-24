import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from './mcp-client.mjs';
import { createManagedZen } from './managed-zen.mjs';
import { recoveryRecordPath } from '../../../dist/session/recovery-store.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const manager = createManagedZen(repoRoot);
const endpoint = 'ws://127.0.0.1:9444/session';
const tempDir = '.temp/task11-peer-live';
const fixture = readFileSync(join(here, 'password-fixture.html'), 'utf8');
const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(fixture);
});
let a;
let b;

async function startClient() {
  const client = new McpClient(repoRoot, {
    BIDI_WS_URL: endpoint,
    BIDI_TEMP_DIR: tempDir,
  });
  await client.initialize();
  return client;
}

try {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}/password`;
  await manager.launch();
  a = await startClient();
  b = await startClient();

  let result = await a.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));
  const aRecord = recoveryRecordPath(join(repoRoot, tempDir), endpoint, result.data.sessionId);
  assert.equal(existsSync(aRecord), true);

  result = await b.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'SESSION_BUSY', JSON.stringify(result));
  result = await b.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(aRecord), true, 'B disconnected A’s session record without ownership');
  result = await a.callTool('tabs', { action: 'list' });
  assert.equal(result.ok, true, JSON.stringify(result));

  result = await a.callTool('page', { action: 'navigate', url: fixtureUrl, wait: 'load' });
  assert.equal(result.ok, true, JSON.stringify(result));
  result = await a.callTool('script', { action: 'waitFor', selector: '#ready', state: 'visible' });
  assert.equal(result.ok, true, JSON.stringify(result));
  result = await a.callTool('script', {
    action: 'waitFor', expression: "document.querySelector('#password').value",
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'UNSUPPORTED', JSON.stringify(result));

  const snapshot = await a.callTool('page', { action: 'snapshot' });
  const password = snapshot.data.elements.find((element) => element.selector === '#password');
  assert.ok(password, JSON.stringify(snapshot));
  const typed = await a.request('tools/call', {
    name: 'interact',
    arguments: { action: 'type', uid: password.uid, value: 'new-secret' },
  });
  assert.deepEqual(typed.structuredContent.data, { uid: password.uid, valueLength: 20 });
  const output = JSON.stringify(typed);
  assert.equal(output.includes('old-secret'), false, output);
  assert.equal(output.includes('new-secret'), false, output);
  assert.equal(Object.hasOwn(typed.structuredContent.data, 'value'), false, output);
  assert.equal(typed.content[0].text.includes('"value":'), false, output);

  result = await a.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(aRecord), false, 'acknowledged session.end did not remove A’s exact record');
  const aShutdown = await a.close();
  assert.deepEqual(aShutdown, { forced: false, exitCode: 0, signalCode: null });
  a = undefined;
  const bShutdown = await b.close();
  assert.deepEqual(bShutdown, { forced: false, exitCode: 0, signalCode: null });
  b = undefined;

  console.log(JSON.stringify({
    ok: true,
    peer: 'B could not disconnect A; selector wait and expression gate passed; password output contained length only',
  }, null, 2));
} finally {
  if (a) await a.close().catch(() => undefined);
  if (b) await b.close().catch(() => undefined);
  await new Promise((resolveClose) => server.close(resolveClose));
  manager.stop();
  await manager.assertStopped();
  rmSync(join(repoRoot, tempDir), { recursive: true, force: true });
}
