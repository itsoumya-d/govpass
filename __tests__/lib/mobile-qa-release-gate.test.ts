import {
  DeviceCompatibilitySample,
  MobileQAGateError,
  MobileQASpec,
  ReleaseDefectReport,
  evaluateMobileQARelease,
} from '../../lib/mobile-qa-release-gate';

describe('Mobile QA & Live-Ops Release Gate', () => {
  const baseSpec: MobileQASpec = {
    buildId: 'rc-2026.12.01',
    stage: 'release_candidate',
    targetPlatforms: ['ios', 'android'],
    requiredLocales: ['en', 'es'],
    minFps: 55,
    minCrashFreeRate: 0.995,
  };

  const healthySamples: DeviceCompatibilitySample[] = [
    {
      deviceId: 'iphone-15',
      platform: 'ios',
      osVersion: '18.1',
      observedFps: 60,
      crashFreeRate: 0.999,
      smokePassed: true,
      verifiedLocales: ['en', 'es'],
    },
    {
      deviceId: 'pixel-8',
      platform: 'android',
      osVersion: '15',
      observedFps: 58,
      crashFreeRate: 0.997,
      smokePassed: true,
      verifiedLocales: ['en', 'es'],
    },
  ];

  test('normal case approves release when iOS/Android smoke tests, FPS, crash-free SLA, and locales pass', () => {
    const minorDefect: ReleaseDefectReport = {
      defectId: 'QA-104',
      severity: 'minor',
      area: 'localization',
      reproductionSteps: ['Open settings', 'Toggle theme'],
      resolved: false,
    };
    const report = evaluateMobileQARelease(baseSpec, healthySamples, [minorDefect]);
    expect(report.approved).toBe(true);
    expect(report.verdict).toBe('GO');
    expect(report.blockingIssues).toEqual([]);
    expect(report.coveredPlatforms).toEqual(['android', 'ios']);
    expect(report.releaseDigest).toHaveLength(16);
  });

  test('empty input rejects missing buildId or empty device compatibility samples', () => {
    expect(() => evaluateMobileQARelease({ ...baseSpec, buildId: '' }, healthySamples, [])).toThrow(
      MobileQAGateError,
    );
    expect(() => evaluateMobileQARelease(baseSpec, [], [])).toThrow(
      /At least one device compatibility sample/,
    );
  });

  test('invalid malformed crash-free rate or open defect without reproduction steps throws error', () => {
    const badSample: DeviceCompatibilitySample = {
      ...healthySamples[0],
      crashFreeRate: 1.25,
    };
    expect(() => evaluateMobileQARelease(baseSpec, [badSample], [])).toThrow(/Malformed telemetry/);

    const missingStepsDefect: ReleaseDefectReport = {
      defectId: 'QA-400',
      severity: 'critical',
      area: 'economy',
      reproductionSteps: [],
      resolved: false,
    };
    expect(() => evaluateMobileQARelease(baseSpec, healthySamples, [missingStepsDefect])).toThrow(
      /must include reproductionSteps/,
    );
  });

  test('boundary crash-free rate passes at exact threshold and holds just below SLA', () => {
    const atThreshold: DeviceCompatibilitySample[] = [
      { ...healthySamples[0], observedFps: 55, crashFreeRate: 0.995 },
      healthySamples[1],
    ];
    expect(evaluateMobileQARelease(baseSpec, atThreshold, []).verdict).toBe('GO');

    const belowThreshold: DeviceCompatibilitySample[] = [
      { ...healthySamples[0], observedFps: 55, crashFreeRate: 0.994 },
      healthySamples[1],
    ];
    const held = evaluateMobileQARelease(baseSpec, belowThreshold, []);
    expect(held.approved).toBe(false);
    expect(held.verdict).toBe('HOLD');
  });

  test('timeout or failing live-ops health dependency surfaces MobileQAGateError', () => {
    const failingHealthCheck = () => {
      throw new Error('Request timeout connecting to live-ops telemetry service');
    };
    expect(() =>
      evaluateMobileQARelease(baseSpec, healthySamples, [], failingHealthCheck),
    ).toThrow(/Live-ops health check failed: Request timeout/);
  });

  test('invariant digest and verdict remain deterministic regardless of input array order', () => {
    const defectsA: ReleaseDefectReport[] = [
      { defectId: 'B-1', severity: 'blocker', area: 'monetization', reproductionSteps: ['Buy item'], resolved: false },
      { defectId: 'C-2', severity: 'critical', area: 'gameplay', reproductionSteps: ['Start match'], resolved: false },
    ];
    const defectsB = [defectsA[1], defectsA[0]];
    const samplesReversed = [healthySamples[1], healthySamples[0]];

    const reportA = evaluateMobileQARelease(baseSpec, healthySamples, defectsA);
    const reportB = evaluateMobileQARelease(baseSpec, samplesReversed, defectsB);
    expect(reportA.verdict).toBe('BLOCKED');
    expect(reportA.releaseDigest).toBe(reportB.releaseDigest);
    expect(reportA.blockingIssues).toEqual(reportB.blockingIssues);
  });
});
