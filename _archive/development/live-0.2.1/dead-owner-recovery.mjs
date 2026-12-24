import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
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
const tempDir = '.temp/task11-dead-live';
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
  await manager.launch();
  a = await startClient();
  b = await startClient();

  let result = await a.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));
  const aSessionId = result.data.sessionId;
  const aRecord = recoveryRecordPath(join(repoRoot, tempDir), endpoint, aSessionId);
  assert.equal(existsSync(aRecord), true);

  result = await b.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'SESSION_BUSY', JSON.stringify(result));
  await b.callTool('browser', { action: 'disconnect' });
  assert.equal(existsSync(aRecord), true, 'B deleted A’s record without ownership');
  const live = await a.callTool('browser', { action: 'status' });
  assert.equal(live.data.connected, true, JSON.stringify(live));

  const aPid = a.child.pid;
  a.child.kill('SIGKILL');
  await once(a.child, 'exit');
  assert.equal(a.child.exitCode === null || a.child.signalCode === 'SIGKILL', true);
  assert.equal(existsSync(aRecord), true, 'abrupt A termination lost its recovery record');

  const approved = JSON.parse(readFileSync(aRecord, 'utf8'));
  const recovered = spawnSync(
    process.execPath,
    [
      join(repoRoot, 'dist/bin.js'),
      'recover',
      '--endpoint',
      approved.endpoint,
      '--session-id',
      approved.sessionId,
      '--approve',
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, BIDI_TEMP_DIR: tempDir },
      encoding: 'utf8',
      timeout: 60_000,
    }
  );
  assert.equal(recovered.status, 1, `${recovered.stdout}\n${recovered.stderr}`);
  assert.equal(recovered.stdout, '');
  const recoveryError = JSON.parse(recovered.stderr);
  assert.equal(recoveryError.ok, false, recovered.stderr);
  assert.equal(recoveryError.error.code, 'UNSUPPORTED', recovered.stderr);
  assert.equal(recoveryError.error.details.outcome, 'unknown', recovered.stderr);
  assert.equal(recovered.stderr.includes('ready (stdio)'), false, 'recovery started an MCP listener');
  assert.equal(existsSync(aRecord), true, 'unsupported BiDi-only recovery deleted its record');
  assert.ok(aPid > 0);

  result = await b.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'SESSION_BUSY', JSON.stringify(result));

  manager.call('restart');
  manager.ownedStatus();
  rmSync(aRecord, { force: true });

  result = await b.callTool('browser', { action: 'connect', target: endpoint });
  assert.equal(result.ok, true, JSON.stringify(result));
  const bSessionId = result.data.sessionId;
  assert.notEqual(bSessionId, aSessionId);
  const bRecord = recoveryRecordPath(join(repoRoot, tempDir), endpoint, bSessionId);
  assert.equal(existsSync(bRecord), true);
  const tabs = await b.callTool('tabs', { action: 'list' });
  assert.equal(tabs.ok, true, JSON.stringify(tabs));
  const version = await b.callTool('browser', { action: 'version' });
  result = await b.callTool('browser', { action: 'disconnect' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(bRecord), false);
  const bShutdown = await b.close();
  assert.deepEqual(bShutdown, { forced: false, exitCode: 0, signalCode: null });
  b = undefined;

  console.log(JSON.stringify({ ok: true, browser: version.data, recovery: 'live peer untouched; BiDi-only orphan returned UNSUPPORTED with record preserved; disposable restart let B connect with independent record' }, null, 2));
} finally {
  if (a) await a.close().catch(() => undefined);
  if (b) await b.close().catch(() => undefined);
  manager.stop();
  await manager.assertStopped();
  rmSync(join(repoRoot, tempDir), { recursive: true, force: true });
}
