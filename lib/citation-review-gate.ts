/**
 * Grounded LLM output verifier and human-approval gate for regulated compliance workflows.
 */

export type GateControlId =
  | 'SCHEMA_VALIDITY'
  | 'SOURCE_CLAUSE_EXISTENCE'
  | 'VERBATIM_SPAN_TRACEABILITY'
  | 'CONFIDENCE_FLOOR'
  | 'HUMAN_REVIEW_APPROVAL';

export interface ReviewPolicyConfig {
  workflowId: string;
  modelId: string;
  requireHumanApproval: boolean;
  minReviewerConfidence: number;
}

export interface SourceClause {
  docId: string;
  clauseRef: string;
  content: string;
}

export interface CitedLlmClaim {
  claimId: string;
  text: string;
  citedDocId: string;
  citedClauseRef: string;
  quotedSpan: string;
  confidence: number;
}

export interface LlmDraftOutput {
  requestId: string;
  claims: CitedLlmClaim[];
}

export interface ReviewerDecision {
  reviewerId: string;
  decision: 'APPROVED' | 'REJECTED';
  note?: string;
}

export type ReviewerResolver = (summary: {
  workflowId: string;
  requestId: string;
  claimCount: number;
  verifiedCount: number;
}) => Promise<ReviewerDecision>;

export interface ControlViolation {
  claimId: string;
  controlId: GateControlId;
  reason: string;
  remediation: string;
}

export interface VerifiedClaimRecord {
  claimId: string;
  citedDocId: string;
  citedClauseRef: string;
  confidence: number;
}

export interface AuditRecordSummary {
  workflowId: string;
  modelId: string;
  requestId: string;
  auditHash: string;
  reviewerId: string | null;
  citedSources: string[];
}

export interface ReviewGateResult {
  status: 'RELEASED' | 'NEEDS_REVIEW' | 'BLOCKED';
  releaseAllowed: boolean;
  controlsPassed: number;
  controlsTotal: number;
  verifiedClaims: VerifiedClaimRecord[];
  violations: ControlViolation[];
  auditRecord: AuditRecordSummary;
}

