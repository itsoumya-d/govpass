export type WorkflowState =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'VERIFIED'
  | 'RECONCILE_HOLD'
  | 'SETTLED'
  | 'CANCELLED';

export type IntegrityErrorCode =
  | 'EMPTY_INPUT'
  | 'MALFORMED_INPUT'
  | 'ILLEGAL_TRANSITION'
  | 'INTEGRITY_CONFLICT'
  | 'STORE_FAILURE';

export class WorkflowIntegrityError extends Error {
  constructor(
    public readonly code: IntegrityErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'WorkflowIntegrityError';
  }
}

export interface TransactionRecord {
  transactionId: string;
  state: WorkflowState;
  version: number;
  debitsCents: number;
  creditsCents: number;
}

export interface TransitionCommand {
  idempotencyKey: string;
  targetState: WorkflowState;
  expectedVersion: number;
  debitsCents: number;
  creditsCents: number;
  payloadHash: string;
}

export interface TransitionOutcome {
  record: TransactionRecord;
  replayed: boolean;
}

const ALLOWED_TRANSITIONS: Record<WorkflowState, ReadonlySet<WorkflowState>> = {
  DRAFT: new Set<WorkflowState>(['SUBMITTED', 'CANCELLED']),
  SUBMITTED: new Set<WorkflowState>(['VERIFIED', 'RECONCILE_HOLD', 'CANCELLED']),
  VERIFIED: new Set<WorkflowState>(['SETTLED', 'RECONCILE_HOLD']),
  RECONCILE_HOLD: new Set<WorkflowState>(['VERIFIED', 'CANCELLED']),
  SETTLED: new Set<WorkflowState>(),
  CANCELLED: new Set<WorkflowState>(),
};

const SHA256_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /(?:postgres:\/\/[^\s]+|token=[^\s]+|bearer\s+[^\s]+|secret=[^\s]+)/gi;

function redact(raw: string): string {
  return raw.replace(SECRET_RE, '[REDACTED]');
}

export async function applyTransactionalTransition(
  current: TransactionRecord,
  command: TransitionCommand,
  idempotencyStore: Map<string, string>,
  persistHook?: (nextRecord: TransactionRecord) => Promise<void>,
): Promise<TransitionOutcome> {
  if (!current || !command || !(idempotencyStore instanceof Map)) {
    throw new WorkflowIntegrityError('EMPTY_INPUT', 'current record, command, and store are required');
  }
  if (!current.transactionId?.trim() || !command.idempotencyKey?.trim()) {
    throw new WorkflowIntegrityError('EMPTY_INPUT', 'transactionId and idempotencyKey must be non-empty');
  }
  if (!SHA256_RE.test(command.payloadHash)) {
    throw new WorkflowIntegrityError('MALFORMED_INPUT', 'payloadHash must be a 64-char hex digest');
  }
  if (!Number.isInteger(current.version) || current.version < 0 || !Number.isInteger(command.expectedVersion)) {
    throw new WorkflowIntegrityError('MALFORMED_INPUT', 'version fields must be non-negative integers');
  }
  if (
    !Number.isInteger(command.debitsCents) ||
    !Number.isInteger(command.creditsCents) ||
    command.debitsCents < 0 ||
    command.creditsCents < 0
  ) {
    throw new WorkflowIntegrityError('MALFORMED_INPUT', 'debitsCents and creditsCents must be non-negative integers');
  }
  if (command.debitsCents !== command.creditsCents) {
    throw new WorkflowIntegrityError('INTEGRITY_CONFLICT', 'debits must equal credits');
  }

  const key = command.idempotencyKey.trim();
  const recordedHash = idempotencyStore.get(key);
  if (recordedHash !== undefined) {
    if (recordedHash !== command.payloadHash) {
      throw new WorkflowIntegrityError('INTEGRITY_CONFLICT', 'idempotency key reused with conflicting payloadHash');
    }
    return {
      record: { ...current, state: command.targetState, version: current.version + 1 },
      replayed: true,
    };
  }

  if (command.expectedVersion !== current.version) {
    throw new WorkflowIntegrityError(
      'INTEGRITY_CONFLICT',
      `expected version ${command.expectedVersion} does not match ${current.version}`,
    );
  }
  const allowed = ALLOWED_TRANSITIONS[current.state];
  if (!allowed || !allowed.has(command.targetState)) {
    throw new WorkflowIntegrityError(
      'ILLEGAL_TRANSITION',
      `illegal transition ${current.state} -> ${command.targetState}`,
    );
  }

  const nextRecord: TransactionRecord = {
    transactionId: current.transactionId.trim(),
    state: command.targetState,
    version: current.version + 1,
    debitsCents: command.debitsCents,
    creditsCents: command.creditsCents,
  };

  if (persistHook) {
    try {
      await persistHook(nextRecord);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new WorkflowIntegrityError('STORE_FAILURE', redact(msg));
    }
  }
  idempotencyStore.set(key, command.payloadHash);
  return { record: nextRecord, replayed: false };
}

