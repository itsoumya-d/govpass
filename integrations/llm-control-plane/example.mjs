#!/usr/bin/env node
// End-to-end fixture runner calling llm-control-plane's `POST /v1/assurance/evaluate` HTTP interface.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'assurance-intake-fixture.json'), 'utf8')
);

function startStubControlPlaneServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/assurance/evaluate') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const agg = body.suites.reduce((acc, s) => acc + s.pass_rate, 0) / body.suites.length;
        const minRob = Math.min(...body.suites.map((s) => s.robustness_score));
        const maxLat = Math.max(...body.suites.map((s) => s.p95_latency_ms));
        const failed = [];
        if (agg < 0.85) failed.push('pass_rate<0.85');
        if (minRob < 0.8) failed.push('robustness<0.8');
        if (maxLat > 450) failed.push('p95_latency_ms>450.0');
        if (!body.orchestration.run_as_non_root) failed.push('run_as_non_root_required');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            evaluation_id: body.evaluation_id,
            model_id: body.model_id,
            approved: failed.length === 0,
            aggregate_pass_rate: Number(agg.toFixed(4)),
            min_robustness: Number(minRob.toFixed(4)),
            max_p95_latency_ms: maxLat,
            failed_checks: failed,
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function intakeOk(profile, evidence) {
  const tax = evidence.find((e) => e.extractedIncome !== undefined);
  const id = evidence.find((e) => e.extractedState !== undefined);
  if (!tax || !id) return false;
  return (
    Math.abs(profile.annualIncome - tax.extractedIncome) <= profile.annualIncome * 0.05 &&
    profile.state === id.extractedState
  );
}

const externalUrl = (process.env.LLM_CONTROL_PLANE_URL || '').trim().replace(/\/+$/, '');
const server = externalUrl ? null : await startStubControlPlaneServer();
const targetBase = externalUrl || `http://127.0.0.1:${server.address().port}`;

try {
  const res = await fetch(`${targetBase}/v1/assurance/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fixture.assuranceRequest),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const assuranceReport = await res.json();

  let baselinePassed = 0;
  let combinedPassed = 0;
  for (const c of fixture.judgedCases) {
    const ok = intakeOk(c.profile, c.evidence);
    if (ok === c.expectedCommitAllowed) baselinePassed += 1;
    if ((ok && c.report.approved) === c.expectedCommitAllowed) combinedPassed += 1;
  }

  console.log(
    JSON.stringify(
      {
        applicantId: fixture.profile.applicantId,
        assuranceApproved: assuranceReport.approved,
        commitAllowed: intakeOk(fixture.profile, fixture.evidence) && assuranceReport.approved,
        evalSummary: { totalCases: fixture.judgedCases.length, baselinePassed, combinedPassed },
      },
      null,
      2
    )
  );
} finally {
  if (server) server.close();
}
