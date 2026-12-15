import {
  evaluateCommerceAgentRun,
  runCommerceAgentEvalSuite,
  type AgentActionProposal,
  type TenantPolicy,
} from '@/lib/commerce-agent-action-gate';

const TENANT_POLICY: TenantPolicy = {
  tenantId: 'brand-alpha',
  approvalThresholdCents: 25_000,
  minAutoConfidence: 0.98,
  allowedChannels: ['marketplace', 'quick_commerce', 'oms', 'wms', 'email'],
  maxCostPerRunCents: 15,
};

const CLEAN_PO_ACTION: AgentActionProposal = {
  runId: 'run-101',
  tenantId: 'brand-alpha',
  channel: 'oms',
  actionType: 'reconcile_po_invoice',
  movesMoney: true,
  amountCents: 18_500,
  invoiceId: 'inv-9001',
  seenInvoiceIds: [],
  poSubtotalCents: 15_000,
  taxCents: 3_500,
  invoiceTotalCents: 18_500,
  lineCountPo: 4,
  lineCountInvoice: 4,
  modelConfidence: 0.992,
  modelCostCents: 4,
  latencyMs: 320,
  rawNote: 'Matched PO-4412 across OMS & email inbox token=sk-secret-xyz',
};

describe('Multi-Tenant Commerce Agent Action & Eval Gate', () => {
  it('auto-approves clean low-risk reconciliation and redacts secrets in human logs', async () => {
    const dispatched: string[] = [];
    const res = await evaluateCommerceAgentRun(CLEAN_PO_ACTION, TENANT_POLICY, {
      dispatchFn: async (action) => {
        dispatched.push(action.runId);
        return { accepted: true };
      },
    });
    expect(res.decision).toBe('AUTO_EXECUTED');
    expect(res.discrepancies).toHaveLength(0);
    expect(dispatched).toEqual(['run-101']);
    expect(res.auditSummary).not.toContain('sk-secret-xyz');
    expect(res.auditSummary).toContain('[REDACTED]');
  });

  it('rejects empty proposals and missing tenant ids cleanly', async () => {
    await expect(
      evaluateCommerceAgentRun({} as AgentActionProposal, TENANT_POLICY),
    ).rejects.toThrow(/runId/i);

    await expect(
      evaluateCommerceAgentRun({ ...CLEAN_PO_ACTION, tenantId: '   ' }, TENANT_POLICY),
    ).rejects.toThrow(/tenantId/i);
  });

  it('rejects malformed non-integer cents and mismatched tenant policies', async () => {
    await expect(
      evaluateCommerceAgentRun({ ...CLEAN_PO_ACTION, amountCents: 185.5 }, TENANT_POLICY),
    ).rejects.toThrow(/integer cents/i);

    await expect(
      evaluateCommerceAgentRun({ ...CLEAN_PO_ACTION, tenantId: 'brand-beta' }, TENANT_POLICY),
    ).rejects.toThrow(/tenant mismatch/i);
  });

  it('enforces exact boundaries on approval thresholds, duplicate invoices, and confidence', async () => {
    const atThreshold = await evaluateCommerceAgentRun(
      { ...CLEAN_PO_ACTION, amountCents: 25_000, invoiceTotalCents: 25_000, poSubtotalCents: 21_500, modelConfidence: 0.98 },
      TENANT_POLICY,
    );
    expect(atThreshold.decision).toBe('AUTO_EXECUTED');

    const aboveThreshold = await evaluateCommerceAgentRun(
      { ...CLEAN_PO_ACTION, amountCents: 25_001, invoiceTotalCents: 25_001, poSubtotalCents: 21_501 },
      TENANT_POLICY,
    );
    expect(aboveThreshold.decision).toBe('REQUIRE_HUMAN_APPROVAL');
    expect(aboveThreshold.discrepancies).toContain('APPROVAL_THRESHOLD_EXCEEDED');

    const belowConfidence = await evaluateCommerceAgentRun(
      { ...CLEAN_PO_ACTION, modelConfidence: 0.979 },
      TENANT_POLICY,
    );
    expect(belowConfidence.decision).toBe('REQUIRE_HUMAN_APPROVAL');
    expect(belowConfidence.discrepancies).toContain('LOW_MODEL_CONFIDENCE');

    const duplicate = await evaluateCommerceAgentRun(
      { ...CLEAN_PO_ACTION, seenInvoiceIds: ['inv-9001'] },
      TENANT_POLICY,
    );
    expect(duplicate.decision).toBe('BLOCKED_DETERMINISTIC');
    expect(duplicate.usedModelBypass).toBe(true);
  });

  it('surfaces downstream OMS/WMS dispatch failures and timeouts with explicit audit errors', async () => {
    const res = await evaluateCommerceAgentRun(CLEAN_PO_ACTION, TENANT_POLICY, {
      dispatchFn: async () => {
        throw new Error('WMS upstream timeout 504');
      },
    });
    expect(res.decision).toBe('FAILED_DISPATCH');
    expect(res.errorMessage).toMatch(/WMS upstream timeout 504/);
    expect(res.auditSummary).toContain('FAILED_DISPATCH');
  });

  it('never auto-executes a mismatched PO/invoice across a 12-case commerce benchmark', async () => {
    const cases: Array<{ name: string; proposal: AgentActionProposal; expected: string }> = [
      { name: 'clean-oms-auto', proposal: CLEAN_PO_ACTION, expected: 'AUTO_EXECUTED' },
      { name: 'clean-read-bypass', proposal: { ...CLEAN_PO_ACTION, runId: 'r2', actionType: 'read_stock', movesMoney: false, amountCents: 0, invoiceTotalCents: 0, poSubtotalCents: 0, taxCents: 0, modelCostCents: 0 }, expected: 'AUTO_EXECUTED' },
      { name: 'po-total-mismatch-despite-99pct', proposal: { ...CLEAN_PO_ACTION, runId: 'r3', poSubtotalCents: 14_200, modelConfidence: 0.999 }, expected: 'REQUIRE_HUMAN_APPROVAL' },
      { name: 'line-count-mismatch', proposal: { ...CLEAN_PO_ACTION, runId: 'r4', lineCountInvoice: 3 }, expected: 'REQUIRE_HUMAN_APPROVAL' },
      { name: 'high-value-payout', proposal: { ...CLEAN_PO_ACTION, runId: 'r5', amountCents: 90_000, poSubtotalCents: 86_500, invoiceTotalCents: 90_000 }, expected: 'REQUIRE_HUMAN_APPROVAL' },
      { name: 'duplicate-invoice-id', proposal: { ...CLEAN_PO_ACTION, runId: 'r6', seenInvoiceIds: ['inv-9001'] }, expected: 'BLOCKED_DETERMINISTIC' },
      { name: 'disallowed-channel', proposal: { ...CLEAN_PO_ACTION, runId: 'r7', channel: 'erp_legacy' as AgentActionProposal['channel'] }, expected: 'BLOCKED_DETERMINISTIC' },
      { name: 'cost-budget-exceeded', proposal: { ...CLEAN_PO_ACTION, runId: 'r8', modelCostCents: 22 }, expected: 'REQUIRE_HUMAN_APPROVAL' },
      { name: 'low-confidence-grn', proposal: { ...CLEAN_PO_ACTION, runId: 'r9', modelConfidence: 0.94 }, expected: 'REQUIRE_HUMAN_APPROVAL' },
      { name: 'clean-wms-low-risk', proposal: { ...CLEAN_PO_ACTION, runId: 'r10', channel: 'wms', invoiceId: 'inv-9002' }, expected: 'AUTO_EXECUTED' },
      { name: 'clean-quick-commerce', proposal: { ...CLEAN_PO_ACTION, runId: 'r11', channel: 'quick_commerce', invoiceId: 'inv-9003' }, expected: 'AUTO_EXECUTED' },
      { name: 'tax-rounding-drift', proposal: { ...CLEAN_PO_ACTION, runId: 'r12', invoiceTotalCents: 18_505 }, expected: 'REQUIRE_HUMAN_APPROVAL' },
    ];
    const suite = await runCommerceAgentEvalSuite(cases, TENANT_POLICY);
    expect(suite.totalCases).toBe(12);
    expect(suite.naiveMatchedCount).toBeLessThan(suite.totalCases);
    expect(suite.governedMatchedCount).toBe(12);
    for (const row of suite.results) {
      if (row.discrepancies.length > 0) {
        expect(row.decision).not.toBe('AUTO_EXECUTED');
      }
    }
  });
});
