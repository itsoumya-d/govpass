import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  loadGhostSearchEngine,
  buildReconciliationGuidanceQueries,
  enrichIntakeWithGhostSearch,
  GhostSearchBridgeError,
  PolicyDocFixture,
  GhostSearchPublicEngine,
} from '@/integrations/ghostsearch/advisor-bridge';
import { DeclaredProfile, ExtractedEvidence } from '@/lib/intake-reconciliation';

function createFixtureSearchEngine(): GhostSearchPublicEngine<PolicyDocFixture> {
  let indexed: PolicyDocFixture[] = [];
  return {
    addDocuments(docs) {
      indexed = [...docs];
    },
    search(query, options = {}) {
      const limit = options.limit ?? 10;
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = indexed
        .map((doc) => {
          const hay = `${doc.title} ${doc.content}`.toLowerCase();
          const matched = tokens.filter((t) => hay.includes(t)).length;
          return matched > 0 ? { id: doc.id, document: doc, score: matched / tokens.length } : null;
        })
        .filter((h): h is NonNullable<typeof h> => h !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      return { hits, totalHits: hits.length, queryTimeMs: 0.4 };
    },
  };
}

describe('GovPass + GhostSearch integration bridge', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/ghostsearch/fixtures/policy-docs.json');
  const policyDocs: PolicyDocFixture[] = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  const baseProfile: DeclaredProfile = {
    applicantId: 'app-501',
    householdSize: 2,
    annualIncome: 38000,
    state: 'NY',
    taxYear: '2024',
  };

  it('normal case: reconciles income variance and retrieves ranked policy citations via GhostSearch', () => {
    const evidence: ExtractedEvidence[] = [
      { documentId: 'w2-1', documentType: 'tax_return', extractedIncome: 46000, extractedTaxYear: '2024', confidence: 'high' },
      { documentId: 'id-1', documentType: 'id_card', extractedState: 'NY', confidence: 'high' },
    ];
    const out = enrichIntakeWithGhostSearch(
      baseProfile,
      evidence,
      policyDocs,
      createFixtureSearchEngine(),
      { limit: 3, programKeywords: ['SNAP'] }
    );

    expect(out.reconciliation.discrepancies.some((d) => d.field === 'annualIncome')).toBe(true);
    expect(out.queriesExecuted).toContain('income tolerance variance');
    expect(out.citations.some((c) => c.id === 'pol-income-tolerance')).toBe(true);
    expect(out.citations.some((c) => c.id === 'pol-snap-eligibility')).toBe(true);
  });

  it('empty input: returns zero citations safely when policyDocs is empty, rejects missing applicant', () => {
    const evidence: ExtractedEvidence[] = [
      { documentId: 'w2-1', documentType: 'tax_return', extractedIncome: 38000, extractedTaxYear: '2024', confidence: 'high' },
    ];
    const emptyOut = enrichIntakeWithGhostSearch(baseProfile, evidence, [], createFixtureSearchEngine());
    expect(emptyOut.citations).toEqual([]);
    expect(emptyOut.searchLatencyMs).toBe(0);

    expect(() =>
      enrichIntakeWithGhostSearch({ ...baseProfile, applicantId: '  ' }, evidence, policyDocs, createFixtureSearchEngine())
    ).toThrow(/applicantId/i);
  });

  it('malformed input: rejects missing search method or non-positive limit with GhostSearchBridgeError', () => {
    const badEngine = { addDocuments() {} } as unknown as GhostSearchPublicEngine<PolicyDocFixture>;
    expect(() => enrichIntakeWithGhostSearch(baseProfile, [], policyDocs, badEngine)).toThrow(GhostSearchBridgeError);
    expect(() =>
      enrichIntakeWithGhostSearch(baseProfile, [], policyDocs, createFixtureSearchEngine(), { limit: 0 })
    ).toThrow(GhostSearchBridgeError);
  });

  it('boundary value: limit=1 strictly caps citation output and zero variance yields APPROVED', () => {
    const exactEvidence: ExtractedEvidence[] = [
      { documentId: 'w2-1', documentType: 'tax_return', extractedIncome: 38000, extractedTaxYear: '2024', confidence: 'high' },
      { documentId: 'id-1', documentType: 'id_card', extractedState: 'NY', confidence: 'high' },
    ];
    const out = enrichIntakeWithGhostSearch(
      baseProfile,
      exactEvidence,
      policyDocs,
      createFixtureSearchEngine(),
      { limit: 1 }
    );
    expect(out.reconciliation.status).toBe('APPROVED');
    expect(out.citations.length).toBeLessThanOrEqual(1);
  });

  it('dependency failure: missing external ghostsearch entry or failing search throws GhostSearchBridgeError', () => {
    expect(() => loadGhostSearchEngine('/tmp/missing-ghostsearch-dist/index.js')).toThrow(GhostSearchBridgeError);

    const failingEngine: GhostSearchPublicEngine<PolicyDocFixture> = {
      addDocuments() {},
      search() {
        throw new Error('index worker disconnected');
      },
    };
    expect(() => enrichIntakeWithGhostSearch(baseProfile, [], policyDocs, failingEngine)).toThrow(
      /ghostsearch search.*index worker disconnected/i
    );
  });

  it('property invariants: unique citation IDs, descending score ordering, and non-negative latency', () => {
    const queries = buildReconciliationGuidanceQueries(
      {
        applicantId: 'app-501',
        status: 'FLAGGED',
        eligibleForAutoSubmission: false,
        confidenceScore: 0.6,
        discrepancies: [
          { field: 'annualIncome', severity: 'blocking', declaredValue: 38000, evidenceValue: 48000, reason: 'gap', remediationAction: 'review' },
          { field: 'state', severity: 'blocking', declaredValue: 'NY', evidenceValue: 'CA', reason: 'mismatch', remediationAction: 'upload' },
        ],
        auditLog: { timestamp: '2026-12-02T00:00:00Z', rulesEvaluated: 3, verdict: 'FLAGGED' },
      },
      ['SNAP']
    );
    expect(new Set(queries).size).toBe(queries.length);

    let tick = 100;
    const out = enrichIntakeWithGhostSearch(
      baseProfile,
      [{ documentId: 'w2', documentType: 'tax_return', extractedIncome: 48000, confidence: 'high' }],
      policyDocs,
      createFixtureSearchEngine(),
      { now: () => (tick += 7) }
    );

    const ids = out.citations.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < out.citations.length; i++) {
      expect(out.citations[i - 1].score).toBeGreaterThanOrEqual(out.citations[i].score);
    }
    expect(out.searchLatencyMs).toBeGreaterThanOrEqual(0);
  });
});
