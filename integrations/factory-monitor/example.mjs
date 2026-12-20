#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'zone-counts.json'), 'utf8'));
const baseUrl = process.env.FACTORY_MONITOR_URL?.replace(/\/+$/, '');
const policy = fixture.policy ?? { minAvgConfidence: 0.85, maxOcclusionRatio: 0.2 };

const t0 = Date.now();
let zones = fixture.zones;

if (baseUrl) {
  const from = process.env.FACTORY_MONITOR_FROM ?? fixture.zones[0].from;
  const to = process.env.FACTORY_MONITOR_TO ?? fixture.zones[0].to;
  const zoneIds = (process.env.FACTORY_MONITOR_ZONES ?? fixture.zones.map((z) => z.zone_id).join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  zones = [];
  for (const zoneId of zoneIds) {
    const url = `${baseUrl}/api/v1/zones/${encodeURIComponent(zoneId)}/counts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    if (!res.ok) {
      throw new Error(`factory-monitor GET /api/v1/zones/${zoneId}/counts failed with HTTP ${res.status}`);
    }
    zones.push(await res.json());
  }
}

const decisions = zones.map((z) => {
  const occlusionRatio = z.events === 0 ? 0 : Number((z.occluded_events / z.events).toFixed(4));
  const reasons = [];
  if (z.events === 0) reasons.push('no_events_observed');
  else {
    if (z.avg_confidence < policy.minAvgConfidence) reasons.push(`low_confidence:${z.avg_confidence}<${policy.minAvgConfidence}`);
    if (occlusionRatio > policy.maxOcclusionRatio) reasons.push(`high_occlusion:${occlusionRatio}>${policy.maxOcclusionRatio}`);
  }
  if (z.total < 0) reasons.push(`negative_net_total:${z.total}`);
  return { zoneId: z.zone_id, status: reasons.length === 0 ? 'approved' : 'flagged', occlusionRatio, reasons };
});

const approved = decisions.filter((d) => d.status === 'approved').length;
console.log(
  JSON.stringify(
    {
      mode: baseUrl ? 'live' : 'fixture',
      zonesIn: decisions.length,
      approved,
      flagged: decisions.length - approved,
      durationMs: Date.now() - t0,
      decisions,
    },
    null,
    2,
  ),
);
