import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../config.js';
import { parseRecoveryArgs, runRecoveryCommand } from '../../recovery-cli.js';
import { persistRecoveryRecord, recoveryRecordPath } from '../../session/recovery-store.js';
import { BiDiClient } from '../../connection/bidi-client.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';
import type { RecoveryApproval, RecoveryRecord } from '../../types.js';

const endpoint = 'ws://127.0.0.1:9444/session';
const approval: RecoveryApproval = { endpoint, sessionId: 'session-A_1', approve: true };

function approvalOf(record: RecoveryRecord): RecoveryApproval {
  return { ...record, approve: true };
}

describe('operator recovery CLI', () => {
  let temp = '';

  afterEach(() => {
    if (temp !== '') rmSync(temp, { recursive: true, force: true });
    temp = '';
  });

  function setup(record: RecoveryRecord = approval, timeout = '25') {
    temp = mkdtempSync(join(tmpdir(), 'bidi-recovery-cli-'));
    persistRecoveryRecord(temp, record);
    return loadConfig({ BIDI_TEMP_DIR: temp, BIDI_TIMEOUT: timeout });
  }

  it('parses stdio and exact recovery arguments and rejects invalid usage', () => {
    expect(parseRecoveryArgs([])).toEqual({ kind: 'stdio' });
    expect(
      parseRecoveryArgs([
        'recover',
        '--endpoint',
        endpoint,
        '--session-id',
        approval.sessionId,
        '--approve',
      ])
    ).toEqual({ kind: 'recover', approval });
    for (const args of [
      ['recover'],
      ['recover', '--endpoint', endpoint],
      ['recover', '--endpoint', endpoint, '--session-id', approval.sessionId],
      ['recover', '--endpoint', endpoint, '--session-id', approval.sessionId, '--approve', '--approve'],
      ['unknown'],
    ]) {
      expect(() => parseRecoveryArgs(args)).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT' })
      );
    }
  });

  it('revalidates the exact record, targets only the dedicated URL, and exits 0 after exact deletion', async () => {
    const config = setup();
    const urls: string[] = [];
    const stdout: string[] = [];
    const result = await runRecoveryCommand({
      config,
      approval,
      clientFactory: (url) => {
        urls.push(url);
        return {
          connect: async () => undefined,
          request: async () => ({}),
          close: async () => undefined,
        };
      },
      stdout: (line) => stdout.push(line),
    });

    expect(result).toEqual({ exitCode: 0, ended: true, recordRemoved: true });
    expect(urls).toEqual([`ws://127.0.0.1:9444/session/${approval.sessionId}`]);
    expect(existsSync(recoveryRecordPath(temp, endpoint, approval.sessionId))).toBe(false);
    expect(JSON.parse(stdout[0])).toMatchObject({ ok: true, action: 'recover' });
  });

  it('fails validation before dialing on missing records and disallowed endpoints', async () => {
    temp = mkdtempSync(join(tmpdir(), 'bidi-recovery-validation-'));
    const config = loadConfig({ BIDI_TEMP_DIR: temp, BIDI_TIMEOUT: '10' });
    let dialed = false;
    const clientFactory = () => {
      dialed = true;
      throw new Error('must not dial');
    };
    expect(
      await runRecoveryCommand({ config, approval, clientFactory })
    ).toMatchObject({ exitCode: 2, ended: false, recordRemoved: false });

    const remote = { endpoint: 'ws://example.com/session', sessionId: 'remote-1' };
    persistRecoveryRecord(temp, remote);
    expect(
      await runRecoveryCommand({ config, approval: approvalOf(remote), clientFactory })
    ).toMatchObject({ exitCode: 2, ended: false, recordRemoved: false });
    expect(dialed).toBe(false);
  });

  it('preserves the record and reports unknown outcome when session.end fails', async () => {
    const config = setup();
    const result = await runRecoveryCommand({
      config,
      approval,
      clientFactory: () => ({
        connect: async () => undefined,
        request: async () => {
          throw new Error('end failed');
        },
        close: async () => undefined,
      }),
    });
    expect(result).toEqual({ exitCode: 1, ended: false, recordRemoved: false, outcome: 'unknown' });
    expect(existsSync(recoveryRecordPath(temp, endpoint, approval.sessionId))).toBe(true);
  });

  it('does not delete a successive record when ending the approved session', async () => {
    const next = { endpoint, sessionId: 'session-B_1' };
    const config = setup();
    persistRecoveryRecord(temp, next);
    const urls: string[] = [];
    const result = await runRecoveryCommand({
      config,
      approval,
      clientFactory: (url) => {
        urls.push(url);
        return {
          connect: async () => undefined,
          request: async () => ({}),
          close: async () => undefined,
        };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(urls).toEqual([`ws://127.0.0.1:9444/session/${approval.sessionId}`]);
    expect(existsSync(recoveryRecordPath(temp, next.endpoint, next.sessionId))).toBe(true);
  });

  it('leaves B’s live mock session and record untouched when recovering A', async () => {
    const aServer = new MockBiDiServer();
    const bServer = new MockBiDiServer();
    const aUrl = await aServer.start();
    const bUrl = await bServer.start();
    const record = { endpoint: aUrl, sessionId: 'session-A_1' };
    const config = setup(record);
    const bClient = new BiDiClient({ url: bUrl, timeoutMs: 100 });
    try {
      await bClient.connect();
      const created = await bClient.request('session.new', { capabilities: {} }, { mutation: true });
      const bSessionId = created.sessionId as string;
      persistRecoveryRecord(temp, { endpoint: bUrl, sessionId: bSessionId });

      const result = await runRecoveryCommand({ config, approval: approvalOf(record) });
      expect(result).toEqual({ exitCode: 0, ended: true, recordRemoved: true });
      await expect(bClient.request('session.status', {}, { mutation: false })).resolves.toMatchObject({
        ready: false,
      });
      expect(existsSync(recoveryRecordPath(temp, bUrl, bSessionId))).toBe(true);
    } finally {
      await bClient.close();
      await aServer.stop();
      await bServer.stop();
    }
  });

  it('reports ended but record removal failure without calling it unknown', async () => {
    const config = setup();
    const result = await runRecoveryCommand({
      config,
      approval,
      clientFactory: () => ({
        connect: async () => undefined,
        request: async () => {
          rmSync(recoveryRecordPath(temp, endpoint, approval.sessionId), { force: true });
          return {};
        },
        close: async () => undefined,
      }),
    });
    expect(result).toEqual({ exitCode: 1, ended: true, recordRemoved: false });
  });

  it('reports UNSUPPORTED and preserves the record when the dedicated socket does not exist', async () => {
    const config = setup();
    const stderr: string[] = [];
    const result = await runRecoveryCommand({
      config,
      approval,
      clientFactory: () => ({
        connect: async () => {
          throw new Error('Unexpected server response: 404');
        },
        request: async () => ({}),
        close: async () => undefined,
      }),
      stderr: (line) => stderr.push(line),
    });
    expect(result).toEqual({ exitCode: 1, ended: false, recordRemoved: false, outcome: 'unknown' });
    expect(existsSync(recoveryRecordPath(temp, endpoint, approval.sessionId))).toBe(true);
    expect(JSON.parse(stderr[0]).error).toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('aborts before dialing with SIGINT and never starts a client', async () => {
    const config = setup();
    const controller = new AbortController();
    controller.abort('SIGINT');
    let dialed = false;
    const result = await runRecoveryCommand({
      config,
      approval,
      signal: controller.signal,
      clientFactory: () => {
        dialed = true;
        throw new Error('must not dial');
      },
    });
    expect(result).toEqual({ exitCode: 130, ended: false, recordRemoved: false });
    expect(dialed).toBe(false);
  });

  it('aborts while connecting without dispatching session.end', async () => {
    const config = setup();
    const controller = new AbortController();
    let requests = 0;
    const result = await runRecoveryCommand({
      config,
      approval,
      signal: controller.signal,
      clientFactory: () => ({
        connect: () => {
          controller.abort('SIGTERM');
          return new Promise<void>(() => {});
        },
        request: async () => {
          requests += 1;
          return {};
        },
        close: async () => undefined,
      }),
    });
    expect(result).toEqual({ exitCode: 143, ended: false, recordRemoved: false });
    expect(requests).toBe(0);
  });

  it('does not dispatch session.end when cancelled at the connect boundary', async () => {
    const config = setup();
    const controller = new AbortController();
    let requests = 0;
    const result = await runRecoveryCommand({
      config,
      approval,
      signal: controller.signal,
      clientFactory: () => ({
        connect: () => ({
          then: (resolve: () => void) => {
            resolve();
            controller.abort('SIGINT');
          },
        }) as unknown as Promise<void>,
        request: async () => {
          requests += 1;
          return {};
        },
        close: async () => undefined,
      }),
    });
    expect(result).toEqual({ exitCode: 130, ended: false, recordRemoved: false });
    expect(requests).toBe(0);
  });

  it('aborts a pending session.end with SIGTERM and preserves the record', async () => {
    const config = setup();
    const controller = new AbortController();
    const resultPromise = runRecoveryCommand({
      config,
      approval,
      signal: controller.signal,
      clientFactory: () => ({
        connect: async () => undefined,
        request: () => {
          controller.abort('SIGTERM');
          return new Promise<Record<string, unknown>>(() => {});
        },
        close: async () => undefined,
      }),
    });
    const result = await resultPromise;
    expect(result).toEqual({ exitCode: 143, ended: false, recordRemoved: false, outcome: 'unknown' });
    expect(existsSync(recoveryRecordPath(temp, endpoint, approval.sessionId))).toBe(true);
  });

  it('bounds startup and close deadlines', async () => {
    const config = setup();
    const started = Date.now();
    const startup = await runRecoveryCommand({
      config,
      approval,
      clientFactory: () => ({
        connect: () => new Promise<void>(() => {}),
        request: async () => ({}),
        close: async () => undefined,
      }),
    });
    expect(startup.exitCode).toBe(1);
    expect(Date.now() - started).toBeLessThan(500);

    const closed = await runRecoveryCommand({
      config,
      approval,
      clientFactory: () => ({
        connect: async () => undefined,
        request: async () => ({}),
        close: () => new Promise<void>(() => {}),
      }),
    });
    expect(closed).toEqual({ exitCode: 1, ended: true, recordRemoved: true });
    expect(existsSync(recoveryRecordPath(temp, endpoint, approval.sessionId))).toBe(false);
  });

  it('returns the signal exit code when cancellation occurs during close', async () => {
    const config = setup();
    const controller = new AbortController();
    const result = await runRecoveryCommand({
      config,
      approval,
      signal: controller.signal,
      clientFactory: () => ({
        connect: async () => undefined,
        request: async () => ({}),
        close: () => new Promise<void>((resolve) => {
          setTimeout(() => {
            controller.abort('SIGTERM');
            resolve();
          }, 10);
        }),
      }),
    });
    expect(result).toEqual({ exitCode: 143, ended: true, recordRemoved: true });
  });

  it('contains no MCP server or stdio setup in the recovery module', () => {
    const source = readFileSync(join(process.cwd(), 'src/recovery-cli.ts'), 'utf8');
    expect(source).not.toContain('createServer');
    expect(source).not.toContain('StdioServerTransport');
    expect(source).not.toContain('SessionManager');
  });
});
