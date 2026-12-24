import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { assertNoManagedZen } from './assert-stopped.mjs';

const zenDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(zenDir, '../../..');
const manager = join(zenDir, 'zen_test.mjs');
const configPath = join(zenDir, 'config.json');
const endpoint = 'ws://127.0.0.1:9444/session';
let browserVersion;

function run(action, args = [], allowFailure = false) {
  const result = spawnSync(process.execPath, [manager, action, ...args], {
    cwd: repoRoot,
    env: process.env,
    encoding: 'utf8',
    timeout: 75_000,
  });
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new Error(`${action} returned non-JSON output: ${result.stdout}\n${result.stderr}`);
  }
  if (!allowFailure && result.status !== 0) {
    throw new Error(`${action} failed (${result.status}): ${JSON.stringify(output)}`);
  }
  return { output, status: result.status };
}

function callBiDi(commands) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(endpoint);
    const results = [];
    const timer = setTimeout(() => {
      socket.terminate();
      rejectPromise(new Error('BiDi acceptance timed out'));
    }, 15_000);
    socket.on('open', () => {
      for (const [index, command] of commands.entries()) {
        socket.send(JSON.stringify({ id: index + 1, method: command.method, params: command.params }));
      }
    });
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.type === 'event') return;
      if (message.type === 'error') {
        clearTimeout(timer);
        socket.close();
        rejectPromise(new Error(`BiDi ${message.error}: ${message.message}`));
        return;
      }
      results[message.id - 1] = message.result;
      if (results.filter(Boolean).length === commands.length) {
        clearTimeout(timer);
        socket.close();
        resolvePromise(results);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
  });
}

async function sessionStatus() {
  const [status] = await callBiDi([{ method: 'session.status', params: {} }]);
  assert.equal(typeof status.ready, 'boolean');
  return status;
}

async function recordVersion() {
  const [created] = await callBiDi([
    { method: 'session.new', params: { capabilities: {} } },
    { method: 'session.end', params: {} },
  ]);
  browserVersion = created.capabilities;
  assert.equal(typeof browserVersion.browserName, 'string');
  assert.equal(typeof browserVersion.browserVersion, 'string');
}

async function assertRemoved() {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(existsSync(join(repoRoot, config.profilePath)), false, 'profile remains');
  assert.equal(existsSync(join(repoRoot, config.statePath)), false, 'state remains');
  const status = run('status').output;
  assert.equal(status.data.status, 'stopped');
  assert.equal(status.data.owned, false);
  await assertNoManagedZen({
    profilePath: join(repoRoot, config.profilePath),
    port: config.port,
  });
}

try {
  assert.ok(process.env.ZEN_EXE, 'Set ZEN_EXE to the disposable Zen executable');
  assert.equal(existsSync(process.env.ZEN_EXE), true, 'ZEN_EXE does not exist');
  run('validate');
  const initial = run('status').output;
  assert.equal(initial.data.owned, false, 'managed instance already exists');

  const launched = run('launch').output;
  assert.equal(launched.data.owned, true);
  assert.equal(typeof launched.data.listenerPid, 'number');
  assert.equal(run('status').output.data.owned, true);
  await sessionStatus();
  await recordVersion();

  const managedStatePath = join(repoRoot, '.temp/zen-test/state.json');
  const originalState = readFileSync(managedStatePath, 'utf8');
  try {
    const tampered = JSON.parse(originalState);
    assert.ok(tampered.pids.length > 1, 'expected multiple managed Zen processes');
    tampered.pids = tampered.pids.slice(0, 1);
    writeFileSync(managedStatePath, JSON.stringify(tampered));
    const refused = run('kill', [], true);
    assert.equal(refused.status, 1, 'unrecorded profile processes must block kill');
    assert.equal(refused.output.error.code, 'OWNERSHIP_REQUIRED');
    writeFileSync(managedStatePath, originalState);
    assert.equal(run('status').output.data.owned, true, 'unrecorded process protection killed the managed browser');
  } finally {
    writeFileSync(managedStatePath, originalState);
  }

  const collisionDir = mkdtempSync(join(tmpdir(), 'zen-live-collision-'));
  try {
    const collision = JSON.parse(readFileSync(configPath, 'utf8'));
    collision.profilePath = join(collisionDir, 'other-profile');
    collision.allowedProfileRoots = [collisionDir];
    collision.statePath = join(collisionDir, 'other-state.json');
    const collisionConfig = join(collisionDir, 'config.json');
    writeFileSync(collisionConfig, JSON.stringify(collision));
    const refused = run('launch', ['--config', collisionConfig], true);
    assert.equal(refused.status, 1);
    assert.equal(refused.output.error.code, 'OWNERSHIP_CONFLICT');
    assert.equal(existsSync(collision.statePath), false);
  } finally {
    rmSync(collisionDir, { recursive: true, force: true });
  }

  const restarted = run('restart').output;
  assert.equal(restarted.data.owned, true);
  await sessionStatus();
  const killed = run('kill').output;
  assert.equal(killed.data.status, 'stopped');
  await assertRemoved();

  run('launch');
  await sessionStatus();
  const stopped = run('stop').output;
  assert.equal(stopped.data.status, 'stopped');
  await assertRemoved();

  console.log(JSON.stringify({ ok: true, browser: browserVersion, lifecycle: 'launch/restart/kill/launch/stop passed', collision: 'refused', unrecordedProcessKill: 'refused' }, null, 2));
} finally {
  const statePath = join(repoRoot, '.temp/zen-test/state.json');
  if (existsSync(statePath)) {
    run('kill', [], true);
  }
  run('stop', [], true);
  await assertRemoved();
}
