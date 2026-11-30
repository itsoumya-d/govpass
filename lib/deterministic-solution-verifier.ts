/**
 * Deterministic Solution Verifier & Reproducible Task Environment Engine
 * Validates software engineering solutions within evaluation harnesses,
 * verifies invariant satisfaction, and deterministically detects and rejects
 * hard-coded or incomplete candidate approaches.
 */

export type TaskCategory =
  | 'debugging'
  | 'feature_development'
  | 'refactoring'
  | 'performance_optimization';

export interface TestCaseResult {
  testId: string;
  name: string;
  passed: boolean;
  durationMs: number;
  output?: string;
  assertionsCount: number;
}

export interface CandidateArtifact {
  solutionId: string;
  taskCategory: TaskCategory;
  diffOrSource: string;
  executionLogs?: string[];
  testResults: TestCaseResult[];
  runtimeMemoryBytes?: number;
  runtimeDurationMs?: number;
}

export interface InvariantRule {
  ruleId: string;
  description: string;
  evaluate: (candidate: CandidateArtifact) => { satisfied: boolean; reason?: string };
}

export interface VerifierConfig {
  maxDurationMs: number;
  maxMemoryBytes: number;
  minAssertionsCount: number;
  forbidLiteralHardcoding?: boolean;
  requiredInvariantIds?: string[];
}

export type Verdict =
  | 'ACCEPTED'
  | 'REJECTED_HARDCODED'
  | 'REJECTED_INCOMPLETE'
  | 'REJECTED_TIMEOUT'
  | 'REJECTED_MEMORY_EXCEEDED'
  | 'REJECTED_INVARIANT_VIOLATION'
  | 'REJECTED_MALFORMED';

export interface VerificationReport {
  solutionId: string;
  verdict: Verdict;
  confidenceScore: number;
  passedChecks: number;
  totalChecks: number;
  deterministicSignature: string;
  violations: string[];
  timestamp: string;
}

/**
 * Computes a deterministic 64-bit hex hash string from an arbitrary UTF-8 string payload.
 */
