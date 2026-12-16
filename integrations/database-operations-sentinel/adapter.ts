// Adapter connecting GovPass intake reconciliation to database-operations-sentinel's public recovery_workflow CLI.

import { execFile } from 'node:child_process';
import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';

export type SentinelErrorCode = 'INVALID_CONFIG' | 'INVALID_INPUT' | 'CLI_ERROR' | 'MALFORMED_RESPONSE';

export class SentinelBridgeError extends Error {
  readonly code: SentinelErrorCode;
  constructor(code: SentinelErrorCode, message: string) {
    super(message);
    this.name = 'SentinelBridgeError';
    this.code = code;
  }
}

export interface SentinelCliConfig { repoPath: string; pythonBin?: string; }
export interface RecoveryFinding { store_id: string; code: string; message: string; }
export interface WorkflowRecoveryReport {
  workflow_id: string;
  state: string;
  ready: boolean;
  checks_total: number;
  checks_passed: number;
  findings: RecoveryFinding[];
}
export interface VerifyRecoveryOptions { approve?: boolean; approver?: string; ledgerPath?: string; }
export interface SentinelRecoveryClient {
  verifyRecovery(manifestPath: string, opts?: VerifyRecoveryOptions): Promise<WorkflowRecoveryReport>;
}
export interface RecoveryGateOptions { reconciliationOptions?: ReconciliationOptions; verifyOptions?: VerifyRecoveryOptions; }
export interface RecoveryGatedResult {
  reconciliation: ReconciliationResult;
  recoveryReport: WorkflowRecoveryReport;
  commitAllowed: boolean;
  blockedReasons: string[];
}
export interface RecoveryGateEvalCase {
  caseId: string;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  report: WorkflowRecoveryReport;
  expectedCommitAllowed: boolean;
}
export interface RecoveryEvalSummary {
  totalCases: number;
  baselinePassed: number;
  combinedPassed: number;
  combinedAccuracy: number;
}

function parseReport(rawStdout: string): WorkflowRecoveryReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch {
    throw new SentinelBridgeError('MALFORMED_RESPONSE', 'sentinel recovery_workflow emitted invalid JSON.');
  }
  const r = parsed as Record<string, unknown>;
  if (!r || typeof r !== 'object' || typeof r.workflow_id !== 'string' || typeof r.ready !== 'boolean' || !Array.isArray(r.findings)) {
    throw new SentinelBridgeError('MALFORMED_RESPONSE', 'sentinel recovery_workflow output missing required report fields.');
  }
  return r as unknown as WorkflowRecoveryReport;
}

export function createCliSentinelRecoveryClient(config: SentinelCliConfig): SentinelRecoveryClient {
  const repoPath = config?.repoPath?.trim();
  const pythonBin = (config?.pythonBin || 'python3').trim();
  if (!repoPath || !pythonBin) {
    throw new SentinelBridgeError('INVALID_CONFIG', 'repoPath and pythonBin must be non-empty strings.');
  }
  return {
    verifyRecovery(manifestPath: string, opts: VerifyRecoveryOptions = {}): Promise<WorkflowRecoveryReport> {
      const cleanManifest = manifestPath?.trim();
      if (!cleanManifest) {
        return Promise.reject(new SentinelBridgeError('INVALID_INPUT', 'manifestPath must be a non-empty string.'));
      }
      const args = ['-m', 'sentinel.recovery_workflow', '--manifest', cleanManifest];
      if (opts.approve) {
        args.push('--approve');
        if (opts.approver?.trim()) args.push('--approver', opts.approver.trim());
      }
      if (opts.ledgerPath?.trim()) args.push('--ledger', opts.ledgerPath.trim());

      return new Promise((resolve, reject) => {
        execFile(pythonBin, args, { cwd: repoPath }, (error, stdout, stderr) => {
          const exitCode = error && typeof (error as NodeJS.ErrnoException).code === 'number'
            ? Number((error as NodeJS.ErrnoException).code)
            : error ? 1 : 0;
          if (exitCode !== 0 && exitCode !== 2) {
            reject(new SentinelBridgeError('CLI_ERROR', stderr?.trim() || error?.message || `CLI failed with exit ${exitCode}`));
            return;
          }
          try { resolve(parseReport(stdout)); } catch (err) { reject(err); }
        });
      });
    },
  };
}

export async function reconcileWithRecoveryGate(
  profile: DeclaredProfile,
  evidence: ExtractedEvidence[],
  manifestPath: string,
  client: SentinelRecoveryClient,
  options: RecoveryGateOptions = {}
): Promise<RecoveryGatedResult> {
  if (!manifestPath?.trim()) {
    throw new SentinelBridgeError('INVALID_INPUT', 'manifestPath must be a non-empty string.');
  }
  const reconciliation = reconcileIntakeRecord(profile, evidence, options.reconciliationOptions);
  const recoveryReport = await client.verifyRecovery(manifestPath, options.verifyOptions);
  const blockedReasons: string[] = [];
  if (!reconciliation.eligibleForAutoSubmission) blockedReasons.push(`INTAKE_${reconciliation.status}`);
  if (!recoveryReport.ready || recoveryReport.state !== 'VERIFIED_RECOVERABLE') {
    const codes = recoveryReport.findings.map((f) => f.code).join(',') || recoveryReport.state;
    blockedReasons.push(`RECOVERY_${recoveryReport.state}:${codes}`);
  }
  return { reconciliation, recoveryReport, commitAllowed: blockedReasons.length === 0, blockedReasons };
}

export function evaluateRecoveryGateSuite(
  cases: RecoveryGateEvalCase[],
  reconcileFn: typeof reconcileIntakeRecord = reconcileIntakeRecord
): RecoveryEvalSummary {
  let baselinePassed = 0;
  let combinedPassed = 0;
  for (const c of cases) {
    const rec = reconcileFn(c.profile, c.evidence);
    if (rec.eligibleForAutoSubmission === c.expectedCommitAllowed) baselinePassed += 1;
    if ((rec.eligibleForAutoSubmission && c.report.ready && c.report.state === 'VERIFIED_RECOVERABLE') === c.expectedCommitAllowed) {
      combinedPassed += 1;
    }
  }
  const totalCases = cases.length;
  return { totalCases, baselinePassed, combinedPassed, combinedAccuracy: totalCases === 0 ? 0 : Number((combinedPassed / totalCases).toFixed(4)) };
}
