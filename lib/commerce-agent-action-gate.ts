export type CommerceChannel = 'marketplace' | 'quick_commerce' | 'oms' | 'wms' | 'email';

export type AgentDecision =
  | 'AUTO_EXECUTED'
  | 'REQUIRE_HUMAN_APPROVAL'
  | 'BLOCKED_DETERMINISTIC'
  | 'FAILED_DISPATCH';

export interface TenantPolicy {
  tenantId: string;
  approvalThresholdCents: number;
  minAutoConfidence: number;
  allowedChannels: CommerceChannel[];
  maxCostPerRunCents: number;
}

export interface AgentActionProposal {
  runId: string;
  tenantId: string;
  channel: CommerceChannel;
  actionType: string;
  movesMoney: boolean;
  amountCents: number;
  invoiceId: string;
  seenInvoiceIds: string[];
  poSubtotalCents: number;
  taxCents: number;
  invoiceTotalCents: number;
  lineCountPo: number;
  lineCountInvoice: number;
  modelConfidence: number;
  modelCostCents: number;
  latencyMs: number;
  rawNote?: string;
}

export interface CommerceGateResult {
  runId: string;
  tenantId: string;
  decision: AgentDecision;
  usedModelBypass: boolean;
  discrepancies: string[];
  auditSummary: string;
  errorMessage?: string;
}

export interface CommerceEvalSuiteResult {
  totalCases: number;
  naiveMatchedCount: number;
  governedMatchedCount: number;
  results: CommerceGateResult[];
}

