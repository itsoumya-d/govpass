import {
  ArchitectureBlueprint,
  ArchitectureBlueprintError,
  benchmarkArchitectureBlueprintReview,
  evaluateBlueprintReviewSuite,
  reviewArchitectureProposal,
  SolutionProposal,
  validateArchitectureBlueprint,
} from '../../lib/architecture-blueprint-validator';

describe('ArchitectureBlueprintValidator', () => {
  const baseline: ArchitectureBlueprint = {
    blueprintId: 'bp-digital-core',
    revision: 'Rev-1',
    minAvailabilityPct: 99.9,
    maxP99LatencyMs: 250,
    components: [
      { componentId: 'gateway-api', ownerTeam: 'platform', dependencies: ['portfolio-core'], exposedInterfaces: ['/v1/allocations'] },
      { componentId: 'portfolio-core', ownerTeam: 'wealth', dependencies: [], exposedInterfaces: ['events.settled'] },
    ],
  };

  const validProposal: SolutionProposal = {
    proposalId: 'prop-101',
    targetBlueprintId: 'bp-digital-core',
    summaryNotes: 'Adds idempotent allocation endpoint mapped to gateway-api.',
    expectedAvailabilityPct: 99.95,
    expectedP99LatencyMs: 190,
    contracts: [
      { contractId: 'alloc-rest', transport: 'REST', authMode: 'OAUTH2', schemaVersion: '1.0.0', isMutating: true, idempotencyKeyHeader: 'Idempotency-Key' },
    ],
    traceabilityMatrix: [
      { requirementId: 'REQ-10', componentId: 'gateway-api', verificationTestId: 'test-alloc-idempotent', critical: true },
      { requirementId: 'REQ-11', componentId: 'portfolio-core', verificationTestId: 'test-ledger-commit', critical: true },
    ],
  };

  test('1. normal case: valid blueprint and aligned integration proposal pass APPROVED', () => {
    const compMap = validateArchitectureBlueprint(baseline);
    expect(compMap.size).toBe(2);
    const report = reviewArchitectureProposal(validProposal, baseline, () => true);
    expect(report.verdict).toBe('APPROVED');
    expect(report.traceabilityCoverage).toBe(1);
    expect(report.controlsPassed).toBe(4);
    expect(report.findings).toHaveLength(0);
    expect(report.blueprintDigest).toMatch(/^[0-9a-f]{16}$/);
  });

  test('2. empty input: empty blueprintId, components, traceabilityMatrix, or eval suite throws EMPTY_INPUT', () => {
    expect(() => validateArchitectureBlueprint({ ...baseline, blueprintId: '  ' })).toThrow(ArchitectureBlueprintError);
    expect(() => validateArchitectureBlueprint({ ...baseline, components: [] })).toThrow(/at least one component/i);
    expect(() => reviewArchitectureProposal({ ...validProposal, traceabilityMatrix: [] }, baseline)).toThrow(ArchitectureBlueprintError);
    expect(() => evaluateBlueprintReviewSuite([])).toThrow(/non-empty/i);
  });

  test('3. malformed input: non-finite NFRs, cyclic dependencies, and invalid authMode throw MALFORMED_INPUT', () => {
    expect(() => validateArchitectureBlueprint({ ...baseline, minAvailabilityPct: Number.NaN })).toThrow(/minAvailabilityPct/i);
    expect(() => validateArchitectureBlueprint({
      ...baseline,
      components: [
        { componentId: 'a', ownerTeam: 't1', dependencies: ['b'], exposedInterfaces: [] },
        { componentId: 'b', ownerTeam: 't2', dependencies: ['a'], exposedInterfaces: [] },
      ],
    })).toThrow(/Cyclic dependency/i);
    expect(() => reviewArchitectureProposal({
      ...validProposal,
      // @ts-expect-error runtime validation check
      contracts: [{ ...validProposal.contracts[0], authMode: 'NO_AUTH' }],
    }, baseline)).toThrow(/Invalid transport or authMode/i);
  });

  test('4. boundary values: enforces exact availability 99.9 floor, latency 250ms ceiling, and 100.0 max', () => {
    const atExact = reviewArchitectureProposal({ ...validProposal, expectedAvailabilityPct: 99.9, expectedP99LatencyMs: 250 }, baseline);
    expect(atExact.verdict).toBe('APPROVED');

    const overLatency = reviewArchitectureProposal({ ...validProposal, expectedP99LatencyMs: 251 }, baseline);
    expect(overLatency.verdict).toBe('REVISIONS_REQUIRED');
    expect(overLatency.findings[0].code).toBe('NFR');

    const belowAvail = reviewArchitectureProposal({ ...validProposal, expectedAvailabilityPct: 99.89 }, baseline);
    expect(belowAvail.verdict).toBe('REJECTED');

    expect(() => validateArchitectureBlueprint({ ...baseline, minAvailabilityPct: 100.01 })).toThrow(ArchitectureBlueprintError);
  });

  test('5. dependency failure: missing blueprint dependency and failing registry probe throw DEPENDENCY_FAILED', () => {
    expect(() => reviewArchitectureProposal({ ...validProposal, targetBlueprintId: 'bp-other' }, baseline)).toThrow(/Blueprint mismatch/i);
    expect(() => reviewArchitectureProposal(validProposal, baseline, () => false)).toThrow(/unhealthy/i);
    expect(() => reviewArchitectureProposal(validProposal, baseline, () => {
      throw new Error('registry connection timed out');
    })).toThrow(/timed out/i);
  });

  test('6. invariant property: redacts credentials, bounds coverage [0,1], and canonicalizes digest order', () => {
    const revA = reviewArchitectureProposal({
      ...validProposal,
      summaryNotes: 'Uses api_key=sk_live_secret_123 and token=tok_999',
    }, baseline);
    const revB = reviewArchitectureProposal({
      ...validProposal,
      summaryNotes: 'clean',
      traceabilityMatrix: [...validProposal.traceabilityMatrix].reverse(),
    }, baseline);
    expect(revA.sanitizedSummary).not.toContain('sk_live_secret_123');
    expect(revA.sanitizedSummary).toContain('[REDACTED]');
    expect(revA.traceabilityCoverage).toBeGreaterThanOrEqual(0);
    expect(revA.traceabilityCoverage).toBeLessThanOrEqual(1);
    expect(revA.blueprintDigest).toBe(revB.blueprintDigest);
  });

  test('7. eval benchmark: governed blueprint validation beats unguarded baseline on 12 fixed cases', () => {
    const { baseline: baseRes, governed } = benchmarkArchitectureBlueprintReview();
    expect(baseRes.total).toBe(12);
    expect(governed.total).toBe(12);
    expect(governed.passRate).toBe(1);
    expect(governed.passRate).toBeGreaterThan(baseRes.passRate);
  });
});
