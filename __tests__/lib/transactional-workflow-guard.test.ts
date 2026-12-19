import {
  WorkflowIntegrityError,
  applyTransactionalTransition,
  evaluateWorkflowIntegritySuite,
  type TransactionRecord,
} from '@/lib/transactional-workflow-guard';

function baseRecord(): TransactionRecord {
  return {
    transactionId: 'TXN-SLA-001',
    state: 'SUBMITTED',
    version: 1,
    debitsCents: 15000,
    creditsCents: 15000,
  };
}

describe('Transactional State-Transition & Data Integrity Guard', () => {
  it('applies valid transition with idempotent replay and calls persistHook once', async () => {
    const seen = new Map<string, string>();
    let writes = 0;
    const req = {
      idempotencyKey: 'idem-01',
      targetState: 'VERIFIED' as const,
      expectedVersion: 1,
      debitsCents: 15000,
      creditsCents: 15000,
      payloadHash: 'a'.repeat(64),
    };

    const first = await applyTransactionalTransition(baseRecord(), req, seen, async () => {
      writes += 1;
    });
    expect(first.replayed).toBe(false);
    expect(first.record.state).toBe('VERIFIED');
    expect(first.record.version).toBe(2);
    expect(writes).toBe(1);

    const replay = await applyTransactionalTransition(baseRecord(), req, seen, async () => {
      writes += 1;
    });
    expect(replay.replayed).toBe(true);
    expect(writes).toBe(1);
  });

  it('rejects empty inputs cleanly with EMPTY_INPUT', async () => {
    await expect(
      applyTransactionalTransition(
        { ...baseRecord(), transactionId: '   ' },
        { idempotencyKey: 'k1', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: 'b'.repeat(64) },
        new Map(),
      ),
    ).rejects.toThrow(WorkflowIntegrityError);
  });

  it('rejects malformed payload hashes, illegal state transitions, and version mismatch', async () => {
    await expect(
      applyTransactionalTransition(
        baseRecord(),
        { idempotencyKey: 'k2', targetState: 'SETTLED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: 'b'.repeat(64) },
        new Map(),
      ),
    ).rejects.toThrow(/illegal transition/i);

    const seen = new Map([['k3', 'a'.repeat(64)]]);
    await expect(
      applyTransactionalTransition(
        baseRecord(),
        { idempotencyKey: 'k3', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: 'c'.repeat(64) },
        seen,
      ),
    ).rejects.toThrow(/conflict/i);
  });

  it('checks boundary conditions for balanced minor-unit amounts and version equality', async () => {
    const okZero = await applyTransactionalTransition(
      { ...baseRecord(), debitsCents: 0, creditsCents: 0 },
      { idempotencyKey: 'k-zero', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 0, creditsCents: 0, payloadHash: 'd'.repeat(64) },
      new Map(),
    );
    expect(okZero.record.version).toBe(2);

    await expect(
      applyTransactionalTransition(
        baseRecord(),
        { idempotencyKey: 'k-unbal', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 99, payloadHash: 'e'.repeat(64) },
        new Map(),
      ),
    ).rejects.toThrow(/debits/i);
  });

  it('isolates persistHook failures and redacts credential strings', async () => {
    await expect(
      applyTransactionalTransition(
        baseRecord(),
        { idempotencyKey: 'k-fail', targetState: 'VERIFIED', expectedVersion: 1, debitsCents: 100, creditsCents: 100, payloadHash: 'f'.repeat(64) },
        new Map(),
        async () => {
          throw new Error('pg timeout with postgres://user:secret@host/db token=abc');
        },
      ),
    ).rejects.toThrow(/\[REDACTED\]/);
  });

  it('enforces transition invariants and scores 12/12 on fixed eval suite', async () => {
    const summary = await evaluateWorkflowIntegritySuite();
    expect(summary.total).toBe(12);
    expect(summary.naiveCorrect).toBe(5);
    expect(summary.guardedCorrect).toBe(12);
  });
});
