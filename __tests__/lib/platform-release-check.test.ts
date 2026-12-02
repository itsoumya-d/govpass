import {
  PlatformReleaseError,
  ReleaseManifest,
  evaluatePlatformRelease,
} from '../../lib/platform-release-check';

describe('PlatformReleaseCheck', () => {
  const baseManifest = (overrides: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
    serviceName: 'internal-portal-api',
    version: '1.4.0',
    changedEndpoints: ['POST /api/enrollments', 'GET /api/health'],
    documentedEndpoints: ['POST /api/enrollments', 'GET /api/health'],
    ciStages: [
      { name: 'typecheck', passed: true, coveragePct: 92 },
      { name: 'unit-tests', passed: true, coveragePct: 88 },
    ],
    migrations: [{ id: '014_add_status_idx', reversible: true, destructive: false }],
    securityScanPassed: true,
    minCoveragePct: 80,
    ...overrides,
  });

  it('1. normal case approves clean full-stack release when CI, security, and docs align', async () => {
    const res = await evaluatePlatformRelease(baseManifest(), async () => true);
    expect(res.ready).toBe(true);
    expect(res.blockingReasons).toEqual([]);
    expect(res.minObservedCoveragePct).toBe(88);
    expect(res.releaseDigest).toMatch(/^[0-9a-f]{16}$/);
  });

  it('2. empty input rejects blank serviceName or empty ciStages', async () => {
    await expect(evaluatePlatformRelease(baseManifest({ serviceName: '  ' }))).rejects.toThrow(
      PlatformReleaseError,
    );
    await expect(evaluatePlatformRelease(baseManifest({ ciStages: [] }))).rejects.toThrow(
      /EMPTY_INPUT/,
    );
  });

  it('3. malformed input rejects out-of-range coverage or blank endpoint entries', async () => {
    await expect(
      evaluatePlatformRelease(baseManifest({ minCoveragePct: 120 })),
    ).rejects.toThrow(/MALFORMED_INPUT/);
    await expect(
      evaluatePlatformRelease(baseManifest({ changedEndpoints: ['  '] })),
    ).rejects.toThrow(/cannot be blank/);
  });

  it('4. boundary check approves exact coverage threshold and blocks 1 point under or destructive DB drops', async () => {
    const exact = await evaluatePlatformRelease(
      baseManifest({
        ciStages: [{ name: 'unit-tests', passed: true, coveragePct: 80 }],
      }),
    );
    expect(exact.ready).toBe(true);

    const underCov = await evaluatePlatformRelease(
      baseManifest({
        ciStages: [{ name: 'unit-tests', passed: true, coveragePct: 79 }],
        migrations: [{ id: '015_drop_legacy', reversible: false, destructive: true }],
      }),
    );
    expect(underCov.ready).toBe(false);
    expect(underCov.blockingReasons).toContain('coverage_below_floor:79<80');
    expect(underCov.blockingReasons).toContain('unguarded_destructive_migration:015_drop_legacy');
  });

  it('5. dependency failure wraps unreachable doc portal errors into clear DEPENDENCY_FAILED error', async () => {
    await expect(
      evaluatePlatformRelease(baseManifest(), async () => {
        throw new Error('docs registry 503 unavailable');
      }),
    ).rejects.toThrow(/DEPENDENCY_FAILED/);
  });

  it('6. invariant holds: missing technical documentation or failed security scan always forces ready=false', async () => {
    const missingDoc = await evaluatePlatformRelease(
      baseManifest({
        documentedEndpoints: ['GET /api/health'],
        securityScanPassed: false,
      }),
    );
    expect(missingDoc.ready).toBe(false);
    expect(missingDoc.undocumentedEndpoints).toEqual(['POST /api/enrollments']);
    expect(missingDoc.blockingReasons).toContain('security_scan_failed');
  });
});
