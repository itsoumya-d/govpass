#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'vault-ipc-cases.json'), 'utf8'),
);

const repoPath = process.env.VAULT_IPC_REPO_PATH;
let mode = 'fixture-contract';
let evaluateVaultPolicy;
let createBroker;
let redactForLog;

if (repoPath) {
  const entry = path.join(path.resolve(repoPath), 'dist', 'index.js');
  if (!fs.existsSync(entry)) {
    console.error(
      `Missing ${entry}. Run 'npm run build' inside bitwarden-desktop-vault-ipc or unset VAULT_IPC_REPO_PATH.`,
    );
    process.exit(1);
  }
  const mod = await import(pathToFileURL(entry).href);
  evaluateVaultPolicy = mod.evaluateVaultPolicy;
  createBroker = () => new mod.DesktopIpcBroker();
  redactForLog = mod.redactForLog;
  mode = 'live-esm';
} else {
  // Fixture-contract stub mirroring the public interface when sibling repo is absent in CI.
  const allowedChannels = new Set(['vault:unlock', 'vault:list', 'vault:lock', 'autotype:run', 'ssh:sign']);
  const trustedOrigins = new Set(['app://bitwarden', 'https://vault.bitwarden.com']);
  const sensitiveKeys = /password|secret|token|private|masterKey|key/i;

  evaluateVaultPolicy = (config, country = 'base') => {
    const min = country === 'base' ? 100000 : 600000;
    const violations = [];
    if (config.iterations < min) violations.push(`KDF iterations below ${min}`);
    if (config.algorithm !== 'PBKDF2-SHA256') violations.push('algorithm mismatch');
    if (!config.requireFrameZero) violations.push('frame zero required');
    if (country !== 'base' && !config.redactSensitiveLogs) violations.push('log redaction required');
    return { compliant: violations.length === 0, country, violations, rulesEvaluated: 4 };
  };
  createBroker = () => {
    const seen = new Set();
    return {
      authorize(req) {
        if (!allowedChannels.has(req.channel)) return { allowed: false, reason: 'channel not allowed' };
        if (!trustedOrigins.has(req.sender.url)) return { allowed: false, reason: 'untrusted sender' };
        if (req.sender.frameId !== 0) return { allowed: false, reason: 'untrusted frame' };
        if (seen.has(req.id)) return { allowed: false, reason: 'replayed request' };
        seen.add(req.id);
        return { allowed: true, reason: 'ok' };
      },
    };
  };
  redactForLog = (raw) =>
    raw.replace(/"([^"]+)"\s*:\s*"[^"]*"/g, (m, k) => (sensitiveKeys.test(k) ? `"${k}":"[redacted]"` : m));
}

const broker = createBroker();
const t0 = Date.now();
const decisions = fixture.cases.map((c) => {
  const policy = evaluateVaultPolicy(c.policyConfig, c.country);
  const ipc = broker.authorize(c.ipcRequest);
  const status = policy.compliant && ipc.allowed ? 'approved' : 'blocked';
  return {
    caseId: c.caseId,
    country: c.country,
    status,
    expectedStatus: c.expectedStatus,
    policyCompliant: policy.compliant,
    ipcAllowed: ipc.allowed,
    ipcReason: ipc.reason,
    violations: policy.violations,
    redactedPreview: redactForLog(c.responseJson),
  };
});

const approved = decisions.filter((d) => d.status === 'approved').length;
const matchedExpected = decisions.filter((d) => d.status === d.expectedStatus).length;

console.log(
  JSON.stringify(
    {
      mode,
      casesIn: decisions.length,
      approved,
      blocked: decisions.length - approved,
      matchedExpected,
      durationMs: Date.now() - t0,
      decisions,
    },
    null,
    2,
  ),
);

if (matchedExpected !== decisions.length) {
  process.exit(2);
}
