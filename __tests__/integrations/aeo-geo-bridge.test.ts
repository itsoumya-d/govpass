import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  AeoGeoBridgeError,
  AeoGeoPublicClient,
  buildPortalVerificationChecks,
  createHttpAeoGeoClient,
  reconcileAndAuditGuidanceWithAeoGeo,
} from '@/integrations/aeo_geo/policy-audit-bridge';
import { DeclaredProfile, ExtractedEvidence } from '@/lib/intake-reconciliation';

interface PortalFixture {
  websiteUrl: string;
  domain: string;
  programKeywords: string[];
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  mockEndpoints: {
    discoveredPages: Array<{ url: string; type: string; status: string }>;
    scrapedByUrl: Record<string, { markdown: string; metadata: Record<string, unknown> }>;
    visibilityChecks: Array<{ platform: string; rank: number; citationFound: boolean; sentiment: number }>;
  };
}

function createFixtureHttpClient(fixture: PortalFixture, overrideStatus = 200): AeoGeoPublicClient {
  const mockFetch: typeof fetch = async (input, init) => {
    if (overrideStatus >= 400) {
      return new Response(JSON.stringify({ error: 'Upstream failure' }), { status: overrideStatus });
    }
    const endpoint = String(input);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    if (endpoint.endsWith('/api/ai-audit')) {
      if (body.action === 'DISCOVER') {
        return new Response(JSON.stringify(fixture.mockEndpoints.discoveredPages), { status: 200 });
      }
      if (body.action === 'CHECK_VISIBILITY_BATCH') {
        const checks = ((body.payload as { checks?: unknown[] })?.checks || []) as Array<{ query: string }>;
        return new Response(
          JSON.stringify(
            checks.map((_, idx) => fixture.mockEndpoints.visibilityChecks[idx % fixture.mockEndpoints.visibilityChecks.length])
          ),
          { status: 200 }
        );
      }
    }
    if (endpoint.endsWith('/api/crawl-site') && body.action === 'SCRAPE') {
      const targetUrl = String(body.url || '');
      const scraped = fixture.mockEndpoints.scrapedByUrl[targetUrl] || { markdown: '', metadata: {} };
      return new Response(JSON.stringify({ success: true, data: scraped }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'Unknown route' }), { status: 404 });
  };

  return createHttpAeoGeoClient('http://127.0.0.1:4100', { fetchFn: mockFetch });
}

