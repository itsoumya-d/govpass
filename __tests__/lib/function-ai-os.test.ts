import {
  AiOsError,
  DiscoverySpec,
  FunctionOperatingSystem,
  runOperatingSystemEval,
} from '../../lib';

describe('FunctionOperatingSystem', () => {
  const makeSpec = (failConnector = false): DiscoverySpec => ({
    functionName: 'finance-ops',
    connectors: [
      {
        connectorId: 'erp-ledger',
        domain: 'finance',
        healthy: true,
        adapter: async (payload) => {
          if (failConnector) {
            throw new Error('ERP upstream timeout');
          }
          return { ledgerMatched: true, ref: payload.invoiceId ?? 'inv-0' };
        },
      },
      {
        connectorId: 'warehouse-sync',
        domain: 'ops',
        healthy: true,
        adapter: async () => ({ synced: true }),
      },
    ],
    skills: [
      {
        skillId: 'invoice-reconcile',
        requiredConnectors: ['erp-ledger'],
        estimatedCostUsd: 0.4,
      },
      {
        skillId: 'payout-release',
        requiredConnectors: ['erp-ledger', 'warehouse-sync'],
        estimatedCostUsd: 0.8,
      },
    ],
    workflows: [
      {
        workflowId: 'wf-reconcile',
        intentKeywords: ['invoice', 'reconcile', 'ledger'],
        skillId: 'invoice-reconcile',
        requiresHumanApproval: false,
        maxCostUsd: 1.0,
      },
      {
        workflowId: 'wf-payout',
        intentKeywords: ['payout', 'release', 'settlement'],
        skillId: 'payout-release',
        requiresHumanApproval: true,
        maxCostUsd: 2.0,
      },
    ],
  });

  it('1. normal case: routes discovery intent to skill, runs connectors, and audits cost', async () => {
    const os = new FunctionOperatingSystem(makeSpec());
    const res = await os.dispatch({
      taskId: 't-1',
      requestText: 'Please reconcile invoice batch from ledger',
      payload: { invoiceId: 'INV-88' },
      budgetUsd: 1.0,
    });
    expect(res.decision).toBe('EXECUTED');
    expect(res.workflowId).toBe('wf-reconcile');
    expect(res.connectorOutputs['erp-ledger']).toEqual({ ledgerMatched: true, ref: 'INV-88' });
    expect(res.costUsd).toBe(0.4);
  });

  it('2. empty input: rejects blank functionName, empty workflows, or blank requestText', async () => {
    expect(() => new FunctionOperatingSystem({ ...makeSpec(), functionName: ' ' })).toThrow(AiOsError);
    expect(() => new FunctionOperatingSystem({ ...makeSpec(), workflows: [] })).toThrow(AiOsError);
    const os = new FunctionOperatingSystem(makeSpec());
    await expect(
      os.dispatch({ taskId: 't-empty', requestText: '   ', payload: {}, budgetUsd: 1.0 }),
    ).rejects.toThrow(AiOsError);
  });

  it('3. malformed input: rejects dangling skill connector references or negative budget', async () => {
    const badSpec = makeSpec();
    badSpec.skills[0] = { skillId: 'bad', requiredConnectors: ['missing-conn'], estimatedCostUsd: 0.2 };
    expect(() => new FunctionOperatingSystem(badSpec)).toThrow(/missing-conn/);
    const os = new FunctionOperatingSystem(makeSpec());
    await expect(
      os.dispatch({ taskId: 't-neg', requestText: 'reconcile invoice', payload: {}, budgetUsd: -0.5 }),
    ).rejects.toThrow(AiOsError);
  });

  it('4. boundary values: enforces exact budgetUsd cutoff and approval gate', async () => {
    const os = new FunctionOperatingSystem(makeSpec());
    const atBound = await os.dispatch({
      taskId: 't-eq',
      requestText: 'reconcile invoice',
      payload: {},
      budgetUsd: 0.4,
    });
    expect(atBound.decision).toBe('EXECUTED');

    const belowBound = await os.dispatch({
      taskId: 't-over',
      requestText: 'reconcile invoice',
      payload: {},
      budgetUsd: 0.399,
    });
    expect(belowBound.decision).toBe('BLOCKED');

    const needsAppr = await os.dispatch({
      taskId: 't-appr',
      requestText: 'release settlement payout',
      payload: {},
      budgetUsd: 2.0,
    });
    expect(needsAppr.decision).toBe('NEEDS_APPROVAL');
    expect(Object.keys(needsAppr.connectorOutputs)).toHaveLength(0);
  });

  it('5. dependency failure: wraps connector timeout/error with explicit connectorId', async () => {
    const os = new FunctionOperatingSystem(makeSpec(true));
    await expect(
      os.dispatch({ taskId: 't-fail', requestText: 'reconcile invoice', payload: {}, budgetUsd: 1.0 }),
    ).rejects.toThrow(/erp-ledger.*ERP upstream timeout/);
  });

  it('6. invariant & eval: non-executed decisions invoke zero connectors and 12-case eval improves strictly', async () => {
    const os = new FunctionOperatingSystem(makeSpec());
    for (const req of [
      { taskId: 'p1', requestText: 'unknown unrelated topic', payload: {}, budgetUsd: 5.0 },
      { taskId: 'p2', requestText: 'release settlement payout', payload: {}, budgetUsd: 5.0 },
      { taskId: 'p3', requestText: 'reconcile invoice', payload: {}, budgetUsd: 0.1 },
    ]) {
      const out = await os.dispatch(req);
      expect(out.decision).not.toBe('EXECUTED');
      expect(out.connectorOutputs).toEqual({});
      expect(out.costUsd).toBe(0);
    }

    const bench = await runOperatingSystemEval();
    expect(bench.totalCases).toBe(12);
    expect(bench.osAccuracy).toBeGreaterThan(bench.baselineAccuracy);
  });
});
