/**
 * Automated Verify-and-Repair Quality Loop for GovPass Intake Reconciliation Records.
 * Scores intake verification payloads against a declarative rubric, executes iterative mechanical
 * repairs, maintains an immutable JSONL audit ledger, and reports non-mechanical faults for human review.
 */

import rubricJson from './rubric.json';
import {
  ReconciliationResult,
  ReconciliationStatus,
  DiscrepancyItem,
} from './intake-reconciliation';

export interface RubricCheck {
  id: string;
  weight: number;
  description: string;
}

export interface RubricConfig {
  name: string;
  version: string;
  minPassingScore: number;
  checks: RubricCheck[];
}

export const defaultRubric: RubricConfig = rubricJson as RubricConfig;

export interface CheckEvaluation {
  id: string;
  score: number;
  max: number;
  passed: boolean;
  faults: string[];
}

export interface VerificationReport {
  score: number;
  passed: boolean;
  checkResults: Record<string, CheckEvaluation>;
  nonMechanicalIssues: string[];
}

export interface LedgerEntry {
  round: number;
  timestamp: string;
  scoreBefore: number;
  scoreAfter: number;
  passed: boolean;
  fixesApplied: string[];
  nonMechanicalIssues: string[];
}

export interface RepairLoopResult {
  result: ReconciliationResult;
  rounds: number;
  passed: boolean;
  score: number;
  ledger: string[];
  reportedIssues: string[];
}

export class IntakeResultVerifier {
  private rubric: RubricConfig;
  private minPassingScore: number;

  constructor(rubric: RubricConfig = defaultRubric) {
    this.rubric = rubric || defaultRubric;
    this.minPassingScore = this.rubric.minPassingScore || 80;
  }

