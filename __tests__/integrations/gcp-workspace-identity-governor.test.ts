import {
  DEFAULT_IDENTITY_GATE_POLICY,
  evaluateIdentityGateBatch,
  evaluateIdentityRollout,
  redactError,
  validateGovernorSummary,
  type IdentityRolloutRecord,
} from '../../integrations/gcp-workspace-identity-governor/adapter';
import fixture from '../../integrations/gcp-workspace-identity-governor/fixtures/identity-gate-cases.json';

describe('govpass + gcp-workspace-identity-governor integration', () => {
  const validRecord: IdentityRolloutRecord = {
    caseId: 'prod-ok',
    environment: 'production',
    requestedRoles: ['roles/viewer'],
    decision: 'APPROVED',
    summary: {
      checks_total: 2,
      checks_passed: 2,
      results: [
        { target: 'gcp', case_id: 'onboard-scoped-identity', passed: true },
        { target: 'aws', case_id: 'onboard-scoped-identity', passed: true },
      ],
    },
  };

  test('normal multi-cloud rollout approves clean GCP and AWS conformance', () => {
    const decision = evaluateIdentityRollout(validRecord);
    expect(decision.status).toBe('approved');
    expect(decision.reasons).toEqual([]);
    expect(decision.cloudTargets).toEqual(['aws', 'gcp']);
    expect(decision.checksPassed).toBe(2);
    expect(decision.checksTotal).toBe(2);
  });

  test('empty input batch is rejected with explicit error', () => {
    expect(() => evaluateIdentityGateBatch([])).toThrow('non-empty array');
    expect(() => evaluateIdentityRollout({ ...validRecord, caseId: '   ' })).toThrow('caseId');
  });

  test('malformed governor CLI summaries are rejected', () => {
    expect(() => validateGovernorSummary(null)).toThrow('JSON object');
    expect(() =>
      validateGovernorSummary({
        checks_total: 1,
        checks_passed: 2,
        results: [{ target: 'gcp', case_id: 'c1', passed: true }],
      }),
    ).toThrow('cannot exceed');
    expect(() =>
      validateGovernorSummary({
        checks_total: 2,
        checks_passed: 1,
        results: [{ target: 'gcp', case_id: 'c1', passed: true }],
      }),
    ).toThrow('results length');
    expect(() =>
      validateGovernorSummary({
        checks_total: 1,
        checks_passed: 1,
        results: [{ target: 'gcp', case_id: 'c1', passed: false }],
      }),
    ).toThrow('equal count of passed');
  });

  test('boundary conformance count approves exact match and blocks off-by-one', () => {
    expect(evaluateIdentityRollout(validRecord).status).toBe('approved');
    const offByOne = evaluateIdentityRollout({
      ...validRecord,
      summary: {
        checks_total: 2,
        checks_passed: 1,
        results: [
          { target: 'gcp', case_id: 'c1', passed: true },
          { target: 'aws', case_id: 'c1', passed: false },
        ],
      },
    });
    expect(offByOne.status).toBe('blocked');
    expect(offByOne.reasons).toContain('conformance_incomplete:1/2');
    expect(offByOne.reasons).toContain('target_check_failed:aws:1');
  });

  test('dependency failure redacts embedded secrets from error text', () => {
    const redacted = redactError(new Error('spawn python3 ENOENT token=super-secret-value secret=abc'));
    expect(redacted).not.toContain('super-secret-value');
    expect(redacted).not.toContain('abc');
    expect(redacted).toContain('[REDACTED]');
  });

  test('invariants enforce conservation, least privilege, and drift gating', () => {
    const privProd = evaluateIdentityRollout({
      ...validRecord,
      requestedRoles: ['roles/owner'],
      decision: 'APPROVED',
    });
    expect(privProd.status).toBe('blocked');
    expect(privProd.reasons).toContain('privileged_prod_role:roles/owner');

    const drifted = evaluateIdentityRollout({ ...validRecord, decision: 'DRIFT_FOUND' });
    expect(drifted.status).toBe('blocked');
    expect(drifted.reasons).toContain('unresolved_drift');

    const report = evaluateIdentityGateBatch(
      fixture.cases as Array<{ record: IdentityRolloutRecord; expected: 'approved' | 'blocked' }>,
      DEFAULT_IDENTITY_GATE_POLICY,
    );
    expect(report.casesIn).toBe(report.approved + report.blocked);
  });

  test('12-case fixture beats naive baseline', () => {
    const report = evaluateIdentityGateBatch(
      fixture.cases as Array<{ record: IdentityRolloutRecord; expected: 'approved' | 'blocked' }>,
      fixture.policy,
    );
    expect(report.casesIn).toBe(12);
    expect(report.afterMatched).toBe(12);
    expect(report.afterMatched).toBeGreaterThan(report.beforeMatched);
    expect(report.approved).toBe(5);
    expect(report.blocked).toBe(7);
  });
});
