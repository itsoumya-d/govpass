export type BackendRuntime = 'python' | 'typescript' | 'node' | 'go';
export type BackendAuthMode = 'bearer' | 'oauth2' | 'mtls';

export interface BackendApiTarget {
  serviceId: string;
  baseUrl: string;
  runtime: BackendRuntime;
  authMode: BackendAuthMode;
}

export interface RagChunk {
  chunkId: string;
  docId: string;
  text: string;
}

export interface RagEvalCase {
  caseId: string;
  query: string;
  retrievedChunks: RagChunk[];
  answer: string;
  citations: string[];
  expectedFacts: string[];
  toolCallsCount: number;
  maxToolCalls: number;
  latencyMs: number;
  expectedPass?: boolean;
}

export interface RagEvalPolicy {
  maxLatencyMs: number;
  minFactRecall: number;
  requireCitations: boolean;
  timeoutMs?: number;
}

export interface RagEvalCaseReport {
  caseId: string;
  passed: boolean;
  factRecall: number;
  failedChecks: string[];
  backendStatus?: number;
  reportDigest: string;
}

export interface EnterpriseRagEvalSummary {
  totalCases: number;
  naiveAccurate: number;
  governedAccurate: number;
  beforeScore: number;
  afterScore: number;
  suiteDigest: string;
  reports: RagEvalCaseReport[];
}

export type BackendProbeFn = (
  url: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
) => Promise<{ ok: boolean; status: number; data?: Record<string, unknown> }>;

export class EnterpriseRagEvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnterpriseRagEvalError';
  }
}

function stableHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function validatePolicy(policy: RagEvalPolicy): void {
  if (!Number.isFinite(policy.maxLatencyMs) || policy.maxLatencyMs <= 0) {
    throw new EnterpriseRagEvalError('maxLatencyMs must be positive');
  }
  if (!Number.isFinite(policy.minFactRecall) || policy.minFactRecall < 0 || policy.minFactRecall > 1) {
    throw new EnterpriseRagEvalError('minFactRecall must be between 0 and 1');
  }
  if (policy.timeoutMs !== undefined && policy.timeoutMs <= 0) {
    throw new EnterpriseRagEvalError('timeoutMs must be positive');
  }
}

function validateTarget(target: BackendApiTarget): string {
  if (!target.serviceId.trim()) throw new EnterpriseRagEvalError('serviceId must be non-empty');
  let parsed: URL;
  try {
    parsed = new URL(target.baseUrl);
  } catch {
    throw new EnterpriseRagEvalError(`invalid baseUrl: ${target.baseUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EnterpriseRagEvalError('baseUrl must use http or https');
  }
  return target.baseUrl.replace(/\/$/, '');
}

/** Validate a single RAG & agentic workflow case and optionally probe an enterprise backend API. */
export async function evaluateRagWorkflowCase(
  evalCase: RagEvalCase,
  policy: RagEvalPolicy,
  target?: BackendApiTarget,
  probe?: BackendProbeFn,
): Promise<RagEvalCaseReport> {
  validatePolicy(policy);
  if (!evalCase.caseId.trim() || !evalCase.query.trim()) {
    throw new EnterpriseRagEvalError('caseId and query must be non-empty');
  }
  if (evalCase.latencyMs < 0 || evalCase.toolCallsCount < 0 || evalCase.maxToolCalls < 1) {
    throw new EnterpriseRagEvalError('latencyMs and tool counts must be non-negative');
  }

  let backendStatus: number | undefined;
  if (target && probe) {
    const cleanBase = validateTarget(target);
    const res = await probe(
      `${cleanBase}/v1/eval/verify`,
      { serviceId: target.serviceId, runtime: target.runtime, authMode: target.authMode, caseId: evalCase.caseId },
      policy.timeoutMs ?? 500,
    );
    backendStatus = res.status;
    if (!res.ok) throw new EnterpriseRagEvalError(`enterprise backend returned HTTP ${res.status}`);
  }

  const chunkIds = new Set(evalCase.retrievedChunks.map((c) => c.chunkId));
  const citationsValid =
    !policy.requireCitations ||
    (evalCase.citations.length > 0 && evalCase.citations.every((id) => chunkIds.has(id)));
  const normAns = evalCase.answer.toLowerCase();
  const hits = evalCase.expectedFacts.filter((f) => normAns.includes(f.toLowerCase())).length;
  const factRecall = evalCase.expectedFacts.length === 0 ? 1 : Number((hits / evalCase.expectedFacts.length).toFixed(4));

  const failedChecks: string[] = [];
  if (!citationsValid) failedChecks.push('citation_grounding');
  if (factRecall < policy.minFactRecall) failedChecks.push('fact_recall');
  if (evalCase.latencyMs > policy.maxLatencyMs) failedChecks.push('latency_budget');
  if (evalCase.toolCallsCount > evalCase.maxToolCalls) failedChecks.push('tool_budget');

  return {
    caseId: evalCase.caseId.trim(),
    passed: failedChecks.length === 0,
    factRecall,
    failedChecks,
    backendStatus,
    reportDigest: stableHex(`${evalCase.caseId.trim()}:${factRecall}:${failedChecks.join(',')}`),
  };
}

/** Run an enterprise RAG/agent eval suite and compare governed scoring against naive non-empty checks. */
export async function runEnterpriseRagEvalSuite(
  cases: RagEvalCase[],
  policy: RagEvalPolicy,
  target?: BackendApiTarget,
  probe?: BackendProbeFn,
): Promise<EnterpriseRagEvalSummary> {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new EnterpriseRagEvalError('cases must contain at least one eval case');
  }
  const reports: RagEvalCaseReport[] = [];
  let naiveAccurate = 0;
  let governedAccurate = 0;

  for (const c of cases) {
    const expected = c.expectedPass ?? true;
    const report = await evaluateRagWorkflowCase(c, policy, target, probe);
    reports.push(report);
    if ((c.answer.trim().length > 0) === expected) naiveAccurate += 1;
    if (report.passed === expected) governedAccurate += 1;
  }

  const sortedSummary = [...reports]
    .sort((a, b) => a.caseId.localeCompare(b.caseId))
    .map((r) => r.reportDigest)
    .join('|');
  return {
    totalCases: cases.length,
    naiveAccurate,
    governedAccurate,
    beforeScore: Number((naiveAccurate / cases.length).toFixed(4)),
    afterScore: Number((governedAccurate / cases.length).toFixed(4)),
    suiteDigest: stableHex(sortedSummary),
    reports,
  };
}
