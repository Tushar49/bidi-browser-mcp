import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { McpClient } from './mcp-client.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const manager = join(repoRoot, '_archive/development/zen_test/zen_test.mjs');
const endpoint = 'ws://127.0.0.1:9444/session';
let aProcess;
let a;
let b;
let httpServer;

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

async function startB() {
  const client = new McpClient(repoRoot, {
    BIDI_WS_URL: endpoint,
    BIDI_TEMP_DIR: '.temp/task2-live',
  });
  await client.initialize();
  return client;
}

try {
  httpServer = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('old operation must not navigate here');
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const forbiddenUrl = `http://127.0.0.1:${httpServer.address().port}/old-operation`;
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);

  aProcess = fork(join(here, 'session-lease-fixture.mjs'), {
    cwd: repoRoot,
    env: { ...process.env, BIDI_WS_URL: endpoint, BIDI_TEMP_DIR: '.temp/task2-live' },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const entered = new Promise((resolve) => {
    const listener = (message) => {
      if (message.type === 'entered') {
        aProcess.off('message', listener);
        resolve(message);
      }
    };
    aProcess.on('message', listener);
  });
  a = new McpClient(repoRoot, {}, aProcess);
  await a.initialize();
  b = await startB();

  let result = await a.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));
  const blocked = a.callTool('fixture', { action: 'blocked', url: forbiddenUrl });
  await entered;

  result = await b.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'SESSION_BUSY', JSON.stringify(result));
  await b.callTool('browser', { action: 'disconnect' });

  const live = await a.callTool('browser', { action: 'status' });
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(live.data.connected, true, JSON.stringify(live));

  result = await a.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));
  result = await b.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));

  aProcess.send({ type: 'release' });
  const stale = await blocked;
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.error.code, 'STALE_SESSION', JSON.stringify(stale));

  const tabs = await b.callTool('tabs', { action: 'list' });
  assert.equal(tabs.ok, true, JSON.stringify(tabs));
  assert.equal(JSON.stringify(tabs.data).includes(forbiddenUrl), false, 'old operation navigated B');
  const version = await b.callTool('browser', { action: 'version' });
  result = await b.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));

  console.log(JSON.stringify({ ok: true, browser: version.data, lease: 'live peer preserved and blocked old operation rejected without navigation' }, null, 2));
} finally {
  if (a) await a.close().catch(() => undefined);
  if (b) await b.close().catch(() => undefined);
  if (aProcess && aProcess.exitCode === null && aProcess.signalCode === null) {
    aProcess.kill('SIGTERM');
  }
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  managerCall('stop');
  rmSync(join(repoRoot, '.temp/task2-live'), { recursive: true, force: true });
}
