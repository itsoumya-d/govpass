import {
  reconcileOfflineSyncBatch,
  OfflineSyncError,
  type QueuedMutation,
  type ServerRecord,
  type SyncPolicyConfig,
} from '@/lib/offline-sync-queue';

const DEFAULT_CONFIG: SyncPolicyConfig = {
  conflictPolicy: 'quarantine_manual',
  maxAttempts: 3,
  maxPayloadBytes: 512,
  frameBudgetMs: 16,
};

function makeMutation(overrides: Partial<QueuedMutation> = {}): QueuedMutation {
  return {
    mutationId: 'm-1',
    entityId: 'task-10',
    operation: 'update',
    expectedVersion: 2,
    clientTimestampMs: 1000,
    attempts: 0,
    payload: { status: 'done' },
    ...overrides,
  };
}

describe('offline-sync-queue', () => {
  test('1. normal case applies valid updates, deduplicates retries, and conserves totals', async () => {
    const server: Record<string, ServerRecord> = {
      'task-10': { entityId: 'task-10', version: 2, serverTimestampMs: 900, data: { status: 'open' } },
    };
    const report = await reconcileOfflineSyncBatch(
      [
        makeMutation({ mutationId: 'm-1', expectedVersion: 2, clientTimestampMs: 1000 }),
        makeMutation({ mutationId: 'm-1', expectedVersion: 2, clientTimestampMs: 1001 }),
        makeMutation({ mutationId: 'm-2', entityId: 'task-11', operation: 'create', expectedVersion: 0, clientTimestampMs: 1002 }),
      ],
      server,
      DEFAULT_CONFIG
    );
    expect(report.applied).toBe(2);
    expect(report.deduplicated).toBe(1);
    expect(report.totalIn).toBe(3);
    expect(report.applied + report.deduplicated + report.quarantined + report.deadLettered + report.oversized).toBe(report.totalIn);
    expect(report.batchDigest).toMatch(/^[0-9a-f]{16}$/);
  });

  test('2. empty input rejects empty mutation batch', async () => {
    await expect(reconcileOfflineSyncBatch([], {}, DEFAULT_CONFIG)).rejects.toMatchObject({
      name: 'OfflineSyncError',
      code: 'EMPTY_INPUT',
    });
  });

  test('3. malformed input rejects invalid policy, maxAttempts, and negative version', async () => {
    await expect(
      reconcileOfflineSyncBatch([makeMutation()], {}, { ...DEFAULT_CONFIG, maxAttempts: 0 })
    ).rejects.toThrow(OfflineSyncError);
    await expect(
      reconcileOfflineSyncBatch([makeMutation({ expectedVersion: -1 })], {}, DEFAULT_CONFIG)
    ).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
  });

  test('4. boundary values enforce exact payload byte limit and retry ceiling', async () => {
    const exactPayload = { note: 'a'.repeat(501) };
    const exactLen = JSON.stringify(exactPayload).length;
    expect(exactLen).toBe(512);
    const exactReport = await reconcileOfflineSyncBatch(
      [makeMutation({ payload: exactPayload, attempts: 2 })],
      {},
      DEFAULT_CONFIG
    );
    expect(exactReport.applied).toBe(1);

    const overReport = await reconcileOfflineSyncBatch(
      [
        makeMutation({ mutationId: 'm-big', payload: { note: 'a'.repeat(502) }, attempts: 0 }),
        makeMutation({ mutationId: 'm-dead', attempts: 3 }),
      ],
      {},
      DEFAULT_CONFIG
    );
    expect(overReport.oversized).toBe(1);
    expect(overReport.deadLettered).toBe(1);
  });

  test('5. conflict policy quarantines stale writes and tracks frame-budget breaches', async () => {
    const server: Record<string, ServerRecord> = {
      'task-10': { entityId: 'task-10', version: 5, serverTimestampMs: 900, data: { status: 'locked' } },
    };
    const report = await reconcileOfflineSyncBatch(
      [
        makeMutation({ mutationId: 'm-stale', expectedVersion: 2 }),
        makeMutation({ mutationId: 'm-fresh', entityId: 'task-12', operation: 'create', expectedVersion: 0 }),
      ],
      server,
      DEFAULT_CONFIG,
      async (_m, ver) => ({ ok: true, durationMs: 22.5, newVersion: ver })
    );
    expect(report.quarantined).toBe(1);
    expect(report.applied).toBe(1);
    expect(report.frameBudgetBreaches).toBe(1);
    expect(report.outcomes.find((o) => o.mutationId === 'm-stale')?.reason).toContain('VERSION_CONFLICT');
  });

  test('6. transport failure surfaces SYNC_TRANSPORT_FAILED cleanly', async () => {
    await expect(
      reconcileOfflineSyncBatch([makeMutation()], {}, DEFAULT_CONFIG, async () => {
        throw new Error('network timeout');
      })
    ).rejects.toMatchObject({ code: 'SYNC_TRANSPORT_FAILED' });

    await expect(
      reconcileOfflineSyncBatch([makeMutation()], {}, DEFAULT_CONFIG, async () => ({
        ok: false,
        durationMs: 5,
        newVersion: 1,
      }))
    ).rejects.toMatchObject({ code: 'SYNC_TRANSPORT_FAILED' });
  });

  test('7. property invariant: batch digest is order-independent and conserves row count', async () => {
    const m1 = makeMutation({ mutationId: 'm-a', entityId: 'e-1', expectedVersion: 0, clientTimestampMs: 100 });
    const m2 = makeMutation({ mutationId: 'm-b', entityId: 'e-2', expectedVersion: 0, clientTimestampMs: 200 });
    const a = await reconcileOfflineSyncBatch([m1, m2], {}, DEFAULT_CONFIG);
    const b = await reconcileOfflineSyncBatch([m2, m1], {}, DEFAULT_CONFIG);
    expect(a.batchDigest).toBe(b.batchDigest);
    expect(a.applied + a.deduplicated + a.quarantined + a.deadLettered + a.oversized).toBe(a.totalIn);
  });
});
