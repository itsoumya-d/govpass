import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fixture from '../../integrations/factory-monitor/fixtures/zone-counts.json';
import {
  evaluateZoneBatch,
  evaluateZoneReadiness,
  fetchZoneCounts,
} from '../../integrations/factory-monitor/adapter';

describe('factory-monitor integration bridge', () => {
  it('evaluates fixture batch with exact conservation and flags low confidence + high occlusion', () => {
    const report = evaluateZoneBatch(fixture.zones, fixture.policy);
    expect(report.zonesIn).toBe(4);
    expect(report.approved).toBe(2);
    expect(report.flagged).toBe(2);
    expect(report.approved + report.flagged).toBe(report.zonesIn);

    const byId = Object.fromEntries(report.decisions.map((d) => [d.zoneId, d]));
    expect(byId['dock-a'].status).toBe('approved');
    expect(byId['pack-line-2'].status).toBe('approved');
    expect(byId['cold-store-1'].reasons).toContain('low_confidence:0.71<0.85');
    expect(byId['gate-west'].reasons).toContain('high_occlusion:0.35>0.2');
  });

  it('calls exact GET /api/v1/zones/{zone_id}/counts contract on localhost stub', async () => {
    let seenUrl = '';
    const sample = fixture.zones[0];
    const server = http.createServer((req, res) => {
      seenUrl = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(sample));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');

    try {
      const counts = await fetchZoneCounts(
        `http://127.0.0.1:${addr.port}`,
        sample.zone_id,
        sample.from,
        sample.to,
      );
      expect(seenUrl).toBe(
        `/api/v1/zones/dock-a/counts?from=${encodeURIComponent(sample.from)}&to=${encodeURIComponent(sample.to)}`,
      );
      expect(evaluateZoneReadiness(counts, fixture.policy).status).toBe('approved');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects non-2xx responses with actionable error message', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');

    try {
      await expect(
        fetchZoneCounts(
          `http://127.0.0.1:${addr.port}`,
          'dock-a',
          fixture.zones[0].from,
          fixture.zones[0].to,
        ),
      ).rejects.toThrow(/\/api\/v1\/zones\/dock-a\/counts failed with HTTP 503/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects malformed payloads and out-of-range occlusion counts', () => {
    expect(() => evaluateZoneReadiness({ zone_id: 'z1' })).toThrow(/ISO-8601|from/);
    expect(() =>
      evaluateZoneReadiness({
        ...fixture.zones[0],
        events: 10,
        occluded_events: 11,
      }),
    ).toThrow(/occluded_events/);
  });

  it('rejects empty batch and invalid policy bounds', () => {
    expect(() => evaluateZoneBatch([])).toThrow(/non-empty/);
    expect(() =>
      evaluateZoneReadiness(fixture.zones[0], { minAvgConfidence: 1.5, maxOcclusionRatio: 0.2 }),
    ).toThrow(/\[0, 1\]/);
  });

  it('runs example.mjs end to end from clean clone and exits 0 with valid JSON', () => {
    const examplePath = path.resolve(__dirname, '../../integrations/factory-monitor/example.mjs');
    const out = execFileSync(process.execPath, [examplePath], { encoding: 'utf8' });
    const summary = JSON.parse(out);
    expect(summary.mode).toBe('fixture');
    expect(summary.zonesIn).toBe(4);
    expect(summary.approved).toBe(2);
    expect(summary.flagged).toBe(2);
  });
});
