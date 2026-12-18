/**
 * Adapter integrating GovPass intake reconciliation with k8s-runtime-admission-guard's public CLI (`scripts/guard.py validate`).
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { DeclaredProfile, ExtractedEvidence, ReconciliationOptions, ReconciliationResult, reconcileIntakeRecord } from '@/lib/intake-reconciliation';

const execFileAsync = promisify(execFile);

export interface AdmissionReviewReport {
  apiVersion: string;
  kind: string;
  response: { uid: string; allowed: boolean; status?: { code?: number; message?: string } };
  freshness_warnings?: string[];
}

export interface ValidateAdmissionOptions { country?: string }
export interface K8sAdmissionClientConfig { repoPath: string; pythonBin?: string; timeoutMs?: number }
export interface K8sAdmissionClient { validateAdmissionReview(reviewPath: string, options?: ValidateAdmissionOptions): Promise<AdmissionReviewReport> }

export interface AdmissionGateResult {
  reconciliation: ReconciliationResult;
  admissionReport: AdmissionReviewReport;
  commitAllowed: boolean;
  blockedReasons: string[];
}

export interface AdmissionGateEvalCase {
  caseId: string;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  report: AdmissionReviewReport;
  expectedCommitAllowed: boolean;
}

export interface AdmissionEvalSummary { totalCases: number; baselinePassed: number; combinedPassed: number; combinedAccuracy: number }
export type AdmissionBridgeErrorCode = 'INVALID_CONFIG' | 'INVALID_INPUT' | 'CLI_ERROR' | 'MALFORMED_RESPONSE';

export class AdmissionBridgeError extends Error {
  readonly code: AdmissionBridgeErrorCode;
  readonly exitCode?: number;

  constructor(code: AdmissionBridgeErrorCode, message: string, exitCode?: number) {
    super(message);
    this.name = 'AdmissionBridgeError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function parseAdmissionReviewReport(rawStdout: string): AdmissionReviewReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (err) {
    throw new AdmissionBridgeError('MALFORMED_RESPONSE', `Invalid JSON from k8s-runtime-admission-guard CLI: ${(err as Error).message}`);
  }
  const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const resp = obj?.response as Record<string, unknown> | undefined;
  if (!obj || !resp || typeof resp.uid !== 'string' || typeof resp.allowed !== 'boolean') {
    throw new AdmissionBridgeError('MALFORMED_RESPONSE', 'AdmissionReview CLI output missing valid response.uid or response.allowed.');
  }
  return obj as unknown as AdmissionReviewReport;
}

export function createCliK8sAdmissionClient(config: K8sAdmissionClientConfig): K8sAdmissionClient {
  const repoPath = config.repoPath.trim();
  if (!repoPath) throw new AdmissionBridgeError('INVALID_CONFIG', 'repoPath must be a non-empty local path to k8s-runtime-admission-guard.');
  const pythonBin = (config.pythonBin ?? 'python3').trim() || 'python3';
  const timeoutMs = config.timeoutMs ?? 15_000;

  return {
    async validateAdmissionReview(reviewPath: string, options?: ValidateAdmissionOptions): Promise<AdmissionReviewReport> {
      const target = reviewPath.trim();
      if (!target || !fs.existsSync(target)) {
        throw new AdmissionBridgeError('INVALID_INPUT', target ? `reviewPath does not exist: ${target}` : 'reviewPath must be a non-empty file path.');
      }
      const cliArgs = ['scripts/guard.py', 'validate', '--file', target];
      if (options?.country !== undefined) {
        const cc = options.country.trim();
        if (!/^[a-z]{2}$/i.test(cc)) throw new AdmissionBridgeError('INVALID_INPUT', 'country must be a 2-letter ISO code (for example, in or sg).');
        cliArgs.push('--country', cc.toLowerCase());
      }
      try {
        const { stdout } = await execFileAsync(pythonBin, cliArgs, { cwd: repoPath, timeout: timeoutMs, encoding: 'utf8' });
        return parseAdmissionReviewReport(stdout);
      } catch (err) {
        if (err instanceof AdmissionBridgeError) throw err;
        const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string };
        // guard.py validate exits with code 1 on structured AdmissionReview denials while emitting JSON to stdout.
        if (e.code === 1 && typeof e.stdout === 'string' && e.stdout.trim()) {
          try {
            const parsed = JSON.parse(e.stdout) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && parsed.response) return parseAdmissionReviewReport(e.stdout);
          } catch {
            // Fall through to CLI_ERROR when stdout on exit 1 is not an AdmissionReview payload.
          }
        }
        throw new AdmissionBridgeError('CLI_ERROR', e.stderr?.trim() || e.message || 'guard.py execution failed', typeof e.code === 'number' ? e.code : undefined);
      }
    },
  };
}

export async function reconcileWithAdmissionGate(
  profile: DeclaredProfile,
  evidence: ExtractedEvidence[],
  reviewPath: string,
  client: K8sAdmissionClient,
  options?: { reconciliation?: ReconciliationOptions; admission?: ValidateAdmissionOptions }
): Promise<AdmissionGateResult> {
  const reconciliation = reconcileIntakeRecord(profile, evidence, options?.reconciliation);
  const admissionReport = await client.validateAdmissionReview(reviewPath, options?.admission);
  const blockedReasons: string[] = [];
  if (!reconciliation.eligibleForAutoSubmission) blockedReasons.push(`INTAKE_${reconciliation.status}`);
  if (!admissionReport.response.allowed) {
    const code = admissionReport.response.status?.code ?? 403;
    const msg = admissionReport.response.status?.message ?? 'admission denied';
    blockedReasons.push(`ADMISSION_DENIED:${code}:${msg}`);
  }
  return { reconciliation, admissionReport, commitAllowed: blockedReasons.length === 0, blockedReasons };
}

export function evaluateAdmissionGateSuite(
  cases: AdmissionGateEvalCase[],
  reconcileFn: typeof reconcileIntakeRecord = reconcileIntakeRecord
): AdmissionEvalSummary {
  let baselinePassed = 0;
  let combinedPassed = 0;
  for (const c of cases) {
    const rec = reconcileFn(c.profile, c.evidence);
    if (rec.eligibleForAutoSubmission === c.expectedCommitAllowed) baselinePassed += 1;
    if ((rec.eligibleForAutoSubmission && c.report.response.allowed) === c.expectedCommitAllowed) combinedPassed += 1;
  }
  const totalCases = cases.length;
  return { totalCases, baselinePassed, combinedPassed, combinedAccuracy: totalCases === 0 ? 0 : Number((combinedPassed / totalCases).toFixed(4)) };
}
