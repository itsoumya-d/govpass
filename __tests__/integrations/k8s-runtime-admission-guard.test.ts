import { describe, it, expect } from '@jest/globals';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AdmissionBridgeError, createCliK8sAdmissionClient, evaluateAdmissionGateSuite, reconcileWithAdmissionGate } from '@/integrations/k8s-runtime-admission-guard/adapter';

const execFileAsync = promisify(execFile);
const FIXTURE_PATH = path.resolve(__dirname, '../../integrations/k8s-runtime-admission-guard/fixtures/admission-intake-fixture.json');
const EXAMPLE_PATH = path.resolve(__dirname, '../../integrations/k8s-runtime-admission-guard/example.mjs');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

function withStubGuardRepo<T>(fn: (repo: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-guard-cli-stub-'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'scripts', 'guard.py'),
    [
      'import argparse, json, sys',
      'p = argparse.ArgumentParser()',
      'sub = p.add_subparsers(dest="cmd", required=True)',
      'val = sub.add_parser("validate"); val.add_argument("--file", required=True); val.add_argument("--country", default="")',
      'args = p.parse_args(); data = json.load(open(args.file)); req = data.get("request", {}); uid = req.get("uid", "u0")',
      'if uid == "bad-json": print("{not-valid-json"); sys.exit(0)',
      'if uid == "cli-error": print("error: malformed AdmissionReview file", file=sys.stderr); sys.exit(2)',
      'obj = req.get("object", {}); ann = (obj.get("metadata") or {}).get("annotations") or {}; denied = []',
      'for c in obj.get("spec", {}).get("containers", []):',
      '    sc = c.get("securityContext", {})',
      '    if sc.get("allowPrivilegeEscalation") is not False: denied.append("allowPrivilegeEscalation must be false")',
      '    if sc.get("runAsNonRoot") is not True: denied.append("runAsNonRoot must be true")',
      'if args.country == "in" and ann.get("in.dpdp/reasonable-safeguards") != "true": denied.append("IN-DPDP-001: reasonable security safeguards missing")',
      'allowed = len(denied) == 0',
      'resp = {"apiVersion": "admission.k8s.io/v1", "kind": "AdmissionReview", "response": {"uid": uid, "allowed": allowed}}',
      'if not allowed: resp["response"]["status"] = {"code": 403, "message": "; ".join(denied)}',
      'print(json.dumps(resp)); sys.exit(0 if allowed else 1)',
    ].join('\n')
  );
  return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('k8s-runtime-admission-guard integration', () => {
  it('allows commit when intake reconciles and admission guard allows the pod spec', () =>
    withStubGuardRepo(async (repo) => {
      const reviewPath = path.join(repo, 'ok.json');
      fs.writeFileSync(reviewPath, JSON.stringify(fixture.admissionReview));
      const res = await reconcileWithAdmissionGate(fixture.profile, fixture.evidence, reviewPath, createCliK8sAdmissionClient({ repoPath: repo }), { admission: { country: fixture.country } });
      expect(res.commitAllowed).toBe(true);
      expect(res.admissionReport.response.allowed).toBe(true);
      expect(res.blockedReasons).toEqual([]);
    }));

  it('rejects empty config, missing review file, or invalid country code with typed errors', async () => {
    expect(() => createCliK8sAdmissionClient({ repoPath: '   ' })).toThrow(AdmissionBridgeError);
    const client = createCliK8sAdmissionClient({ repoPath: os.tmpdir() });
    await expect(reconcileWithAdmissionGate(fixture.profile, fixture.evidence, ' ', client)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(reconcileWithAdmissionGate(fixture.profile, fixture.evidence, FIXTURE_PATH, client, { admission: { country: 'india' } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('throws MALFORMED_RESPONSE when guard CLI emits invalid JSON', () =>
    withStubGuardRepo(async (repo) => {
      const badReview = structuredClone(fixture.admissionReview);
      badReview.request.uid = 'bad-json';
      const reviewPath = path.join(repo, 'bad.json');
      fs.writeFileSync(reviewPath, JSON.stringify(badReview));
      await expect(reconcileWithAdmissionGate(fixture.profile, fixture.evidence, reviewPath, createCliK8sAdmissionClient({ repoPath: repo }))).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' });
    }));

  it('treats exit code 1 structured AdmissionReview denial as blocked commit', () =>
    withStubGuardRepo(async (repo) => {
      const deniedReview = structuredClone(fixture.admissionReview);
      deniedReview.request.object.spec.containers[0].securityContext.allowPrivilegeEscalation = true;
      delete deniedReview.request.object.metadata.annotations['in.dpdp/reasonable-safeguards'];
      const reviewPath = path.join(repo, 'denied.json');
      fs.writeFileSync(reviewPath, JSON.stringify(deniedReview));
      const res = await reconcileWithAdmissionGate(fixture.profile, fixture.evidence, reviewPath, createCliK8sAdmissionClient({ repoPath: repo }), { admission: { country: 'in' } });
      expect(res.commitAllowed).toBe(false);
      expect(res.admissionReport.response.allowed).toBe(false);
      expect(res.blockedReasons.some((r) => r.includes('ADMISSION_DENIED:403'))).toBe(true);
      expect(res.blockedReasons.some((r) => r.includes('IN-DPDP-001'))).toBe(true);
    }));

  it('throws CLI_ERROR on downstream non-admission failure (exit code 2)', () =>
    withStubGuardRepo(async (repo) => {
      const errReview = structuredClone(fixture.admissionReview);
      errReview.request.uid = 'cli-error';
      const reviewPath = path.join(repo, 'err.json');
      fs.writeFileSync(reviewPath, JSON.stringify(errReview));
      await expect(reconcileWithAdmissionGate(fixture.profile, fixture.evidence, reviewPath, createCliK8sAdmissionClient({ repoPath: repo }))).rejects.toMatchObject({ code: 'CLI_ERROR', exitCode: 2 });
    }));

  it('runs example.mjs end-to-end and passes 12-case deterministic eval invariant', () =>
    withStubGuardRepo(async (repo) => {
      const { stdout } = await execFileAsync(process.execPath, [EXAMPLE_PATH, `--guard-repo=${repo}`]);
      const parsed = JSON.parse(stdout);
      expect(parsed.admissionAllowed).toBe(true);
      expect(parsed.commitAllowed).toBe(true);
      expect(parsed.evalSummary).toMatchObject({ totalCases: 12, baselinePassed: 6, combinedPassed: 12 });
      const r1 = evaluateAdmissionGateSuite(fixture.judgedCases);
      const r2 = evaluateAdmissionGateSuite(fixture.judgedCases);
      expect(r1).toEqual(r2);
      expect(r1.combinedAccuracy).toBe(1);
    }));
});
