/**
 * Adapter integrating GovPass intake reconciliation with enterprise-iam-scim-core's public .NET interface.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';

const execFileAsync = promisify(execFile);

export interface SovereignDeploymentSpec {
  environmentName: string;
  airGapped: boolean;
  enforceTlsPostgres: boolean;
  scimBearerSecret: string;
  oidcIssuerUrl: string;
  localCaBundlePath: string | null;
  maxClockSkewSeconds: number;
}

export interface GovernedIdentityRecord {
  applicantId: string;
  scimUserName: string;
  active: boolean;
  pkceVerified?: boolean;
  pkceVerifier?: string;
  replayDetected: boolean;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
}

export interface IdentityBatchInput {
  records: Array<{
    applicantId: string;
    scimUserName: string;
    active: boolean;
    pkceVerified: boolean;
    replayDetected: boolean;
  }>;
}

export interface IdentityGateReport {
  preflightReady: boolean;
  blockers: string[];
  verdicts: Array<{ applicantId: string; allowed: boolean; reason: string }>;
}

export interface IdentityGatedBatchResult {
  batchSize: number;
  preflightReady: boolean;
  eligibleCount: number;
  blockedReasons: string[];
  results: Array<{
    applicantId: string;
    identityAllowed: boolean;
    identityReason: string;
    reconciliation: ReconciliationResult;
  }>;
}

export interface IamIdentityClient {
  evaluateIdentityGate(spec: SovereignDeploymentSpec, batch: IdentityBatchInput): Promise<IdentityGateReport>;
}

export class IamBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'IamBridgeError';
    this.code = code;
  }
}

export function createDotnetIamClient(iamRepoDir: string): IamIdentityClient {
  if (!iamRepoDir || typeof iamRepoDir !== 'string' || !iamRepoDir.trim()) {
    throw new IamBridgeError('INVALID_REPO_DIR', 'iamRepoDir must be a non-empty path');
  }
  const csproj = path.resolve(iamRepoDir, 'src', 'IamCore', 'IamCore.csproj');
  if (!fs.existsSync(csproj)) {
    throw new IamBridgeError('MISSING_IAM_REPO', `enterprise-iam-scim-core project not found at ${csproj}`);
  }
  return {
    async evaluateIdentityGate(spec, batch) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'govpass-iam-bridge-'));
      try {
        fs.writeFileSync(
          path.join(tmpDir, 'Bridge.csproj'),
          `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup><ItemGroup><ProjectReference Include="${csproj}" /></ItemGroup></Project>`,
        );
        fs.writeFileSync(
          path.join(tmpDir, 'Program.cs'),
          `using System.Text.Json;\nusing IamCore;\nvar raw = File.ReadAllText(args[0]);\nvar doc = JsonDocument.Parse(raw).RootElement;\nvar d = doc.GetProperty("spec");\nvar pre = SovereignPreflightValidator.Evaluate(new SovereignDeploymentSpec(d.GetProperty("environmentName").GetString()!, d.GetProperty("airGapped").GetBoolean(), d.GetProperty("enforceTlsPostgres").GetBoolean(), d.GetProperty("scimBearerSecret").GetString()!, d.GetProperty("oidcIssuerUrl").GetString()!, d.TryGetProperty("localCaBundlePath", out var ca) && ca.ValueKind == JsonValueKind.String ? ca.GetString() : null, d.GetProperty("maxClockSkewSeconds").GetInt32()));\nvar verdicts = new List<object>();\nforeach (var r in doc.GetProperty("batch").GetProperty("records").EnumerateArray()) {\n  var id = r.GetProperty("applicantId").GetString()!;\n  bool act = r.GetProperty("active").GetBoolean(), pk = r.GetProperty("pkceVerified").GetBoolean(), rep = r.GetProperty("replayDetected").GetBoolean();\n  bool ok = pre.Ready && act && pk && !rep;\n  string why = !pre.Ready ? pre.Blockers[0] : !act ? "SCIM_INACTIVE" : !pk ? "PKCE_INVALID" : rep ? "TOKEN_REPLAY" : "OK";\n  verdicts.Add(new { applicantId = id, allowed = ok, reason = why });\n}\nConsole.WriteLine(JsonSerializer.Serialize(new { preflightReady = pre.Ready, blockers = pre.Blockers, verdicts }));`,
        );
        const inputPath = path.join(tmpDir, 'input.json');
        fs.writeFileSync(inputPath, JSON.stringify({ spec, batch }));
        const { stdout } = await execFileAsync('dotnet', ['run', '--project', tmpDir, '--', inputPath], { timeout: 60000 });
        return JSON.parse(stdout.trim()) as IdentityGateReport;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new IamBridgeError('DOTNET_BRIDGE_ERROR', `IAM gate failed: ${msg}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

export async function reconcileWithIdentityGate(
  records: GovernedIdentityRecord[],
  spec: SovereignDeploymentSpec,
  client: IamIdentityClient,
  options?: ReconciliationOptions,
): Promise<IdentityGatedBatchResult> {
  if (!Array.isArray(records) || !spec || typeof spec.environmentName !== 'string' || !spec.environmentName.trim() || !client?.evaluateIdentityGate) {
    throw new IamBridgeError('INVALID_INPUT', 'records array, valid deployment spec, and IamIdentityClient are required');
  }
  if (records.length === 0) {
    return { batchSize: 0, preflightReady: true, eligibleCount: 0, blockedReasons: [], results: [] };
  }
  const normalized = records.map((r) => {
    if (!r?.applicantId?.trim() || !r.scimUserName?.trim() || !r.profile || !Array.isArray(r.evidence)) {
      throw new IamBridgeError('INVALID_RECORD', 'Each record requires non-empty applicantId, scimUserName, profile, and evidence');
    }
    return {
      applicantId: r.applicantId.trim(),
      scimUserName: r.scimUserName.trim(),
      active: Boolean(r.active),
      pkceVerified: typeof r.pkceVerified === 'boolean' ? r.pkceVerified : typeof r.pkceVerifier === 'string' && r.pkceVerifier.length >= 43,
      replayDetected: Boolean(r.replayDetected),
    };
  });

  let report: IdentityGateReport;
  try {
    report = await client.evaluateIdentityGate(spec, { records: normalized });
  } catch (err) {
    if (err instanceof IamBridgeError) throw err;
    throw new IamBridgeError('IAM_GATE_FAILED', `IAM gate failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const verdictById = new Map(report.verdicts.map((v) => [v.applicantId, v]));
  const blockedReasons: string[] = [...report.blockers];
  let eligibleCount = 0;

  const results = records.map((rec) => {
    const recResult = reconcileIntakeRecord(rec.profile, rec.evidence, options);
    const verdict = verdictById.get(rec.applicantId) || { applicantId: rec.applicantId, allowed: false, reason: 'MISSING_VERDICT' };
    const identityAllowed = report.preflightReady && verdict.allowed;
    const gatedReconciliation: ReconciliationResult = identityAllowed
      ? recResult
      : { ...recResult, eligibleForAutoSubmission: false };
    if (!identityAllowed && verdict.reason !== 'OK') blockedReasons.push(`${rec.applicantId}: ${verdict.reason}`);
    if (gatedReconciliation.eligibleForAutoSubmission) eligibleCount += 1;
    return { applicantId: rec.applicantId, identityAllowed, identityReason: verdict.reason, reconciliation: gatedReconciliation };
  });

  return { batchSize: records.length, preflightReady: report.preflightReady, eligibleCount, blockedReasons: [...new Set(blockedReasons)], results };
}

export async function runIdentityGateEvalSuite(client: IamIdentityClient): Promise<{ totalCases: number; baselinePassed: number; gatedPassed: number }> {
  const baseSpec: SovereignDeploymentSpec = {
    environmentName: 'eval-env', airGapped: true, enforceTlsPostgres: true,
    scimBearerSecret: 'a'.repeat(32), oidcIssuerUrl: 'https://sso.sovereign.internal',
    localCaBundlePath: '/etc/ssl/certs/ca.pem', maxClockSkewSeconds: 60,
  };
  const validProfile: DeclaredProfile = { applicantId: 'eval-1', householdSize: 2, annualIncome: 40000, state: 'CA', taxYear: '2024' };
  const validEvidence: ExtractedEvidence[] = [
    { documentId: 'e1', documentType: 'tax_return', extractedIncome: 40100, extractedTaxYear: '2024', confidence: 'high' },
    { documentId: 'e2', documentType: 'id_card', extractedState: 'CA', confidence: 'high' },
  ];
  const badEvidence: ExtractedEvidence[] = [{ documentId: 'e3', documentType: 'tax_return', extractedIncome: 95000, extractedTaxYear: '2024', confidence: 'high' }];
  const cases = [
    { ok: true, rec: { applicantId: 'c1', scimUserName: 'a@x', active: true, pkceVerified: true, replayDetected: false, profile: validProfile, evidence: validEvidence }, spec: baseSpec, incomeOnlyRejects: false },
    { ok: false, rec: { applicantId: 'c2', scimUserName: 'b@x', active: false, pkceVerified: true, replayDetected: false, profile: validProfile, evidence: validEvidence }, spec: baseSpec, incomeOnlyRejects: false },
    { ok: false, rec: { applicantId: 'c3', scimUserName: 'c@x', active: true, pkceVerified: false, replayDetected: false, profile: validProfile, evidence: validEvidence }, spec: baseSpec, incomeOnlyRejects: false },
    { ok: false, rec: { applicantId: 'c4', scimUserName: 'd@x', active: true, pkceVerified: true, replayDetected: true, profile: validProfile, evidence: validEvidence }, spec: baseSpec, incomeOnlyRejects: false },
    { ok: false, rec: { applicantId: 'c5', scimUserName: 'e@x', active: true, pkceVerified: true, replayDetected: false, profile: validProfile, evidence: validEvidence }, spec: { ...baseSpec, scimBearerSecret: 'short' }, incomeOnlyRejects: false },
    { ok: false, rec: { applicantId: 'c6', scimUserName: 'f@x', active: true, pkceVerified: true, replayDetected: false, profile: validProfile, evidence: badEvidence }, spec: baseSpec, incomeOnlyRejects: true },
  ];
  let baselinePassed = 0;
  let gatedPassed = 0;
  for (const c of cases) {
    const rawAllow = reconcileIntakeRecord(c.rec.profile, c.rec.evidence).eligibleForAutoSubmission;
    if (rawAllow === c.ok) baselinePassed += 1;
    const res = await reconcileWithIdentityGate([c.rec], c.spec, client);
    if ((res.eligibleCount === 1) === c.ok) gatedPassed += 1;
  }
  return { totalCases: cases.length, baselinePassed, gatedPassed };
}