export class ReviewGateError extends Error {
  constructor(
    public readonly code: 'EMPTY_INPUT' | 'MALFORMED_INPUT' | 'REVIEWER_DEPENDENCY_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'ReviewGateError';
  }
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function stableHexDigest(input: string): string {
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

function validateInputs(
  policy: ReviewPolicyConfig,
  sources: SourceClause[],
  draft: LlmDraftOutput,
): Map<string, SourceClause> {
  if (!policy?.workflowId?.trim() || !policy?.modelId?.trim()) {
    throw new ReviewGateError('EMPTY_INPUT', 'workflowId and modelId must be non-empty');
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new ReviewGateError('EMPTY_INPUT', 'At least one source clause is required');
  }
  if (!draft?.requestId?.trim() || !Array.isArray(draft.claims) || draft.claims.length === 0) {
    throw new ReviewGateError('EMPTY_INPUT', 'Draft requestId and non-empty claims are required');
  }
  if (
    typeof policy.minReviewerConfidence !== 'number' ||
    Number.isNaN(policy.minReviewerConfidence) ||
    policy.minReviewerConfidence < 0 ||
    policy.minReviewerConfidence > 1
  ) {
    throw new ReviewGateError('MALFORMED_INPUT', 'minReviewerConfidence must be between 0 and 1');
  }

  const sourceIndex = new Map<string, SourceClause>();
  for (const s of sources) {
    if (!s?.docId?.trim() || !s?.clauseRef?.trim() || !s?.content?.trim()) {
      throw new ReviewGateError('MALFORMED_INPUT', 'Every SourceClause needs docId, clauseRef, and content');
    }
    sourceIndex.set(`${s.docId.trim()}::${s.clauseRef.trim()}`, s);
  }

  const seenClaimIds = new Set<string>();
  for (const c of draft.claims) {
    if (!c?.claimId?.trim() || !c?.text?.trim() || !c?.quotedSpan?.trim()) {
      throw new ReviewGateError('MALFORMED_INPUT', 'Each claim requires claimId, text, and quotedSpan');
    }
    if (seenClaimIds.has(c.claimId.trim())) {
      throw new ReviewGateError('MALFORMED_INPUT', `Duplicate claimId detected: ${c.claimId}`);
    }
    if (typeof c.confidence !== 'number' || Number.isNaN(c.confidence) || c.confidence < 0 || c.confidence > 1) {
      throw new ReviewGateError('MALFORMED_INPUT', `Invalid confidence for claim ${c.claimId}`);
    }
    seenClaimIds.add(c.claimId.trim());
  }
  return sourceIndex;
}

function checkClaims(
  policy: ReviewPolicyConfig,
  sourceIndex: Map<string, SourceClause>,
  claims: CitedLlmClaim[],
): { verifiedClaims: VerifiedClaimRecord[]; violations: ControlViolation[]; failedControls: Set<GateControlId> } {
  const verifiedClaims: VerifiedClaimRecord[] = [];
  const violations: ControlViolation[] = [];
  const failedControls = new Set<GateControlId>();

  for (const claim of claims) {
    const key = `${claim.citedDocId.trim()}::${claim.citedClauseRef.trim()}`;
    const clause = sourceIndex.get(key);
    if (!clause) {
      failedControls.add('SOURCE_CLAUSE_EXISTENCE');
      failedControls.add('VERBATIM_SPAN_TRACEABILITY');
      violations.push({
        claimId: claim.claimId,
        controlId: 'SOURCE_CLAUSE_EXISTENCE',
        reason: `Cited source ${key} does not exist in provided ground-truth documents`,
        remediation: 'Re-ground the claim against an indexed source docId and clauseRef',
      });
      continue;
    }

    if (!normalizeWhitespace(clause.content).includes(normalizeWhitespace(claim.quotedSpan))) {
      failedControls.add('VERBATIM_SPAN_TRACEABILITY');
      violations.push({
        claimId: claim.claimId,
        controlId: 'VERBATIM_SPAN_TRACEABILITY',
        reason: `Quoted span not found verbatim in ${key}`,
        remediation: 'Replace paraphrased or fabricated quote with an exact clause substring',
      });
      continue;
    }

    if (claim.confidence < policy.minReviewerConfidence) {
      failedControls.add('CONFIDENCE_FLOOR');
      violations.push({
        claimId: claim.claimId,
        controlId: 'CONFIDENCE_FLOOR',
        reason: `Claim confidence ${claim.confidence} is below floor ${policy.minReviewerConfidence}`,
        remediation: 'Escalate claim for manual subject-matter review or retrieve stronger evidence',
      });
      continue;
    }

    verifiedClaims.push({
      claimId: claim.claimId,
      citedDocId: claim.citedDocId.trim(),
      citedClauseRef: claim.citedClauseRef.trim(),
      confidence: claim.confidence,
    });
  }

  return { verifiedClaims, violations, failedControls };
}

/**
 * Evaluates every draft LLM claim for citation traceability and confidence before optional human sign-off.
 */
export async function evaluateAndGateLlmOutput(
  policy: ReviewPolicyConfig,
  sources: SourceClause[],
  draft: LlmDraftOutput,
  reviewerResolver?: ReviewerResolver,
): Promise<ReviewGateResult> {
  const sourceIndex = validateInputs(policy, sources, draft);
  const { verifiedClaims, violations, failedControls } = checkClaims(policy, sourceIndex, draft.claims);

  let reviewerId: string | null = null;
  let reviewerApproved = !policy.requireHumanApproval;

  if (policy.requireHumanApproval) {
    if (typeof reviewerResolver !== 'function') {
      throw new ReviewGateError('REVIEWER_DEPENDENCY_FAILED', 'requireHumanApproval is true but reviewerResolver was not supplied');
    }
    let decision: ReviewerDecision;
    try {
      decision = await reviewerResolver({
        workflowId: policy.workflowId.trim(),
        requestId: draft.requestId.trim(),
        claimCount: draft.claims.length,
        verifiedCount: verifiedClaims.length,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ReviewGateError('REVIEWER_DEPENDENCY_FAILED', `Reviewer dependency failed: ${msg}`);
    }
    if (!decision?.reviewerId?.trim() || (decision.decision !== 'APPROVED' && decision.decision !== 'REJECTED')) {
      throw new ReviewGateError('REVIEWER_DEPENDENCY_FAILED', 'Reviewer dependency returned malformed decision');
    }
    reviewerId = decision.reviewerId.trim();
    reviewerApproved = decision.decision === 'APPROVED';
    if (!reviewerApproved) {
      failedControls.add('HUMAN_REVIEW_APPROVAL');
    }
  }

  const controlsTotal = 5;
  const controlsPassed = controlsTotal - failedControls.size;
  const releaseAllowed = violations.length === 0 && reviewerApproved;
  const status = releaseAllowed ? 'RELEASED' : violations.length > 0 ? 'BLOCKED' : 'NEEDS_REVIEW';
  const citedSources = Array.from(new Set(draft.claims.map((c) => `${c.citedDocId.trim()}::${c.citedClauseRef.trim()}`))).sort();
  const auditHash = stableHexDigest(
    JSON.stringify({
      workflowId: policy.workflowId.trim(),
      modelId: policy.modelId.trim(),
      requestId: draft.requestId.trim(),
      claims: draft.claims.map((c) => [c.claimId, c.citedDocId, c.citedClauseRef, c.quotedSpan, c.confidence]),
    }),
  );

  return {
    status,
    releaseAllowed,
    controlsPassed,
    controlsTotal,
    verifiedClaims,
    violations,
    auditRecord: {
      workflowId: policy.workflowId.trim(),
      modelId: policy.modelId.trim(),
      requestId: draft.requestId.trim(),
      auditHash,
      reviewerId,
      citedSources,
    },
  };
}
