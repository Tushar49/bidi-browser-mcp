import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { McpClient } from './mcp-client.mjs';
import { startBiDiProxy } from './bidi-proxy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const manager = join(repoRoot, '_archive/development/zen_test/zen_test.mjs');
const managedEndpoint = 'ws://127.0.0.1:9444/session';
const trustedRoot = join(repoRoot, '.temp/task8-live-root');
const trustedFile = join(trustedRoot, 'trusted.txt');
const outsideFile = join(repoRoot, '.temp/task8-outside.txt');
const fixture = readFileSync(join(here, 'upload-fixture.html'), 'utf8');
const fixtureServer = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(fixture);
});
const proxies = [];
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

async function startProxy(host) {
  const proxy = await startBiDiProxy(host, managedEndpoint);
  proxies.push(proxy);
  return proxy;
}

async function probeProxy(proxy) {
  const socket = new WebSocket(proxy.endpoint);
  if (process.env.PROXY_DEBUG === '1') {
    console.error('probe connecting', proxy.endpoint);
    socket.on('message', (data) => console.error('probe raw message', String(data)));
    socket.on('close', (code, reason) => console.error('probe raw close', code, String(reason)));
  }
  try {
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('proxy probe open timed out')), 5_000);
      socket.once('open', () => {
        clearTimeout(timer);
        if (process.env.PROXY_DEBUG === '1') console.error('probe open');
        resolveOpen();
      });
      socket.once('error', rejectOpen);
    });
    const reply = new Promise((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => rejectMessage(new Error('proxy probe reply timed out')), 30_000);
      socket.once('message', (data) => {
        clearTimeout(timer);
        resolveMessage(JSON.parse(String(data)));
      });
      socket.once('error', rejectMessage);
    });
    if (process.env.PROXY_DEBUG === '1') console.error('probe sending session.status');
    socket.send(JSON.stringify({ id: 1, method: 'session.status', params: {} }));
    const message = await reply;
    assert.equal(message.type, 'success', JSON.stringify(message));
  } finally {
    socket.close();
  }
}

async function startClient(proxy, allowRemote = false) {
  const next = new McpClient(repoRoot, {
    BIDI_WS_URL: proxy.endpoint,
    BIDI_TEMP_DIR: '.temp/task8-live-state',
    BIDI_ALLOW_UPLOAD: '1',
    BIDI_UPLOAD_ROOTS: trustedRoot,
    ...(allowRemote ? { BIDI_ALLOW_REMOTE: '1' } : {}),
  });
  await next.initialize();
  return next;
}

async function call(name, args) {
  try {
    return await client.request('tools/call', { name, arguments: args });
  } catch (error) {
    throw new Error(`${name}.${args.action ?? 'unknown'}: ${error.message}`);
  }
}

function ok(response) {
  assert.equal(response.structuredContent.ok, true, JSON.stringify(response));
  return response;
}

function assertSecretFree(response) {
  const output = JSON.stringify(response);
  for (const sentinel of [trustedRoot, trustedFile, outsideFile, 'upload-content-sentinel']) {
    assert.equal(output.includes(sentinel), false, `${sentinel} leaked in ${output}`);
  }
}

async function prepareUpload(proxy, allowRemote = false) {
  client = await startClient(proxy, allowRemote);
  ok(await call('browser', { action: 'connect', target: proxy.endpoint }));
  const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/upload`;
  ok(await call('page', { action: 'navigate', url: fixtureUrl, wait: 'load' }));
  const snapshot = ok(await call('page', { action: 'snapshot' }));
  const input = snapshot.structuredContent.data.elements.find((element) => element.selector === '#upload');
  assert.ok(input, JSON.stringify(snapshot));
  return input.uid;
}

async function stopClient() {
  if (!client) return;
  await call('browser', { action: 'disconnect' }).catch(() => undefined);
  await client.close().catch(() => undefined);
  client = undefined;
}

try {
  mkdirSync(trustedRoot, { recursive: true });
  writeFileSync(trustedFile, 'upload-content-sentinel');
  writeFileSync(outsideFile, 'upload-content-sentinel');
  await new Promise((resolveListen) => fixtureServer.listen(0, '127.0.0.1', resolveListen));
  managerCall('launch');
  assert.equal(managerCall('status').owned, true);

  const loopback = await startProxy('127.0.0.1');
  await probeProxy(loopback);
  const uid = await prepareUpload(loopback);
  let before = loopback.methods.length;
  const outside = await call('interact', { action: 'upload', uid, value: outsideFile });
  assert.equal(outside.structuredContent.ok, false, JSON.stringify(outside));
  assert.equal(outside.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.equal(loopback.methods.length, before, 'outside-root rejection issued a browser command');
  assertSecretFree(outside);

  const uploaded = ok(await call('interact', { action: 'upload', uid, value: trustedFile }));
  assert.deepEqual(uploaded.structuredContent.data, { uid, fileCount: 1 });
  assertSecretFree(uploaded);
  assert.equal(loopback.methods.includes('input.setFiles'), true);
  assert.deepEqual(loopback.setFiles[0].files, [realpathSync(trustedFile)]);
  await stopClient();

  const nonLoopback = await startProxy('127.0.0.2');
  const nonLoopbackUid = await prepareUpload(nonLoopback, true);
  before = nonLoopback.methods.length;
  const rejected = await call('interact', { action: 'upload', uid: nonLoopbackUid, value: trustedFile });
  assert.equal(rejected.structuredContent.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.structuredContent.error.code, 'UNSUPPORTED');
  assert.equal(nonLoopback.methods.length, before, 'non-loopback rejection issued a browser command');
  assertSecretFree(rejected);
  await stopClient();

  console.log(JSON.stringify({
    ok: true,
    upload: 'trusted realpath upload returned fileCount; outside-root and non-loopback policy rejections issued zero BiDi commands',
  }, null, 2));
} finally {
  await stopClient();
  for (const proxy of proxies.splice(0).reverse()) await proxy.close().catch(() => undefined);
  await new Promise((resolveClose) => fixtureServer.close(resolveClose));
  managerCall('stop');
  rmSync(trustedRoot, { recursive: true, force: true });
  rmSync(outsideFile, { force: true });
  rmSync(join(repoRoot, '.temp/task8-live-state'), { recursive: true, force: true });
}
