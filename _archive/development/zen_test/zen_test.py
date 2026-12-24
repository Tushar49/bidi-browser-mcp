#!/usr/bin/env python3
"""Thin wrapper around the canonical PowerShell Zen test manager."""
from pathlib import Path
import subprocess
import sys


def main() -> int:
    script = Path(__file__).resolve().with_name("zen_test.ps1")
    try:
        result = subprocess.run(
            ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(script), *sys.argv[1:]],
            check=False,
        )
        return result.returncode
    except OSError as error:
        print(
            subprocess.list2cmdline([
                '{"ok":false,"error":{"code":"WRAPPER_FAILED","message":'
                + str(error).replace('"', '\\"')
                + '}}'
            ]),
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
