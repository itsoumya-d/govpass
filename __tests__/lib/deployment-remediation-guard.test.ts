import { describe, it, expect } from '@jest/globals';
import {
  DEFAULT_REMEDIATION_POLICY,
  DeploymentRemediationError,
  DeploymentSnapshot,
  RemediationEvalCase,
  evaluateDeploymentHealth,
  evaluateRemediationSuite,
  runDeploymentRemediationCheck,
} from '@/lib/deployment-remediation-guard';

const HEALTHY_SNAPSHOT: DeploymentSnapshot = {
  serviceName: 'checkout-api',
  environment: 'production',
  deploySha: 'a1b2c3d',
  errorRatePct: 0.2,
  p99LatencyMs: 210,
  readyReplicas: 10,
  desiredReplicas: 10,
  cpuUtilizationPct: 48,
};

const OK_PROBE = { healthy: true, statusCode: 200, latencyMs: 42 };

describe('deployment-remediation-guard', () => {
  it('marks a healthy production deployment ok with NO_OP and no page', () => {
    const plan = evaluateDeploymentHealth(HEALTHY_SNAPSHOT, DEFAULT_REMEDIATION_POLICY, OK_PROBE);
    expect(plan.healthy).toBe(true);
    expect(plan.severity).toBe('ok');
    expect(plan.anomalies).toEqual([]);
    expect(plan.pageOnCall).toBe(false);
    expect(plan.actions[0].action).toBe('NO_OP');
  });

  it('throws EMPTY_INPUT when serviceName or deploySha is missing', () => {
    expect(() =>
      evaluateDeploymentHealth({ ...HEALTHY_SNAPSHOT, serviceName: '  ' }, DEFAULT_REMEDIATION_POLICY),
    ).toThrow(DeploymentRemediationError);
    try {
      evaluateDeploymentHealth({ ...HEALTHY_SNAPSHOT, deploySha: '' }, DEFAULT_REMEDIATION_POLICY);
    } catch (err) {
      expect((err as DeploymentRemediationError).code).toBe('EMPTY_INPUT');
    }
  });

  it('throws MALFORMED_INPUT on out-of-range metrics or invalid replica counts', () => {
    expect(() =>
      evaluateDeploymentHealth({ ...HEALTHY_SNAPSHOT, errorRatePct: 140 }, DEFAULT_REMEDIATION_POLICY),
    ).toThrow('[MALFORMED_INPUT]');
    expect(() =>
      evaluateDeploymentHealth({ ...HEALTHY_SNAPSHOT, readyReplicas: 11, desiredReplicas: 10 }, DEFAULT_REMEDIATION_POLICY),
    ).toThrow('[MALFORMED_INPUT]');
  });

  it('treats exact SLO threshold boundary values as healthy', () => {
    const boundary: DeploymentSnapshot = {
      ...HEALTHY_SNAPSHOT,
      errorRatePct: DEFAULT_REMEDIATION_POLICY.maxErrorRatePct,
      p99LatencyMs: DEFAULT_REMEDIATION_POLICY.maxP99LatencyMs,
      readyReplicas: 9,
      desiredReplicas: 10,
      cpuUtilizationPct: DEFAULT_REMEDIATION_POLICY.maxCpuUtilizationPct,
    };
    const plan = evaluateDeploymentHealth(boundary, DEFAULT_REMEDIATION_POLICY, OK_PROBE);
    expect(plan.healthy).toBe(true);
    expect(plan.severity).toBe('ok');
  });

  it('raises PROBE_FAILED and PROBE_TIMEOUT when health probe dependency fails', async () => {
    await expect(
      runDeploymentRemediationCheck(HEALTHY_SNAPSHOT, DEFAULT_REMEDIATION_POLICY, async () => {
        throw new Error('ECONNREFUSED');
      }),
    ).rejects.toMatchObject({ code: 'PROBE_FAILED' });

    await expect(
      runDeploymentRemediationCheck(
        HEALTHY_SNAPSHOT,
        { ...DEFAULT_REMEDIATION_POLICY, probeTimeoutMs: 25 },
        () => new Promise(() => undefined),
      ),
    ).rejects.toMatchObject({ code: 'PROBE_TIMEOUT' });
  });

  it('never emits automated rollback when autoRemediationEnabled is false', () => {
    const bad: DeploymentSnapshot = { ...HEALTHY_SNAPSHOT, errorRatePct: 6.4, p99LatencyMs: 920 };
    const plan = evaluateDeploymentHealth(
      bad,
      { ...DEFAULT_REMEDIATION_POLICY, autoRemediationEnabled: false },
      { healthy: false, statusCode: 503, latencyMs: 1200, detail: 'upstream down' },
    );
    expect(plan.healthy).toBe(false);
    expect(plan.pageOnCall).toBe(true);
    expect(plan.actions.every((a) => !a.automated && a.action === 'PAGE_ON_CALL')).toBe(true);
  });

  it('beats error-rate-only baseline deterministically across a 10-case SLO eval suite', () => {
    const cases: RemediationEvalCase[] = [
      { caseId: 'c1-ok', snapshot: HEALTHY_SNAPSHOT, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: true },
      { caseId: 'c2-boundary-ok', snapshot: { ...HEALTHY_SNAPSHOT, errorRatePct: 1, p99LatencyMs: 500, cpuUtilizationPct: 85, readyReplicas: 9 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: true },
      { caseId: 'c3-err-high', snapshot: { ...HEALTHY_SNAPSHOT, errorRatePct: 3.5 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: false },
      { caseId: 'c4-latency-breach', snapshot: { ...HEALTHY_SNAPSHOT, p99LatencyMs: 820 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: false },
      { caseId: 'c5-readiness-drop', snapshot: { ...HEALTHY_SNAPSHOT, readyReplicas: 7 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: false },
      { caseId: 'c6-cpu-sat', snapshot: { ...HEALTHY_SNAPSHOT, cpuUtilizationPct: 94 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: false },
      { caseId: 'c7-probe-fail', snapshot: HEALTHY_SNAPSHOT, policy: DEFAULT_REMEDIATION_POLICY, probe: { healthy: false, statusCode: 502, latencyMs: 150 }, expectedHealthy: false },
      { caseId: 'c8-err-and-cpu', snapshot: { ...HEALTHY_SNAPSHOT, errorRatePct: 4.1, cpuUtilizationPct: 96 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: false },
      { caseId: 'c9-staging-ok', snapshot: { ...HEALTHY_SNAPSHOT, environment: 'staging' }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: true },
      { caseId: 'c10-low-readiness', snapshot: { ...HEALTHY_SNAPSHOT, readyReplicas: 4 }, policy: DEFAULT_REMEDIATION_POLICY, probe: OK_PROBE, expectedHealthy: false },
    ];
    const r1 = evaluateRemediationSuite(cases);
    const r2 = evaluateRemediationSuite(cases);
    expect(r1).toEqual(r2);
    expect(r1).toEqual({
      totalCases: 10,
      baselineErrorOnlyPassed: 5,
      fullGuardPassed: 10,
      fullGuardAccuracy: 1,
    });
  });
});