  verify(payload: unknown): VerificationReport {
    const nonMechanicalIssues: string[] = [];
    const checkResults: Record<string, CheckEvaluation> = {};

    if (!payload || typeof payload !== 'object') {
      return {
        score: 0,
        passed: false,
        checkResults: {
          schema_integrity: { id: 'schema_integrity', score: 0, max: 25, passed: false, faults: ['Payload is null or not an object'] },
          status_consistency: { id: 'status_consistency', score: 0, max: 30, passed: false, faults: ['Missing status'] },
          confidence_bounds: { id: 'confidence_bounds', score: 0, max: 20, passed: false, faults: ['Missing confidenceScore'] },
          audit_completeness: { id: 'audit_completeness', score: 0, max: 25, passed: false, faults: ['Missing auditLog'] },
        },
        nonMechanicalIssues: ['Payload is null or not a valid object.'],
      };
    }

    const rec = payload as Partial<ReconciliationResult>;
    let totalScore = 0;

    // 1. Schema Integrity (weight: 25)
    let schemaScore = 25;
    const schemaFaults: string[] = [];
    if (!rec.applicantId || typeof rec.applicantId !== 'string' || !rec.applicantId.trim()) {
      schemaScore -= 10;
      schemaFaults.push('Missing or empty applicantId');
      nonMechanicalIssues.push('Applicant ID is missing or empty; cannot fabricate identity without human review.');
    }
    if (!rec.status) {
      schemaScore -= 5;
      schemaFaults.push('Missing status field');
    }
    if (typeof rec.eligibleForAutoSubmission !== 'boolean') {
      schemaScore -= 3;
      schemaFaults.push('Missing or non-boolean eligibleForAutoSubmission');
    }
    if (typeof rec.confidenceScore !== 'number') {
      schemaScore -= 4;
      schemaFaults.push('Missing or non-number confidenceScore');
    }
    if (!Array.isArray(rec.discrepancies)) {
      schemaScore -= 3;
      schemaFaults.push('Missing or non-array discrepancies');
    }
    schemaScore = Math.max(0, schemaScore);
    checkResults.schema_integrity = {
      id: 'schema_integrity',
      score: schemaScore,
      max: 25,
      passed: schemaScore === 25,
      faults: schemaFaults,
    };
    totalScore += schemaScore;

    // 2. Status Consistency (weight: 30)
    let statusScore = 30;
    const statusFaults: string[] = [];
    const validStatuses = new Set<string>(['APPROVED', 'FLAGGED', 'REJECTED', 'INCOMPLETE']);
    const rawStatus = String(rec.status || '').trim().toUpperCase();

    if (!validStatuses.has(rawStatus)) {
      statusScore -= 15;
      statusFaults.push(`Invalid status value "${rec.status}"`);
      nonMechanicalIssues.push(`Unknown status "${rec.status}" cannot be safely coerced.`);
    } else if (rec.status !== rawStatus) {
      statusScore -= 5;
      statusFaults.push(`Status "${rec.status}" has non-standard casing or whitespace`);
    }

    // Blocking discrepancy check
    const hasBlocking = Array.isArray(rec.discrepancies) && rec.discrepancies.some((d: DiscrepancyItem) => d.severity === 'blocking');
    if (hasBlocking && (rawStatus === 'APPROVED' || rec.eligibleForAutoSubmission === true)) {
      statusScore -= 15;
      statusFaults.push('Blocking discrepancies present but record is marked APPROVED or eligible for auto-submission');
    }

    statusScore = Math.max(0, statusScore);
    checkResults.status_consistency = {
      id: 'status_consistency',
      score: statusScore,
      max: 30,
      passed: statusScore >= 25,
      faults: statusFaults,
    };
    totalScore += statusScore;

    // 3. Confidence Bounds (weight: 20)
    let confidenceScorePoints = 20;
    const confidenceFaults: string[] = [];
    if (typeof rec.confidenceScore !== 'number' || isNaN(rec.confidenceScore)) {
      confidenceScorePoints = 0;
      confidenceFaults.push('confidenceScore is not a valid number');
    } else if (rec.confidenceScore < 0.0 || rec.confidenceScore > 1.0) {
      confidenceScorePoints -= 12;
      confidenceFaults.push(`confidenceScore ${rec.confidenceScore} is out of bounds [0.0, 1.0]`);
    }
    confidenceScorePoints = Math.max(0, confidenceScorePoints);
    checkResults.confidence_bounds = {
      id: 'confidence_bounds',
      score: confidenceScorePoints,
      max: 20,
      passed: confidenceScorePoints === 20,
      faults: confidenceFaults,
    };
    totalScore += confidenceScorePoints;

    // 4. Audit Completeness (weight: 25)
    let auditScore = 25;
    const auditFaults: string[] = [];
    if (!rec.auditLog || typeof rec.auditLog !== 'object') {
      auditScore = 0;
      auditFaults.push('Missing auditLog object');
    } else {
      if (!rec.auditLog.timestamp || isNaN(Date.parse(rec.auditLog.timestamp))) {
        auditScore -= 8;
        auditFaults.push('Missing or invalid ISO timestamp in auditLog');
      }
      if (typeof rec.auditLog.rulesEvaluated !== 'number' || rec.auditLog.rulesEvaluated < 0) {
        auditScore -= 7;
        auditFaults.push('rulesEvaluated must be a non-negative number');
      }
      if (!rec.auditLog.verdict || typeof rec.auditLog.verdict !== 'string' || !rec.auditLog.verdict.trim()) {
        auditScore -= 10;
        auditFaults.push('Missing or empty verdict explanation in auditLog');
      }
    }
    auditScore = Math.max(0, auditScore);
    checkResults.audit_completeness = {
      id: 'audit_completeness',
      score: auditScore,
      max: 25,
      passed: auditScore >= 20,
      faults: auditFaults,
    };
    totalScore += auditScore;

    return {
      score: totalScore,
      passed: totalScore >= this.minPassingScore,
      checkResults,
      nonMechanicalIssues,
    };
  }
}

export class IntakeRepairLoop {
  private verifier: IntakeResultVerifier;
  private maxRounds: number;

  constructor(verifier?: IntakeResultVerifier, options: { maxRounds?: number } = {}) {
    this.verifier = verifier || new IntakeResultVerifier();
    this.maxRounds = options.maxRounds || 3;
  }

