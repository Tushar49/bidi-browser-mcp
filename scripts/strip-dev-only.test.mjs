import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_ONLY_PATHS, stripDevOnly } from './strip-dev-only.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const fixtureBase = resolve('.temp');
const fixtures = [];

function git(cwd, args, allowFailure = false) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (!allowFailure) throw error;
    return String(error.stdout ?? '');
  }
}

function fixture() {
  mkdirSync(fixtureBase, { recursive: true });
  const cwd = mkdtempSync(join(fixtureBase, 'strip-dev-only-'));
  fixtures.push(cwd);
  assert.notEqual(realpathSync(cwd), realpathSync(repoRoot));
  git(cwd, ['init', '--quiet', '-b', 'main']);
  git(cwd, ['config', 'user.name', 'Fixture']);
  git(cwd, ['config', 'user.email', 'fixture@example.invalid']);
  return cwd;
}

function write(path, contents = 'fixture') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function createPath(cwd, path) {
  if (['_archive', '.research', '.githooks'].includes(path)) {
    write(join(cwd, path, 'fixture.txt'));
  } else {
    write(join(cwd, path));
  }
}

function commit(cwd, message = 'fixture') {
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '--allow-empty', '--quiet', '-m', message]);
}

function assertGone(cwd, path) {
  assert.equal(git(cwd, ['ls-files', '--', path]).trim(), '');
  assert.throws(() => lstatSync(join(cwd, path)), { code: 'ENOENT' });
}

test.after(() => {
  for (const cwd of fixtures.splice(0)) rmSync(cwd, { recursive: true, force: true });
});

test('every dev-only path is removed when tracked, absent, or ignored/untracked', () => {
  for (const path of DEV_ONLY_PATHS) {
    for (const mode of ['tracked', 'absent', 'ignored']) {
      const cwd = fixture();
      if (mode === 'tracked') {
        createPath(cwd, path);
        commit(cwd);
      } else if (mode === 'ignored') {
        createPath(cwd, path);
        writeFileSync(join(cwd, '.gitignore'), `${path}${path === '_archive' || path === '.research' || path === '.githooks' ? '/' : ''}\n`);
        commit(cwd, 'ignore fixture');
      } else {
        commit(cwd, 'empty fixture');
      }

      stripDevOnly({ cwd });
      assertGone(cwd, path);
    }
  }
});

test('all six paths and .github leftovers are absent from index and disk together', () => {
  const cwd = fixture();
  for (const path of DEV_ONLY_PATHS) createPath(cwd, path);
  commit(cwd);
  stripDevOnly({ cwd });
  assert.equal(git(cwd, ['ls-files', '--', ...DEV_ONLY_PATHS]).trim(), '');
  for (const path of DEV_ONLY_PATHS) assertGone(cwd, path);
});

test('modify/delete merge conflict resolves as intended dev-only deletion', () => {
  const cwd = fixture();
  write(join(cwd, '_archive', 'development.txt'), 'base');
  write(join(cwd, 'shared.txt'), 'base');
  commit(cwd, 'base');
  git(cwd, ['checkout', '--quiet', '-b', 'dev']);
  write(join(cwd, '_archive', 'development.txt'), 'dev change');
  commit(cwd, 'dev change');
  git(cwd, ['checkout', '--quiet', 'main']);
  git(cwd, ['rm', '-r', '-q', '_archive']);
  commit(cwd, 'main removed development material');
  git(cwd, ['merge', '--no-ff', '--no-commit', 'dev'], true);

  assert.notEqual(git(cwd, ['diff', '--name-only', '--diff-filter=U']).trim(), '');
  stripDevOnly({ cwd });
  assert.equal(git(cwd, ['diff', '--name-only', '--diff-filter=U']).trim(), '');
  assertGone(cwd, '_archive');
});

test('dangling file and directory symlinks are removed and checked with lstat', (t) => {
  const cwd = fixture();
  commit(cwd, 'empty fixture');
  try {
    symlinkSync(join(cwd, 'missing-file-target'), join(cwd, '.main.gitignore'));
    symlinkSync(join(cwd, 'missing-directory-target'), join(cwd, '_archive'), 'dir');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      t.skip('Windows symlink privilege unavailable; Linux CI runs this fixture without skipping');
      return;
    }
    throw error;
  }

  stripDevOnly({ cwd });
  assertGone(cwd, '.main.gitignore');
  assertGone(cwd, '_archive');
});

test('git rm failure propagates before filesystem removal or success continuation', () => {
  const cwd = fixture();
  let removed = false;
  let succeeded = false;
  const commands = [];
  assert.throws(() => stripDevOnly({
    cwd,
    runGit(args) {
      commands.push(args);
      if (args[0] === 'rm') throw new Error('injected git rm failure');
      return '';
    },
    remove() { removed = true; },
    log() { succeeded = true; },
  }), /injected git rm failure/);
  assert.equal(removed, false);
  assert.equal(succeeded, false);
  assert.equal(commands.some((args) => args[0] === 'commit'), false);
});

test('filesystem removal failure propagates without index verification or success continuation', () => {
  const cwd = fixture();
  let verified = false;
  let succeeded = false;
  const commands = [];
  assert.throws(() => stripDevOnly({
    cwd,
    runGit(args) {
      commands.push(args);
      if (args[0] === 'ls-files') verified = true;
      return '';
    },
    remove() { throw new Error('injected rmSync failure'); },
    log() { succeeded = true; },
  }), /injected rmSync failure/);
  assert.equal(verified, false);
  assert.equal(succeeded, false);
  assert.equal(commands.some((args) => args[0] === 'commit'), false);
});

test('lstat-visible leftovers fail closed when removal is ineffective', () => {
  const cwd = fixture();
  symlinkSync(join(cwd, 'missing-target'), join(cwd, '.main.gitignore'));
  assert.throws(() => stripDevOnly({ cwd, remove() {} }), /leftover|remains|still present/i);
});

test('package test runs both Vitest and the disposable git fixtures', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /vitest run/);
  assert.match(pkg.scripts.test, /node --test scripts\/strip-dev-only\.test\.mjs/);
});

test('workflow uses the helper, rejects ignored cleanup failures, and helper checks all paths', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/promote.yml'), 'utf8');
  const agents = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8');
  const helper = readFileSync(join(repoRoot, 'scripts/strip-dev-only.mjs'), 'utf8');
  assert.match(workflow, /node scripts\/strip-dev-only\.mjs/);
  assert.match(agents, /node scripts\/strip-dev-only\.mjs/);
  assert.doesNotMatch(workflow, /git rm -r -f -q _archive/);
  assert.doesNotMatch(workflow, /2>\/dev\/null \|\| true/);
  assert.match(helper, /ls-files/);
  assert.match(helper, /lstat/);
  for (const path of DEV_ONLY_PATHS) {
    assert.ok(helper.includes(path), `helper omits ${path}`);
  }
});
