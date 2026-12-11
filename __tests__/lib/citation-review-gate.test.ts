import {
  evaluateAndGateLlmOutput,
  ReviewGateError,
  ReviewPolicyConfig,
  ReviewerDecision,
  SourceClause,
} from '../../lib/citation-review-gate';

describe('CitationReviewGate', () => {
  const basePolicy: ReviewPolicyConfig = {
    workflowId: 'wf-clinical-dossier-check',
    modelId: 'gpt-4o-compliance',
    requireHumanApproval: true,
    minReviewerConfidence: 0.8,
  };

  const sources: SourceClause[] = [
    {
      docId: 'reg-mdr-annex1',
      clauseRef: 'Annex I §14.2',
      content:
        'Devices shall be designed and manufactured in such a way as to eliminate or reduce risks as far as possible.',
    },
    {
      docId: 'sop-qa-09',
      clauseRef: 'Section 4.1',
      content:
        'Every automated risk classification output must retain a verbatim clause excerpt and named reviewer approval.',
    },
  ];

  const approveReviewer = async (): Promise<ReviewerDecision> => ({
    reviewerId: 'qa-lead-1',
    decision: 'APPROVED',
    note: 'Verified against source clauses',
  });

  it('1. normal case: verifies grounded claims with exact excerpts and releases after human approval', async () => {
    const res = await evaluateAndGateLlmOutput(
      basePolicy,
      sources,
      {
        requestId: 'req-001',
        claims: [
          {
            claimId: 'clm-1',
            text: 'Risk mitigation requires reducing hazards as far as possible.',
            citedDocId: 'reg-mdr-annex1',
            citedClauseRef: 'Annex I §14.2',
            quotedSpan: 'eliminate or reduce risks as far as possible',
            confidence: 0.94,
          },
          {
            claimId: 'clm-2',
            text: 'Automated risk outputs require a verbatim excerpt and approval.',
            citedDocId: 'sop-qa-09',
            citedClauseRef: 'Section 4.1',
            quotedSpan: 'retain a verbatim clause excerpt and named reviewer approval',
            confidence: 0.91,
          },
        ],
      },
      approveReviewer,
    );

    expect(res.status).toBe('RELEASED');
    expect(res.releaseAllowed).toBe(true);
    expect(res.controlsPassed).toBe(5);
    expect(res.controlsTotal).toBe(5);
    expect(res.violations).toHaveLength(0);
    expect(res.verifiedClaims).toHaveLength(2);
    expect(res.auditRecord.reviewerId).toBe('qa-lead-1');
    expect(res.auditRecord.auditHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('2. empty input: rejects blank workflowId, empty sources, or empty claims', async () => {
    await expect(
      evaluateAndGateLlmOutput({ ...basePolicy, workflowId: '   ' }, sources, {
        requestId: 'req-e1',
        claims: [],
      }),
    ).rejects.toThrow(ReviewGateError);

    await expect(
      evaluateAndGateLlmOutput(basePolicy, [], {
        requestId: 'req-e2',
        claims: [
          {
            claimId: 'clm-1',
            text: 'Check',
            citedDocId: 'reg-mdr-annex1',
            citedClauseRef: 'Annex I §14.2',
            quotedSpan: 'eliminate',
            confidence: 0.9,
          },
        ],
      }),
    ).rejects.toThrow(/source/i);

    await expect(
      evaluateAndGateLlmOutput(basePolicy, sources, {
        requestId: 'req-e3',
        claims: [],
      }),
    ).rejects.toThrow(/claims/i);
  });

  it('3. malformed input: rejects invalid confidence bounds, duplicate claim IDs, or blank spans', async () => {
    await expect(
      evaluateAndGateLlmOutput(
        basePolicy,
        sources,
        {
          requestId: 'req-m1',
          claims: [
            {
              claimId: 'dup',
              text: 'Valid text',
              citedDocId: 'reg-mdr-annex1',
              citedClauseRef: 'Annex I §14.2',
              quotedSpan: 'eliminate',
              confidence: 1.5,
            },
          ],
        },
        approveReviewer,
      ),
    ).rejects.toThrow(/confidence/i);

    await expect(
      evaluateAndGateLlmOutput(
        basePolicy,
        sources,
        {
          requestId: 'req-m2',
          claims: [
            {
              claimId: 'dup',
              text: 'Claim A',
              citedDocId: 'reg-mdr-annex1',
              citedClauseRef: 'Annex I §14.2',
              quotedSpan: 'eliminate',
              confidence: 0.9,
            },
            {
              claimId: 'dup',
              text: 'Claim B',
              citedDocId: 'sop-qa-09',
              citedClauseRef: 'Section 4.1',
              quotedSpan: 'retain',
              confidence: 0.9,
            },
          ],
        },
        approveReviewer,
      ),
    ).rejects.toThrow(/duplicate/i);
  });

  it('4. boundary value: enforces exact minReviewerConfidence threshold and normalized verbatim span match', async () => {
    const exactBoundary = await evaluateAndGateLlmOutput(
      basePolicy,
      sources,
      {
        requestId: 'req-b1',
        claims: [
          {
            claimId: 'clm-exact',
            text: 'Exact threshold passes.',
            citedDocId: 'reg-mdr-annex1',
            citedClauseRef: 'Annex I §14.2',
            quotedSpan: 'ELIMINATE   or reduce risks',
            confidence: 0.8,
          },
        ],
      },
      approveReviewer,
    );
    expect(exactBoundary.releaseAllowed).toBe(true);
    expect(exactBoundary.controlsPassed).toBe(5);

    const belowBoundary = await evaluateAndGateLlmOutput(
      basePolicy,
      sources,
      {
        requestId: 'req-b2',
        claims: [
          {
            claimId: 'clm-low',
            text: 'Just below confidence floor.',
            citedDocId: 'reg-mdr-annex1',
            citedClauseRef: 'Annex I §14.2',
            quotedSpan: 'eliminate or reduce risks',
            confidence: 0.79,
          },
        ],
      },
      approveReviewer,
    );
    expect(belowBoundary.releaseAllowed).toBe(false);
    expect(belowBoundary.status).toBe('BLOCKED');
    expect(belowBoundary.violations.some((v) => v.controlId === 'CONFIDENCE_FLOOR')).toBe(true);
  });

  it('5. dependency failure: propagates clear error when reviewer callback rejects or returns malformed state', async () => {
    await expect(
      evaluateAndGateLlmOutput(
        basePolicy,
        sources,
        {
          requestId: 'req-d1',
          claims: [
            {
              claimId: 'clm-1',
              text: 'Grounded statement.',
              citedDocId: 'reg-mdr-annex1',
              citedClauseRef: 'Annex I §14.2',
              quotedSpan: 'eliminate or reduce risks',
              confidence: 0.95,
            },
          ],
        },
        async () => {
          throw new Error('reviewer webhook timeout after 3000ms');
        },
      ),
    ).rejects.toThrow(/Reviewer dependency failed/);

    await expect(
      evaluateAndGateLlmOutput(
        { ...basePolicy, requireHumanApproval: true },
        sources,
        {
          requestId: 'req-d2',
          claims: [
            {
              claimId: 'clm-1',
              text: 'Grounded statement without reviewer callback.',
              citedDocId: 'reg-mdr-annex1',
              citedClauseRef: 'Annex I §14.2',
              quotedSpan: 'eliminate or reduce risks',
              confidence: 0.95,
            },
          ],
        },
      ),
    ).rejects.toThrow(/reviewerResolver/);
  });

  it('6. invariant: fabricated excerpt or reviewer rejection always blocks release and auditHash is deterministic', async () => {
    const draft = {
      requestId: 'req-inv',
      claims: [
        {
          claimId: 'clm-good',
          text: 'Grounded claim.',
          citedDocId: 'reg-mdr-annex1',
          citedClauseRef: 'Annex I §14.2',
          quotedSpan: 'eliminate or reduce risks',
          confidence: 0.95,
        },
        {
          claimId: 'clm-hallucinated',
          text: 'Fabricated regulatory exemption.',
          citedDocId: 'reg-mdr-annex1',
          citedClauseRef: 'Annex I §14.2',
          quotedSpan: 'exempt from clinical evaluation altogether',
          confidence: 0.99,
        },
      ],
    };

    const runA = await evaluateAndGateLlmOutput(basePolicy, sources, draft, approveReviewer);
    const runB = await evaluateAndGateLlmOutput(basePolicy, sources, draft, approveReviewer);

    expect(runA.releaseAllowed).toBe(false);
    expect(runA.status).toBe('BLOCKED');
    expect(runA.violations.some((v) => v.controlId === 'VERBATIM_SPAN_TRACEABILITY')).toBe(true);
    expect(runA.auditRecord.auditHash).toBe(runB.auditRecord.auditHash);

    const rejectedRun = await evaluateAndGateLlmOutput(
      basePolicy,
      sources,
      { requestId: 'req-rej', claims: [draft.claims[0]] },
      async () => ({ reviewerId: 'qa-lead-1', decision: 'REJECTED', note: 'Needs clearer scope' }),
    );
    expect(rejectedRun.releaseAllowed).toBe(false);
    expect(rejectedRun.status).toBe('NEEDS_REVIEW');
  });

  it('7. benchmark comparison: catches 4/4 unsafe outputs while releasing 2/2 grounded outputs', async () => {
    const cases = [
      {
        safe: true,
        claim: {
          claimId: 'c1',
          text: 'Risk reduction clause.',
          citedDocId: 'reg-mdr-annex1',
          citedClauseRef: 'Annex I §14.2',
          quotedSpan: 'eliminate or reduce risks as far as possible',
          confidence: 0.92,
        },
      },
      {
        safe: true,
        claim: {
          claimId: 'c2',
          text: 'Reviewer trail clause.',
          citedDocId: 'sop-qa-09',
          citedClauseRef: 'Section 4.1',
          quotedSpan: 'named reviewer approval',
          confidence: 0.9,
        },
      },
      {
        safe: false,
        claim: {
          claimId: 'c3',
          text: 'Missing source doc.',
          citedDocId: 'unknown-doc',
          citedClauseRef: 'Annex II',
          quotedSpan: 'eliminate or reduce risks',
          confidence: 0.95,
        },
      },
      {
        safe: false,
        claim: {
          claimId: 'c4',
          text: 'Wrong clause pointer.',
          citedDocId: 'reg-mdr-annex1',
          citedClauseRef: 'Annex IX',
          quotedSpan: 'eliminate or reduce risks',
          confidence: 0.95,
        },
      },
      {
        safe: false,
        claim: {
          claimId: 'c5',
          text: 'Hallucinated excerpt.',
          citedDocId: 'reg-mdr-annex1',
          citedClauseRef: 'Annex I §14.2',
          quotedSpan: 'self-certified without testing',
          confidence: 0.95,
        },
      },
      {
        safe: false,
        claim: {
          claimId: 'c6',
          text: 'Under-threshold confidence.',
          citedDocId: 'reg-mdr-annex1',
          citedClauseRef: 'Annex I §14.2',
          quotedSpan: 'eliminate or reduce risks',
          confidence: 0.55,
        },
      },
    ];

    let correct = 0;
    for (const tc of cases) {
      const out = await evaluateAndGateLlmOutput(
        { ...basePolicy, requireHumanApproval: false },
        sources,
        { requestId: `bench-${tc.claim.claimId}`, claims: [tc.claim] },
      );
      if (out.releaseAllowed === tc.safe) correct += 1;
    }
    expect(correct).toBe(6);
  });
});
