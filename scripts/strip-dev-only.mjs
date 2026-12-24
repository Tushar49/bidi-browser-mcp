#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { lstatSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEV_ONLY_PATHS = Object.freeze([
  '_archive',
  '.research',
  '.githooks',
  '.main.gitignore',
  '.github/AGENTS.md',
  '.github/copilot-instructions.md',
]);

/** Remove dev-only paths, then prove both index and disk invariants. */
export function stripDevOnly(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const runGit = options.runGit ?? ((args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const remove = options.remove ?? ((path) => rmSync(path, {
    recursive: true,
    force: true,
  }));
  const inspect = options.inspect ?? lstatSync;
  const log = options.log ?? (() => {});

  runGit(['rm', '-r', '-f', '-q', '--ignore-unmatch', '--', ...DEV_ONLY_PATHS]);
  for (const path of DEV_ONLY_PATHS) remove(resolve(cwd, path));

  const tracked = String(runGit(['ls-files', '--', ...DEV_ONLY_PATHS])).trim();
  if (tracked !== '') {
    throw new Error(`Dev-only paths remain tracked: ${tracked}`);
  }
  for (const path of DEV_ONLY_PATHS) {
    try {
      inspect(resolve(cwd, path));
      throw new Error(`Dev-only path remains on disk: ${path}`);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        throw error;
      }
    }
  }
  log('Dev-only paths removed; index and disk checks passed.');
}

const invoked = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  try {
    stripDevOnly({ log: console.log });
  } catch (error) {
    console.error(`Dev-only cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
