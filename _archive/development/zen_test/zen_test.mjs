#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const result = spawnSync(
  'pwsh',
  ['-NoProfile', '-NonInteractive', '-File', join(here, 'zen_test.ps1'), ...process.argv.slice(2)],
  { stdio: 'inherit' },
);

if (result.error) {
  console.error(JSON.stringify({ ok: false, error: { code: 'WRAPPER_FAILED', message: result.error.message } }));
  process.exit(1);
}
process.exit(result.status ?? 1);
