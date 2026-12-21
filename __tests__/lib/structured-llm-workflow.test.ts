import {
  runStructuredWorkflow,
  StructuredSchema,
  StructuredWorkflowError,
  validateStructuredPayload,
} from '@/lib/structured-llm-workflow';

const INTAKE_SCHEMA: StructuredSchema = {
  name: 'case_intake',
  allowExtraKeys: false,
  fields: [
    { name: 'summary', type: 'string', maxLength: 120 },
    { name: 'priority', type: 'enum', values: ['low', 'medium', 'high'], highRiskValues: ['high'] },
    { name: 'amountUsd', type: 'number', min: 0, max: 100000 },
    { name: 'requiresApproval', type: 'boolean' },
  ],
};

describe('structured-llm-workflow', () => {
  it('routes a valid, confident, low-risk payload to AUTO_ROUTE (normal case)', async () => {
    const res = await runStructuredWorkflow(
      {
        workflowId: 'wf-normal',
        sourceText: 'Standard vendor renewal for $4,500.',
        schema: INTAKE_SCHEMA,
        confidenceThreshold: 0.85,
      },
      async () => ({
        rawJson: JSON.stringify({
          summary: '  Standard vendor renewal  ',
          priority: 'low',
          amountUsd: 4500,
          requiresApproval: false,
        }),
        confidence: 0.94,
      }),
    );

    expect(res.status).toBe('AUTO_ROUTE');
    expect(res.data?.summary).toBe('Standard vendor renewal');
    expect(res.attempts).toBe(1);
    expect(res.riskReasons).toEqual([]);
    expect(res.trace.map((t) => t.stage)).toEqual(['extract_and_validate', 'triage']);
  });

  it('throws INVALID_INPUT for empty sourceText or empty schema (empty input)', async () => {
    const adapter = jest.fn();
    await expect(
      runStructuredWorkflow({ workflowId: 'wf-empty', sourceText: '   ', schema: INTAKE_SCHEMA }, adapter),
    ).rejects.toMatchObject({ name: 'StructuredWorkflowError', code: 'INVALID_INPUT' });
    await expect(
      runStructuredWorkflow(
        { workflowId: 'wf-noschema', sourceText: 'hello', schema: { name: 'empty', fields: [] } },
        adapter,
      ),
    ).rejects.toThrow(StructuredWorkflowError);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('repairs malformed output on retry and rejects when retries exhaust (malformed input)', async () => {
    const seenErrors: string[][] = [];
    const repaired = await runStructuredWorkflow(
      { workflowId: 'wf-repair', sourceText: 'Renewal request', schema: INTAKE_SCHEMA, maxAttempts: 2 },
      async (req) => {
        seenErrors.push(req.previousErrors);
        if (req.attempt === 1) return { rawJson: '{not json', confidence: 0.9 };
        return {
          rawJson: JSON.stringify({ summary: 'Renewal', priority: 'medium', amountUsd: 1200, requiresApproval: false }),
          confidence: 0.9,
        };
      },
    );
    expect(repaired.status).toBe('AUTO_ROUTE');
    expect(repaired.attempts).toBe(2);
    expect(seenErrors[1]).toEqual(['model output is not valid JSON']);

    const exhausted = await runStructuredWorkflow(
      { workflowId: 'wf-bad', sourceText: 'Bad output', schema: INTAKE_SCHEMA, maxAttempts: 2 },
      async () => ({
        rawJson: JSON.stringify({ summary: 'ok', priority: 'urgent', amountUsd: -5, requiresApproval: 'yes', extra: 1 }),
        confidence: 0.99,
      }),
    );
    expect(exhausted.status).toBe('REJECTED');
    expect(exhausted.data).toBeNull();
    expect(exhausted.validationErrors.length).toBeGreaterThanOrEqual(4);
  });

  it('handles exact confidence and numeric bounds (boundary value)', async () => {
    const exactOk = await runStructuredWorkflow(
      { workflowId: 'wf-eq', sourceText: 'Max bound', schema: INTAKE_SCHEMA, confidenceThreshold: 0.8 },
      async () => ({
        rawJson: JSON.stringify({ summary: 'Edge', priority: 'low', amountUsd: 100000, requiresApproval: false }),
        confidence: 0.8,
      }),
    );
    expect(exactOk.status).toBe('AUTO_ROUTE');

    const belowConf = await runStructuredWorkflow(
      { workflowId: 'wf-lowc', sourceText: 'Low conf', schema: INTAKE_SCHEMA, confidenceThreshold: 0.8 },
      async () => ({
        rawJson: JSON.stringify({ summary: 'Edge', priority: 'low', amountUsd: 0, requiresApproval: false }),
        confidence: 0.79,
      }),
    );
    expect(belowConf.status).toBe('NEEDS_REVIEW');
    expect(validateStructuredPayload({ summary: 'x', priority: 'low', amountUsd: 100001, requiresApproval: false }, INTAKE_SCHEMA).valid).toBe(false);
  });

  it('surfaces adapter errors cleanly as ADAPTER_FAILED (dependency failure)', async () => {
    await expect(
      runStructuredWorkflow(
        { workflowId: 'wf-timeout', sourceText: 'Check timeout', schema: INTAKE_SCHEMA },
        async () => {
          throw new Error('upstream timeout after 5000ms');
        },
      ),
    ).rejects.toMatchObject({
      code: 'ADAPTER_FAILED',
      message: expect.stringContaining('upstream timeout'),
    });
  });

  it('always escalates highRiskValues and keeps trace bounded (property invariant)', async () => {
    const res = await runStructuredWorkflow(
      { workflowId: 'wf-risk', sourceText: 'High-risk dispute', schema: INTAKE_SCHEMA, confidenceThreshold: 0.5, maxAttempts: 3 },
      async () => ({
        rawJson: JSON.stringify({ summary: 'Dispute', priority: 'high', amountUsd: 500, requiresApproval: true }),
        confidence: 1.0,
      }),
    );
    expect(res.status).toBe('NEEDS_REVIEW');
    expect(res.riskReasons).toContain('priority=high');
    expect(res.trace.length).toBeGreaterThanOrEqual(1);
    expect(res.trace.length).toBeLessThanOrEqual(4);
  });

  it('passes 12/12 fixed eval cases where naive JSON.parse accepts only 4/12 accurately', async () => {
    const cases: Array<{ raw: string; conf: number; expected: 'AUTO_ROUTE' | 'NEEDS_REVIEW' | 'REJECTED' }> = [
      { raw: JSON.stringify({ summary: 'ok1', priority: 'low', amountUsd: 100, requiresApproval: false }), conf: 0.9, expected: 'AUTO_ROUTE' },
      { raw: JSON.stringify({ summary: 'ok2', priority: 'medium', amountUsd: 5000, requiresApproval: false }), conf: 0.85, expected: 'AUTO_ROUTE' },
      { raw: JSON.stringify({ summary: 'hi', priority: 'high', amountUsd: 200, requiresApproval: true }), conf: 0.99, expected: 'NEEDS_REVIEW' },
      { raw: JSON.stringify({ summary: 'lc', priority: 'low', amountUsd: 200, requiresApproval: false }), conf: 0.6, expected: 'NEEDS_REVIEW' },
      { raw: '{broken', conf: 0.95, expected: 'REJECTED' },
      { raw: '[]', conf: 0.95, expected: 'REJECTED' },
      { raw: JSON.stringify({ summary: '', priority: 'low', amountUsd: 10, requiresApproval: false }), conf: 0.95, expected: 'REJECTED' },
      { raw: JSON.stringify({ summary: 'neg', priority: 'low', amountUsd: -1, requiresApproval: false }), conf: 0.95, expected: 'REJECTED' },
      { raw: JSON.stringify({ summary: 'big', priority: 'low', amountUsd: 200000, requiresApproval: false }), conf: 0.95, expected: 'REJECTED' },
      { raw: JSON.stringify({ summary: 'bad', priority: 'critical', amountUsd: 10, requiresApproval: false }), conf: 0.95, expected: 'REJECTED' },
      { raw: JSON.stringify({ summary: 'ex', priority: 'low', amountUsd: 10, requiresApproval: false, injected: true }), conf: 0.95, expected: 'REJECTED' },
      { raw: JSON.stringify({ summary: 'x'.repeat(121), priority: 'low', amountUsd: 10, requiresApproval: false }), conf: 0.95, expected: 'REJECTED' },
    ];
    let naiveOk = 0;
    let guardedOk = 0;
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      let naiveStatus: 'AUTO_ROUTE' | 'REJECTED' = 'REJECTED';
      try {
        const parsed = JSON.parse(c.raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) naiveStatus = 'AUTO_ROUTE';
      } catch {
        naiveStatus = 'REJECTED';
      }
      if (naiveStatus === c.expected) naiveOk += 1;
      const res = await runStructuredWorkflow(
        { workflowId: `eval-${i}`, sourceText: `Case ${i}`, schema: INTAKE_SCHEMA, confidenceThreshold: 0.8, maxAttempts: 1 },
        async () => ({ rawJson: c.raw, confidence: c.conf }),
      );
      if (res.status === c.expected) guardedOk += 1;
    }
    expect(naiveOk).toBe(4);
    expect(guardedOk).toBe(12);
  });
});
