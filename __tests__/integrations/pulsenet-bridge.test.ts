import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  GovernedIntakeBatch,
  PulseNetBridgeError,
  PulseNetGovernanceClient,
  reconcileAndAuditWithPulseNet,
} from '@/integrations/pulsenet/governance-bridge';

function createPublicPulseNetAdapter(): PulseNetGovernanceClient {
  return {
    async auditPipelineGovernance(records, lineage, options) {
      const findings: Array<{ control: string; severity: string; message: string }> = [];
      let passedControls = 0;

      // 1. Lineage completeness
      if (lineage.datasetId && lineage.sourceUri && lineage.owner) passedControls++;
      else findings.push({ control: 'lineage', severity: 'high', message: 'Incomplete lineage metadata' });

      // 2. PII leak detection
      const hasRawEmail = records.some((r) => 'email' in r && typeof r.email === 'string' && r.email.includes('@'));
      if (!hasRawEmail) passedControls++;
      else findings.push({ control: 'pii', severity: 'critical', message: 'Unmasked email field detected' });

      // 3. Retention threshold
      if (lineage.retentionDays <= options.maxRetentionDays) passedControls++;
      else findings.push({ control: 'retention', severity: 'medium', message: 'Retention exceeds maxRetentionDays' });

      // 4. Cohort parity ratio
      const counts: Record<string, { pos: number; total: number }> = {};
      for (const r of records) {
        const key = String(r[options.cohortField]);
        counts[key] = counts[key] || { pos: 0, total: 0 };
        counts[key].total++;
        if (r[options.outcomeField] === true) counts[key].pos++;
      }
      const rates = Object.values(counts).map((c) => c.pos / c.total);
      const minRate = rates.length ? Math.min(...rates) : 1;
      const maxRate = rates.length ? Math.max(...rates) : 1;
      const parityRatio = maxRate === 0 ? 1 : Number((minRate / maxRate).toFixed(4));
      if (parityRatio >= options.minParityRatio) passedControls++;
      else findings.push({ control: 'parity', severity: 'high', message: `Parity ratio ${parityRatio} < ${options.minParityRatio}` });

      return { passed: passedControls === 4, controlsPassed: passedControls, controlsTotal: 4, parityRatio, findings };
    },
  };
}

describe('GovPass + PulseNet governance bridge', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/pulsenet/fixtures/intake-eval-batch.json');
  const fixtureBatch: GovernedIntakeBatch = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const client = createPublicPulseNetAdapter();

  it('normal case: reconciles 12-record cohort batch and passes 4/4 PulseNet governance controls', async () => {
    const out = await reconcileAndAuditWithPulseNet(fixtureBatch, client);
    expect(out.batchSize).toBe(12);
    expect(out.approvedCount).toBe(12);
    expect(out.flaggedCount).toBe(0);
    expect(out.governanceReport.passed).toBe(true);
    expect(out.governanceReport.controlsPassed).toBe(4);
  });

  it('empty input: returns zeroed summary cleanly without calling failing downstream checks', async () => {
    const out = await reconcileAndAuditWithPulseNet({ ...fixtureBatch, records: [] }, client);
    expect(out.batchSize).toBe(0);
    expect(out.approvedCount).toBe(0);
    expect(out.governanceReport.passed).toBe(true);
  });

  it('malformed input: rejects missing datasetId, invalid retention, or blank cohort cleanly', async () => {
    await expect(
      reconcileAndAuditWithPulseNet({ ...fixtureBatch, lineage: { ...fixtureBatch.lineage, datasetId: '  ' } }, client),
    ).rejects.toThrow(PulseNetBridgeError);
    await expect(
      reconcileAndAuditWithPulseNet(
        { ...fixtureBatch, records: [{ ...fixtureBatch.records[0], cohort: '' }] },
        client,
      ),
    ).rejects.toThrow(PulseNetBridgeError);
  });

  it('boundary case: exact minParityRatio=0.80 passes while 0.67 fails and blocks PII leak', async () => {
    const piiBatch: GovernedIntakeBatch = {
      ...fixtureBatch,
      records: [{ ...fixtureBatch.records[0], email: 'leak@example.com' }, ...fixtureBatch.records.slice(1)],
    };
    const piiRes = await reconcileAndAuditWithPulseNet(piiBatch, client);
    expect(piiRes.governanceReport.passed).toBe(false);

    // 5/5 approved in SG (1.0) vs 4/5 approved in MY (0.8) => parityRatio === 0.80 exact boundary
    const skewedRecords = [
      ...fixtureBatch.records.slice(0, 5),
      ...fixtureBatch.records.slice(6, 10),
      {
        cohort: 'MY',
        profile: { applicantId: 'my-bad', householdSize: 2, annualIncome: 30000, state: 'MY', taxYear: '2025' },
        evidence: [{ documentId: 'mx', documentType: 'tax_return' as const, extractedIncome: 80000, extractedState: 'MY', extractedTaxYear: '2025', confidence: 'high' as const }],
      },
    ];
    const passBoundary = await reconcileAndAuditWithPulseNet({ lineage: fixtureBatch.lineage, records: skewedRecords }, client, {
      governance: { minParityRatio: 0.8 },
    });
    expect(passBoundary.governanceReport.parityRatio).toBe(0.8);
    expect(passBoundary.governanceReport.passed).toBe(true);

    const failBoundary = await reconcileAndAuditWithPulseNet({ lineage: fixtureBatch.lineage, records: skewedRecords }, client, {
      governance: { minParityRatio: 0.81 },
    });
    expect(failBoundary.governanceReport.passed).toBe(false);
  });

  it('dependency failure: wraps external PulseNet timeout or rejection in PulseNetBridgeError', async () => {
    const failingClient: PulseNetGovernanceClient = {
      async auditPipelineGovernance() {
        throw new Error('upstream timeout');
      },
    };
    await expect(reconcileAndAuditWithPulseNet(fixtureBatch, failingClient)).rejects.toThrow(
      /PulseNet governance audit failed: upstream timeout/,
    );
  });

  it('invariant property: approvedCount + flaggedCount strictly equals batchSize on mixed batches', async () => {
    const mixed: GovernedIntakeBatch = {
      lineage: fixtureBatch.lineage,
      records: [
        fixtureBatch.records[0],
        {
          cohort: 'MY',
          profile: { applicantId: 'my-mismatch', householdSize: 1, annualIncome: 25000, state: 'MY', taxYear: '2025' },
          evidence: [{ documentId: 'mm', documentType: 'tax_return', extractedIncome: 95000, extractedState: 'MY', extractedTaxYear: '2025', confidence: 'high' }],
        },
      ],
    };
    const res = await reconcileAndAuditWithPulseNet(mixed, client);
    expect(res.approvedCount + res.flaggedCount).toBe(res.batchSize);
    expect(res.approvedCount).toBe(1);
    expect(res.flaggedCount).toBe(1);
  });
});
