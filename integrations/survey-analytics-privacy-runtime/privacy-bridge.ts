import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '../../lib/intake-reconciliation';

const execFileAsync = promisify(execFile);

export interface CohortIntakeRecord {
  cohort: string;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
}

export interface PrivacyResponseSample {
  responseId: string;
  surveyId: string;
  demographics: Record<string, string>;
  scores: Record<string, number>;
}

export interface CohortEvalInput {
  demographics: Record<string, string>;
  responses: PrivacyResponseSample[];
  country?: string;
  kThreshold?: number;
  isSpecialCategory?: boolean;
}

export interface CohortEvalOutput {
  demographics: Record<string, string>;
  respondentCount: number;
  isAnonymized: boolean;
  averageScores: Record<string, number>;
  redactionReason: string;
}

export interface CohortPrivacyEvaluator {
  evaluateCohort(input: CohortEvalInput): Promise<CohortEvalOutput>;
}

export interface PrivacyCohortReport {
  cohort: string;
  reconciliations: ReconciliationResult[];
  privacy: CohortEvalOutput;
}

export class SurveyPrivacyBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SurveyPrivacyBridgeError';
  }
}

const PY_RUNNER = `
import json, sys
from pathlib import Path
from src.survey_runtime import PrivacyEnforcer, SurveyResponse

payload = json.load(sys.stdin)
enforcer = PrivacyEnforcer(
    k_threshold=payload.get("kThreshold"),
    country=payload.get("country", "us"),
    packs_dir=Path(payload["packsDir"]) if payload.get("packsDir") else None,
)
responses = [
    SurveyResponse(
        response_id=r["responseId"],
        survey_id=r["surveyId"],
        demographics=r["demographics"],
        scores=r["scores"],
    )
    for r in payload["responses"]
]
out = enforcer.evaluate_cohort(
    demographics=payload["demographics"],
    responses=responses,
    is_special_category=bool(payload.get("isSpecialCategory", False)),
)
print(json.dumps({
    "demographics": out.demographics,
    "respondentCount": out.respondent_count,
    "isAnonymized": out.is_anonymized,
    "averageScores": out.average_scores,
    "redactionReason": out.redaction_reason,
}))
`.trim();

export function createPythonPrivacyEvaluator(
  runtimeDir: string,
  pythonBin = 'python3',
): CohortPrivacyEvaluator {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) {
    throw new SurveyPrivacyBridgeError(`survey-analytics-privacy-runtime path not found: ${runtimeDir}`);
  }
  return {
    evaluateCohort(input: CohortEvalInput): Promise<CohortEvalOutput> {
      return runPythonPrivacyRuntime(input, runtimeDir, pythonBin);
    },
  };
}

export async function runPythonPrivacyRuntime(
  input: CohortEvalInput,
  runtimeDir: string,
  pythonBin = 'python3',
): Promise<CohortEvalOutput> {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) {
    throw new SurveyPrivacyBridgeError(`survey-analytics-privacy-runtime path not found: ${runtimeDir}`);
  }
  const encoded = Buffer.from(JSON.stringify(input), 'utf8').toString('base64');
  const script = `import base64, json, io, sys\nsys.stdin = io.StringIO(base64.b64decode("${encoded}").decode("utf-8"))\n${PY_RUNNER}`;
  try {
    const { stdout } = await execFileAsync(pythonBin, ['-c', script], {
      cwd: runtimeDir,
      env: { ...process.env, PYTHONPATH: runtimeDir },
      maxBuffer: 1024 * 1024,
    });
    return JSON.parse(stdout.trim()) as CohortEvalOutput;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SurveyPrivacyBridgeError(`Privacy runtime invocation failed: ${msg}`);
  }
}

export async function reconcileCohortForPrivacy(
  records: CohortIntakeRecord[],
  evaluator: CohortPrivacyEvaluator,
  options: { country?: string; kThreshold?: number; isSpecialCategory?: boolean } = {},
): Promise<PrivacyCohortReport[]> {
  if (!Array.isArray(records)) {
    throw new SurveyPrivacyBridgeError('records must be an array');
  }
  if (records.length === 0) {
    return [];
  }

  const grouped = new Map<string, CohortIntakeRecord[]>();
  for (const rec of records) {
    if (!rec || typeof rec.cohort !== 'string' || !rec.cohort.trim()) {
      throw new SurveyPrivacyBridgeError('Every cohort intake record requires a non-empty cohort key');
    }
    const bucket = grouped.get(rec.cohort) ?? [];
    bucket.push(rec);
    grouped.set(rec.cohort, bucket);
  }

  const reports: PrivacyCohortReport[] = [];
  for (const [cohort, items] of grouped.entries()) {
    const reconciliations: ReconciliationResult[] = [];
    const responses: PrivacyResponseSample[] = [];
    for (const item of items) {
      const rec = reconcileIntakeRecord(item.profile, item.evidence);
      reconciliations.push(rec);
      responses.push({
        responseId: item.profile.applicantId,
        surveyId: `govpass-${cohort}`,
        demographics: { cohort, state: item.profile.state },
        scores: {
          annualIncome: item.profile.annualIncome,
          confidenceScore: rec.confidenceScore,
          discrepancyCount: rec.discrepancies.length,
        },
      });
    }
    const privacy = await evaluator.evaluateCohort({
      demographics: { cohort },
      responses,
      country: options.country ?? 'us',
      kThreshold: options.kThreshold,
      isSpecialCategory: options.isSpecialCategory,
    });
    reports.push({
      cohort,
      reconciliations,
      privacy: privacy.isAnonymized ? { ...privacy, averageScores: {} } : privacy,
    });
  }
  return reports;
}
