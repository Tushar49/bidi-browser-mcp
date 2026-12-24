import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const zenDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(zenDir, '../../..');
const configPath = join(zenDir, 'config.json');
const legacyLauncherPath = resolve(zenDir, '../launch_zen.ps1');
const entries = [
  ['node', [join(zenDir, 'zen_test.mjs')]],
  ['python', [join(zenDir, 'zen_test.py')]],
  ['pwsh', ['-NoProfile', '-NonInteractive', '-File', join(zenDir, 'zen_test.ps1')]],
];

function run(command, args, env = {}) {
  return spawnSync(command, args, {
    cwd: repoRoot,
    env: { ...process.env, ZEN_EXE: process.execPath, ...env },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function runEntry(entry, action, args = [], env = {}) {
  const [command, prefix] = entry;
  return run(command, [...prefix, action, ...args], env);
}

function parseJson(result) {
  assert.match(result.stdout, /^\{.*\}\s*$/s, `stdout was not one JSON result: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('config is portable and declares the complete launch contract', () => {
  assert.equal(existsSync(configPath), true, 'config.json is missing');
  const raw = readFileSync(configPath, 'utf8');
  const config = JSON.parse(raw);
  assert.equal(config.executable, '${ZEN_EXE}');
  assert.equal(config.profilePath, '.temp/zen-test/live-profile');
  assert.deepEqual(config.allowedProfileRoots, ['.temp/zen-test']);
  assert.equal(config.statePath, '.temp/zen-test/state.json');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 9444);
  assert.equal(config.deleteProfileOnStop, true);
  assert.ok(config.launchArgs.includes('{profilePath}'));
  assert.ok(config.launchArgs.some((arg) => arg.includes('{port}')));
  assert.doesNotMatch(raw, /A:\\Programs|C:\\Users|D:\\development/);
});

test('all three entry points validate the same sanitized effective config', () => {
  for (const entry of entries) {
    const result = runEntry(entry, 'validate');
    assert.equal(result.status, 0, `${entry[0]}: ${result.stdout}\n${result.stderr}`);
    const output = parseJson(result);
    assert.equal(output.ok, true, entry[0]);
    assert.equal(output.action, 'validate', entry[0]);
    assert.equal(output.data.executable, process.execPath, entry[0]);
    assert.equal(output.data.port, 9444, entry[0]);
    assert.equal(output.data.host, '127.0.0.1', entry[0]);
    assert.equal(output.data.profilePath.endsWith(join('.temp', 'zen-test', 'live-profile')), true, entry[0]);
    assert.equal(Object.hasOwn(output.data, 'commandLine'), false, entry[0]);
  }
});

test('all entry points reject invalid configuration with exit 2', () => {
  const temp = mkdtempSync(join(tmpdir(), 'zen-test-config-'));
  try {
    const bad = join(temp, 'bad.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.port = 0;
    writeFileSync(bad, JSON.stringify(config));
    for (const entry of entries) {
      const result = runEntry(entry, 'validate', ['--config', bad]);
      assert.equal(result.status, 2, `${entry[0]}: ${result.stdout}\n${result.stderr}`);
      const output = parseJson(result);
      assert.equal(output.ok, false, entry[0]);
      assert.equal(output.error.code, 'INVALID_CONFIG', entry[0]);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('status without managed state is stopped and never probes a browser', () => {
  for (const entry of entries) {
    const result = runEntry(entry, 'status');
    assert.equal(result.status, 0, `${entry[0]}: ${result.stdout}\n${result.stderr}`);
    const output = parseJson(result);
    assert.equal(output.action, 'status', entry[0]);
    assert.equal(output.data.status, 'stopped', entry[0]);
    assert.equal(output.data.owned, false, entry[0]);
  }
});

function writeTestConfig(directory, overrides = {}) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const updated = {
    ...config,
    executable: process.execPath,
    profilePath: join(directory, 'live-profile'),
    allowedProfileRoots: [directory],
    statePath: join(directory, 'state.json'),
    ...overrides,
  };
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(updated));
  return file;
}

test('launch refuses a pre-existing listener before spawning or writing state', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'zen-test-collision-'));
  const child = spawn(process.execPath, [
    '-e',
    "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);setInterval(()=>{},1000)})",
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const [chunk] = await once(child.stdout, 'data');
    const port = Number(String(chunk).trim());
    const config = writeTestConfig(temp, { port });
    const result = runEntry(entries[0], 'launch', ['--config', config]);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.equal(parseJson(result).error.code, 'OWNERSHIP_CONFLICT');
    assert.equal(existsSync(join(temp, 'state.json')), false);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit').catch(() => undefined);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('kill rejects state-only ownership and leaves the process alive', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'zen-test-kill-'));
  const profile = join(temp, 'live-profile');
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', profile]);
  const config = writeTestConfig(temp);
  try {
    writeFileSync(join(temp, 'state.json'), JSON.stringify({ profilePath: profile, port: 9444, pids: [child.pid] }));
    const result = runEntry(entries[0], 'kill', ['--config', config]);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.equal(parseJson(result).error.code, 'OWNERSHIP_REQUIRED');
    assert.doesNotThrow(() => process.kill(child.pid, 0));
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit').catch(() => undefined);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('cleanup refuses to delete a profile outside allowed roots', () => {
  const temp = mkdtempSync(join(tmpdir(), 'zen-test-outside-'));
  const allowed = join(temp, 'allowed');
  const outside = join(temp, 'outside');
  mkdirSync(outside, { recursive: true });
  try {
    const config = writeTestConfig(temp, {
      profilePath: outside,
      allowedProfileRoots: [allowed],
    });
    const result = runEntry(entries[0], 'cleanup', ['--config', config]);
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
    assert.equal(parseJson(result).error.code, 'UNSAFE_PROFILE');
    assert.equal(existsSync(outside), true);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('stop without state refuses cleanup while an unmanaged listener exists', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'zen-test-unmanaged-stop-'));
  mkdirSync(join(temp, 'live-profile'), { recursive: true });
  const child = spawn(process.execPath, [
    '-e',
    "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);setInterval(()=>{},1000)})",
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const [chunk] = await once(child.stdout, 'data');
    const port = Number(String(chunk).trim());
    const config = writeTestConfig(temp, { port });
    const result = runEntry(entries[0], 'stop', ['--config', config]);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.equal(parseJson(result).error.code, 'OWNERSHIP_REQUIRED');
    assert.equal(existsSync(join(temp, 'live-profile')), true);
    assert.equal(existsSync(join(temp, 'state.json')), false);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit').catch(() => undefined);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('stop/kill revalidates recorded PIDs before every termination', () => {
  const source = readFileSync(join(zenDir, 'zen_test.ps1'), 'utf8');
  const stopBody = source.match(/function Stop-Zen[\s\S]*?function Get-StatusData/)?.[0] ?? '';
  assert.match(stopBody, /Assert-NoUnrecordedProfileProcesses/);
  assert.doesNotMatch(stopBody, /\$remaining = @\(Get-ZenProcesses/);
});

test('cleanup rejects links in the allowed-root and profile ancestry', () => {
  for (const scenario of ['root-link', 'ancestor-link']) {
    const temp = mkdtempSync(join(tmpdir(), `zen-test-${scenario}-`));
    const outside = join(temp, 'outside-target');
    const profileOutside = join(outside, 'live-profile');
    mkdirSync(profileOutside, { recursive: true });
    const allowed = join(temp, 'allowed');
    let profile;
    try {
      if (scenario === 'root-link') {
        profile = join(allowed, 'live-profile');
        mkdirSync(allowed, { recursive: true });
        rmSync(allowed, { recursive: true, force: true });
        const type = process.platform === 'win32' ? 'junction' : 'dir';
        requireSymlink(outside, allowed, type);
      } else {
        mkdirSync(allowed, { recursive: true });
        const link = join(allowed, 'linked-parent');
        const type = process.platform === 'win32' ? 'junction' : 'dir';
        requireSymlink(outside, link, type);
        profile = join(link, 'live-profile');
      }
      const config = writeTestConfig(temp, {
        profilePath: profile,
        allowedProfileRoots: [allowed],
      });
      const result = runEntry(entries[0], 'cleanup', ['--config', config]);
      assert.equal(result.status, 2, `${scenario}: ${result.stdout}\n${result.stderr}`);
      assert.equal(parseJson(result).error.code, 'UNSAFE_PROFILE', scenario);
      assert.equal(existsSync(profileOutside), true, scenario);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

function requireSymlink(target, path, type) {
  symlinkSync(target, path, type);
}

test('legacy launch_zen.ps1 is only a compatibility shim', () => {
  const source = readFileSync(legacyLauncherPath, 'utf8');
  assert.match(source, /zen_test\.ps1/);
  assert.doesNotMatch(source, /Start-Process|Get-CimInstance|Get-NetTCPConnection/);
  assert.match(source, /'launch'/);
  assert.match(source, /'stop'/);
});
