/**
 * Software architecture blueprint, integration contract, NFR, and traceability validator.
 */

export type TransportKind = 'REST' | 'GRPC' | 'EVENT_BUS' | 'GRAPHQL';
export type AuthMode = 'OAUTH2' | 'MTLS' | 'MANAGED_IDENTITY';
export type BlueprintVerdict = 'APPROVED' | 'REVISIONS_REQUIRED' | 'REJECTED';

export interface ArchitectureComponent {
  componentId: string;
  ownerTeam: string;
  dependencies: string[];
  exposedInterfaces: string[];
}

export interface ArchitectureBlueprint {
  blueprintId: string;
  revision: string;
  minAvailabilityPct: number;
  maxP99LatencyMs: number;
  components: ArchitectureComponent[];
}

export interface IntegrationContract {
  contractId: string;
  transport: TransportKind;
  authMode: AuthMode;
  schemaVersion: string;
  isMutating: boolean;
  idempotencyKeyHeader?: string;
  deadLetterTopic?: string;
}

export interface TraceabilityRequirement {
  requirementId: string;
  componentId: string;
  verificationTestId: string;
  critical: boolean;
}

export interface SolutionProposal {
  proposalId: string;
  targetBlueprintId: string;
  summaryNotes: string;
  expectedAvailabilityPct: number;
  expectedP99LatencyMs: number;
  contracts: IntegrationContract[];
  traceabilityMatrix: TraceabilityRequirement[];
}

export interface BlueprintReviewFinding {
  code: 'CYCLE' | 'CONTRACT' | 'NFR' | 'TRACEABILITY';
  targetId: string;
  message: string;
}

export interface ArchitectureReviewReport {
  proposalId: string;
  blueprintId: string;
  verdict: BlueprintVerdict;
  traceabilityCoverage: number;
  controlsPassed: number;
  controlsTotal: number;
  blueprintDigest: string;
  sanitizedSummary: string;
  findings: BlueprintReviewFinding[];
}

export interface BlueprintEvalCase {
  caseId: string;
  blueprint: ArchitectureBlueprint;
  proposal: SolutionProposal;
  expectedVerdict: BlueprintVerdict;
}

export interface BlueprintEvalSummary {
  total: number;
  passed: number;
  passRate: number;
}

export class ArchitectureBlueprintError extends Error {
  constructor(
    public readonly code: 'EMPTY_INPUT' | 'MALFORMED_INPUT' | 'DEPENDENCY_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'ArchitectureBlueprintError';
  }
}

const TRANSPORTS = new Set<TransportKind>(['REST', 'GRPC', 'EVENT_BUS', 'GRAPHQL']);
const AUTH_MODES = new Set<AuthMode>(['OAUTH2', 'MTLS', 'MANAGED_IDENTITY']);
const SECRET_RE = /(token|api_?key|secret|password)\s*[=:]\s*[^\s,;]+/gi;

