import { BiDiClient } from './connection/bidi-client.js';
import { endpointAllowed } from './connection/browser-discovery.js';
import {
  deleteRecoveryRecordIfMatch,
  readExactRecoveryRecord,
} from './session/recovery-store.js';
import type {
  CliCommand,
  Config,
  RecoveryApproval,
  RecoveryCliResult,
} from './types.js';
import { ActionableError, toActionableError } from './utils/errors.js';

export interface RecoveryClient {
  connect(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export interface RecoveryCommandOptions {
  readonly config: Config;
  readonly approval: RecoveryApproval;
  readonly signal?: AbortSignal;
  readonly clientFactory?: (url: string, timeoutMs: number) => RecoveryClient;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

export function parseRecoveryArgs(argv: readonly string[]): CliCommand {
  if (argv.length === 0) {
    return { kind: 'stdio' };
  }
  if (argv[0] !== 'recover') {
    throw new ActionableError('INVALID_ARGUMENT', `Unknown command: ${argv[0]}.`);
  }
  let endpoint: string | undefined;
  let sessionId: string | undefined;
  let approve = false;
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--approve') {
      if (approve) {
        throw new ActionableError('INVALID_ARGUMENT', '--approve may be supplied only once.');
      }
      approve = true;
      continue;
    }
    if (arg === '--endpoint' || arg === '--session-id') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new ActionableError('INVALID_ARGUMENT', `${arg} requires a value.`);
      }
      if (arg === '--endpoint') {
        if (endpoint !== undefined) {
          throw new ActionableError('INVALID_ARGUMENT', '--endpoint may be supplied only once.');
        }
        endpoint = value;
      } else {
        if (sessionId !== undefined) {
          throw new ActionableError('INVALID_ARGUMENT', '--session-id may be supplied only once.');
        }
        sessionId = value;
      }
      index += 1;
      continue;
    }
    throw new ActionableError('INVALID_ARGUMENT', `Unknown recovery argument: ${arg}.`);
  }
  if (endpoint === undefined || sessionId === undefined || !approve) {
    throw new ActionableError(
      'INVALID_ARGUMENT',
      'recover requires --endpoint <ws-endpoint> --session-id <id> --approve.'
    );
  }
  return { kind: 'recover', approval: { endpoint, sessionId, approve: true } };
}

function signalExitCode(signal: AbortSignal | undefined): 130 | 143 | undefined {
  if (signal?.aborted !== true) {
    return undefined;
  }
  return signal.reason === 'SIGTERM' ? 143 : 130;
}

async function bounded<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error: unknown, value?: T): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) {
        resolve(value as T);
      } else {
        reject(error);
      }
    };
    const onAbort = (): void => {
      finish(new ActionableError('CANCELLED', 'Operator cancelled recovery.'));
    };
    const timer = setTimeout(() => {
      finish(new ActionableError('TIMEOUT', 'Recovery operation exceeded its deadline.'));
    }, timeoutMs);
    if (signal?.aborted === true) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
    work.then(
      (value) => finish(undefined, value),
      (error: unknown) => finish(error)
    );
  });
}

export async function runRecoveryCommand(
  options: RecoveryCommandOptions
): Promise<RecoveryCliResult> {
  const { config, approval, signal } = options;
  const timeoutMs = Math.min(config.timeoutMs, 5_000);
  const clientFactory =
    options.clientFactory ??
    ((url: string): RecoveryClient => new BiDiClient({ url, timeoutMs }));
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  const stderr = options.stderr ?? ((line: string) => console.error(line));
  let client: RecoveryClient | undefined;
  let ended = false;
  let endDispatched = false;
  let recordRemoved = false;
  let failure: unknown;

  try {
    const record = readExactRecoveryRecord(config.tempDir, approval);
    if (!endpointAllowed(config, record.endpoint)) {
      throw new ActionableError('INVALID_ARGUMENT', 'Recovery endpoint is not allowed by configuration.');
    }
    if (signal?.aborted === true) {
      throw new ActionableError('CANCELLED', 'Operator cancelled recovery before dialing.');
    }
    const parsed = new URL(record.endpoint);
    const recoveryUrl = `${parsed.protocol}//${parsed.host}/session/${record.sessionId}`;
    client = clientFactory(recoveryUrl, timeoutMs);
    await bounded(client.connect(), timeoutMs, signal);
    if (signalExitCode(signal) !== undefined) {
      throw new ActionableError('CANCELLED', 'Operator cancelled recovery.');
    }
    endDispatched = true;
    await bounded(client.request('session.end', {}), timeoutMs, signal);
    ended = true;
    recordRemoved = deleteRecoveryRecordIfMatch(config.tempDir, record);
    if (!recordRemoved) {
      failure = new ActionableError(
        'SESSION_FAILED',
        'session.end was acknowledged, but the exact recovery record could not be removed.'
      );
    }
  } catch (error) {
    const actionable = toActionableError(error);
    if (actionable.message.includes('Unexpected server response: 404')) {
      failure = new ActionableError(
        'UNSUPPORTED',
        'This browser has no dedicated recovery socket for the persisted session.',
        {
          cause: error,
          fix: 'Keep the record. End the owning session through browser controls, or restart only a disposable browser when it is safe. BiDi-only orphans cannot be ended by this CLI.',
          details: { outcome: 'unknown' },
        }
      );
    } else {
      failure = error;
    }
  }

  if (client !== undefined) {
    try {
      await bounded(client.close(), timeoutMs, signal);
    } catch (error) {
      failure ??= error;
    }
  }

  if (failure !== undefined) {
    const actionable = toActionableError(failure);
    const exitCode =
      signalExitCode(signal) ??
      (actionable.code === 'INVALID_ARGUMENT' || actionable.code === 'INVALID_CONFIG' ? 2 : 1);
    const outcome =
      endDispatched && !ended
        ? 'unknown'
        : actionable.details?.outcome === 'unknown'
          ? 'unknown'
          : undefined;
    const result: RecoveryCliResult = {
      exitCode,
      ended,
      recordRemoved,
      ...(outcome === 'unknown' ? { outcome } : {}),
    };
    stderr(
      JSON.stringify({
        ok: false,
        action: 'recover',
        error: {
          ...actionable.toJSON(),
          details: { ...actionable.details, ...result },
        },
      })
    );
    return result;
  }

  stdout(
    JSON.stringify({
      ok: true,
      action: 'recover',
      data: { ended: true, recordRemoved: true },
    })
  );
  return { exitCode: 0, ended: true, recordRemoved: true };
}
