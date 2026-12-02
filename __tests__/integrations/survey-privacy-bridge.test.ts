import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  CohortEvalInput,
  CohortEvalOutput,
  CohortIntakeRecord,
  CohortPrivacyEvaluator,
  reconcileCohortForPrivacy,
  runPythonPrivacyRuntime,
  SurveyPrivacyBridgeError,
} from '@/integrations/survey-analytics-privacy-runtime/privacy-bridge';

function createPublicInterfaceEvaluator(defaultK = 3): CohortPrivacyEvaluator {
  return {
    async evaluateCohort(input: CohortEvalInput): Promise<CohortEvalOutput> {
      const k = input.kThreshold ?? defaultK;
      const count = input.responses.length;
      if (count < k) {
        return {
          demographics: input.demographics,
          respondentCount: count,
          isAnonymized: true,
          averageScores: {},
          redactionReason: `Cohort size ${count} is below privacy threshold k=${k}`,
        };
      }
      const sums: Record<string, number> = {};
      for (const resp of input.responses) {
        for (const [metric, val] of Object.entries(resp.scores)) {
          sums[metric] = (sums[metric] ?? 0) + val;
        }
      }
      const averageScores: Record<string, number> = {};
      for (const [metric, sum] of Object.entries(sums)) {
        averageScores[metric] = Number((sum / count).toFixed(2));
      }
      return {
        demographics: input.demographics,
        respondentCount: count,
        isAnonymized: false,
        averageScores,
        redactionReason: '',
      };
    },
  };
}

describe('GovPass + survey-analytics-privacy-runtime bridge', () => {
  const fixturePath = path.resolve(
    __dirname,
    '../../integrations/survey-analytics-privacy-runtime/fixtures/applicant-cohort.json',
  );
  const fixtureRecords: CohortIntakeRecord[] = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  it('normal case: aggregates large cohort and anonymizes small cohort below k threshold', async () => {
    const reports = await reconcileCohortForPrivacy(fixtureRecords, createPublicInterfaceEvaluator(3));
    const ca = reports.find((r) => r.cohort === 'CA-standard');
    const ny = reports.find((r) => r.cohort === 'NY-small');
    expect(ca?.privacy.isAnonymized).toBe(false);
    expect(ca?.privacy.respondentCount).toBe(3);
    expect(ca?.privacy.averageScores.annualIncome).toBe(43000);
    expect(ny?.privacy.isAnonymized).toBe(true);
    expect(ny?.privacy.averageScores).toEqual({});
  });

  it('empty input: returns empty report array cleanly', async () => {
    const out = await reconcileCohortForPrivacy([], createPublicInterfaceEvaluator(3));
    expect(out).toEqual([]);
  });

  it('malformed input: rejects missing cohort key cleanly', async () => {
    const broken = [{ cohort: '  ', profile: fixtureRecords[0].profile, evidence: fixtureRecords[0].evidence }];
    await expect(reconcileCohortForPrivacy(broken, createPublicInterfaceEvaluator(3))).rejects.toThrow(
      SurveyPrivacyBridgeError,
    );
  });

  it('boundary case: size equal to k releases averages while size k-1 redacts', async () => {
    const atBoundary = fixtureRecords.filter((r) => r.cohort === 'CA-standard');
    const belowBoundary = atBoundary.slice(0, 2);
    const passReport = await reconcileCohortForPrivacy(atBoundary, createPublicInterfaceEvaluator(3));
    const failReport = await reconcileCohortForPrivacy(belowBoundary, createPublicInterfaceEvaluator(3));
    expect(passReport[0].privacy.isAnonymized).toBe(false);
    expect(failReport[0].privacy.isAnonymized).toBe(true);
    expect(failReport[0].privacy.averageScores).toEqual({});
  });

  it('dependency failure: missing external privacy runtime directory throws typed bridge error', async () => {
    await expect(
      runPythonPrivacyRuntime(
        { demographics: { cohort: 'CA' }, responses: [], country: 'us' },
        '/nonexistent/path/to/survey-analytics-privacy-runtime',
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('privacy invariant: anonymized cohorts always clear averageScores even if evaluator leaks data', async () => {
    const leakyEvaluator: CohortPrivacyEvaluator = {
      async evaluateCohort(input) {
        return {
          demographics: input.demographics,
          respondentCount: 1,
          isAnonymized: true,
          averageScores: { annualIncome: 99999 },
          redactionReason: 'Below k',
        };
      },
    };
    const [report] = await reconcileCohortForPrivacy([fixtureRecords[3]], leakyEvaluator);
    expect(report.privacy.isAnonymized).toBe(true);
    expect(report.privacy.averageScores).toEqual({});
  });
});
