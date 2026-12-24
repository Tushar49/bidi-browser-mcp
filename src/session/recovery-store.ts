import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RecoveryApproval, RecoveryRecord } from '../types.js';
import { ActionableError } from '../utils/errors.js';

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function canonicalEndpoint(endpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new ActionableError('INVALID_ARGUMENT', 'Recovery endpoint must be an absolute WebSocket URL.');
  }
  if (
    (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    parsed.hostname === ''
  ) {
    throw new ActionableError(
      'INVALID_ARGUMENT',
      'Recovery endpoint must be an absolute ws:// or wss:// URL without credentials or a fragment.'
    );
  }
  return parsed.toString();
}

function validatedSessionId(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new ActionableError(
      'INVALID_ARGUMENT',
      'Recovery session id must contain only letters, digits, underscores, and hyphens (1–128 characters).'
    );
  }
  return sessionId;
}

export function recoveryRecordPath(tempDir: string, endpoint: string, sessionId: string): string {
  const canonical = canonicalEndpoint(endpoint);
  const id = validatedSessionId(sessionId);
  const endpointHash = createHash('sha256').update(canonical).digest('hex');
  return join(tempDir, 'recovery', endpointHash, `${id}.json`);
}

export function persistRecoveryRecord(tempDir: string, record: RecoveryRecord): void {
  const canonical = canonicalEndpoint(record.endpoint);
  const id = validatedSessionId(record.sessionId);
  const file = recoveryRecordPath(tempDir, canonical, id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const persisted: RecoveryRecord = { endpoint: canonical, sessionId: id };
  try {
    writeFileSync(temp, JSON.stringify(persisted), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readExactRecoveryRecord(
  tempDir: string,
  approval: RecoveryApproval
): RecoveryRecord {
  const canonical = canonicalEndpoint(approval.endpoint);
  const id = validatedSessionId(approval.sessionId);
  const file = recoveryRecordPath(tempDir, canonical, id);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      throw new ActionableError('INVALID_ARGUMENT', 'The exact per-session recovery record does not exist.');
    }
    throw new ActionableError('INVALID_CONFIG', 'The per-session recovery record is unreadable or malformed.', {
      cause: error,
    });
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as RecoveryRecord).endpoint !== canonical ||
    (parsed as RecoveryRecord).sessionId !== id
  ) {
    throw new ActionableError(
      'INVALID_ARGUMENT',
      'The recovery record does not match the approved endpoint and session id.'
    );
  }
  return { endpoint: canonical, sessionId: id };
}

export function deleteRecoveryRecordIfMatch(tempDir: string, record: RecoveryRecord): boolean {
  try {
    readExactRecoveryRecord(tempDir, { ...record, approve: true });
    rmSync(recoveryRecordPath(tempDir, record.endpoint, record.sessionId));
    return true;
  } catch {
    return false;
  }
}
