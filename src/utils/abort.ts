import { ActionableError } from './errors.js';

export function throwIfAborted(
  signal: AbortSignal | undefined,
  details?: Record<string, unknown>
): void {
  if (signal?.aborted === true) {
    throw new ActionableError('CANCELLED', 'The operation was cancelled.', {
      details,
    });
  }
}

export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ActionableError('CANCELLED', 'The wait was cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface LinkedAbortSignals {
  readonly signal?: AbortSignal;
  dispose(): void;
}

export function linkedAbortSignals(
  signals: readonly (AbortSignal | undefined)[]
): LinkedAbortSignals {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 0) {
    return { dispose: () => undefined };
  }
  if (present.length === 1) {
    return { signal: present[0], dispose: () => undefined };
  }

  const controller = new AbortController();
  const listeners = new Map<AbortSignal, () => void>();
  for (const signal of present) {
    const onAbort = (): void => controller.abort();
    listeners.set(signal, onAbort);
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const [signal, listener] of listeners) {
        signal.removeEventListener('abort', listener);
      }
      listeners.clear();
    },
  };
}
