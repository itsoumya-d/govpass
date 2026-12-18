#!/usr/bin/env node
// End-to-end fixture runner calling k8s-runtime-admission-guard's `python3 scripts/guard.py validate` CLI.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'admission-intake-fixture.json'), 'utf8')
);

const repoArg = process.argv.find((a) => a.startsWith('--guard-repo='))?.slice('--guard-repo='.length);
const repoPath = (process.env.K8S_ADMISSION_GUARD_REPO || repoArg || '').trim();
if (!repoPath) {
  console.error('Error: set K8S_ADMISSION_GUARD_REPO or pass --guard-repo=<path-to-k8s-runtime-admission-guard>.');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'govpass-k8s-guard-'));
const reviewPath = path.join(tmpDir, 'review.json');
fs.writeFileSync(reviewPath, JSON.stringify(fixture.admissionReview));

let admissionReport;
try {
  const args = ['scripts/guard.py', 'validate', '--file', reviewPath, '--country', fixture.country];
  try {
    const stdout = execFileSync('python3', args, { cwd: repoPath, encoding: 'utf8' });
    admissionReport = JSON.parse(stdout);
  } catch (err) {
    if (err.status === 1 && err.stdout) {
      admissionReport = JSON.parse(err.stdout);
    } else {
      throw err;
    }
  }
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
  if ((ok && c.report.response.allowed) === c.expectedCommitAllowed) combinedPassed += 1;
}

console.log(JSON.stringify({
  applicantId: fixture.profile.applicantId,
  country: fixture.country,
  admissionAllowed: admissionReport.response.allowed,
  commitAllowed: intakeOk(fixture.profile, fixture.evidence) && admissionReport.response.allowed,
  evalSummary: { totalCases: fixture.judgedCases.length, baselinePassed, combinedPassed },
}, null, 2));
