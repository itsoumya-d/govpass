import {
  EnterpriseRagEvalError,
  RagEvalCase,
  RagEvalPolicy,
  evaluateRagWorkflowCase,
  runEnterpriseRagEvalSuite,
  type BackendProbeFn,
} from '../../lib/enterprise-rag-eval';

const DEFAULT_POLICY: RagEvalPolicy = {
  maxLatencyMs: 800,
  minFactRecall: 0.5,
  requireCitations: true,
  timeoutMs: 500,
};

function makeCase(overrides: Partial<RagEvalCase> = {}): RagEvalCase {
  return {
    caseId: 'rag-01',
    query: 'What are income verification retention requirements?',
    retrievedChunks: [{ chunkId: 'ck-1', docId: 'doc-9', text: 'Retain verified tax transcripts 7 years.' }],
    answer: 'Verified tax transcripts must be retained for 7 years [ck-1].',
    citations: ['ck-1'],
    expectedFacts: ['tax transcripts', '7 years'],
    toolCallsCount: 2,
    maxToolCalls: 4,
    latencyMs: 340,
    ...overrides,
  };
}

const okProbe: BackendProbeFn = async (url) => ({
  ok: true,
  status: 200,
  data: { service: 'python-api', endpoint: url, healthy: true },
});

describe('Enterprise Backend & RAG Eval Harness', () => {
  it('1. normal case: validates enterprise Python API + grounded citations + fact recall', async () => {
    const res = await evaluateRagWorkflowCase(
      makeCase(),
      DEFAULT_POLICY,
      { serviceId: 'ent-rag-api', baseUrl: 'https://api.example.internal', runtime: 'python', authMode: 'bearer' },
      okProbe,
    );
    expect(res.passed).toBe(true);
    expect(res.factRecall).toBe(1);
    expect(res.failedChecks).toEqual([]);
  });

  it('2. empty input: rejects blank query/caseId and empty suite', async () => {
    await expect(evaluateRagWorkflowCase(makeCase({ query: '  ' }), DEFAULT_POLICY)).rejects.toThrow(
      EnterpriseRagEvalError,
    );
    await expect(runEnterpriseRagEvalSuite([], DEFAULT_POLICY)).rejects.toThrow(/at least one eval case/);
  });

  it('3. malformed input: rejects bad target URL, invalid recall threshold, or negative latency', async () => {
    await expect(evaluateRagWorkflowCase(makeCase({ latencyMs: -5 }), DEFAULT_POLICY)).rejects.toThrow(/non-negative/);
    await expect(evaluateRagWorkflowCase(makeCase(), { ...DEFAULT_POLICY, minFactRecall: 1.5 })).rejects.toThrow(
      /minFactRecall/,
    );
    await expect(
      evaluateRagWorkflowCase(makeCase(), DEFAULT_POLICY, {
        serviceId: 'api',
        baseUrl: 'ftp://bad-host',
        runtime: 'python',
        authMode: 'bearer',
      }, okProbe),
    ).rejects.toThrow(/http or https/);
  });

  it('4. boundary values: accepts exact maxLatencyMs and maxToolCalls, rejects one over', async () => {
    const atLimit = await evaluateRagWorkflowCase(makeCase({ latencyMs: 800, toolCallsCount: 4 }), DEFAULT_POLICY);
    expect(atLimit.passed).toBe(true);

    const overLatency = await evaluateRagWorkflowCase(makeCase({ latencyMs: 801 }), DEFAULT_POLICY);
    expect(overLatency.passed).toBe(false);
    expect(overLatency.failedChecks).toContain('latency_budget');

    const fabricatedCitation = await evaluateRagWorkflowCase(makeCase({ citations: ['ghost-chunk'] }), DEFAULT_POLICY);
    expect(fabricatedCitation.passed).toBe(false);
    expect(fabricatedCitation.failedChecks).toContain('citation_grounding');
  });

  it('5. dependency failure: surfaces backend HTTP 503 or timeout clearly', async () => {
    const target = { serviceId: 'ent-rag-api', baseUrl: 'https://api.example.internal', runtime: 'python' as const, authMode: 'oauth2' as const };
    await expect(
      evaluateRagWorkflowCase(makeCase(), DEFAULT_POLICY, target, async () => ({ ok: false, status: 503 })),
    ).rejects.toThrow(/HTTP 503/);
    await expect(
      evaluateRagWorkflowCase(makeCase(), DEFAULT_POLICY, target, async () => { throw new Error('ETIMEDOUT'); }),
    ).rejects.toThrow(/ETIMEDOUT/);
  });

  it('6. property & 12-case eval: deterministic digest and accuracy jump from naive baseline to 1.0', async () => {
    const cases: RagEvalCase[] = [
      makeCase({ caseId: 'c1' }), makeCase({ caseId: 'c2' }), makeCase({ caseId: 'c3' }), makeCase({ caseId: 'c4' }),
      makeCase({ caseId: 'c5', latencyMs: 800 }), makeCase({ caseId: 'c6', toolCallsCount: 4 }),
      makeCase({ caseId: 'c7', citations: [], expectedPass: false }),
      makeCase({ caseId: 'c8', citations: ['missing-id'], expectedPass: false }),
      makeCase({ caseId: 'c9', answer: 'Unrelated filler response.', expectedFacts: ['tax transcripts', '7 years'], expectedPass: false }),
      makeCase({ caseId: 'c10', latencyMs: 1200, expectedPass: false }),
      makeCase({ caseId: 'c11', toolCallsCount: 9, expectedPass: false }),
      makeCase({ caseId: 'c12', answer: 'Only tax transcripts mentioned.', expectedFacts: ['tax transcripts', '7 years', 'signed w2'], expectedPass: false }),
    ];
    const s1 = await runEnterpriseRagEvalSuite(cases, DEFAULT_POLICY);
    const s2 = await runEnterpriseRagEvalSuite([...cases].reverse(), DEFAULT_POLICY);
    expect(s1.totalCases).toBe(12);
    expect(s1.suiteDigest).toBe(s2.suiteDigest);
    expect(s1.suiteDigest.length).toBeGreaterThanOrEqual(16);
    expect(s1.afterScore).toBe(1);
    expect(s1.afterScore).toBeGreaterThan(s1.beforeScore);
  });
});
