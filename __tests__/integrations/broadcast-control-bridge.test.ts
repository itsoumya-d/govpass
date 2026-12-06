import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  BroadcastControlClient,
  BroadcastGovernanceError,
  BroadcastNoticeBatch,
  createHttpBroadcastControlClient,
  reconcileAndGateBroadcastBatch,
} from '@/integrations/broadcast-control-service/governance-bridge';

function createPublicBroadcastMock(opts?: { failReliabilityChannel?: number }): BroadcastControlClient {
  return {
    async evaluateChannelCompliance(_channelId, item, country) {
      const violations: string[] = [];
      if (item.kind === 'commercial' && (item.duration_seconds ?? 0) > 120) {
        violations.push(`CALM-US-COMMERCIAL: duration ${item.duration_seconds}s > 120s`);
      }
      if (item.has_captioning === false && item.kind !== 'commercial') {
        violations.push('FCC-CAPTION: missing closed captioning');
      }
      return {
        compliant: violations.length === 0,
        country,
        evaluated_rules: ['CALM-COMMERCIAL', 'CAPTION-TRACK'],
        violations,
      };
    },
    async getChannelReliability(channelId, sloTarget) {
      if (opts?.failReliabilityChannel === channelId) {
        return {
          channel_id: channelId,
          status: 'degraded',
          slo_target: sloTarget,
          sli_achieved: 0.91,
          error_budget_remaining: 0,
          issues: ['active error budget exhausted'],
        };
      }
      return {
        channel_id: channelId,
        status: 'healthy',
        slo_target: sloTarget,
        sli_achieved: 1,
        error_budget_remaining: 1,
        issues: [],
      };
    },
  };
}

describe('GovPass + broadcast-control-service integration bridge', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/broadcast-control-service/fixtures/notice-batch.json');
  const fixtureBatch: BroadcastNoticeBatch = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const client = createPublicBroadcastMock();

  it('normal case: reconciles and approves all 10 fixture notice rows with exact row conservation', async () => {
    const res = await reconcileAndGateBroadcastBatch(fixtureBatch, client);
    expect(res.rowsIn).toBe(10);
    expect(res.rowsOut).toBe(10);
    expect(res.rowsRejected).toBe(0);
    expect(res.rowsIn).toBe(res.rowsOut + res.rowsRejected);
    expect(res.decisions.every((d) => d.accepted && d.compliant && d.channelHealthy)).toBe(true);
  });

  it('empty input: rejects empty records array cleanly with BroadcastGovernanceError', async () => {
    await expect(
      reconcileAndGateBroadcastBatch({ ...fixtureBatch, records: [] }, client),
    ).rejects.toThrow(BroadcastGovernanceError);
  });

  it('malformed input: validates batchId, sloTarget bounds [0.5, 0.9999], and channelId', async () => {
    await expect(
      reconcileAndGateBroadcastBatch({ ...fixtureBatch, batchId: '  ' }, client),
    ).rejects.toThrow(BroadcastGovernanceError);
    await expect(
      reconcileAndGateBroadcastBatch({ ...fixtureBatch, sloTarget: 0.4 }, client),
    ).rejects.toThrow(BroadcastGovernanceError);
    await expect(
      reconcileAndGateBroadcastBatch(
        { ...fixtureBatch, records: [{ ...fixtureBatch.records[0], channelId: 0 }] },
        client,
      ),
    ).rejects.toThrow(BroadcastGovernanceError);
  });

  it('boundary values: 120s commercial passes while 121s fails, and degraded channel reliability rejects notice', async () => {
    const overBreak = {
      ...fixtureBatch,
      records: [
        fixtureBatch.records[1], // 120s commercial -> pass
        { ...fixtureBatch.records[1], recordId: 'notice-121s', durationSeconds: 121 }, // 121s -> fail
      ],
    };
    const res = await reconcileAndGateBroadcastBatch(overBreak, client);
    expect(res.rowsIn).toBe(2);
    expect(res.rowsOut).toBe(1);
    expect(res.rowsRejected).toBe(1);

    const unhealthyRes = await reconcileAndGateBroadcastBatch(
      { ...fixtureBatch, records: [fixtureBatch.records[0]] },
      createPublicBroadcastMock({ failReliabilityChannel: 1 }),
    );
    expect(unhealthyRes.rowsOut).toBe(0);
    expect(unhealthyRes.rowsRejected).toBe(1);
    expect(unhealthyRes.decisions[0].channelHealthy).toBe(false);
  });

  it('dependency failure: wraps HTTP 401 or upstream fetch rejection into BroadcastGovernanceError', async () => {
    const httpClient = createHttpBroadcastControlClient('http://127.0.0.1:3999', 'bad-key', async () => ({
      ok: false,
      status: 401,
      async json() {
        return { error: 'missing or invalid API key' };
      },
    }) as unknown as Response);
    await expect(
      reconcileAndGateBroadcastBatch({ ...fixtureBatch, records: [fixtureBatch.records[0]] }, httpClient),
    ).rejects.toThrow(/401|API key/i);

    const timeoutClient: BroadcastControlClient = {
      async evaluateChannelCompliance() {
        throw new Error('network timeout');
      },
      async getChannelReliability() {
        throw new Error('unreachable');
      },
    };
    await expect(
      reconcileAndGateBroadcastBatch({ ...fixtureBatch, records: [fixtureBatch.records[0]] }, timeoutClient),
    ).rejects.toThrow(BroadcastGovernanceError);
  });

  it('idempotency & conservation invariant: repeat runs produce identical counts with rowsIn == rowsOut + rowsRejected', async () => {
    const mixedBatch: BroadcastNoticeBatch = {
      ...fixtureBatch,
      records: [
        fixtureBatch.records[0], // ok
        { ...fixtureBatch.records[2], hasCaptioning: false }, // caption violation
        {
          ...fixtureBatch.records[3],
          evidence: [{ documentId: 'bad', documentType: 'tax_return', extractedIncome: 190000, extractedState: 'ON', extractedTaxYear: '2025', confidence: 'high' }],
        }, // income variance rejected by GovPass
      ],
    };
    const r1 = await reconcileAndGateBroadcastBatch(mixedBatch, client);
    const r2 = await reconcileAndGateBroadcastBatch(mixedBatch, client);
    expect(r1.rowsIn).toBe(3);
    expect(r1.rowsOut).toBe(1);
    expect(r1.rowsRejected).toBe(2);
    expect(r1.rowsIn).toBe(r1.rowsOut + r1.rowsRejected);
    expect(r1.decisions).toEqual(r2.decisions);
  });
});
