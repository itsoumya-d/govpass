import fixture from '../../integrations/intercoll-repayment-ops/fixtures/batch.json';
import {
  RepaymentOpsBridgeError,
  evaluateRepaymentBridgeBatch,
  fetchRepaymentSnapshot,
  type BenefitIntake,
  type BridgeDecisionCode,
  type HttpFetcher,
  type RepaymentSnapshot,
} from '../../integrations/intercoll-repayment-ops/adapter';

const SNAPSHOT: RepaymentSnapshot = {
  freshnessWarnings: fixture.freshnessWarnings,
  accounts: fixture.accounts as RepaymentSnapshot['accounts'],
};

const APPS = fixture.applications as BenefitIntake[];
const EXPECTED = fixture.expectedCodes as Record<string, BridgeDecisionCode>;

describe('intercoll-repayment-ops integration bridge', () => {
  it('matches all 10 fixture cases (2/10 standard baseline -> 10/10 matched)', () => {
    const report = evaluateRepaymentBridgeBatch(APPS, SNAPSHOT);
    expect(report.totalIn).toBe(10);
    const baselineMatched = APPS.filter((a) => EXPECTED[a.applicationId] === 'STANDARD_REVIEW').length;
    const matched = report.decisions.filter((d) => d.code === EXPECTED[d.applicationId]).length;
    expect(baselineMatched).toBe(2);
    expect(matched).toBe(10);
    expect(report.fastTracked + report.held + report.standard).toBe(report.totalIn);
  });

  it('handles empty applications batch cleanly', () => {
    const report = evaluateRepaymentBridgeBatch([], SNAPSHOT);
    expect(report.totalIn).toBe(0);
    expect(report.fastTracked).toBe(0);
    expect(report.held).toBe(0);
    expect(report.standard).toBe(0);
    expect(report.fingerprint).toHaveLength(16);
  });

  it('rejects malformed applications and invalid snapshot with typed error', () => {
    expect(() =>
      evaluateRepaymentBridgeBatch([{ applicationId: '', accountId: 'ACC-1', requestedBenefit: 'x' }], SNAPSHOT),
    ).toThrow(RepaymentOpsBridgeError);
    expect(() =>
      evaluateRepaymentBridgeBatch([{ applicationId: 'APP-X', accountId: ' ', requestedBenefit: 'x' }], SNAPSHOT),
    ).toThrow(RepaymentOpsBridgeError);
  });

  it('treats exact zero weekly surplus as eligible for hardship fast-track', () => {
    const report = evaluateRepaymentBridgeBatch(
      [{ applicationId: 'BND-1', accountId: 'ACC-2', requestedBenefit: 'utility-relief' }],
      SNAPSHOT,
    );
    expect(report.decisions[0].weeklySurplus).toBe(0);
    expect(report.decisions[0].code).toBe('ELIGIBLE_FAST_TRACK');
  });

  it('fetches public /health, /api/accounts, /api/freshness and wraps HTTP failures', async () => {
    const okFetcher: HttpFetcher = async (url) => {
      if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      if (url.endsWith('/api/accounts')) return { ok: true, status: 200, json: async () => SNAPSHOT.accounts };
      return { ok: true, status: 200, json: async () => ({ warnings: ['stale-gb'] }) };
    };
    const snap = await fetchRepaymentSnapshot('http://127.0.0.1:5000/', okFetcher);
    expect(snap.accounts.length).toBe(9);
    expect(snap.freshnessWarnings).toEqual(['stale-gb']);

    const badFetcher: HttpFetcher = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await expect(fetchRepaymentSnapshot('http://127.0.0.1:5000', badFetcher)).rejects.toThrow(/HTTP 503/);
  });

  it('keeps accounting conservation and fingerprint order invariance', () => {
    const fwd = evaluateRepaymentBridgeBatch(APPS, SNAPSHOT);
    const rev = evaluateRepaymentBridgeBatch([...APPS].reverse(), SNAPSHOT);
    expect(fwd.totalIn).toBe(fwd.fastTracked + fwd.held + fwd.standard);
    expect(fwd.fingerprint).toBe(rev.fingerprint);
  });

  it('holds decisions when rule-pack freshness warnings are present', () => {
    const staleSnapshot: RepaymentSnapshot = {
      ...SNAPSHOT,
      freshnessWarnings: ['Rule nz-affordability-cap predates source update'],
    };
    const report = evaluateRepaymentBridgeBatch([APPS[0]], staleSnapshot);
    expect(report.decisions[0].code).toBe('HOLD_STALE_RULES');
    expect(report.held).toBe(1);
  });
});