export function computeDeterministicSignature(payload: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;

  for (let i = 0; i < payload.length; i++) {
    const ch = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

/**
 * Scans candidate source code and execution logs for hardcoded output patterns,
 * stubbed shortcuts, and bypass anti-patterns.
 */
export function detectHardcodedApproaches(
  diffOrSource: string,
  testResults: TestCaseResult[]
): { isHardcoded: boolean; indicators: string[] } {
  const indicators: string[] = [];
  const normalizedSource = diffOrSource.toLowerCase();

  // Pattern 1: Trivial static returns without branching
  const staticReturnPatterns = [
    /return\s+(true|false)\s*;/i,
    /return\s+["'](mock|stub|hardcoded|ok|pass)["']\s*;/i,
    /return\s+0x[0-9a-f]+\s*;/i,
  ];

  for (const pattern of staticReturnPatterns) {
    if (pattern.test(diffOrSource)) {
      // Check if there is conditional branching logic
      const hasBranching = /\b(if|switch|while|for|else|&&|\|\||\?)\b/.test(diffOrSource);
      if (!hasBranching) {
        indicators.push(`Static return detected without conditional branching: ${pattern.toString()}`);
      }
    }
  }

  // Pattern 2: Explicit placeholder or stub indicators
  if (
    normalizedSource.includes('// todo: implement') ||
    normalizedSource.includes('// placeholder') ||
    normalizedSource.includes('/* stub */')
  ) {
    indicators.push('Unimplemented placeholder or stub comments present in candidate source');
  }

  // Pattern 3: Test output mirroring without actual computation
  if (testResults.length >= 2) {
    const outputs = testResults.map((t) => (t.output || '').trim()).filter(Boolean);
    const uniqueOutputs = new Set(outputs);
    // If every test produced the exact same non-empty string across distinct test inputs
    if (outputs.length >= 3 && uniqueOutputs.size === 1 && !/\b(if|switch|function)\b/.test(diffOrSource)) {
      indicators.push('Invariant static output produced across all test cases without procedural logic');
    }
  }

  return {
    isHardcoded: indicators.length > 0,
    indicators,
  };
}

/**
 * Evaluates domain-specific invariants against a candidate solution.
 */
export function evaluateInvariants(
  candidate: CandidateArtifact,
  invariants: InvariantRule[]
): { allPassed: boolean; violations: string[] } {
  const violations: string[] = [];

  for (const inv of invariants) {
    try {
      const res = inv.evaluate(candidate);
      if (!res.satisfied) {
        violations.push(`Invariant [${inv.ruleId}] failed: ${res.reason || inv.description}`);
      }
    } catch (err) {
      violations.push(`Invariant [${inv.ruleId}] threw runtime exception: ${(err as Error).message}`);
    }
  }

  return {
    allPassed: violations.length === 0,
    violations,
  };
}

/**
 * Main verification entrypoint. Deterministically verifies a candidate artifact
 * against operational bounds, completeness, anti-hardcoding heuristics, and invariant checks.
 */
export function verifyCandidateSolution(
  candidate: CandidateArtifact,
  config: VerifierConfig,
  customInvariants: InvariantRule[] = []
): VerificationReport {
  const violations: string[] = [];
  let checksPassed = 0;
  const totalChecks = 6;

  // 1. Input structural validation
  if (!candidate || !candidate.solutionId || !candidate.diffOrSource || candidate.diffOrSource.trim() === '') {
    violations.push('Malformed candidate artifact: solutionId or diffOrSource is empty');
    return {
      solutionId: candidate?.solutionId || 'unknown',
      verdict: 'REJECTED_MALFORMED',
      confidenceScore: 0.0,
      passedChecks: 0,
      totalChecks,
      deterministicSignature: computeDeterministicSignature('MALFORMED_INPUT'),
      violations,
      timestamp: new Date().toISOString(),
    };
  }

  if (
    !Array.isArray(candidate.testResults) ||
    candidate.testResults.length === 0 ||
    (candidate.runtimeDurationMs !== undefined && candidate.runtimeDurationMs < 0) ||
    (candidate.runtimeMemoryBytes !== undefined && candidate.runtimeMemoryBytes < 0)
  ) {
    violations.push('Malformed candidate artifact: testResults array is empty or negative resource metrics');
    return {
      solutionId: candidate.solutionId,
      verdict: 'REJECTED_MALFORMED',
      confidenceScore: 0.0,
      passedChecks: 0,
      totalChecks,
      deterministicSignature: computeDeterministicSignature(`MALFORMED_${candidate.solutionId}`),
      violations,
      timestamp: new Date().toISOString(),
    };
  }
  checksPassed++;

  // 2. Resource Duration Limit Check
  const duration = candidate.runtimeDurationMs || 0;
  if (duration > config.maxDurationMs) {
    violations.push(`Runtime duration ${duration}ms exceeded max configured limit of ${config.maxDurationMs}ms`);
    return {
      solutionId: candidate.solutionId,
      verdict: 'REJECTED_TIMEOUT',
      confidenceScore: 0.0,
      passedChecks: checksPassed,
      totalChecks,
      deterministicSignature: computeDeterministicSignature(`TIMEOUT_${candidate.solutionId}_${duration}`),
      violations,
      timestamp: new Date().toISOString(),
    };
  }
  checksPassed++;

  // 3. Resource Memory Limit Check
  const memory = candidate.runtimeMemoryBytes || 0;
  if (memory > config.maxMemoryBytes) {
    violations.push(`Runtime memory ${memory} bytes exceeded max limit of ${config.maxMemoryBytes} bytes`);
    return {
      solutionId: candidate.solutionId,
      verdict: 'REJECTED_MEMORY_EXCEEDED',
      confidenceScore: 0.0,
      passedChecks: checksPassed,
      totalChecks,
      deterministicSignature: computeDeterministicSignature(`OOM_${candidate.solutionId}_${memory}`),
      violations,
      timestamp: new Date().toISOString(),
    };
  }
  checksPassed++;

  // 4. Test Completion and Assertion Count Check
  const failedTests = candidate.testResults.filter((t) => !t.passed);
  const totalAssertions = candidate.testResults.reduce((acc, t) => acc + (t.assertionsCount || 0), 0);

  if (failedTests.length > 0) {
    violations.push(`Candidate failed ${failedTests.length} of ${candidate.testResults.length} test cases`);
  }
  if (totalAssertions < config.minAssertionsCount) {
    violations.push(`Total assertions ${totalAssertions} is below required minimum of ${config.minAssertionsCount}`);
  }

  if (violations.length > 0) {
    return {
      solutionId: candidate.solutionId,
      verdict: 'REJECTED_INCOMPLETE',
      confidenceScore: Math.max(0.0, (candidate.testResults.length - failedTests.length) / candidate.testResults.length),
      passedChecks: checksPassed,
      totalChecks,
      deterministicSignature: computeDeterministicSignature(`INCOMPLETE_${candidate.solutionId}_${violations.join('|')}`),
      violations,
      timestamp: new Date().toISOString(),
    };
  }
  checksPassed++;

  // 5. Anti-Hardcoding Detection Check
  if (config.forbidLiteralHardcoding !== false) {
    const hardcodedCheck = detectHardcodedApproaches(candidate.diffOrSource, candidate.testResults);
    if (hardcodedCheck.isHardcoded) {
      violations.push(...hardcodedCheck.indicators);
      return {
        solutionId: candidate.solutionId,
        verdict: 'REJECTED_HARDCODED',
        confidenceScore: 0.1,
        passedChecks: checksPassed,
        totalChecks,
        deterministicSignature: computeDeterministicSignature(`HARDCODED_${candidate.solutionId}`),
        violations,
        timestamp: new Date().toISOString(),
      };
    }
  }
  checksPassed++;

  // 6. Invariant Rule Evaluation Check
  const invariantCheck = evaluateInvariants(candidate, customInvariants);
  if (!invariantCheck.allPassed) {
    violations.push(...invariantCheck.violations);
    return {
      solutionId: candidate.solutionId,
      verdict: 'REJECTED_INVARIANT_VIOLATION',
      confidenceScore: 0.3,
      passedChecks: checksPassed,
      totalChecks,
      deterministicSignature: computeDeterministicSignature(`INVARIANT_${candidate.solutionId}_${violations.join('|')}`),
      violations,
      timestamp: new Date().toISOString(),
    };
  }
  checksPassed++;

  // Final Signature Generation over deterministic components
  const signaturePayload = `${candidate.solutionId}:${candidate.taskCategory}:${checksPassed}:${totalAssertions}:${duration}:${memory}`;
  const deterministicSignature = computeDeterministicSignature(signaturePayload);

  return {
    solutionId: candidate.solutionId,
    verdict: 'ACCEPTED',
    confidenceScore: 1.0,
    passedChecks: checksPassed,
    totalChecks,
    deterministicSignature,
    violations: [],
    timestamp: new Date().toISOString(),
  };
}
