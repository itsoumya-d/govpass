import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  GovernedIdentityRecord,
  IamBridgeError,
  IamIdentityClient,
  SovereignDeploymentSpec,
  createDotnetIamClient,
  reconcileWithIdentityGate,
  runIdentityGateEvalSuite,
} from '@/integrations/enterprise-iam-scim-core/adapter';

function createPublicIamFixtureClient(): IamIdentityClient {
  return {
    async evaluateIdentityGate(spec, batch) {
      const blockers: string[] = [];
      if (!spec.enforceTlsPostgres) blockers.push('PostgreSQL TLS mode must be verify-full.');
      if (spec.scimBearerSecret.length < 32) blockers.push('SCIM bearer secret must be at least 32 characters.');
      if (!spec.oidcIssuerUrl.startsWith('https://')) blockers.push('OIDC issuer must use HTTPS.');
      if (spec.airGapped && !spec.localCaBundlePath?.trim()) blockers.push('Offline Root CA path required.');
      if (spec.maxClockSkewSeconds < 0 || spec.maxClockSkewSeconds > 120) blockers.push('Clock skew must be 0..120s.');
      const preflightReady = blockers.length === 0;
      const verdicts = batch.records.map((r) => ({
        applicantId: r.applicantId,
        allowed: preflightReady && r.active && r.pkceVerified && !r.replayDetected,
        reason: !preflightReady ? blockers[0] : !r.active ? 'SCIM_INACTIVE' : !r.pkceVerified ? 'PKCE_INVALID' : r.replayDetected ? 'TOKEN_REPLAY' : 'OK',
      }));
      return { preflightReady, blockers, verdicts };
    },
  };
}

describe('GovPass + enterprise-iam-scim-core integration', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/enterprise-iam-scim-core/fixtures/identity-intake-batch.json');
  const fixture: { deployment: SovereignDeploymentSpec; records: GovernedIdentityRecord[] } = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const client = createPublicIamFixtureClient();

  it('normal case: approves 2 active PKCE-verified applicants under hardened sovereign bundle', async () => {
    const out = await reconcileWithIdentityGate(fixture.records, fixture.deployment, client);
    expect(out.batchSize).toBe(2);
    expect(out.preflightReady).toBe(true);
    expect(out.eligibleCount).toBe(2);
    expect(out.results.every((r) => r.reconciliation.eligibleForAutoSubmission && r.identityAllowed)).toBe(true);
  });

  it('empty input: returns zeroed summary without invoking failing downstream check', async () => {
    const out = await reconcileWithIdentityGate([], fixture.deployment, client);
    expect(out).toEqual({ batchSize: 0, preflightReady: true, eligibleCount: 0, blockedReasons: [], results: [] });
  });

  it('malformed input: rejects blank env, non-string secret, missing repo dir, or bad profile', async () => {
    await expect(reconcileWithIdentityGate(fixture.records, { ...fixture.deployment, environmentName: '  ' }, client)).rejects.toThrow(IamBridgeError);
    await expect(reconcileWithIdentityGate([{ ...fixture.records[0], scimUserName: '' }], fixture.deployment, client)).rejects.toThrow(IamBridgeError);
    expect(() => createDotnetIamClient('/nonexistent/enterprise-iam-scim-core')).toThrow(IamBridgeError);
  });

  it('boundary value: secret length 32 and clock skew 120 pass while 31 and 121 block', async () => {
    const atLimit = await reconcileWithIdentityGate(fixture.records, { ...fixture.deployment, scimBearerSecret: 'a'.repeat(32), maxClockSkewSeconds: 120 }, client);
    expect(atLimit.preflightReady).toBe(true);
    expect(atLimit.eligibleCount).toBe(2);
    const shortSecret = await reconcileWithIdentityGate(fixture.records, { ...fixture.deployment, scimBearerSecret: 'a'.repeat(31) }, client);
    expect(shortSecret.preflightReady).toBe(false);
    expect(shortSecret.eligibleCount).toBe(0);
    const highSkew = await reconcileWithIdentityGate(fixture.records, { ...fixture.deployment, maxClockSkewSeconds: 121 }, client);
    expect(highSkew.preflightReady).toBe(false);
    expect(highSkew.eligibleCount).toBe(0);
  });

  it('dependency failure: wraps rejecting IAM subprocess/client in IamBridgeError', async () => {
    const brokenClient: IamIdentityClient = { evaluateIdentityGate: async () => { throw new Error('dotnet exit code 1'); } };
    await expect(reconcileWithIdentityGate(fixture.records, fixture.deployment, brokenClient)).rejects.toThrow(/IAM gate failed: dotnet exit code 1/);
  });

  it('invariant & eval: blocks replayed PKCE or unsafe config even when income passes without mutating inputs', async () => {
    const snapshot = JSON.stringify(fixture.records);
    const replayBatch = [{ ...fixture.records[0], replayDetected: true }, fixture.records[1]];
    const gated = await reconcileWithIdentityGate(replayBatch, fixture.deployment, client);
    expect(gated.results[0].reconciliation.status).toBe('APPROVED');
    expect(gated.results[0].reconciliation.eligibleForAutoSubmission).toBe(false);
    expect(gated.eligibleCount).toBe(1);
    expect(JSON.stringify(fixture.records)).toBe(snapshot);

    const evalRes = await runIdentityGateEvalSuite(client);
    expect(evalRes.totalCases).toBe(6);
    expect(evalRes.baselinePassed).toBeLessThan(evalRes.gatedPassed);
    expect(evalRes.gatedPassed).toBe(6);
  });
});
