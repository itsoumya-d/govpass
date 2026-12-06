#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const batch = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'notice-batch.json'), 'utf8'));

const bcsUrl = process.env.BROADCAST_CONTROL_URL?.replace(/\/+$/, '');
const bcsApiKey = process.env.BROADCAST_CONTROL_API_KEY;
const bcsComplianceEntry = process.env.BROADCAST_CONTROL_ENTRY;

if (!bcsUrl && !bcsComplianceEntry) {
  console.error(
    'Set BROADCAST_CONTROL_URL (+ BROADCAST_CONTROL_API_KEY) for HTTP mode or BROADCAST_CONTROL_ENTRY=<path/to/broadcast-control-service/dist/compliance.js>.',
  );
  process.exit(1);
}

let rowsOut = 0;
const t0 = Date.now();
if (bcsUrl) {
  if (!bcsApiKey) {
    console.error('BROADCAST_CONTROL_API_KEY is required when BROADCAST_CONTROL_URL is set.');
    process.exit(1);
  }
  for (const r of batch.records) {
    const country = r.country || batch.defaultCountry;
    const compRes = await fetch(`${bcsUrl}/channels/${r.channelId}/compliance/evaluate?country=${encodeURIComponent(country)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': bcsApiKey },
      body: JSON.stringify({
        kind: r.kind,
        duration_seconds: r.durationSeconds,
        has_captioning: r.hasCaptioning,
        is_emergency: r.isEmergency,
      }),
    });
    if (!compRes.ok) throw new Error(`Compliance check failed (${compRes.status})`);
    const comp = await compRes.json();
    if (comp.compliant) rowsOut++;
  }
} else {
  const { evaluateCompliance } = await import(pathToFileURL(path.resolve(bcsComplianceEntry)).href);
  for (const r of batch.records) {
    const comp = evaluateCompliance(
      { kind: r.kind, duration_seconds: r.durationSeconds, has_captioning: r.hasCaptioning, is_emergency: r.isEmergency },
      r.country || batch.defaultCountry,
    );
    if (comp.compliant) rowsOut++;
  }
}

const rowsIn = batch.records.length;
console.log(
  JSON.stringify(
    { batchId: batch.batchId, rowsIn, rowsOut, rowsRejected: rowsIn - rowsOut, durationMs: Date.now() - t0 },
    null,
    2,
  ),
);