function assertNonEmptyText(val: unknown, field: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Invalid proposal: ${field} must be a non-empty string`);
  }
  return val.trim();
}

function assertNonNegativeInt(val: unknown, field: string): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new Error(`Invalid proposal: ${field} must be non-negative integer cents/units`);
  }
  return val;
}

function redactSecrets(text: string): string {
  return text
    .replace(/\b(token|api_key|apikey|secret|password)=([^\s&]+)/gi, '$1=[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{4,}|Bearer\s+[A-Za-z0-9._-]+)\b/g, '[REDACTED]');
}

function formatAuditSummary(
  proposal: AgentActionProposal,
  decision: AgentDecision,
  discrepancies: string[],
  errorMessage?: string,
): string {
  const note = proposal.rawNote ? redactSecrets(proposal.rawNote) : '-';
  const err = errorMessage ? ` | err=${redactSecrets(errorMessage)}` : '';
  const flags = discrepancies.length > 0 ? discrepancies.join(',') : 'NONE';
  return `[${decision}] tenant=${proposal.tenantId} run=${proposal.runId} channel=${proposal.channel} amountCents=${proposal.amountCents} flags=${flags} costCents=${proposal.modelCostCents} note=${note}${err}`;
}

export async function evaluateCommerceAgentRun(
  proposal: AgentActionProposal,
  policy: TenantPolicy,
  options?: { dispatchFn?: (action: AgentActionProposal) => Promise<{ accepted: boolean }> },
): Promise<CommerceGateResult> {
  if (!proposal || typeof proposal !== 'object') {
    throw new Error('Invalid proposal: runId is required');
  }
  const runId = assertNonEmptyText(proposal.runId, 'runId');
  const tenantId = assertNonEmptyText(proposal.tenantId, 'tenantId');
  const policyTenant = assertNonEmptyText(policy?.tenantId, 'policy.tenantId');
  if (tenantId !== policyTenant) {
    throw new Error(`Policy tenant mismatch: expected ${policyTenant}, got ${tenantId}`);
  }

  const amountCents = assertNonNegativeInt(proposal.amountCents, 'amountCents');
  const poSubtotalCents = assertNonNegativeInt(proposal.poSubtotalCents, 'poSubtotalCents');
  const taxCents = assertNonNegativeInt(proposal.taxCents, 'taxCents');
  const invoiceTotalCents = assertNonNegativeInt(proposal.invoiceTotalCents, 'invoiceTotalCents');
  const lineCountPo = assertNonNegativeInt(proposal.lineCountPo, 'lineCountPo');
  const lineCountInvoice = assertNonNegativeInt(proposal.lineCountInvoice, 'lineCountInvoice');
  const modelCostCents = assertNonNegativeInt(proposal.modelCostCents, 'modelCostCents');
  assertNonNegativeInt(proposal.latencyMs, 'latencyMs');

  if (typeof proposal.modelConfidence !== 'number' || Number.isNaN(proposal.modelConfidence) || proposal.modelConfidence < 0 || proposal.modelConfidence > 1) {
    throw new Error('Invalid proposal: modelConfidence must be in [0, 1]');
  }

  const deterministicBlocks: string[] = [];
  if (!policy.allowedChannels.includes(proposal.channel)) {
    deterministicBlocks.push('DISALLOWED_CHANNEL');
  }
  if (Array.isArray(proposal.seenInvoiceIds) && proposal.seenInvoiceIds.includes(proposal.invoiceId)) {
    deterministicBlocks.push('DUPLICATE_INVOICE');
  }
  if (deterministicBlocks.length > 0) {
    return {
      runId,
      tenantId,
      decision: 'BLOCKED_DETERMINISTIC',
      usedModelBypass: true,
      discrepancies: deterministicBlocks,
      auditSummary: formatAuditSummary(proposal, 'BLOCKED_DETERMINISTIC', deterministicBlocks),
    };
  }

  const reviewFlags: string[] = [];
  if (proposal.movesMoney && amountCents > policy.approvalThresholdCents) {
    reviewFlags.push('APPROVAL_THRESHOLD_EXCEEDED');
  }
  if (poSubtotalCents + taxCents !== invoiceTotalCents || (proposal.movesMoney && invoiceTotalCents !== amountCents)) {
    reviewFlags.push('PO_INVOICE_AMOUNT_MISMATCH');
  }
  if (lineCountPo !== lineCountInvoice) {
    reviewFlags.push('LINE_COUNT_MISMATCH');
  }
  if (proposal.modelConfidence < policy.minAutoConfidence) {
    reviewFlags.push('LOW_MODEL_CONFIDENCE');
  }
  if (modelCostCents > policy.maxCostPerRunCents) {
    reviewFlags.push('COST_BUDGET_EXCEEDED');
  }

  if (reviewFlags.length > 0) {
    return {
      runId,
      tenantId,
      decision: 'REQUIRE_HUMAN_APPROVAL',
      usedModelBypass: false,
      discrepancies: reviewFlags,
      auditSummary: formatAuditSummary(proposal, 'REQUIRE_HUMAN_APPROVAL', reviewFlags),
    };
  }

  if (options?.dispatchFn) {
    try {
      const outcome = await options.dispatchFn(proposal);
      if (!outcome?.accepted) {
        throw new Error('Downstream OMS/WMS rejected dispatch');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        runId,
        tenantId,
        decision: 'FAILED_DISPATCH',
        usedModelBypass: false,
        discrepancies: ['DISPATCH_FAILURE'],
        errorMessage: message,
        auditSummary: formatAuditSummary(proposal, 'FAILED_DISPATCH', ['DISPATCH_FAILURE'], message),
      };
    }
  }

  return {
    runId,
    tenantId,
    decision: 'AUTO_EXECUTED',
    usedModelBypass: !proposal.movesMoney && modelCostCents === 0,
    discrepancies: [],
    auditSummary: formatAuditSummary(proposal, 'AUTO_EXECUTED', []),
  };
}

export async function runCommerceAgentEvalSuite(
  cases: Array<{ name: string; proposal: AgentActionProposal; expected: string }>,
  policy: TenantPolicy,
): Promise<CommerceEvalSuiteResult> {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error('Eval suite requires at least one case');
  }
  const results: CommerceGateResult[] = [];
  let naiveMatchedCount = 0;
  let governedMatchedCount = 0;
  for (const c of cases) {
    const naiveDecision = c.proposal.modelConfidence >= 0.9 ? 'AUTO_EXECUTED' : 'REQUIRE_HUMAN_APPROVAL';
    if (naiveDecision === c.expected) naiveMatchedCount += 1;
    const res = await evaluateCommerceAgentRun(c.proposal, policy);
    results.push(res);
    if (res.decision === c.expected) governedMatchedCount += 1;
  }
  return { totalCases: cases.length, naiveMatchedCount, governedMatchedCount, results };
}
