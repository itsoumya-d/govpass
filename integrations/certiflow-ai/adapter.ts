/**
 * HTTP API adapter connecting GovPass intake reconciliation and mobile release gating
 * to certiflow-ai's public /api/health, /api/verify, and /api/export endpoints.
 */

import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';
import {
  DeviceCompatibilitySample,
  MobileQASpec,
  QAGateReport,
  ReleaseDefectReport,
  evaluateMobileQARelease,
} from '@/lib/mobile-qa-release-gate';

export type CertiFlowErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'API_ERROR'
  | 'MALFORMED_RESPONSE';

export class CertiFlowBridgeError extends Error {
  readonly code: CertiFlowErrorCode;

  constructor(code: CertiFlowErrorCode, message: string) {
    super(message);
    this.name = 'CertiFlowBridgeError';
    this.code = code;
  }
}

export interface ControlVerifyRequest {
  controlId: string;
  controlName: string;
  workflowType?: 'access_control' | 'encryption_audit' | 'backup_verification' | string;
  configData?: Record<string, unknown>;
}

export interface ControlVerifyResponse {
  controlId: string;
  controlName: string;
  verificationMethod: string;
  status: 'pass' | 'fail';
  confidence?: number;
  timestamp: string;
}

export interface CertiFlowHealthResponse {
  status: 'healthy' | 'degraded' | string;
  version: string;
}

export interface CertiFlowExportResponse {
  generatedAt: string;
  complianceSummary: {
    overallScore: number;
    totalControls: number;
    passingControls: number;
    failingControls: number;
    pendingControls: number;
  };
  frameworks: Array<{
    id: string;
    name: string;
    complianceScore: number;
  }>;
}

export interface CertiFlowClient {
  checkHealth(): Promise<CertiFlowHealthResponse>;
  verifyControl(control: ControlVerifyRequest): Promise<ControlVerifyResponse>;
  fetchExportReport(frameworkId?: string): Promise<CertiFlowExportResponse>;
}

export interface GovernedReleaseInput {
  frameworkId: string;
  minComplianceScore: number;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  reconciliationOptions?: ReconciliationOptions;
  qaSpec: MobileQASpec;
  devices: DeviceCompatibilitySample[];
  defects: ReleaseDefectReport[];
  controls: ControlVerifyRequest[];
}

export interface GovernedReleaseReport {
  allowed: boolean;
  verdict: 'GO' | 'BLOCKED';
  reconciliation: ReconciliationResult;
  qaGate: QAGateReport;
  verifiedControls: ControlVerifyResponse[];
  frameworkScore: number;
  blockers: string[];
}

export interface GovernedEvalCase {
  caseId: string;
  applicantId: string;
  annualIncome: number;
  extractedIncome: number;
  observedFps: number;
  verifyStatuses: Array<'pass' | 'fail'>;
  exportScore: number;
  expectedBaselineAllowed: boolean;
  expectedGovernedAllowed: boolean;
  rationale: string;
}

export interface GovernedEvalSummary {
  totalCases: number;
  baselineCorrect: number;
  governedCorrect: number;
  accuracy: number;
}

async function parseJsonResponse<T>(resp: Response, endpoint: string): Promise<T> {
  if (!resp.ok) {
    throw new CertiFlowBridgeError('API_ERROR', `certiflow-ai ${endpoint} returned HTTP ${resp.status}`);
  }
  const raw = await resp.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new CertiFlowBridgeError('MALFORMED_RESPONSE', `certiflow-ai ${endpoint} returned invalid JSON`);
  }
}

/**
 * Create a typed HTTP client calling certiflow-ai's public /api/health, /api/verify,
 * and /api/export routes without duplicating certiflow-ai evaluation internals.
 */
