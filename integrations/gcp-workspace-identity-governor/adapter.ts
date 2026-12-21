export interface GovernorCheckResult {
  target: string;
  case_id: string;
  passed: boolean;
}

export interface GovernorTargetsSummary {
  checks_total: number;
  checks_passed: number;
  results: GovernorCheckResult[];
}

export interface IdentityRolloutRecord {
  caseId: string;
  environment: 'development' | 'staging' | 'production';
  requestedRoles: string[];
  decision: 'APPROVED' | 'DOWNGRADED' | 'DRIFT_FOUND' | 'BLOCKED';
  summary: GovernorTargetsSummary;
}

export interface IdentityGatePolicy {
  requiredTargets: string[];
  privilegedProdRoles: string[];
}

export interface IdentityGateDecision {
  caseId: string;
  status: 'approved' | 'blocked';
  checksPassed: number;
  checksTotal: number;
  cloudTargets: string[];
  reasons: string[];
}

export interface IdentityGateBatchReport {
  casesIn: number;
  approved: number;
  blocked: number;
  beforeMatched: number;
  afterMatched: number;
  decisions: IdentityGateDecision[];
}

export const DEFAULT_IDENTITY_GATE_POLICY: IdentityGatePolicy = {
  requiredTargets: ['gcp', 'aws'],
  privilegedProdRoles: ['roles/owner', 'roles/editor', 'AdministratorAccess'],
};

function assertNonNegInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer.`);
  }
  return value;
}

export function validateGovernorSummary(raw: unknown): GovernorTargetsSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('gcp-workspace-identity-governor summary must be a JSON object.');
  }
  const r = raw as Record<string, unknown>;
  const checksTotal = assertNonNegInt(r.checks_total, 'checks_total');
  const checksPassed = assertNonNegInt(r.checks_passed, 'checks_passed');
  if (checksPassed > checksTotal) {
    throw new Error('checks_passed cannot exceed checks_total.');
  }
  if (!Array.isArray(r.results)) {
    throw new Error('results must be an array.');
  }
  if (r.results.length !== checksTotal) {
    throw new Error('results length must equal checks_total.');
  }
  const results: GovernorCheckResult[] = r.results.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`results[${idx}] must be an object.`);
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.target !== 'string' || !item.target.trim()) {
      throw new Error(`results[${idx}].target must be a non-empty string.`);
    }
    if (typeof item.case_id !== 'string' || !item.case_id.trim()) {
      throw new Error(`results[${idx}].case_id must be a non-empty string.`);
    }
    if (typeof item.passed !== 'boolean') {
      throw new Error(`results[${idx}].passed must be a boolean.`);
    }
    return { target: item.target, case_id: item.case_id, passed: item.passed };
  });
  const countedPassed = results.filter((item) => item.passed).length;
  if (countedPassed !== checksPassed) {
    throw new Error('checks_passed must equal count of passed entries in results.');
  }
  return { checks_total: checksTotal, checks_passed: checksPassed, results };
}

export function redactError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/(?:token|secret|key|authorization)=[^\s&]+/gi, '[REDACTED]');
}

export function evaluateIdentityRollout(
  record: IdentityRolloutRecord,
  policy: IdentityGatePolicy = DEFAULT_IDENTITY_GATE_POLICY,
): IdentityGateDecision {
  if (!record.caseId || !record.caseId.trim()) {
    throw new Error('IdentityRolloutRecord.caseId must be a non-empty string.');
  }
  const summary = validateGovernorSummary(record.summary);
  const byTarget = new Map<string, { passed: number; failed: number }>();
  for (const item of summary.results) {
    const cur = byTarget.get(item.target) ?? { passed: 0, failed: 0 };
    if (item.passed) cur.passed += 1;
    else cur.failed += 1;
    byTarget.set(item.target, cur);
  }
  const cloudTargets = Array.from(byTarget.keys()).sort();
  const reasons: string[] = [];

  if (summary.checks_total === 0) {
    reasons.push('zero_conformance_checks');
  } else if (summary.checks_passed < summary.checks_total) {
    reasons.push(`conformance_incomplete:${summary.checks_passed}/${summary.checks_total}`);
  }
  for (const reqTarget of policy.requiredTargets) {
    const stats = byTarget.get(reqTarget);
    if (!stats) {
      reasons.push(`missing_target:${reqTarget}`);
    } else if (stats.failed > 0) {
      reasons.push(`target_check_failed:${reqTarget}:${stats.failed}`);
    }
  }
  if (record.decision === 'DRIFT_FOUND') {
    reasons.push('unresolved_drift');
  } else if (record.decision === 'BLOCKED') {
    reasons.push('governor_blocked');
  }
  if (record.environment === 'production' && record.decision !== 'DOWNGRADED') {
    const privSet = new Set(policy.privilegedProdRoles);
    const badRoles = record.requestedRoles.filter((role) => privSet.has(role));
    if (badRoles.length > 0) {
      reasons.push(`privileged_prod_role:${badRoles.sort().join(',')}`);
    }
  }
  return {
    caseId: record.caseId,
    status: reasons.length === 0 ? 'approved' : 'blocked',
    checksPassed: summary.checks_passed,
    checksTotal: summary.checks_total,
    cloudTargets,
    reasons,
  };
}

export function evaluateIdentityGateBatch(
  records: ReadonlyArray<{ record: IdentityRolloutRecord; expected: 'approved' | 'blocked' }>,
  policy: IdentityGatePolicy = DEFAULT_IDENTITY_GATE_POLICY,
): IdentityGateBatchReport {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('records must be a non-empty array.');
  }
  const decisions = records.map(({ record }) => evaluateIdentityRollout(record, policy));
  const approved = decisions.filter((d) => d.status === 'approved').length;
  const blocked = decisions.length - approved;
  const beforeMatched = records.filter(({ record, expected }) => {
    const naiveOk = record.summary.checks_total > 0 && record.summary.results.length > 0;
    return (naiveOk ? 'approved' : 'blocked') === expected;
  }).length;
  const afterMatched = records.filter(({ expected }, idx) => decisions[idx].status === expected).length;
  return { casesIn: decisions.length, approved, blocked, beforeMatched, afterMatched, decisions };
}
