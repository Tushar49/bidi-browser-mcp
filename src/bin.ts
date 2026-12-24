#!/usr/bin/env node
/**
 * CLI entry point: boot the MCP server over stdio.
 * The shebang must stay on line 1 and use LF line endings.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, VERSION } from './index.js';
import { loadConfig } from './config.js';
import {
  parseRecoveryArgs,
  runRecoveryCommand,
} from './recovery-cli.js';
import type { RecoveryCommandOptions } from './recovery-cli.js';
import type { RecoveryCliResult } from './types.js';
import { formatError } from './utils/errors.js';
import { abortableSleep } from './utils/abort.js';

export interface BinDependencies {
  readonly recover?: (
    options: RecoveryCommandOptions
  ) => Promise<RecoveryCliResult>;
  readonly createServer?: typeof createServer;
  readonly createTransport?: () => StdioServerTransport;
  /** Process termination seam; production uses process.exit. */
  readonly exit?: (code: number) => void;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  dependencies: BinDependencies = {}
): Promise<void> {
  let command: ReturnType<typeof parseRecoveryArgs>;
  try {
    command = parseRecoveryArgs(argv);
  } catch (error) {
    console.error(`Invalid recovery arguments: ${formatError(error)}`);
    process.exitCode = 2;
    return;
  }

  if (command.kind === 'recover') {
    const controller = new AbortController();
    const onSigInt = (): void => controller.abort('SIGINT');
    const onSigTerm = (): void => controller.abort('SIGTERM');
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    try {
      const recover = dependencies.recover ?? runRecoveryCommand;
      const result = await recover({
        config: loadConfig(),
        approval: command.approval,
        signal: controller.signal,
      });
      process.exitCode = result.exitCode;
    } catch (error) {
      console.error(`Recovery failed: ${formatError(error)}`);
      process.exitCode = 2;
    } finally {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    }
    return;
  }

  const serverFactory = dependencies.createServer ?? createServer;
  const transportFactory = dependencies.createTransport ?? (() => new StdioServerTransport());
  const { server, session } = serverFactory();
  const transport = transportFactory();
  await server.connect(transport);
  console.error(`bidi-browser-mcp v${VERSION} ready (stdio)`);

  // One absolute deadline covers session cleanup, transport close, and process
  // termination. Stdio handles cannot keep an abandoned server alive.
  let shuttingDown = false;
  const exit = dependencies.exit ?? ((code: number) => process.exit(code));
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const timeoutMs = loadConfig().shutdownTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const cleanup = typeof session.shutdown === 'function'
      ? session.shutdown()
      : session.disconnect().then(
          () => ({ outcome: 'ended' as const }),
          () => ({ outcome: 'unknown' as const })
        );
    let finished = false;
    const finish = (code: number): void => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      const resources = Promise.allSettled([server.close(), transport.close()]);
      void Promise.race([
        resources,
        abortableSleep(Math.max(0, deadline - Date.now())),
      ]).finally(() => exit(code));
    };
    const timer = setTimeout(() => finish(1), timeoutMs);
    void cleanup.then(
      (result) => finish(result.outcome === 'ended' ? 0 : 1),
      (error: unknown) => {
        console.error(`Shutdown failed: ${formatError(error)}`);
        finish(1);
      }
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGHUP', shutdown);
  process.stdin.once('close', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    // Code + fix, not just the message: a startup failure must be actionable.
    console.error(`bidi-browser-mcp failed to start: ${formatError(error)}`);
    process.exit(1);
  });
}
