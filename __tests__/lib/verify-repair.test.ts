import { describe, it, expect } from '@jest/globals';
import {
  IntakeResultVerifier,
  IntakeRepairLoop,
  verifyIntakeResult,
  repairIntakeResult,
} from '@/lib/verify-repair';
import { ReconciliationResult } from '@/lib/intake-reconciliation';

describe('Verify and Repair Loop for GovPass Intake Records', () => {
  it('test_verify_passes_valid_reconciliation_output: complete valid reconciliation payload scores 100 and passes', () => {
    const validResult: ReconciliationResult = {
      applicantId: 'app-valid-101',
      status: 'APPROVED',
      eligibleForAutoSubmission: true,
      confidenceScore: 0.95,
      discrepancies: [],
      auditLog: {
        timestamp: '2026-11-29T10:00:00.000Z',
        rulesEvaluated: 4,
        verdict: 'Approved: all records match within policy tolerance',
      },
    };

    const verifier = new IntakeResultVerifier();
    const report = verifier.verify(validResult);

    expect(report.score).toBe(100);
    expect(report.passed).toBe(true);
    expect(report.nonMechanicalIssues).toHaveLength(0);
    expect(report.checkResults.schema_integrity.passed).toBe(true);
    expect(report.checkResults.status_consistency.passed).toBe(true);
    expect(report.checkResults.confidence_bounds.passed).toBe(true);
    expect(report.checkResults.audit_completeness.passed).toBe(true);
  });

  it('test_verify_flags_sub_threshold_broken_fixture: degraded fixture with negative confidence and malformed status scores below 80', () => {
    const brokenFixture = {
      applicantId: 'app-broken-202',
      status: 'approved_unformatted ',
      eligibleForAutoSubmission: true,
      confidenceScore: -0.25, // invalid negative value
      discrepancies: [
        {
          field: 'annualIncome',
          severity: 'blocking' as const,
          declaredValue: 40000,
          evidenceValue: 90000,
          reason: 'Severe income mismatch',
          remediationAction: 'Request manual tax audit',
        },
      ],
      auditLog: null, // missing auditLog
    };

    const verifier = new IntakeResultVerifier();
    const report = verifier.verify(brokenFixture);

    expect(report.score).toBeLessThan(80);
    expect(report.passed).toBe(false);
    expect(report.checkResults.status_consistency.passed).toBe(false);
    expect(report.checkResults.confidence_bounds.passed).toBe(false);
    expect(report.checkResults.audit_completeness.passed).toBe(false);
  });

  it('test_repair_fixes_mechanical_faults_and_passes: lowercase status, unbounded confidence, and missing timestamp repair to >= 80 in round 1', () => {
    const unnormalizedFixture: ReconciliationResult = {
      applicantId: 'app-repair-303',
      status: ' approved ' as any,
      eligibleForAutoSubmission: true,
      confidenceScore: 1.45, // out of bounds > 1.0
      discrepancies: [
        {
          field: 'incomeVariance',
          severity: 'blocking',
          declaredValue: 20000,
          evidenceValue: 45000,
          reason: 'Blocking income disparity',
          remediationAction: 'Provide updated W-2',
        },
      ],
      auditLog: {
        timestamp: '', // missing timestamp
        rulesEvaluated: -1, // invalid negative number
        verdict: 'Automated intake screening',
      },
    };

    const repairLoop = new IntakeRepairLoop();
    const outcome = repairLoop.repair(unnormalizedFixture);

    expect(outcome.passed).toBe(true);
    expect(outcome.score).toBeGreaterThanOrEqual(80);
    expect(outcome.result.status).toBe('FLAGGED'); // Correctly downgraded due to blocking discrepancy
    expect(outcome.result.eligibleForAutoSubmission).toBe(false); // Safety invariant enforced
    expect(outcome.result.confidenceScore).toBe(1.0); // Clamped
    expect(Date.parse(outcome.result.auditLog.timestamp)).not.toBeNaN();
    expect(outcome.result.auditLog.rulesEvaluated).toBeGreaterThanOrEqual(0);
  });

  it('test_repair_reports_non_mechanical_faults_without_guessing: missing applicant ID is reported under reportedIssues and never fabricated', () => {
    const unidentifiableFixture: ReconciliationResult = {
      applicantId: '', // missing identity
      status: 'APPROVED',
      eligibleForAutoSubmission: true,
      confidenceScore: 0.9,
      discrepancies: [],
      auditLog: {
        timestamp: '2026-11-29T10:00:00.000Z',
        rulesEvaluated: 2,
        verdict: 'Approved',
      },
    };

    const repairLoop = new IntakeRepairLoop();
    const outcome = repairLoop.repair(unidentifiableFixture);

    // Non-mechanical faults must be reported, not guessed
    expect(outcome.reportedIssues.length).toBeGreaterThan(0);
    expect(
      outcome.reportedIssues.some((issue) =>
        issue.toLowerCase().includes('applicant id is missing')
      )
    ).toBe(true);
    expect(outcome.result.applicantId).toBe(''); // Never fabricated
  });

  it('test_repair_bounds_at_max_rounds: halts at max rounds on persistent unfixable errors with immutable audit history', () => {
    const irremediableFixture: ReconciliationResult = {
      applicantId: '',
      status: 'UNRECOGNIZED_CHAOS_STATUS' as any,
      eligibleForAutoSubmission: true,
      confidenceScore: 0.5,
      discrepancies: [],
      auditLog: {
        timestamp: '2026-11-29T10:00:00.000Z',
        rulesEvaluated: 0,
        verdict: 'Corrupt',
      },
    };

    const repairLoop = new IntakeRepairLoop(undefined, { maxRounds: 3 });
    const outcome = repairLoop.repair(irremediableFixture);

    expect(outcome.rounds).toBeLessThanOrEqual(3);
    expect(outcome.ledger.length).toBeGreaterThanOrEqual(1);
    expect(outcome.reportedIssues.length).toBeGreaterThan(0);
  });

  it('test_repair_generates_valid_jsonl_ledger: every iteration outputs a valid JSONL record with timestamps, scores, and applied remediations', () => {
    const fixture: ReconciliationResult = {
      applicantId: 'app-ledger-test',
      status: ' flagged ' as any,
      eligibleForAutoSubmission: false,
      confidenceScore: 0.7,
      discrepancies: [],
      auditLog: {
        timestamp: '2026-11-29T12:00:00.000Z',
        rulesEvaluated: 1,
        verdict: 'Flagged for review',
      },
    };

    const { ledger } = repairIntakeResult(fixture);

    expect(ledger.length).toBeGreaterThanOrEqual(1);
    for (const record of ledger) {
      expect(() => JSON.parse(record)).not.toThrow();
      const parsed = JSON.parse(record);
      expect(parsed).toHaveProperty('round');
      expect(parsed).toHaveProperty('timestamp');
      expect(parsed).toHaveProperty('scoreBefore');
      expect(parsed).toHaveProperty('scoreAfter');
      expect(parsed).toHaveProperty('passed');
      expect(Array.isArray(parsed.fixesApplied)).toBe(true);
    }
  });
});
