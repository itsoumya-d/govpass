#!/usr/bin/env node
// End-to-end fixture runner calling certiflow-ai's public /api/health, /api/verify, and /api/export HTTP routes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, 'fixtures', 'compliance-release-bundle.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const urlArg = process.argv.find((a) => a.startsWith('--url='))?.split('=')[1];
const baseUrl = (process.env.CERTIFLOW_URL || urlArg || '').trim().replace(/\/+$/, '');

if (!baseUrl) {
  console.error('Error: set CERTIFLOW_URL or pass --url=<http://host:port>.');
  process.exit(1);
}

async function fetchJson(endpoint, init) {
  const resp = await fetch(`${baseUrl}${endpoint}`, init);
  if (!resp.ok) {
    throw new Error(`certiflow-ai ${endpoint} returned HTTP ${resp.status}`);
  }
  return resp.json();
}

const health = await fetchJson('/api/health', { method: 'GET' });
const controlResults = [];
for (const control of fixture.cleanCandidate.controls) {
  const verified = await fetchJson('/api/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(control),
  });
  controlResults.push(verified);
}

const exportReport = await fetchJson(
  `/api/export?format=json&framework=${encodeURIComponent(fixture.frameworkId)}`,
  { method: 'GET' },
);
const frameworkScore = exportReport.complianceSummary?.overallScore ?? 0;
const allControlsPass = controlResults.every((c) => c.status === 'pass');
const allowed = health.status === 'healthy' && allControlsPass && frameworkScore >= fixture.minComplianceScore;

console.log(
  JSON.stringify(
    {
      applicantId: fixture.cleanCandidate.profile.applicantId,
      buildId: fixture.cleanCandidate.qaSpec.buildId,
      healthStatus: health.status,
      verifiedControls: controlResults.length,
      frameworkScore,
      allowed,
    },
    null,
    2,
  ),
);
