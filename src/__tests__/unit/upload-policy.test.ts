import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../config.js';
import { validateUploadFiles } from '../../tools/upload-policy.js';

const fixtures: string[] = [];

function fixtureRoot(): string {
  mkdirSync(resolve('.temp'), { recursive: true });
  const root = mkdtempSync(join(resolve('.temp'), 'upload-policy-'));
  fixtures.push(root);
  return root;
}

function config(roots: readonly string[], allowUpload = '1') {
  return loadConfig({
    BIDI_ALLOW_UPLOAD: allowUpload,
    BIDI_UPLOAD_ROOTS: roots.join(';'),
  });
}

function expectInvalid(configValue: ReturnType<typeof loadConfig>, files: readonly string[], code: string): void {
  try {
    validateUploadFiles(configValue, files, true);
    throw new Error('expected upload validation to fail');
  } catch (error) {
    expect(error).toMatchObject({ code });
    const output = JSON.stringify((error as { toJSON?: () => unknown }).toJSON?.() ?? String(error));
    for (const file of files) {
      expect(output).not.toContain(file);
    }
  }
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('upload policy', () => {
  it('returns validated real paths for nested regular files', () => {
    const root = fixtureRoot();
    mkdirSync(join(root, 'nested'));
    const file = join(root, 'nested', 'upload.txt');
    writeFileSync(file, 'upload-content-sentinel');

    expect(validateUploadFiles(config([root]), [file], true)).toEqual([realpathSync(file)]);
  });

  it('rejects disabled approval, empty roots, and non-loopback sessions', () => {
    const root = fixtureRoot();
    const file = join(root, 'upload.txt');
    writeFileSync(file, 'content');
    expectInvalid(config([root], '0'), [file], 'UNSUPPORTED');
    expectInvalid(config([]), [file], 'UNSUPPORTED');
    expect(() => validateUploadFiles(loadConfig({
      BIDI_ALLOW_UPLOAD: '1',
      BIDI_UPLOAD_ROOTS: root,
      BIDI_ALLOW_REMOTE: '1',
    }), [file], false)).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED' }));
  });

  it('rejects sibling-prefix and dot-dot escapes without echoing paths', () => {
    const base = fixtureRoot();
    const root = join(base, 'trusted');
    const sibling = join(base, 'trusted-sibling');
    mkdirSync(root);
    mkdirSync(sibling);
    const siblingFile = join(sibling, 'outside.txt');
    const parentFile = join(base, 'parent.txt');
    writeFileSync(siblingFile, 'outside');
    writeFileSync(parentFile, 'outside');

    expectInvalid(config([root]), [siblingFile], 'INVALID_ARGUMENT');
    expectInvalid(config([root]), [join(root, '..', 'parent.txt')], 'INVALID_ARGUMENT');
  });

  it('rejects missing files, directories, and invalid roots', () => {
    const root = fixtureRoot();
    expectInvalid(config([root]), [join(root, 'missing.txt')], 'INVALID_ARGUMENT');
    expectInvalid(config([root]), [root], 'INVALID_ARGUMENT');
    const fileRoot = join(root, 'not-a-directory.txt');
    writeFileSync(fileRoot, 'content');
    expectInvalid(config([fileRoot]), [fileRoot], 'INVALID_CONFIG');
  });

  it.runIf(process.platform !== 'win32')('rejects non-regular inputs', () => {
    const root = fixtureRoot();
    expectInvalid(config([root, '/dev']), ['/dev/null'], 'INVALID_ARGUMENT');
  });

  it('rejects a symlink or junction that escapes the trusted root', () => {
    const base = fixtureRoot();
    const root = join(base, 'trusted');
    const outside = join(base, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'escape.txt'), 'outside');
    symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

    expectInvalid(config([root]), [join(root, 'link', 'escape.txt')], 'INVALID_ARGUMENT');
  });

  it('rejects an escaping dangling link without following it into a socket', () => {
    const root = fixtureRoot();
    symlinkSync(
      join(root, 'missing-target'),
      join(root, 'dangling'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    expectInvalid(config([root]), [join(root, 'dangling', 'file.txt')], 'INVALID_ARGUMENT');
  });
});
