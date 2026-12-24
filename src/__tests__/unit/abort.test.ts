import { describe, expect, it } from 'vitest';
import { abortableSleep, linkedAbortSignals, throwIfAborted } from '../../utils/abort.js';

describe('abort utilities', () => {
  it('does nothing without an aborted signal and throws CANCELLED with details when aborted', () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();
    expect(() => throwIfAborted(new AbortController().signal)).not.toThrow();
    const controller = new AbortController();
    controller.abort();
    expect(() => throwIfAborted(controller.signal, { method: 'input.performActions', outcome: 'unknown' })).toThrowError(
      expect.objectContaining({
        code: 'CANCELLED',
        details: { method: 'input.performActions', outcome: 'unknown' },
      })
    );
  });

  it('sleeps normally and rejects promptly when aborted during sleep', async () => {
    await expect(abortableSleep(1)).resolves.toBeUndefined();
    const controller = new AbortController();
    const started = Date.now();
    const sleeping = abortableSleep(10_000, controller.signal);
    controller.abort();
    await expect(sleeping).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('rejects immediately for a pre-aborted sleep', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(abortableSleep(1, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('links independent signals and detaches all listeners on dispose', () => {
    const first = new AbortController();
    const second = new AbortController();
    const linked = linkedAbortSignals([first.signal, second.signal]);
    expect(linked.signal?.aborted).toBe(false);
    first.abort();
    expect(linked.signal?.aborted).toBe(true);
    linked.dispose();

    const third = new AbortController();
    const fourth = new AbortController();
    const detached = linkedAbortSignals([third.signal, fourth.signal]);
    detached.dispose();
    third.abort();
    expect(detached.signal?.aborted).toBe(false);
  });

  it('returns an empty optional signal when no inputs exist', () => {
    const linked = linkedAbortSignals([]);
    expect(linked.signal).toBeUndefined();
    expect(() => linked.dispose()).not.toThrow();
  });
});
