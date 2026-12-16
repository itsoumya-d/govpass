#!/usr/bin/env node
// End-to-end fixture runner calling database-operations-sentinel's python3 -m sentinel.recovery_workflow CLI.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'recovery-intake-fixture.json'), 'utf8')
);

const repoArg = process.argv.find((a) => a.startsWith('--sentinel-repo='))?.slice('--sentinel-repo='.length);
const repoPath = (process.env.SENTINEL_REPO_PATH || repoArg || '').trim();
if (!repoPath) {
  console.error('Error: set SENTINEL_REPO_PATH or pass --sentinel-repo=<path-to-database-operations-sentinel>.');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'govpass-sentinel-'));
const manifestPath = path.join(tmpDir, 'manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(fixture.recoveryManifest));

let recoveryReport;
try {
  const stdout = execFileSync('python3', ['-m', 'sentinel.recovery_workflow', '--manifest', manifestPath], {
    cwd: repoPath,
    encoding: 'utf8',
  });
  recoveryReport = JSON.parse(stdout);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function intakeOk(profile, evidence) {
  const tax = evidence.find((e) => e.extractedIncome !== undefined);
  const id = evidence.find((e) => e.extractedState !== undefined);
  if (!tax || !id) return false;
  return Math.abs(profile.annualIncome - tax.extractedIncome) <= profile.annualIncome * 0.05 && profile.state === id.extractedState;
}

let baselinePassed = 0;
let combinedPassed = 0;
for (const c of fixture.judgedCases) {
  const ok = intakeOk(c.profile, c.evidence);
  if (ok === c.expectedCommitAllowed) baselinePassed += 1;
  if ((ok && c.report.ready && c.report.state === 'VERIFIED_RECOVERABLE') === c.expectedCommitAllowed) combinedPassed += 1;
}

console.log(JSON.stringify({
  applicantId: fixture.profile.applicantId,
  recoveryState: recoveryReport.state,
  commitAllowed: intakeOk(fixture.profile, fixture.evidence) && recoveryReport.ready,
  evalSummary: { totalCases: fixture.judgedCases.length, baselinePassed, combinedPassed },
}, null, 2));
