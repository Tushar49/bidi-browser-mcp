import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { Config } from '../types.js';
import { ActionableError } from '../utils/errors.js';

/** Validate every path synchronously before any browser command is issued. */
export function validateUploadFiles(
  config: Config,
  candidates: readonly string[],
  loopbackConnection: boolean
): string[] {
  if (!config.allowUpload || config.uploadRoots.length === 0) {
    throw new ActionableError(
      'UNSUPPORTED',
      'interact.upload requires BIDI_ALLOW_UPLOAD=1 and nonempty BIDI_UPLOAD_ROOTS.',
      { fix: 'Configure operator-approved trusted roots, then retry. Agent confirmation is not approval.' }
    );
  }
  if (!loopbackConnection) {
    throw new ActionableError(
      'UNSUPPORTED',
      'interact.upload requires a loopback browser session.',
      { fix: 'Use a loopback BiDi endpoint. BIDI_ALLOW_REMOTE does not relax upload policy.' }
    );
  }
  if (candidates.length === 0) {
    throw invalidFiles();
  }

  const roots = config.uploadRoots.map((root) => {
    try {
      const realRoot = realpathSync(root);
      if (!statSync(realRoot).isDirectory()) {
        throw new Error('not a directory');
      }
      return realRoot;
    } catch {
      throw new ActionableError(
        'INVALID_CONFIG',
        'Every BIDI_UPLOAD_ROOTS entry must be an existing directory.',
        { fix: 'Correct or remove invalid trusted-root entries; no trusted path is included in this error.' }
      );
    }
  });

  return candidates.map((candidate) => {
    try {
      if (!isAbsolute(candidate)) {
        throw new Error('not absolute');
      }
      const realFile = realpathSync(candidate);
      if (!statSync(realFile).isFile()) {
        throw new Error('not a regular file');
      }
      if (!roots.some((root) => containedBy(root, realFile))) {
        throw new Error('outside trusted roots');
      }
      return realFile;
    } catch {
      throw invalidFiles();
    }
  });
}

function containedBy(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function invalidFiles(): ActionableError {
  return new ActionableError(
    'INVALID_ARGUMENT',
    'Upload candidates must be existing regular files inside BIDI_UPLOAD_ROOTS.',
    { fix: 'Use absolute paths beneath a trusted root. Missing, outside, non-regular, and escaping-link targets are rejected.' }
  );
}
