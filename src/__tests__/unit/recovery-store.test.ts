import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteRecoveryRecordIfMatch,
  persistRecoveryRecord,
  readExactRecoveryRecord,
  recoveryRecordPath,
} from '../../session/recovery-store.js';

const endpointA = 'ws://127.0.0.1:9444/session';
const endpointB = 'ws://127.0.0.1:9555/session';
const recordA = { endpoint: endpointA, sessionId: 'session-A_1' };
const recordB = { endpoint: endpointB, sessionId: 'session-B_1' };

describe('recovery store', () => {
  let temp = '';

  afterEach(() => {
    if (temp !== '') rmSync(temp, { recursive: true, force: true });
    temp = '';
  });

  it('validates endpoint/session ids and derives independent per-session paths', () => {
    temp = mkdtempSync(join(tmpdir(), 'bidi-recovery-path-'));
    const a = recoveryRecordPath(temp, recordA.endpoint, recordA.sessionId);
    const b = recoveryRecordPath(temp, recordB.endpoint, recordB.sessionId);
    const nextA = recoveryRecordPath(temp, recordA.endpoint, 'session-A_2');
    expect(a).not.toBe(b);
    expect(a).not.toBe(nextA);
    expect(a).toContain(join('recovery', a.split(/[\\/]recovery[\\/]/)[1].split(/[\\/]/)[0], recordA.sessionId + '.json'));
    expect(() => recoveryRecordPath(temp, 'file:///tmp/session', 'abc')).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' })
    );
    expect(() => recoveryRecordPath(temp, endpointA, '../other')).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' })
    );
    expect(() => recoveryRecordPath(temp, endpointA, 'a/b')).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' })
    );
  });

  it('atomically persists and rereads only the exact record without temp leftovers', () => {
    temp = mkdtempSync(join(tmpdir(), 'bidi-recovery-write-'));
    persistRecoveryRecord(temp, recordA);
    const file = recoveryRecordPath(temp, recordA.endpoint, recordA.sessionId);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(recordA);
    expect(readExactRecoveryRecord(temp, { ...recordA, approve: true })).toEqual(recordA);
    const directory = join(temp, 'recovery');
    const files = readdirSync(directory, { recursive: true }).filter((entry) =>
      String(entry).endsWith('.tmp')
    );
    expect(files).toHaveLength(0);
  });

  it('isolates endpoints and successive sessions on one endpoint', () => {
    temp = mkdtempSync(join(tmpdir(), 'bidi-recovery-isolation-'));
    const nextA = { endpoint: endpointA, sessionId: 'session-A_2' };
    persistRecoveryRecord(temp, recordA);
    persistRecoveryRecord(temp, recordB);
    persistRecoveryRecord(temp, nextA);

    expect(readExactRecoveryRecord(temp, { ...recordA, approve: true })).toEqual(recordA);
    expect(readExactRecoveryRecord(temp, { ...recordB, approve: true })).toEqual(recordB);
    expect(readExactRecoveryRecord(temp, { ...nextA, approve: true })).toEqual(nextA);
    expect(deleteRecoveryRecordIfMatch(temp, recordA)).toBe(true);
    expect(existsSync(recoveryRecordPath(temp, recordA.endpoint, recordA.sessionId))).toBe(false);
    expect(existsSync(recoveryRecordPath(temp, recordB.endpoint, recordB.sessionId))).toBe(true);
    expect(existsSync(recoveryRecordPath(temp, nextA.endpoint, nextA.sessionId))).toBe(true);
  });

  it('fails closed for missing, mismatched, malformed, and tampered records', () => {
    temp = mkdtempSync(join(tmpdir(), 'bidi-recovery-invalid-'));
    expect(() => readExactRecoveryRecord(temp, { ...recordA, approve: true })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' })
    );

    persistRecoveryRecord(temp, recordA);
    expect(() =>
      readExactRecoveryRecord(temp, { endpoint: endpointA, sessionId: 'other', approve: true })
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    const file = recoveryRecordPath(temp, recordA.endpoint, recordA.sessionId);
    writeFileSync(file, '{not-json');
    expect(() => readExactRecoveryRecord(temp, { ...recordA, approve: true })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    );

    writeFileSync(file, JSON.stringify({ endpoint: endpointB, sessionId: recordA.sessionId }));
    expect(() => readExactRecoveryRecord(temp, { ...recordA, approve: true })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' })
    );
    expect(deleteRecoveryRecordIfMatch(temp, recordA)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });
});
