import {
  aggregateLedgerStream,
  verifyFeatureReleaseContract,
  runComplianceRollupEvalSuite,
  type LedgerEventRecord,
  type FeatureReleaseContract,
} from '@/lib/streaming-compliance-aggregator';

async function* streamFrom(items: LedgerEventRecord[]): AsyncIterable<LedgerEventRecord> {
  for (const item of items) {
    yield item;
  }
}

const VALID_CONTRACT: FeatureReleaseContract = {
  featureId: 'emissions-dashboard-v2',
  schemaVersion: '2026-01',
  paginationLimit: 50,
  maxPaginationLimit: 100,
  p95LatencyBudgetMs: 180,
  maxAllowedLatencyMs: 250,
  healthEndpoint: 'https://api.example.internal/health?token=sk-secret-999',
};

describe('Bounded Streaming Compliance Aggregator & Release Contract Gate', () => {
  it('aggregates bounded streams cleanly with integer grams and deduplicates eventIds', async () => {
    const events: LedgerEventRecord[] = [
      { eventId: 'e1', orgId: 'org-1', scope: 1, quantity: 2, unit: 'kg', emissionsGrams: 4_500 },
      { eventId: 'e1', orgId: 'org-1', scope: 1, quantity: 2, unit: 'kg', emissionsGrams: 4_500 },
      { eventId: 'e2', orgId: 'org-1', scope: 2, quantity: 10, unit: 'kwh', emissionsGrams: 3_200 },
      { eventId: 'e3', orgId: 'org-1', scope: 3, quantity: 5, unit: 'kg', emissionsGrams: 1_300 },
    ];
    const summary = await aggregateLedgerStream(streamFrom(events), { maxUniqueBuckets: 10, maxSeenEvents: 100 });
    expect(summary.totalProcessed).toBe(3);
    expect(summary.duplicateSkipped).toBe(1);
    expect(summary.buckets['org-1']?.totalGrams).toBe(9_000);
    expect(summary.buckets['org-1']?.scope1Grams).toBe(4_500);
    expect(summary.peakBucketCount).toBe(1);
  });

  it('rejects empty streams and empty contract identifiers cleanly', async () => {
    await expect(
      aggregateLedgerStream(streamFrom([]), { maxUniqueBuckets: 10, maxSeenEvents: 100 }),
    ).rejects.toThrow(/empty stream/i);

    await expect(
      verifyFeatureReleaseContract({ ...VALID_CONTRACT, featureId: '  ' }),
    ).rejects.toThrow(/featureId/i);
  });

  it('rejects malformed float grams, negative quantities, and missing units', async () => {
    const floatRec: LedgerEventRecord[] = [
      { eventId: 'e1', orgId: 'org-1', scope: 1, quantity: 1, unit: 'kg', emissionsGrams: 12.75 },
    ];
    await expect(
      aggregateLedgerStream(streamFrom(floatRec), { maxUniqueBuckets: 10, maxSeenEvents: 100 }),
    ).rejects.toThrow(/integer/i);

    const negRec: LedgerEventRecord[] = [
      { eventId: 'e1', orgId: 'org-1', scope: 1, quantity: -1, unit: 'kg', emissionsGrams: 100 },
    ];
    await expect(
      aggregateLedgerStream(streamFrom(negRec), { maxUniqueBuckets: 10, maxSeenEvents: 100 }),
    ).rejects.toThrow(/non-negative/i);
  });

  it('enforces exact boundaries on bucket ceiling, pagination limits, and latency budget', async () => {
    const tenOrgs: LedgerEventRecord[] = Array.from({ length: 10 }, (_, idx) => ({
      eventId: `e-${idx}`,
      orgId: `org-${idx}`,
      scope: 1 as const,
      quantity: 1,
      unit: 'kg' as const,
      emissionsGrams: 500,
    }));
    const atLimit = await aggregateLedgerStream(streamFrom(tenOrgs), { maxUniqueBuckets: 10, maxSeenEvents: 50 });
    expect(atLimit.peakBucketCount).toBe(10);

    const elevenOrgs: LedgerEventRecord[] = [
      ...tenOrgs,
      { eventId: 'e-10', orgId: 'org-10', scope: 1, quantity: 1, unit: 'kg', emissionsGrams: 500 },
    ];
    await expect(
      aggregateLedgerStream(streamFrom(elevenOrgs), { maxUniqueBuckets: 10, maxSeenEvents: 50 }),
    ).rejects.toThrow(/bucket limit/i);

    const edgePass = await verifyFeatureReleaseContract({ ...VALID_CONTRACT, paginationLimit: 100, p95LatencyBudgetMs: 250 });
    expect(edgePass.status).toBe('PASS');
    expect(edgePass.redactedEndpoint).not.toContain('sk-secret-999');

    const overPagination = await verifyFeatureReleaseContract({ ...VALID_CONTRACT, paginationLimit: 101 });
    expect(overPagination.status).toBe('FAIL');
    expect(overPagination.violations).toContain('UNBOUNDED_PAGINATION_LIMIT');
  });

  it('captures upstream dependency timeouts and failing health probes clearly', async () => {
    const failedProbe = await verifyFeatureReleaseContract(VALID_CONTRACT, {
      probeFn: async () => {
        throw new Error('PostgreSQL pool timeout 503');
      },
    });
    expect(failedProbe.status).toBe('FAIL');
    expect(failedProbe.violations).toContain('DEPENDENCY_PROBE_FAILED');
    expect(failedProbe.errorMessage).toMatch(/PostgreSQL pool timeout 503/);
  });

  it('enforces conservation and zero unbounded rollups across a 12-case eval suite', async () => {
    const okEv: LedgerEventRecord = { eventId: 'e1', orgId: 'o1', scope: 1, quantity: 1, unit: 'kg', emissionsGrams: 1000 };
    const cases: Array<{ name: string; events: LedgerEventRecord[]; maxBuckets: number; contract: FeatureReleaseContract; expected: 'PASS' | 'FAIL' }> = [
      { name: 'clean-scope-1', events: [okEv], maxBuckets: 5, contract: VALID_CONTRACT, expected: 'PASS' },
      { name: 'clean-page-edge', events: [okEv], maxBuckets: 5, contract: { ...VALID_CONTRACT, paginationLimit: 100 }, expected: 'PASS' },
      { name: 'clean-latency-edge', events: [okEv], maxBuckets: 5, contract: { ...VALID_CONTRACT, p95LatencyBudgetMs: 250 }, expected: 'PASS' },
      { name: 'clean-dedup', events: [okEv, okEv], maxBuckets: 5, contract: VALID_CONTRACT, expected: 'PASS' },
      { name: 'oom-array-limit', events: [okEv], maxBuckets: 5, contract: { ...VALID_CONTRACT, paginationLimit: 60000 }, expected: 'FAIL' },
      { name: 'latency-sla-breach', events: [okEv], maxBuckets: 5, contract: { ...VALID_CONTRACT, p95LatencyBudgetMs: 320 }, expected: 'FAIL' },
      { name: 'float-emissions', events: [{ ...okEv, emissionsGrams: 10.5 }], maxBuckets: 5, contract: VALID_CONTRACT, expected: 'FAIL' },
      { name: 'bucket-overflow', events: [okEv, { ...okEv, eventId: 'e2', orgId: 'o2' }], maxBuckets: 1, contract: VALID_CONTRACT, expected: 'FAIL' },
      { name: 'bad-http-endpoint', events: [okEv], maxBuckets: 5, contract: { ...VALID_CONTRACT, healthEndpoint: 'http://insecure.local' }, expected: 'FAIL' },
      { name: 'empty-events', events: [], maxBuckets: 5, contract: VALID_CONTRACT, expected: 'FAIL' },
      { name: 'missing-unit', events: [{ ...okEv, unit: '' as LedgerEventRecord['unit'] }], maxBuckets: 5, contract: VALID_CONTRACT, expected: 'FAIL' },
      { name: 'negative-qty', events: [{ ...okEv, quantity: -2 }], maxBuckets: 5, contract: VALID_CONTRACT, expected: 'FAIL' },
    ];
    const suite = await runComplianceRollupEvalSuite(cases);
    expect(suite.totalCases).toBe(12);
    expect(suite.naiveMatchedCount).toBeLessThan(suite.totalCases);
    expect(suite.governedMatchedCount).toBe(12);
    for (const r of suite.results) {
      expect(r.matched).toBe(true);
    }
  });
});
