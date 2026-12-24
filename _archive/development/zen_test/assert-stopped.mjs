import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';

/** Independently prove no profile-matching Zen process or listener remains. */
export async function assertNoManagedZen({ profilePath, port = 9444, attempts = 150 }) {
  let processCheck;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    processCheck = spawnSync('pwsh', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$processes = @(Get-CimInstance Win32_Process -Filter \"Name = 'zen.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:BIDI_TEST_PROFILE, [System.StringComparison]::OrdinalIgnoreCase) }); $listeners = @(Get-NetTCPConnection -LocalPort $env:BIDI_TEST_PORT -State Listen -ErrorAction SilentlyContinue); Write-Output \"processes=$($processes.Count) listeners=$($listeners.Count) pids=$($processes.ProcessId -join ',')\"; if ($processes.Count -ne 0 -or $listeners.Count -ne 0) { exit 1 }",
    ], {
      env: { ...process.env, BIDI_TEST_PROFILE: profilePath, BIDI_TEST_PORT: String(port) },
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (processCheck.status === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(processCheck?.status, 0, `profile-matching process or listener remains: ${processCheck?.stdout ?? ''}`);

  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve) => probe.close(resolve));
}
