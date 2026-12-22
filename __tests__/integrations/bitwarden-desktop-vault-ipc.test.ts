import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import fixture from '../../integrations/bitwarden-desktop-vault-ipc/fixtures/vault-ipc-cases.json';
import {
  evaluateVaultBatch,
  loadVaultIpcPublicApi,
  validateVaultCase,
  type VaultIpcCase,
  type VaultIpcPublicApi,
} from '../../integrations/bitwarden-desktop-vault-ipc/adapter';

const cases = fixture.cases as VaultIpcCase[];
const ALLOWED = new Set(['vault:unlock', 'vault:list', 'vault:lock', 'autotype:run', 'ssh:sign']);
const TRUSTED = new Set(['app://bitwarden', 'https://vault.bitwarden.com']);
const SENSITIVE = /password|secret|token|private|masterKey|key/i;

function makeContractApi(): VaultIpcPublicApi {
  return {
    evaluateVaultPolicy(config, country = 'base') {
      const min = country === 'base' ? 100000 : 600000;
      const violations: string[] = [];
      if (config.iterations < min) violations.push(`iterations below ${min}`);
      if (config.algorithm !== 'PBKDF2-SHA256') violations.push('algorithm mismatch');
      if (!config.requireFrameZero) violations.push('frame zero required');
      if (country !== 'base' && !config.redactSensitiveLogs) violations.push('log redaction required');
      return { compliant: violations.length === 0, country, violations, rulesEvaluated: 4 };
    },
    createBroker() {
      const nonces = new Set<string>();
      return {
        authorize(req) {
          if (!ALLOWED.has(req.channel)) return { allowed: false, reason: 'channel not allowed' };
          if (!TRUSTED.has(req.sender.url)) return { allowed: false, reason: 'untrusted sender' };
          if (req.sender.frameId !== 0) return { allowed: false, reason: 'untrusted frame' };
          if (nonces.has(req.id)) return { allowed: false, reason: 'replayed request' };
          nonces.add(req.id);
          return { allowed: true, reason: 'ok' };
        },
      };
    },
    redactForLog(raw) {
      return raw.replace(/"([^"]+)"\s*:\s*"[^"]*"/g, (m, k) =>
        SENSITIVE.test(k) ? `"${k}":"[redacted]"` : m,
      );
    },
  };
}

describe('bitwarden-desktop-vault-ipc integration adapter', () => {
  it('approves compliant baseline and regional cases with exact conservation', () => {
    const report = evaluateVaultBatch(cases, makeContractApi());
    expect(report.casesIn).toBe(6);
    expect(report.approved).toBe(2);
    expect(report.blocked).toBe(4);
    expect(report.approved + report.blocked).toBe(report.casesIn);
    expect(report.matchedExpected).toBe(6);
  });

  it('blocks weak KDF iterations and missing log redaction via public policy API', () => {
    const report = evaluateVaultBatch(cases, makeContractApi());
    const byId = Object.fromEntries(report.decisions.map((d) => [d.caseId, d]));
    expect(byId['weak-kdf-blocked'].policyCompliant).toBe(false);
    expect(byId['weak-kdf-blocked'].status).toBe('blocked');
    expect(byId['missing-redaction-disallowed-channel'].policyCompliant).toBe(false);
    expect(byId['missing-redaction-disallowed-channel'].ipcReason).toBe('channel not allowed');
  });

  it('blocks untrusted non-zero frameId and replayed request nonces', () => {
    const report = evaluateVaultBatch(cases, makeContractApi());
    const byId = Object.fromEntries(report.decisions.map((d) => [d.caseId, d]));
    expect(byId['non-zero-frame-blocked'].ipcAllowed).toBe(false);
    expect(byId['non-zero-frame-blocked'].ipcReason).toBe('untrusted frame');
    expect(byId['replayed-nonce-blocked'].ipcAllowed).toBe(false);
    expect(byId['replayed-nonce-blocked'].ipcReason).toBe('replayed request');
  });

  it('redacts sensitive fields before audit preview emission', () => {
    const report = evaluateVaultBatch(cases, makeContractApi());
    const joined = report.decisions.map((d) => d.redactedPreview).join('\n');
    for (const secret of [
      'tok-secret-value-1',
      'mk-secret-value-2',
      'pw-secret-value-3',
      'sec-value-4',
      'ak-secret-value-5',
      'pk-secret-value-6',
    ]) {
      expect(joined).not.toContain(secret);
    }
    expect(joined).toContain('[redacted]');
  });

  it('rejects malformed cases and missing build path cleanly', async () => {
    expect(() => validateVaultCase({})).toThrow('caseId');
    expect(() => evaluateVaultBatch([], makeContractApi())).toThrow('non-empty array');
    await expect(loadVaultIpcPublicApi('/tmp/nonexistent-vault-ipc-repo')).rejects.toThrow(
      'dist/index.js',
    );
  });

  it('runs example.mjs end to end in fixture mode and matches 6/6', () => {
    const script = path.resolve(
      __dirname,
      '../../integrations/bitwarden-desktop-vault-ipc/example.mjs',
    );
    const out = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    expect(parsed.mode).toBe('fixture-contract');
    expect(parsed.casesIn).toBe(6);
    expect(parsed.matchedExpected).toBe(6);
    expect(parsed.approved).toBe(2);
    expect(parsed.blocked).toBe(4);
    expect(fs.existsSync(script)).toBe(true);
  });
});