describe('GovPass + aeo_geo portal guidance & citation bridge', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/aeo_geo/fixtures/portal-audit-fixture.json');
  const fixture: PortalFixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  it('normal case: reconciles income discrepancy, discovers and scrapes portal docs, and computes citation coverage', async () => {
    const client = createFixtureHttpClient(fixture);
    const out = await reconcileAndAuditGuidanceWithAeoGeo(
      fixture.profile,
      fixture.evidence,
      fixture.websiteUrl,
      client,
      { programKeywords: fixture.programKeywords, maxPages: 2 }
    );

    expect(out.reconciliation.discrepancies.some((d) => d.field === 'annualIncome')).toBe(true);
    expect(out.discoveredPages.length).toBe(2);
    expect(out.scrapedPages.length).toBe(2);
    expect(out.visibilityResults.length).toBeGreaterThanOrEqual(1);
    expect(out.guidanceCoverageScore).toBe(1);
    expect(out.averageSentiment).toBeGreaterThan(0);
  });

  it('empty input: zero discovered pages yields empty scraped/visibility arrays and 0 coverage; blank applicantId rejects', async () => {
    const emptyFixture: PortalFixture = {
      ...fixture,
      mockEndpoints: { discoveredPages: [], scrapedByUrl: {}, visibilityChecks: [] },
    };
    const out = await reconcileAndAuditGuidanceWithAeoGeo(
      fixture.profile,
      fixture.evidence,
      fixture.websiteUrl,
      createFixtureHttpClient(emptyFixture)
    );
    expect(out.discoveredPages).toEqual([]);
    expect(out.scrapedPages).toEqual([]);
    expect(out.guidanceCoverageScore).toBe(0);

    await expect(
      reconcileAndAuditGuidanceWithAeoGeo(
        { ...fixture.profile, applicantId: '  ' },
        fixture.evidence,
        fixture.websiteUrl,
        createFixtureHttpClient(fixture)
      )
    ).rejects.toThrow(/applicantId/i);
  });

  it('malformed input: rejects missing client methods, blank URL, or non-array DISCOVER payload with AeoGeoBridgeError', async () => {
    expect(() => createHttpAeoGeoClient('')).toThrow(AeoGeoBridgeError);

    const badClient = { discoverPages() {} } as unknown as AeoGeoPublicClient;
    await expect(
      reconcileAndAuditGuidanceWithAeoGeo(fixture.profile, fixture.evidence, fixture.websiteUrl, badClient)
    ).rejects.toThrow(AeoGeoBridgeError);

    const malformedDiscoverClient = createHttpAeoGeoClient('http://127.0.0.1:4100', {
      fetchFn: async () => new Response(JSON.stringify({ notAnArray: true }), { status: 200 }),
    });
    await expect(
      reconcileAndAuditGuidanceWithAeoGeo(fixture.profile, fixture.evidence, fixture.websiteUrl, malformedDiscoverClient)
    ).rejects.toThrow(AeoGeoBridgeError);
  });

  it('boundary value: caps CHECK_VISIBILITY_BATCH queries at aeo_geo maximum of 12', () => {
    const manyKeywords = Array.from({ length: 20 }, (_, i) => `policy-topic-${i}`);
    const checks = buildPortalVerificationChecks(
      {
        applicantId: 'app-1',
        status: 'FLAGGED',
        eligibleForAutoSubmission: false,
        confidenceScore: 0.5,
        discrepancies: [
          {
            field: 'annualIncome',
            severity: 'blocking',
            declaredValue: 38000,
            evidenceValue: 46500,
            reason: 'variance',
            remediationAction: 'upload paystub',
          },
          {
            field: 'state',
            severity: 'warning',
            declaredValue: 'NY',
            evidenceValue: 'NJ',
            reason: 'mismatch',
            remediationAction: 'upload id',
          },
        ],
        auditLog: { timestamp: '2026-12-06T00:00:00Z', rulesEvaluated: 4, verdict: 'FLAGGED' },
      },
      fixture.domain,
      manyKeywords
    );
    expect(checks.length).toBe(12);
    expect(checks.every((c) => c.domain === fixture.domain)).toBe(true);
  });

  it('dependency failure: HTTP 500 or network error from aeo_geo surfaces AeoGeoBridgeError with API_ERROR', async () => {
    const failingClient = createFixtureHttpClient(fixture, 500);
    await expect(
      reconcileAndAuditGuidanceWithAeoGeo(fixture.profile, fixture.evidence, fixture.websiteUrl, failingClient)
    ).rejects.toThrow(/aeo_geo.*500/i);

    const server = http.createServer((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad gateway' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const liveClient = createHttpAeoGeoClient(`http://127.0.0.1:${addr.port}`);
      await expect(
        reconcileAndAuditGuidanceWithAeoGeo(fixture.profile, fixture.evidence, fixture.websiteUrl, liveClient)
      ).rejects.toThrow(AeoGeoBridgeError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('property invariants: deduplicated visibility queries and bounded 0..100 sentiment average', async () => {
    const dupKeywords = ['SNAP', 'SNAP', 'income tolerance variance'];
    const checks = buildPortalVerificationChecks(
      {
        applicantId: 'app-2',
        status: 'APPROVED',
        eligibleForAutoSubmission: true,
        confidenceScore: 1,
        discrepancies: [],
        auditLog: { timestamp: '2026-12-06T00:00:00Z', rulesEvaluated: 4, verdict: 'APPROVED' },
      },
      fixture.domain,
      dupKeywords
    );
    const uniqueQueries = new Set(checks.map((c) => c.query));
    expect(uniqueQueries.size).toBe(checks.length);

    const out = await reconcileAndAuditGuidanceWithAeoGeo(
      fixture.profile,
      fixture.evidence,
      fixture.websiteUrl,
      createFixtureHttpClient(fixture),
      { programKeywords: dupKeywords }
    );
    expect(out.averageSentiment).toBeGreaterThanOrEqual(0);
    expect(out.averageSentiment).toBeLessThanOrEqual(100);
    expect(out.guidanceCoverageScore).toBeGreaterThanOrEqual(0);
    expect(out.guidanceCoverageScore).toBeLessThanOrEqual(1);
  });
});