  repair(input: ReconciliationResult): RepairLoopResult {
    if (!input || typeof input !== 'object') {
      return {
        result: input,
        rounds: 0,
        passed: false,
        score: 0,
        ledger: [JSON.stringify({ round: 0, error: 'Cannot repair non-object payload' })],
        reportedIssues: ['Cannot repair null or non-object payload.'],
      };
    }

    const current: ReconciliationResult = JSON.parse(JSON.stringify(input));
    const ledger: string[] = [];
    let round = 0;
    let lastReport: VerificationReport = this.verifier.verify(current);

    while (round < this.maxRounds) {
      round++;
      const fixesApplied: string[] = [];
      const scoreBefore = lastReport.score;

      // Mechanical Fix 1: Discrepancies array
      if (!Array.isArray(current.discrepancies)) {
        current.discrepancies = [];
        fixesApplied.push('Initialized discrepancies to empty array');
      }

      // Mechanical Fix 2: Status normalization
      if (current.status && typeof current.status === 'string') {
        const clean = current.status.trim().toUpperCase();
        if (['APPROVED', 'FLAGGED', 'REJECTED', 'INCOMPLETE'].includes(clean)) {
          if (current.status !== clean) {
            fixesApplied.push(`Normalized status from "${current.status}" to "${clean}"`);
            current.status = clean as ReconciliationStatus;
          }
        }
      }

      // Mechanical Fix 3: Blocking discrepancy safety gate
      const hasBlocking = current.discrepancies.some((d) => d.severity === 'blocking');
      if (hasBlocking) {
        if (current.eligibleForAutoSubmission) {
          current.eligibleForAutoSubmission = false;
          fixesApplied.push('Disabled eligibleForAutoSubmission due to blocking discrepancies');
        }
        if (current.status === 'APPROVED') {
          current.status = 'FLAGGED';
          fixesApplied.push('Downgraded status from APPROVED to FLAGGED due to blocking discrepancies');
        }
      }

      // Mechanical Fix 4: Confidence bounds clamping
      if (typeof current.confidenceScore === 'number' && !isNaN(current.confidenceScore)) {
        if (current.confidenceScore < 0.0) {
          fixesApplied.push(`Clamped confidenceScore from ${current.confidenceScore} to 0.0`);
          current.confidenceScore = 0.0;
        } else if (current.confidenceScore > 1.0) {
          fixesApplied.push(`Clamped confidenceScore from ${current.confidenceScore} to 1.0`);
          current.confidenceScore = 1.0;
        }
      } else {
        current.confidenceScore = 0.5;
        fixesApplied.push('Set missing confidenceScore to baseline 0.5');
      }

      // Mechanical Fix 5: Audit log normalization
      if (!current.auditLog || typeof current.auditLog !== 'object') {
        current.auditLog = {
          timestamp: new Date().toISOString(),
          rulesEvaluated: current.discrepancies.length,
          verdict: `Automated repair evaluation: ${current.status}`,
        };
        fixesApplied.push('Initialized auditLog structure');
      } else {
        if (!current.auditLog.timestamp || isNaN(Date.parse(current.auditLog.timestamp))) {
          current.auditLog.timestamp = new Date().toISOString();
          fixesApplied.push('Populated missing ISO timestamp in auditLog');
        }
        if (typeof current.auditLog.rulesEvaluated !== 'number' || current.auditLog.rulesEvaluated < 0) {
          current.auditLog.rulesEvaluated = current.discrepancies.length;
          fixesApplied.push(`Set rulesEvaluated to ${current.discrepancies.length}`);
        }
        if (!current.auditLog.verdict || typeof current.auditLog.verdict !== 'string' || !current.auditLog.verdict.trim()) {
          current.auditLog.verdict = `Status: ${current.status}`;
          fixesApplied.push('Set default audit verdict string');
        }
      }

      // Re-evaluate post-repair
      const postReport = this.verifier.verify(current);
      const ledgerEntry: LedgerEntry = {
        round,
        timestamp: new Date().toISOString(),
        scoreBefore,
        scoreAfter: postReport.score,
        passed: postReport.passed,
        fixesApplied,
        nonMechanicalIssues: postReport.nonMechanicalIssues,
      };
      ledger.push(JSON.stringify(ledgerEntry));
      lastReport = postReport;

      if (postReport.passed || fixesApplied.length === 0) {
        break;
      }
    }

    return {
      result: current,
      rounds: round,
      passed: lastReport.passed,
      score: lastReport.score,
      ledger,
      reportedIssues: lastReport.nonMechanicalIssues,
    };
  }
}

export function verifyIntakeResult(payload: unknown, rubric?: RubricConfig): VerificationReport {
  const verifier = new IntakeResultVerifier(rubric);
  return verifier.verify(payload);
}

export function repairIntakeResult(
  result: ReconciliationResult,
  options?: { maxRounds?: number }
): RepairLoopResult {
  const loop = new IntakeRepairLoop(undefined, options);
  return loop.repair(result);
}
