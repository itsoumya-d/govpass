import { describe, it, expect } from '@jest/globals';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  SentinelBridgeError,
  createCliSentinelRecoveryClient,
  evaluateRecoveryGateSuite,
  reconcileWithRecoveryGate,
} from '@/integrations/database-operations-sentinel/adapter';

const execFileAsync = promisify(execFile);
const FIXTURE_PATH = path.resolve(__dirname, '../../integrations/database-operations-sentinel/fixtures/recovery-intake-fixture.json');
const EXAMPLE_PATH = path.resolve(__dirname, '../../integrations/database-operations-sentinel/example.mjs');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

function withStubRepo<T>(fn: (repo: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-cli-stub-'));
  fs.mkdirSync(path.join(dir, 'sentinel'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sentinel', '__init__.py'), '');
  fs.writeFileSync(
    path.join(dir, 'sentinel', 'recovery_workflow.py'),
    [
      'import argparse, json, sys',
      'p = argparse.ArgumentParser()',
      'p.add_argument("--manifest", required=True)',
      'p.add_argument("--approve", action="store_true")',
      'p.add_argument("--approver", default="")',
      'p.add_argument("--ledger", default="")',
      'args = p.parse_args(); data = json.load(open(args.manifest)); mode = data.get("workflow_id", "")',
      'if mode == "bad-json": print("{not-json"); sys.exit(0)',
      'if mode == "cli-error": print("error: invalid manifest", file=sys.stderr); sys.exit(1)',
      'store = data["stores"][0]; findings = []',
      'if store["backup_age_hours"] > store["max_rpo_hours"]: findings.append({"store_id": store["store_id"], "code": "RPO_EXCEEDED", "message": "RPO breach"})',
      'if not (data.get("human_approved") or args.approve): findings.append({"store_id": "workflow", "code": "HUMAN_APPROVAL_REQUIRED", "message": "needs approval"})',
      'state = "BLOCKED" if any(f["code"] == "RPO_EXCEEDED" for f in findings) else ("AWAITING_HUMAN_APPROVAL" if findings else "VERIFIED_RECOVERABLE")',
      'out = {"workflow_id": mode, "state": state, "ready": state == "VERIFIED_RECOVERABLE", "checks_total": 6, "checks_passed": 6 - len(findings), "findings": findings}',
      'print(json.dumps(out)); sys.exit(0 if out["ready"] else 2)',
    ].join('\n')
  );
  return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('database-operations-sentinel integration', () => {
  it('allows commit when intake reconciles and sentinel reports VERIFIED_RECOVERABLE', () =>
    withStubRepo(async (repo) => {
      const m = path.join(repo, 'ok.json');
      fs.writeFileSync(m, JSON.stringify(fixture.recoveryManifest));
      const res = await reconcileWithRecoveryGate(fixture.profile, fixture.evidence, m, createCliSentinelRecoveryClient({ repoPath: repo }));
      expect(res.commitAllowed).toBe(true);
      expect(res.recoveryReport.state).toBe('VERIFIED_RECOVERABLE');
      expect(res.blockedReasons).toEqual([]);
    }));

  it('rejects empty manifest path or missing repo path with INVALID_INPUT / INVALID_CONFIG', async () => {
    expect(() => createCliSentinelRecoveryClient({ repoPath: '   ' })).toThrow(SentinelBridgeError);
    await expect(reconcileWithRecoveryGate(fixture.profile, fixture.evidence, ' ', createCliSentinelRecoveryClient({ repoPath: os.tmpdir() }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('throws MALFORMED_RESPONSE when CLI emits invalid JSON', () =>
    withStubRepo(async (repo) => {
      const m = path.join(repo, 'bad.json');
      fs.writeFileSync(m, JSON.stringify({ ...fixture.recoveryManifest, workflow_id: 'bad-json' }));
      await expect(reconcileWithRecoveryGate(fixture.profile, fixture.evidence, m, createCliSentinelRecoveryClient({ repoPath: repo }))).rejects.toMatchObject({
        code: 'MALFORMED_RESPONSE',
      });
    }));

  it('handles exit code 2 for RPO breach or unapproved workflow and blocks commit', () =>
    withStubRepo(async (repo) => {
      const unapproved = { ...fixture.recoveryManifest, human_approved: false, approver: '', stores: [{ ...fixture.recoveryManifest.stores[0], backup_age_hours: 6.5 }] };
      const m = path.join(repo, 'blocked.json');
      fs.writeFileSync(m, JSON.stringify(unapproved));
      const res = await reconcileWithRecoveryGate(fixture.profile, fixture.evidence, m, createCliSentinelRecoveryClient({ repoPath: repo }));
      expect(res.commitAllowed).toBe(false);
      expect(res.recoveryReport.state).toBe('BLOCKED');
      expect(res.blockedReasons.some((r) => r.includes('RPO_EXCEEDED'))).toBe(true);
    }));

  it('throws CLI_ERROR on downstream exit code 1', () =>
    withStubRepo(async (repo) => {
      const m = path.join(repo, 'err.json');
      fs.writeFileSync(m, JSON.stringify({ ...fixture.recoveryManifest, workflow_id: 'cli-error' }));
      await expect(reconcileWithRecoveryGate(fixture.profile, fixture.evidence, m, createCliSentinelRecoveryClient({ repoPath: repo }))).rejects.toMatchObject({
        code: 'CLI_ERROR',
      });
    }));

  it('runs example.mjs end-to-end and passes 12-case deterministic eval invariant', () =>
    withStubRepo(async (repo) => {
      const { stdout } = await execFileAsync(process.execPath, [EXAMPLE_PATH, `--sentinel-repo=${repo}`]);
      const parsed = JSON.parse(stdout);
      expect(parsed.commitAllowed).toBe(true);
      expect(parsed.evalSummary).toMatchObject({ totalCases: 12, combinedPassed: 12 });
      expect(parsed.evalSummary.baselinePassed).toBeLessThan(parsed.evalSummary.combinedPassed);
      const r1 = evaluateRecoveryGateSuite(fixture.judgedCases);
      expect(r1).toEqual(evaluateRecoveryGateSuite(fixture.judgedCases));
      expect(r1).toMatchObject({ totalCases: 12, baselinePassed: 6, combinedPassed: 12, combinedAccuracy: 1 });
    }));
});
