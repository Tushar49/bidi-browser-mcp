import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { assertNoManagedZen } from '../zen_test/assert-stopped.mjs';

const PORT = 9444;
const HOST = '127.0.0.1';

export function createManagedZen(repoRoot) {
  const executable = join(repoRoot, '_archive/development/zen_test/zen_test.mjs');
  const profilePath = join(repoRoot, '.temp/zen-test/live-profile');
  const statePath = join(repoRoot, '.temp/zen-test/state.json');

  function result(action) {
    const spawned = spawnSync(process.execPath, [executable, action], {
      cwd: repoRoot,
      env: process.env,
      encoding: 'utf8',
      timeout: 75_000,
    });
    let payload;
    try {
      payload = JSON.parse(spawned.stdout);
    } catch {
      throw new Error(`${action}: invalid manager output ${spawned.stdout}\n${spawned.stderr}`);
    }
    return { ...spawned, payload };
  }

  function call(action) {
    const spawned = result(action);
    if (spawned.status !== 0) {
      throw new Error(`${action}: ${spawned.stdout}\n${spawned.stderr}`);
    }
    return spawned.payload.data;
  }

  function ownedStatus() {
    const status = call('status');
    assert.equal(status.owned, true, JSON.stringify(status));
    assert.equal(status.profilePath, profilePath, JSON.stringify(status));
    assert.equal(Number.isInteger(status.listenerPid) && status.listenerPid > 0, true, JSON.stringify(status));
    assert.equal(status.pids.includes(status.listenerPid), true, JSON.stringify(status));
    return status;
  }

  async function portBlocker() {
    const server = createServer();
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(PORT, HOST, resolveListen);
    });
    return server;
  }

  async function launch() {
    const blocker = await portBlocker();
    try {
      const collision = result('launch');
      assert.notEqual(collision.status, 0, 'manager accepted a pre-existing listener');
      assert.equal(collision.payload.ok, false, collision.stdout);
    } finally {
      await new Promise((resolveClose) => blocker.close(resolveClose));
    }
    call('launch');
    return ownedStatus();
  }

  async function assertStopped() {
    const status = call('status');
    assert.equal(status.status, 'stopped', JSON.stringify(status));
    assert.equal(status.owned, false, JSON.stringify(status));
    await assertNoManagedZen({ profilePath });
    assert.equal(existsSync(profilePath), false, 'disposable profile remains');
    assert.equal(existsSync(statePath), false, 'manager state remains');
  }

  return {
    call,
    result,
    ownedStatus,
    launch,
    stop() { call('stop'); },
    assertStopped,
    profilePath,
    statePath,
  };
}
