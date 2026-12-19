/**
 * Adapter integrating GovPass intake reconciliation with llm-control-plane's public HTTP API (`POST /v1/assurance/evaluate`).
 */

import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';

export interface AssuranceSuiteInput {
  suite_id: string;
  domain: string;
  pass_rate: number;
  robustness_score: number;
  p95_latency_ms: number;
}

export interface OrchestrationPostureInput {
  namespace: string;
  replicas: number;
  memory_mb: number;
  run_as_non_root?: boolean;
  isolate_egress?: boolean;
}

export interface AssuranceEvaluationRequest {
  evaluation_id: string;
  model_id: string;
  suites: AssuranceSuiteInput[];
  orchestration: OrchestrationPostureInput;
}

export interface AssuranceEvaluationResponse {
  evaluation_id: string;
  model_id: string;
  approved: boolean;
  aggregate_pass_rate: number;
  min_robustness: number;
  max_p95_latency_ms: number;
  failed_checks: string[];
  ui_telemetry?: Record<string, unknown>;
}

export interface ControlPlaneClientConfig {
  baseUrl: string;
  timeoutMs?: number;
}

export interface ControlPlaneAssuranceClient {
  evaluateAssurance(request: AssuranceEvaluationRequest): Promise<AssuranceEvaluationResponse>;
}

export interface AssuranceBridgeResult {
  reconciliation: ReconciliationResult;
  assuranceReport: AssuranceEvaluationResponse;
  commitAllowed: boolean;
  blockedReasons: string[];
}

export interface ControlPlaneEvalCase {
  caseId: string;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  report: AssuranceEvaluationResponse;
  expectedCommitAllowed: boolean;
}

export interface ControlPlaneEvalSummary {
  totalCases: number;
  baselinePassed: number;
  combinedPassed: number;
  combinedAccuracy: number;
}

export type ControlPlaneBridgeErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'MALFORMED_RESPONSE';

export class ControlPlaneBridgeError extends Error {
  readonly code: ControlPlaneBridgeErrorCode;
  readonly statusCode?: number;

  constructor(code: ControlPlaneBridgeErrorCode, message: string, statusCode?: number) {
    super(message);
    this.name = 'ControlPlaneBridgeError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function parseAssuranceResponse(rawBody: string): AssuranceEvaluationResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    throw new ControlPlaneBridgeError(
      'MALFORMED_RESPONSE',
      `Invalid JSON from llm-control-plane HTTP API: ${(err as Error).message}`
    );
  }
  const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  if (
    !obj ||
    typeof obj.evaluation_id !== 'string' ||
    typeof obj.approved !== 'boolean' ||
    !Array.isArray(obj.failed_checks)
  ) {
    throw new ControlPlaneBridgeError(
      'MALFORMED_RESPONSE',
      'llm-control-plane response missing required evaluation_id, approved, or failed_checks fields.'
    );
  }
  return obj as unknown as AssuranceEvaluationResponse;
}

function validateEvaluationRequest(request: AssuranceEvaluationRequest): void {
  if (!request || !request.evaluation_id?.trim() || !request.model_id?.trim()) {
    throw new ControlPlaneBridgeError('INVALID_INPUT', 'evaluation_id and model_id must be non-empty.');
  }
  if (!Array.isArray(request.suites) || request.suites.length === 0) {
    throw new ControlPlaneBridgeError('INVALID_INPUT', 'At least one assurance suite is required.');
  }
  if (!request.orchestration?.namespace?.trim()) {
    throw new ControlPlaneBridgeError('INVALID_INPUT', 'orchestration.namespace must be non-empty.');
  }
}

export function createHttpControlPlaneClient(config: ControlPlaneClientConfig): ControlPlaneAssuranceClient {
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl || !/^https?:\/\/.+/i.test(baseUrl)) {
    throw new ControlPlaneBridgeError(
      'INVALID_CONFIG',
      'baseUrl must be a valid http(s) URL pointing to llm-control-plane.'
    );
  }
  const timeoutMs = config.timeoutMs ?? 5_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ControlPlaneBridgeError('INVALID_CONFIG', 'timeoutMs must be a positive finite number.');
  }

  return {
    async evaluateAssurance(request: AssuranceEvaluationRequest): Promise<AssuranceEvaluationResponse> {
      validateEvaluationRequest(request);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${baseUrl}/v1/assurance/evaluate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          signal: controller.signal,
        });
        const raw = await res.text();
        if (!res.ok) {
          throw new ControlPlaneBridgeError(
            'HTTP_ERROR',
            `llm-control-plane returned HTTP ${res.status}: ${raw.slice(0, 200)}`,
            res.status
          );
        }
        return parseAssuranceResponse(raw);
      } catch (err) {
        if (err instanceof ControlPlaneBridgeError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (controller.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
          throw new ControlPlaneBridgeError(
            'TIMEOUT',
            `llm-control-plane request exceeded ${timeoutMs}ms timeout.`
          );
        }
        throw new ControlPlaneBridgeError('HTTP_ERROR', `Failed to reach llm-control-plane: ${msg}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function reconcileWithAssuranceGate(
  profile: DeclaredProfile,
  evidence: ExtractedEvidence[],
  assuranceRequest: AssuranceEvaluationRequest,
  client: ControlPlaneAssuranceClient,
  options?: ReconciliationOptions
): Promise<AssuranceBridgeResult> {
  const reconciliation = reconcileIntakeRecord(profile, evidence, options);
  const assuranceReport = await client.evaluateAssurance(assuranceRequest);
  const blockedReasons: string[] = [];
  if (!reconciliation.eligibleForAutoSubmission) {
    blockedReasons.push(`INTAKE_${reconciliation.status}`);
  }
  if (!assuranceReport.approved) {
    const details = assuranceReport.failed_checks.length ? assuranceReport.failed_checks.join(', ') : 'denied';
    blockedReasons.push(`ASSURANCE_DENIED:${details}`);
  }
  return {
    reconciliation,
    assuranceReport,
    commitAllowed: blockedReasons.length === 0,
    blockedReasons,
  };
}

export function evaluateControlPlaneBridgeSuite(
  cases: ControlPlaneEvalCase[],
  reconcileFn: typeof reconcileIntakeRecord = reconcileIntakeRecord
): ControlPlaneEvalSummary {
  let baselinePassed = 0;
  let combinedPassed = 0;
  for (const c of cases) {
    const rec = reconcileFn(c.profile, c.evidence);
    if (rec.eligibleForAutoSubmission === c.expectedCommitAllowed) {
      baselinePassed += 1;
    }
    if ((rec.eligibleForAutoSubmission && c.report.approved) === c.expectedCommitAllowed) {
      combinedPassed += 1;
    }
  }
  const totalCases = cases.length;
  return {
    totalCases,
    baselinePassed,
    combinedPassed,
    combinedAccuracy: totalCases === 0 ? 0 : Number((combinedPassed / totalCases).toFixed(4)),
  };
}
