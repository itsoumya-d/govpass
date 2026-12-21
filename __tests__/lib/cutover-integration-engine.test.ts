import {
  CutoverBatchInput,
  CutoverIntegrationError,
  evaluatePhasedCutover,
  UpstreamAgencyClient,
} from '../../lib/cutover-integration-engine';

describe('PhasedCutoverIntegrationEngine', () => {
  const healthyClient: UpstreamAgencyClient = {
    checkStatus: async (recordId: string) => ({ ok: true, agencyRef: `AG-${recordId}` }),
  };

  const baseBatch: CutoverBatchInput = {
    phaseId: 'phase-2-canary',
    canaryWeightBps: 2500,
    maxMismatchBps: 500,
    circuitBreakerThreshold: 2,
    records: [
      { recordId: 'rec-001', legacyDigest: 'a1b2c3d4', targetDigest: 'a1b2c3d4', amountCents: 12000 },
      { recordId: 'rec-002', legacyDigest: 'e5f6a7b8', targetDigest: 'e5f6a7b8', amountCents: 4500 },
      { recordId: 'rec-003', legacyDigest: '99887766', targetDigest: '99887766', amountCents: 300 },
      { recordId: 'rec-004', legacyDigest: '11223344', targetDigest: '11223344', amountCents: 8900 },
    ],
  };

  it('1. normal case: reconciles clean phased cutover and emits deterministic audit digest', async () => {
    const first = await evaluatePhasedCutover(baseBatch, healthyClient);
    const second = await evaluatePhasedCutover(baseBatch, healthyClient);

    expect(first.decision).toBe('PROMOTE');
    expect(first.matchedCount).toBe(4);
    expect(first.mismatchedCount).toBe(0);
    expect(first.fallbackCount).toBe(0);
    expect(first.mismatchBps).toBe(0);
    expect(first.circuitOpen).toBe(false);
    expect(first.auditDigest).toMatch(/^[0-9a-f]{16}$/);
    expect(first.auditDigest).toBe(second.auditDigest);
  });

  it('2. empty input: rejects blank phaseId, empty records list, or missing upstream client', async () => {
    await expect(
      evaluatePhasedCutover({ ...baseBatch, phaseId: '   ' }, healthyClient),
    ).rejects.toMatchObject({ name: 'CutoverIntegrationError', code: 'EMPTY_INPUT' });

    await expect(
      evaluatePhasedCutover({ ...baseBatch, records: [] }, healthyClient),
    ).rejects.toThrow(CutoverIntegrationError);

    await expect(
      evaluatePhasedCutover(baseBatch, null as unknown as UpstreamAgencyClient),
    ).rejects.toMatchObject({ code: 'EMPTY_INPUT' });
  });

  it('3. malformed input: rejects invalid canary bps, non-integer amounts, and duplicate recordIds', async () => {
    await expect(
      evaluatePhasedCutover({ ...baseBatch, canaryWeightBps: 10001 }, healthyClient),
    ).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });

    await expect(
      evaluatePhasedCutover(
        {
          ...baseBatch,
          records: [{ recordId: 'rec-1', legacyDigest: 'abc', targetDigest: 'abc', amountCents: 12.5 }],
        },
        healthyClient,
      ),
    ).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });

    await expect(
      evaluatePhasedCutover(
        {
          ...baseBatch,
          records: [baseBatch.records[0], baseBatch.records[0]],
        },
        healthyClient,
      ),
    ).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
  });

  it('4. boundary value: promotes at exact maxMismatchBps and holds rollback at +1 bps above cap', async () => {
    const exactBoundary: CutoverBatchInput = {
      phaseId: 'phase-boundary',
      canaryWeightBps: 10000,
      maxMismatchBps: 2500,
      circuitBreakerThreshold: 3,
      records: [
        { recordId: 'b-1', legacyDigest: 'aaa', targetDigest: 'bbb', amountCents: 100 },
        { recordId: 'b-2', legacyDigest: 'ccc', targetDigest: 'ccc', amountCents: 100 },
        { recordId: 'b-3', legacyDigest: 'ddd', targetDigest: 'ddd', amountCents: 100 },
        { recordId: 'b-4', legacyDigest: 'eee', targetDigest: 'eee', amountCents: 100 },
      ],
    };

    const atLimit = await evaluatePhasedCutover(exactBoundary, healthyClient);
    expect(atLimit.mismatchBps).toBe(2500);
    expect(atLimit.decision).toBe('PROMOTE');

    const overLimit = await evaluatePhasedCutover(
      { ...exactBoundary, maxMismatchBps: 2499 },
      healthyClient,
    );
    expect(overLimit.mismatchBps).toBe(2500);
    expect(overLimit.decision).toBe('HOLD_ROLLBACK');
  });

  it('5. dependency failure: trips circuit breaker cleanly and redacts secrets in upstream errors', async () => {
    let calls = 0;
    const flakyClient: UpstreamAgencyClient = {
      checkStatus: async (recordId: string) => {
        calls += 1;
        if (calls <= 2) {
          throw new Error(`timeout calling partner https://api.agency.sg?token=supersecret-123 for ${recordId}`);
        }
        return { ok: true, agencyRef: `AG-${recordId}` };
      },
    };

    const result = await evaluatePhasedCutover(baseBatch, flakyClient);
    expect(result.circuitOpen).toBe(true);
    expect(result.decision).toBe('DEGRADED_HOLD');
    expect(result.fallbackCount).toBe(4);
    expect(calls).toBe(2);
    expect(result.sanitizedErrors[0]).toContain('[REDACTED]');
    expect(result.sanitizedErrors[0]).not.toContain('supersecret-123');
  });

  it('6. property invariant: conservation totalRecords === matched + mismatched + fallback holds across outcomes', async () => {
    const mixedClient: UpstreamAgencyClient = {
      checkStatus: async (recordId: string) =>
        recordId === 'rec-003' ? { ok: false } : { ok: true, agencyRef: recordId },
    };

    const mixedBatch: CutoverBatchInput = {
      ...baseBatch,
      circuitBreakerThreshold: 5,
      records: [
        baseBatch.records[0],
        { ...baseBatch.records[1], targetDigest: 'diff9999' },
        baseBatch.records[2],
        baseBatch.records[3],
      ],
    };

    const res = await evaluatePhasedCutover(mixedBatch, mixedClient);
    expect(res.totalRecords).toBe(mixedBatch.records.length);
    expect(res.matchedCount + res.mismatchedCount + res.fallbackCount).toBe(res.totalRecords);
    expect(res.decision).toBe('HOLD_ROLLBACK');
  });
});
