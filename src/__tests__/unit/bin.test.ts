import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../../bin.js';

const endpoint = 'ws://127.0.0.1:9444/session';

describe('bin recovery command boundary', () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  it('handles recovery before createServer or StdioServerTransport', async () => {
    let approval: unknown;
    process.exitCode = 0;
    await main(
      ['recover', '--endpoint', endpoint, '--session-id', 'session-A_1', '--approve'],
      {
        recover: async (options) => {
          approval = options.approval;
          return { exitCode: 0, ended: true, recordRemoved: true };
        },
        createServer: () => {
          throw new Error('createServer must not run during recovery');
        },
        createTransport: () => {
          throw new Error('StdioServerTransport must not run during recovery');
        },
      }
    );
    expect(approval).toEqual({ endpoint, sessionId: 'session-A_1', approve: true });
    expect(process.exitCode).toBe(0);
  });

  it('returns usage exit 2 without creating server or transport', async () => {
    process.exitCode = 0;
    await main(['unknown'], {
      recover: async () => {
        throw new Error('recover must not run for invalid arguments');
      },
      createServer: () => {
        throw new Error('createServer must not run for invalid arguments');
      },
      createTransport: () => {
        throw new Error('StdioServerTransport must not run for invalid arguments');
      },
    });
    expect(process.exitCode).toBe(2);
  });

  it('propagates recovery exit codes without stdio setup', async () => {
    process.exitCode = 0;
    await main(
      ['recover', '--endpoint', endpoint, '--session-id', 'session-A_1', '--approve'],
      {
        recover: async () => ({ exitCode: 143, ended: false, recordRemoved: false, outcome: 'unknown' }),
        createServer: () => {
          throw new Error('createServer must not run during recovery');
        },
        createTransport: () => {
          throw new Error('StdioServerTransport must not run during recovery');
        },
      }
    );
    expect(process.exitCode).toBe(143);
  });
});