export async function evaluateWorkflowIntegritySuite(): Promise<{
  total: number;
  naiveCorrect: number;
  guardedCorrect: number;
}> {
  const h = 'a'.repeat(64);
  const cases: Array<{ rec: TransactionRecord; cmd: TransitionCommand; store?: Map<string, string>; expected: boolean }> = [
    { rec: { transactionId: 'T1', state: 'DRAFT', version: 0, debitsCents: 100, creditsCents: 100 }, cmd: { idempotencyKey: 'e1', targetState: 'SUBMITTED', expectedVersion: 0, debitsCents: 100, creditsCents: 100, payloadHash: h }, expected: true },
    { rec: { transactionId: 'T2', state: 'SUBMITTED', version: 1, debitsCents: 200, creditsCents: 200 }, cmd: { idempotencyKey: 'e2', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 200, creditsCents: 200, payloadHash: h }, expected: true },
    { rec: { transactionId: 'T3', state: 'VERIFIED', version: 2, debitsCents: 0, creditsCents: 0 }, cmd: { idempotencyKey: 'e3', targetState: 'SETTLED', expectedVersion: 2, debitsCents: 0, creditsCents: 0, payloadHash: h }, expected: true },
    { rec: { transactionId: 'T4', state: 'RECONCILE_HOLD', version: 3, debitsCents: 500, creditsCents: 500 }, cmd: { idempotencyKey: 'e4', targetState: 'VERIFIED', expectedVersion: 3, debitsCents: 500, creditsCents: 500, payloadHash: h }, expected: true },
    { rec: { transactionId: 'T5', state: 'DRAFT', version: 0, debitsCents: 100, creditsCents: 100 }, cmd: { idempotencyKey: 'e5', targetState: 'SETTLED', expectedVersion: 0, debitsCents: 100, creditsCents: 100, payloadHash: h }, expected: false },
    { rec: { transactionId: 'T6', state: 'SETTLED', version: 4, debitsCents: 100, creditsCents: 100 }, cmd: { idempotencyKey: 'e6', targetState: 'VERIFIED', expectedVersion: 4, debitsCents: 100, creditsCents: 100, payloadHash: h }, expected: false },
    { rec: { transactionId: 'T7', state: 'SUBMITTED', version: 2, debitsCents: 100, creditsCents: 100 }, cmd: { idempotencyKey: 'e7', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: h }, expected: false },
    { rec: { transactionId: 'T8', state: 'SUBMITTED', version: 1, debitsCents: 100, creditsCents: 90 }, cmd: { idempotencyKey: 'e8', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 90, payloadHash: h }, expected: false },
    { rec: { transactionId: 'T9', state: 'SUBMITTED', version: 1, debitsCents: 100, creditsCents: 100 }, cmd: { idempotencyKey: 'e9', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: 'bad' }, expected: false },
    { rec: { transactionId: 'T10', state: 'SUBMITTED', version: 1, debitsCents: 100, creditsCents: 100 }, cmd: { idempotencyKey: 'e10', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: 'b'.repeat(64) }, store: new Map([['e10', h]]), expected: false },
    { rec: { transactionId: 'T11', state: 'CANCELLED', version: 2, debitsCents: 0, creditsCents: 0 }, cmd: { idempotencyKey: 'e11', targetState: 'SUBMITTED', expectedVersion: 2, debitsCents: 0, creditsCents: 0, payloadHash: h }, expected: false },
    { rec: { transactionId: 'T12', state: 'VERIFIED', version: 1, debitsCents: -1, creditsCents: -1 }, cmd: { idempotencyKey: 'e12', targetState: 'SETTLED', expectedVersion: 1, debitsCents: -1, creditsCents: -1, payloadHash: h }, expected: false },
  ];

  let naiveCorrect = 0;
  let guardedCorrect = 0;
  for (const item of cases) {
    const naiveAllowed = item.rec.state !== item.cmd.targetState && item.rec.state !== 'SETTLED';
    if (naiveAllowed === item.expected) naiveCorrect += 1;

    let guardedAllowed = false;
    try {
      await applyTransactionalTransition(item.rec, item.cmd, item.store ?? new Map());
      guardedAllowed = true;
    } catch {
      guardedAllowed = false;
    }
    if (guardedAllowed === item.expected) guardedCorrect += 1;
  }
  return { total: cases.length, naiveCorrect, guardedCorrect };
}