export function createHttpCertiFlowClient(
  baseUrl: string,
  options: { fetchFn?: typeof fetch; timeoutMs?: number; bearerToken?: string } = {},
): CertiFlowClient {
  if (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new CertiFlowBridgeError('INVALID_CONFIG', 'baseUrl must be a non-empty HTTP URL');
  }
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CertiFlowBridgeError('INVALID_CONFIG', 'timeoutMs must be a positive number');
  }
  const root = baseUrl.trim().replace(/\/+$/, '');
  const fetchImpl = options.fetchFn ?? fetch;

  function buildHeaders(hasJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (hasJsonBody) {
      headers['content-type'] = 'application/json';
    }
    if (options.bearerToken) {
      headers.authorization = `Bearer ${options.bearerToken}`;
    }
    return headers;
  }

  return {
    async checkHealth(): Promise<CertiFlowHealthResponse> {
      const resp = await fetchImpl(`${root}/api/health`, {
        method: 'GET',
        headers: buildHeaders(false),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const parsed = await parseJsonResponse<CertiFlowHealthResponse>(resp, '/api/health');
      if (!parsed || typeof parsed.status !== 'string') {
        throw new CertiFlowBridgeError('MALFORMED_RESPONSE', 'certiflow-ai /api/health missing status');
      }
      return parsed;
    },

    async verifyControl(control: ControlVerifyRequest): Promise<ControlVerifyResponse> {
      if (!control.controlId?.trim() || !control.controlName?.trim()) {
        throw new CertiFlowBridgeError('INVALID_INPUT', 'controlId and controlName are required');
      }
      const resp = await fetchImpl(`${root}/api/verify`, {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify(control),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const parsed = await parseJsonResponse<ControlVerifyResponse>(resp, '/api/verify');
      if (!parsed || (parsed.status !== 'pass' && parsed.status !== 'fail')) {
        throw new CertiFlowBridgeError('MALFORMED_RESPONSE', 'certiflow-ai /api/verify missing pass/fail status');
      }
      return parsed;
    },

    async fetchExportReport(frameworkId?: string): Promise<CertiFlowExportResponse> {
      const qs = new URLSearchParams({ format: 'json' });
      if (frameworkId?.trim()) {
        qs.set('framework', frameworkId.trim());
      }
      const resp = await fetchImpl(`${root}/api/export?${qs.toString()}`, {
        method: 'GET',
        headers: buildHeaders(false),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const parsed = await parseJsonResponse<CertiFlowExportResponse>(resp, '/api/export');
      if (
        !parsed ||
        !parsed.complianceSummary ||
        typeof parsed.complianceSummary.overallScore !== 'number'
      ) {
        throw new CertiFlowBridgeError('MALFORMED_RESPONSE', 'certiflow-ai /api/export missing complianceSummary');
      }
      return parsed;
    },
  };
}

/**
 * Join GovPass intake reconciliation and mobile QA release checks with live
 * certiflow-ai control verification and framework score thresholds.
 */
export async function evaluateGovernedRelease(
  input: GovernedReleaseInput,
  client: CertiFlowClient,
): Promise<GovernedReleaseReport> {
  if (!input.frameworkId?.trim()) {
    throw new CertiFlowBridgeError('INVALID_INPUT', 'frameworkId must be non-empty');
  }
  if (!Array.isArray(input.controls) || input.controls.length === 0) {
    throw new CertiFlowBridgeError('INVALID_INPUT', 'At least one compliance control check is required');
  }
  if (!Number.isFinite(input.minComplianceScore) || input.minComplianceScore < 0 || input.minComplianceScore > 100) {
    throw new CertiFlowBridgeError('INVALID_INPUT', 'minComplianceScore must be within [0, 100]');
  }

  const reconciliation = reconcileIntakeRecord(
    input.profile,
    input.evidence,
    input.reconciliationOptions,
  );
  const qaGate = evaluateMobileQARelease(input.qaSpec, input.devices, input.defects);
  const verifiedControls = await Promise.all(
    input.controls.map((control) => client.verifyControl(control)),
  );
  const exportReport = await client.fetchExportReport(input.frameworkId);
  const matchedFramework = exportReport.frameworks?.find((fw) => fw.id === input.frameworkId);
  const frameworkScore = matchedFramework
    ? matchedFramework.complianceScore
    : exportReport.complianceSummary.overallScore;

  const blockers: string[] = [];
  if (!reconciliation.eligibleForAutoSubmission) {
    blockers.push(`Intake status ${reconciliation.status} is not eligible for auto-submission`);
  }
  if (!qaGate.approved) {
    blockers.push(...qaGate.blockingIssues);
  }
  for (const ctrl of verifiedControls) {
    if (ctrl.status !== 'pass') {
      blockers.push(`certiflow-ai control ${ctrl.controlId} (${ctrl.controlName}) failed`);
    }
  }
  if (frameworkScore < input.minComplianceScore) {
    blockers.push(
      `Framework ${input.frameworkId} complianceScore ${frameworkScore} < ${input.minComplianceScore}`,
    );
  }

  const allowed = blockers.length === 0;
  return {
    allowed,
    verdict: allowed ? 'GO' : 'BLOCKED',
    reconciliation,
    qaGate,
    verifiedControls,
    frameworkScore,
    blockers,
  };
}

/**
 * Benchmark baseline intake-only auto-submission against the full GovPass + certiflow-ai
 * compliance & mobile release gate over a fixed judged suite.
 */
export async function runCertiFlowGovernanceEval(
  cases: GovernedEvalCase[],
  minComplianceScore: number,
  template: {
    profile: DeclaredProfile;
    evidence: ExtractedEvidence[];
    qaSpec: MobileQASpec;
    devices: DeviceCompatibilitySample[];
    defects: ReleaseDefectReport[];
    controls: ControlVerifyRequest[];
  },
  clientFactory: (c: GovernedEvalCase) => CertiFlowClient,
): Promise<GovernedEvalSummary> {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new CertiFlowBridgeError('INVALID_INPUT', 'At least one eval case is required');
  }

  let baselineCorrect = 0;
  let governedCorrect = 0;

  for (const item of cases) {
    const profile: DeclaredProfile = {
      ...template.profile,
      applicantId: item.applicantId,
      annualIncome: item.annualIncome,
    };
    const evidence: ExtractedEvidence[] = template.evidence.map((ev) =>
      ev.documentType === 'tax_return' ? { ...ev, extractedIncome: item.extractedIncome } : ev,
    );
    const devices: DeviceCompatibilitySample[] = template.devices.map((dev) =>
      dev.platform === 'android' ? { ...dev, observedFps: item.observedFps } : dev,
    );

    const baselineOnly = reconcileIntakeRecord(profile, evidence);
    if (baselineOnly.eligibleForAutoSubmission === item.expectedGovernedAllowed) {
      baselineCorrect += 1;
    }

    const report = await evaluateGovernedRelease(
      {
        frameworkId: 'soc2',
        minComplianceScore,
        profile,
        evidence,
        qaSpec: template.qaSpec,
        devices,
        defects: template.defects,
        controls: template.controls,
      },
      clientFactory(item),
    );
    if (report.allowed === item.expectedGovernedAllowed) {
      governedCorrect += 1;
    }
  }

  return {
    totalCases: cases.length,
    baselineCorrect,
    governedCorrect,
    accuracy: Number((governedCorrect / cases.length).toFixed(4)),
  };
}
