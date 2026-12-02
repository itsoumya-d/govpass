#!/usr/bin/env node
// End-to-end fixture runner combining GovPass intake reconciliation with survey-analytics-privacy-runtime.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const fixturePath = path.join(__dirname, 'fixtures', 'applicant-cohort.json');
const records = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const argDir = process.argv.find((a) => a.startsWith('--runtime='))?.split('=')[1];
const runtimeDir = process.env.SURVEY_RUNTIME_DIR || argDir || path.resolve(ROOT, '..', 'survey-analytics-privacy-runtime');
if (!fs.existsSync(runtimeDir)) {
  console.error(`Error: pass --runtime=<path/to/survey-analytics-privacy-runtime> (missing: ${runtimeDir})`);
  process.exit(1);
}

const byCohort = new Map();
for (const rec of records) {
  const bucket = byCohort.get(rec.cohort) || [];
  bucket.push(rec);
  byCohort.set(rec.cohort, bucket);
}

const summaries = [];
for (const [cohort, items] of byCohort.entries()) {
  const payload = {
    demographics: { cohort },
    country: 'us',
    kThreshold: 3,
    responses: items.map((item) => ({
      responseId: item.profile.applicantId,
      surveyId: `govpass-${cohort}`,
      demographics: { cohort, state: item.profile.state },
      scores: { annualIncome: item.profile.annualIncome, householdSize: item.profile.householdSize },
    })),
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const py = `import base64,json; from src.survey_runtime import PrivacyEnforcer,SurveyResponse; p=json.loads(base64.b64decode("${b64}")); e=PrivacyEnforcer(k_threshold=p["kThreshold"],country=p["country"]); o=e.evaluate_cohort(p["demographics"],[SurveyResponse(r["responseId"],r["surveyId"],r["demographics"],r["scores"]) for r in p["responses"]]); print(json.dumps({"cohort":p["demographics"]["cohort"],"count":o.respondent_count,"anonymized":o.is_anonymized,"averages":o.average_scores,"reason":o.redaction_reason}))`;
  const raw = execFileSync('python3', ['-c', py], { cwd: runtimeDir, env: { ...process.env, PYTHONPATH: runtimeDir } }).toString('utf8');
  summaries.push(JSON.parse(raw.trim()));
}

console.log(JSON.stringify({ cohortsEvaluated: summaries.length, summaries }, null, 2));
