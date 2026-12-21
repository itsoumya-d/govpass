#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dirIdx = args.indexOf('--governor-dir');
const governorDir = dirIdx >= 0 ? args[dirIdx + 1] : '';

function redact(msg) {
  return String(msg).replace(/(?:token|secret|key|authorization)=[^\s&]+/gi, '[REDACTED]');
}

function evaluateRecord(record, policy) {
  const s = record.summary;
  const byTarget = new Map();
  for (const item of s.results) {
    const cur = byTarget.get(item.target) ?? { passed: 0, failed: 0 };
    if (item.passed) cur.passed += 1;
    else cur.failed += 1;
    byTarget.set(item.target, cur);
  }
  const reasons = [];
  if (s.checks_total === 0) reasons.push('zero_conformance_checks');
  else if (s.checks_passed < s.checks_total) reasons.push(`conformance_incomplete:${s.checks_passed}/${s.checks_total}`);
  for (const t of policy.requiredTargets) {
    const stats = byTarget.get(t);
    if (!stats) reasons.push(`missing_target:${t}`);
    else if (stats.failed > 0) reasons.push(`target_check_failed:${t}:${stats.failed}`);
  }
  if (record.decision === 'DRIFT_FOUND') reasons.push('unresolved_drift');
  if (record.decision === 'BLOCKED') reasons.push('governor_blocked');
  if (record.environment === 'production' && record.decision !== 'DOWNGRADED') {
    const priv = new Set(policy.privilegedProdRoles);
    const bad = record.requestedRoles.filter((r) => priv.has(r));
    if (bad.length > 0) reasons.push(`privileged_prod_role:${bad.sort().join(',')}`);
  }
  return { caseId: record.caseId, status: reasons.length === 0 ? 'approved' : 'blocked', cloudTargets: [...byTarget.keys()].sort(), reasons };
}

const t0 = performance.now();
if (governorDir) {
  const casesPath = path.join(governorDir, 'packs', 'global', 'multi_cloud_target_cases.json');
  let raw = '';
  try {
    raw = execFileSync('python3', ['-m', 'governor.targets', casesPath], {
      cwd: governorDir,
      env: { ...process.env, PYTHONPATH: path.join(governorDir, 'src') },
      encoding: 'utf8',
      timeout: 30000,
    });
  } catch (err) {
    if (err && typeof err === 'object' && 'stdout' in err && err.stdout) {
      raw = String(err.stdout);
    } else {
      console.error(`governor.targets invocation failed: ${redact(err)}`);
      process.exit(1);
    }
  }
  const summary = JSON.parse(raw);
  const decision = evaluateRecord(
    { caseId: 'live-multi-cloud-conformance', environment: 'production', requestedRoles: ['roles/viewer'], decision: 'APPROVED', summary },
    { requiredTargets: ['gcp', 'aws'], privilegedProdRoles: ['roles/owner', 'roles/editor', 'AdministratorAccess'] },
  );
  console.log(JSON.stringify({ mode: 'live_cli', checks_passed: summary.checks_passed, checks_total: summary.checks_total, decision, elapsed_ms: Number((performance.now() - t0).toFixed(3)) }));
} else {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'identity-gate-cases.json'), 'utf8'));
  const results = fixture.cases.map((c) => ({ expected: c.expected, ...evaluateRecord(c.record, fixture.policy) }));
  const approved = results.filter((r) => r.status === 'approved').length;
  const blocked = results.length - approved;
  const before = fixture.cases.filter((c) => ((c.record.summary.checks_total > 0 && c.record.summary.results.length > 0) ? 'approved' : 'blocked') === c.expected).length;
  const after = results.filter((r) => r.status === r.expected).length;
  console.log(`mode=fixture cases=${results.length} approved=${approved} blocked=${blocked} before=${before}/${results.length} after=${after}/${results.length} elapsed_ms=${(performance.now() - t0).toFixed(3)}`);
}
