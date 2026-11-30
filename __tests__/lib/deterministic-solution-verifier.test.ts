import {
  verifyCandidateSolution,
  detectHardcodedApproaches,
  evaluateInvariants,
  computeDeterministicSignature,
  CandidateArtifact,
  VerifierConfig,
  InvariantRule,
} from '../../lib/deterministic-solution-verifier';

describe('Deterministic Solution Verifier & Task Environment Engine', () => {
  const defaultConfig: VerifierConfig = {
    maxDurationMs: 5000,
    maxMemoryBytes: 64 * 1024 * 1024, // 64 MB
    minAssertionsCount: 5,
    forbidLiteralHardcoding: true,
  };

  const sampleValidCandidate: CandidateArtifact = {
    solutionId: 'sol-calc-001',
    taskCategory: 'feature_development',
    diffOrSource: `
      export function calculateOptimalBandwidth(users: number, bitrate: number): number {
        if (users <= 0 || bitrate <= 0) {
          throw new Error("Invalid parameters");
        }
        const overhead = 1.15;
        return Math.ceil(users * bitrate * overhead);
      }
    `,
    runtimeDurationMs: 420,
    runtimeMemoryBytes: 12 * 1024 * 1024,
    testResults: [
      { testId: 't-1', name: 'handles zero users', passed: true, durationMs: 40, assertionsCount: 2, output: 'passed' },
      { testId: 't-2', name: 'calculates overhead', passed: true, durationMs: 65, assertionsCount: 3, output: 'overhead-ok' },
      { testId: 't-3', name: 'handles boundary bitrate', passed: true, durationMs: 50, assertionsCount: 2, output: 'boundary-ok' },
    ],
  };

  // Case 1: The normal case
  test('1. Normal case: valid solution with passing tests and computational branching is ACCEPTED', () => {
    const report = verifyCandidateSolution(sampleValidCandidate, defaultConfig);

    expect(report.verdict).toBe('ACCEPTED');
    expect(report.confidenceScore).toBe(1.0);
    expect(report.passedChecks).toBe(report.totalChecks);
    expect(report.violations).toHaveLength(0);
    expect(report.deterministicSignature).toMatch(/^[0-9a-f]{16}$/);
  });

  // Case 2: Empty input
  test('2. Empty input: empty diff or source is REJECTED_MALFORMED with clear error', () => {
    const emptyCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      diffOrSource: '   ',
    };

    const report = verifyCandidateSolution(emptyCandidate, defaultConfig);

    expect(report.verdict).toBe('REJECTED_MALFORMED');
    expect(report.confidenceScore).toBe(0.0);
    expect(report.violations[0]).toContain('Malformed candidate artifact');
  });

  // Case 3: Malformed input
  test('3. Malformed input: negative durations and empty test array are REJECTED_MALFORMED', () => {
    const malformedCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      runtimeDurationMs: -150,
      testResults: [],
    };

    const report = verifyCandidateSolution(malformedCandidate, defaultConfig);

    expect(report.verdict).toBe('REJECTED_MALFORMED');
    expect(report.confidenceScore).toBe(0.0);
    expect(report.violations.some((v) => v.includes('empty or negative'))).toBe(true);
  });

  // Case 4: Boundary value
  test('4. Boundary value: runtime duration exactly at maxDurationMs passes, 1ms over fails', () => {
    const exactBoundaryCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      runtimeDurationMs: defaultConfig.maxDurationMs,
    };
    const exactReport = verifyCandidateSolution(exactBoundaryCandidate, defaultConfig);
    expect(exactReport.verdict).toBe('ACCEPTED');

    const exceededBoundaryCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      runtimeDurationMs: defaultConfig.maxDurationMs + 1,
    };
    const exceededReport = verifyCandidateSolution(exceededBoundaryCandidate, defaultConfig);
    expect(exceededReport.verdict).toBe('REJECTED_TIMEOUT');
    expect(exceededReport.violations[0]).toContain('exceeded max configured limit');
  });

  // Case 5: Dependent failure
  test('5. Dependent failure: execution timeout exceeding maxDurationMs is REJECTED_TIMEOUT with clear message', () => {
    const timeoutCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      runtimeDurationMs: 12500,
    };

    const report = verifyCandidateSolution(timeoutCandidate, defaultConfig);

    expect(report.verdict).toBe('REJECTED_TIMEOUT');
    expect(report.confidenceScore).toBe(0.0);
    expect(report.violations[0]).toBe('Runtime duration 12500ms exceeded max configured limit of 5000ms');
  });

  // Case 6: One property that must always hold (Determinism Invariant)
  test('6. Invariant property: deterministicSignature remains identical across 100 runs for same payload', () => {
    const baselineSignature = computeDeterministicSignature('sample-payload-invariant-test-vector-12345');

    for (let i = 0; i < 100; i++) {
      const currentSignature = computeDeterministicSignature('sample-payload-invariant-test-vector-12345');
      expect(currentSignature).toBe(baselineSignature);
    }
  });

  // Additional Anti-Hardcoding and Incompleteness tests
  test('Rejects trivial static returns without procedural branching as REJECTED_HARDCODED', () => {
    const hardcodedCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      diffOrSource: `
        export function checkEligibility(): boolean {
          return true;
        }
      `,
    };

    const report = verifyCandidateSolution(hardcodedCandidate, defaultConfig);

    expect(report.verdict).toBe('REJECTED_HARDCODED');
    expect(report.violations.some((v) => v.includes('Static return detected'))).toBe(true);
  });

  test('Rejects incomplete solutions with failed test cases as REJECTED_INCOMPLETE', () => {
    const incompleteCandidate: CandidateArtifact = {
      ...sampleValidCandidate,
      testResults: [
        { testId: 't-1', name: 'case 1', passed: true, durationMs: 20, assertionsCount: 3 },
        { testId: 't-2', name: 'case 2', passed: false, durationMs: 25, assertionsCount: 3 },
      ],
    };

    const report = verifyCandidateSolution(incompleteCandidate, defaultConfig);

    expect(report.verdict).toBe('REJECTED_INCOMPLETE');
    expect(report.violations[0]).toContain('failed 1 of 2 test cases');
  });

  test('Evaluates custom domain invariants and flags violations', () => {
    const customInvariant: InvariantRule = {
      ruleId: 'INV-AUDIT-LOG',
      description: 'Candidate must maintain audit logs',
      evaluate: (cand) => ({
        satisfied: (cand.executionLogs || []).length > 0,
        reason: 'Missing execution audit telemetry logs',
      }),
    };

    const candidateWithoutLogs: CandidateArtifact = {
      ...sampleValidCandidate,
      executionLogs: [],
    };

    const report = verifyCandidateSolution(candidateWithoutLogs, defaultConfig, [customInvariant]);

    expect(report.verdict).toBe('REJECTED_INVARIANT_VIOLATION');
    expect(report.violations[0]).toContain('Invariant [INV-AUDIT-LOG] failed');
  });
});