function stableHexDigest(payload: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function validateArchitectureBlueprint(blueprint: ArchitectureBlueprint): Map<string, ArchitectureComponent> {
  if (!blueprint || typeof blueprint !== 'object' || !blueprint.blueprintId?.trim() || !blueprint.revision?.trim()) {
    throw new ArchitectureBlueprintError('EMPTY_INPUT', 'blueprintId and revision must be non-empty');
  }
  if (!Array.isArray(blueprint.components) || blueprint.components.length === 0) {
    throw new ArchitectureBlueprintError('EMPTY_INPUT', 'Architecture blueprint requires at least one component');
  }
  if (!Number.isFinite(blueprint.minAvailabilityPct) || blueprint.minAvailabilityPct <= 0 || blueprint.minAvailabilityPct > 100) {
    throw new ArchitectureBlueprintError('MALFORMED_INPUT', 'minAvailabilityPct must be in (0, 100]');
  }
  if (!Number.isFinite(blueprint.maxP99LatencyMs) || blueprint.maxP99LatencyMs <= 0) {
    throw new ArchitectureBlueprintError('MALFORMED_INPUT', 'maxP99LatencyMs must be strictly positive');
  }
  const index = new Map<string, ArchitectureComponent>();
  for (const comp of blueprint.components) {
    if (!comp?.componentId?.trim() || !comp?.ownerTeam?.trim() || !Array.isArray(comp.dependencies)) {
      throw new ArchitectureBlueprintError('MALFORMED_INPUT', 'Each component requires componentId, ownerTeam, and dependencies');
    }
    if (index.has(comp.componentId.trim())) {
      throw new ArchitectureBlueprintError('MALFORMED_INPUT', `Duplicate componentId: ${comp.componentId}`);
    }
    index.set(comp.componentId.trim(), comp);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const cur = state.get(id) ?? 0;
    if (cur === 1) throw new ArchitectureBlueprintError('MALFORMED_INPUT', `Cyclic dependency detected involving ${id}`);
    if (cur === 2) return;
    state.set(id, 1);
    const comp = index.get(id);
    if (!comp) throw new ArchitectureBlueprintError('DEPENDENCY_FAILED', `Unknown component dependency: ${id}`);
    for (const dep of comp.dependencies) visit(dep);
    state.set(id, 2);
  };
  for (const id of index.keys()) visit(id);
  return index;
}

export function reviewArchitectureProposal(
  proposal: SolutionProposal,
  baseline: ArchitectureBlueprint,
  probeRegistry?: (componentIds: string[]) => boolean,
): ArchitectureReviewReport {
  const compIndex = validateArchitectureBlueprint(baseline);
  if (!proposal || typeof proposal !== 'object' || !proposal.proposalId?.trim() || !proposal.targetBlueprintId?.trim()) {
    throw new ArchitectureBlueprintError('EMPTY_INPUT', 'proposalId and targetBlueprintId are required');
  }
  if (proposal.targetBlueprintId.trim() !== baseline.blueprintId.trim()) {
    throw new ArchitectureBlueprintError('DEPENDENCY_FAILED', `Blueprint mismatch: ${proposal.targetBlueprintId}`);
  }
  if (!Array.isArray(proposal.traceabilityMatrix) || proposal.traceabilityMatrix.length === 0) {
    throw new ArchitectureBlueprintError('EMPTY_INPUT', 'traceabilityMatrix must be non-empty');
  }
  if (!Number.isFinite(proposal.expectedAvailabilityPct) || proposal.expectedAvailabilityPct <= 0 || proposal.expectedAvailabilityPct > 100) {
    throw new ArchitectureBlueprintError('MALFORMED_INPUT', 'expectedAvailabilityPct must be in (0, 100]');
  }
  if (!Number.isFinite(proposal.expectedP99LatencyMs) || proposal.expectedP99LatencyMs <= 0) {
    throw new ArchitectureBlueprintError('MALFORMED_INPUT', 'expectedP99LatencyMs must be strictly positive');
  }
  if (probeRegistry) {
    let ok = false;
    try { ok = probeRegistry([...compIndex.keys()]); } catch (err) {
      throw new ArchitectureBlueprintError('DEPENDENCY_FAILED', `Component registry probe failed: ${(err as Error).message}`);
    }
    if (!ok) throw new ArchitectureBlueprintError('DEPENDENCY_FAILED', 'Component registry probe returned unhealthy');
  }
  const findings: BlueprintReviewFinding[] = [];
  let criticalFailure = false;
  for (const c of proposal.contracts || []) {
    if (!TRANSPORTS.has(c.transport) || !AUTH_MODES.has(c.authMode)) {
      throw new ArchitectureBlueprintError('MALFORMED_INPUT', `Invalid transport or authMode on contract ${c.contractId}`);
    }
    if (!c.schemaVersion?.trim()) findings.push({ code: 'CONTRACT', targetId: c.contractId, message: 'Missing schemaVersion' });
    if (c.isMutating && !c.idempotencyKeyHeader?.trim()) {
      findings.push({ code: 'CONTRACT', targetId: c.contractId, message: 'Mutating contract requires idempotencyKeyHeader' });
      criticalFailure = true;
    }
    if (c.transport === 'EVENT_BUS' && !c.deadLetterTopic?.trim()) {
      findings.push({ code: 'CONTRACT', targetId: c.contractId, message: 'Event bus integration requires deadLetterTopic' });
    }
  }
  if (proposal.expectedAvailabilityPct < baseline.minAvailabilityPct) {
    findings.push({ code: 'NFR', targetId: proposal.proposalId, message: `Availability ${proposal.expectedAvailabilityPct}% below ${baseline.minAvailabilityPct}%` });
    criticalFailure = true;
  }
  if (proposal.expectedP99LatencyMs > baseline.maxP99LatencyMs) {
    findings.push({ code: 'NFR', targetId: proposal.proposalId, message: `Latency ${proposal.expectedP99LatencyMs}ms exceeds ${baseline.maxP99LatencyMs}ms` });
  }
  let covered = 0;
  for (const req of proposal.traceabilityMatrix) {
    if (req.componentId?.trim() && compIndex.has(req.componentId.trim()) && req.verificationTestId?.trim()) {
      covered += 1;
    } else {
      if (req.critical) criticalFailure = true;
      findings.push({ code: 'TRACEABILITY', targetId: req.requirementId || 'unknown', message: 'Missing component or verification test' });
    }
  }
  const coverage = Number((covered / proposal.traceabilityMatrix.length).toFixed(4));
  const controlsPassed = 4 - new Set(findings.map((f) => f.code)).size;
  const verdict: BlueprintVerdict = findings.length === 0 ? 'APPROVED' : criticalFailure || coverage < 0.75 ? 'REJECTED' : 'REVISIONS_REQUIRED';
  const canonicalReqs = proposal.traceabilityMatrix.map((r) => `${r.requirementId}:${r.componentId}:${r.verificationTestId}`).sort().join('|');
  return {
    proposalId: proposal.proposalId.trim(),
    blueprintId: baseline.blueprintId.trim(),
    verdict,
    traceabilityCoverage: coverage,
    controlsPassed,
    controlsTotal: 4,
    blueprintDigest: stableHexDigest(`${baseline.blueprintId}:${baseline.revision}:${canonicalReqs}`),
    sanitizedSummary: String(proposal.summaryNotes || '').replace(SECRET_RE, '$1=[REDACTED]'),
    findings,
  };
}

export function evaluateBlueprintReviewSuite(cases: readonly BlueprintEvalCase[], mode: 'baseline' | 'governed' = 'governed'): BlueprintEvalSummary {
  if (!Array.isArray(cases) || cases.length === 0) throw new ArchitectureBlueprintError('EMPTY_INPUT', 'cases must be non-empty');
  let passed = 0;
  for (const c of cases) {
    const actual: BlueprintVerdict = mode === 'baseline'
      ? (c.proposal.targetBlueprintId === c.blueprint.blueprintId && (c.proposal.contracts || []).length > 0 ? 'APPROVED' : 'REJECTED')
      : reviewArchitectureProposal(c.proposal, c.blueprint).verdict;
    if (actual === c.expectedVerdict) passed += 1;
  }
  return { total: cases.length, passed, passRate: Number((passed / cases.length).toFixed(4)) };
}

export function benchmarkArchitectureBlueprintReview(): { baseline: BlueprintEvalSummary; governed: BlueprintEvalSummary } {
  const bp: ArchitectureBlueprint = {
    blueprintId: 'bp-core', revision: 'Rev-2', minAvailabilityPct: 99.9, maxP99LatencyMs: 250,
    components: [
      { componentId: 'api-gw', ownerTeam: 'platform', dependencies: ['ledger-svc'], exposedInterfaces: ['/v1/orders'] },
      { componentId: 'ledger-svc', ownerTeam: 'core', dependencies: [], exposedInterfaces: ['events.settled'] },
    ],
  };
  const okC: IntegrationContract = { contractId: 'c1', transport: 'REST', authMode: 'OAUTH2', schemaVersion: '1.0', isMutating: true, idempotencyKeyHeader: 'Idempotency-Key' };
  const okR: TraceabilityRequirement = { requirementId: 'REQ-1', componentId: 'api-gw', verificationTestId: 't-1', critical: true };
  const mk = (id: string, ov: Partial<SolutionProposal>, expectedVerdict: BlueprintVerdict): BlueprintEvalCase => ({
    caseId: id, blueprint: bp, expectedVerdict,
    proposal: { proposalId: id, targetBlueprintId: 'bp-core', summaryNotes: 'ok', expectedAvailabilityPct: 99.95, expectedP99LatencyMs: 180, contracts: [okC], traceabilityMatrix: [okR], ...ov },
  });
  const cases: BlueprintEvalCase[] = [
    mk('c01', {}, 'APPROVED'), mk('c02', { expectedP99LatencyMs: 250, expectedAvailabilityPct: 99.9 }, 'APPROVED'),
    mk('c03', { contracts: [{ contractId: 'ev', transport: 'EVENT_BUS', authMode: 'MTLS', schemaVersion: '1.1', isMutating: false, deadLetterTopic: 'dlq.orders' }] }, 'APPROVED'),
    mk('c04', { expectedAvailabilityPct: 99.5 }, 'REJECTED'), mk('c05', { contracts: [{ ...okC, idempotencyKeyHeader: undefined }] }, 'REJECTED'),
    mk('c06', { traceabilityMatrix: [{ requirementId: 'REQ-X', componentId: 'missing', verificationTestId: 't-x', critical: true }] }, 'REJECTED'),
    mk('c07', { traceabilityMatrix: [{ ...okR, verificationTestId: '' }] }, 'REJECTED'), mk('c08', { expectedP99LatencyMs: 320 }, 'REVISIONS_REQUIRED'),
    mk('c09', { contracts: [{ contractId: 'ev', transport: 'EVENT_BUS', authMode: 'OAUTH2', schemaVersion: '1.0', isMutating: false }] }, 'REVISIONS_REQUIRED'),
    mk('c10', { contracts: [{ ...okC, schemaVersion: '' }] }, 'REVISIONS_REQUIRED'),
    mk('c11', { traceabilityMatrix: [okR, { requirementId: 'REQ-2', componentId: 'ledger-svc', verificationTestId: '', critical: false }] }, 'REJECTED'),
    mk('c12', { traceabilityMatrix: [okR, { requirementId: 'REQ-2', componentId: 'ledger-svc', verificationTestId: 't-2', critical: true }, { requirementId: 'REQ-3', componentId: 'api-gw', verificationTestId: 't-3', critical: true }, { requirementId: 'REQ-4', componentId: 'api-gw', verificationTestId: '', critical: false }] }, 'REVISIONS_REQUIRED'),
  ];
  return { baseline: evaluateBlueprintReviewSuite(cases, 'baseline'), governed: evaluateBlueprintReviewSuite(cases, 'governed') };
}
