import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface VaultPolicyConfig {
  iterations: number;
  algorithm: string;
  allowedChannels: string[];
  requireFrameZero: boolean;
  redactSensitiveLogs: boolean;
}

export interface PolicyEvaluationResult {
  compliant: boolean;
  country: string;
  violations: string[];
  rulesEvaluated: number;
}

export interface IpcRequest {
  id: string;
  channel: string;
  sender: { frameId: number; url: string };
  payload: Record<string, unknown>;
}

export interface VaultIpcBrokerLike {
  authorize(request: IpcRequest): { allowed: boolean; reason: string };
}

export interface VaultIpcPublicApi {
  evaluateVaultPolicy(config: VaultPolicyConfig, country?: string): PolicyEvaluationResult;
  createBroker(): VaultIpcBrokerLike;
  redactForLog(value: string): string;
}

export interface VaultIpcCase {
  caseId: string;
  country: string;
  expectedStatus: 'approved' | 'blocked';
  policyConfig: VaultPolicyConfig;
  ipcRequest: IpcRequest;
  responseJson: string;
}

export interface VaultIpcDecision {
  caseId: string;
  country: string;
  status: 'approved' | 'blocked';
  policyCompliant: boolean;
  ipcAllowed: boolean;
  ipcReason: string;
  violations: string[];
  redactedPreview: string;
}

export interface VaultIpcBatchReport {
  casesIn: number;
  approved: number;
  blocked: number;
  matchedExpected: number;
  decisions: VaultIpcDecision[];
}

export function validateVaultCase(entry: unknown): VaultIpcCase {
  if (!entry || typeof entry !== 'object') {
    throw new Error('vault IPC case must be a non-null object');
  }
  const c = entry as Partial<VaultIpcCase>;
  if (!c.caseId || typeof c.caseId !== 'string') {
    throw new Error('vault IPC case missing string caseId');
  }
  if (!c.country || typeof c.country !== 'string') {
    throw new Error(`vault IPC case '${c.caseId}' missing string country`);
  }
  if (c.expectedStatus !== 'approved' && c.expectedStatus !== 'blocked') {
    throw new Error(`vault IPC case '${c.caseId}' has invalid expectedStatus`);
  }
  if (!c.policyConfig || typeof c.policyConfig.iterations !== 'number') {
    throw new Error(`vault IPC case '${c.caseId}' missing valid policyConfig`);
  }
  if (!c.ipcRequest || !c.ipcRequest.sender || typeof c.ipcRequest.sender.frameId !== 'number') {
    throw new Error(`vault IPC case '${c.caseId}' missing valid ipcRequest`);
  }
  if (typeof c.responseJson !== 'string') {
    throw new Error(`vault IPC case '${c.caseId}' missing string responseJson`);
  }
  return c as VaultIpcCase;
}

export async function loadVaultIpcPublicApi(repoPath: string): Promise<VaultIpcPublicApi> {
  const resolved = path.resolve(repoPath);
  const entry = path.join(resolved, 'dist', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error(
      `bitwarden-desktop-vault-ipc build not found at ${entry}. Run 'npm run build' in that repository and pass VAULT_IPC_REPO_PATH.`,
    );
  }
  const mod = (await import(pathToFileURL(entry).href)) as {
    evaluateVaultPolicy?: (config: VaultPolicyConfig, country?: string) => PolicyEvaluationResult;
    DesktopIpcBroker?: new () => VaultIpcBrokerLike;
    redactForLog?: (value: string) => string;
  };
  if (
    typeof mod.evaluateVaultPolicy !== 'function' ||
    typeof mod.DesktopIpcBroker !== 'function' ||
    typeof mod.redactForLog !== 'function'
  ) {
    throw new Error(
      `bitwarden-desktop-vault-ipc at ${entry} does not export evaluateVaultPolicy, DesktopIpcBroker, and redactForLog`,
    );
  }
  const BrokerCtor = mod.DesktopIpcBroker;
  return {
    evaluateVaultPolicy: mod.evaluateVaultPolicy,
    createBroker: () => new BrokerCtor(),
    redactForLog: mod.redactForLog,
  };
}

export function evaluateVaultCase(
  entry: VaultIpcCase,
  api: VaultIpcPublicApi,
  broker: VaultIpcBrokerLike,
): VaultIpcDecision {
  const valid = validateVaultCase(entry);
  const policy = api.evaluateVaultPolicy(valid.policyConfig, valid.country);
  const ipc = broker.authorize(valid.ipcRequest);
  const redactedPreview = api.redactForLog(valid.responseJson);
  const approved = policy.compliant && ipc.allowed;

  return {
    caseId: valid.caseId,
    country: valid.country,
    status: approved ? 'approved' : 'blocked',
    policyCompliant: policy.compliant,
    ipcAllowed: ipc.allowed,
    ipcReason: ipc.reason,
    violations: policy.violations,
    redactedPreview,
  };
}

export function evaluateVaultBatch(
  cases: VaultIpcCase[],
  api: VaultIpcPublicApi,
): VaultIpcBatchReport {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error('vault IPC batch must be a non-empty array');
  }
  const broker = api.createBroker();
  const decisions: VaultIpcDecision[] = [];
  let matchedExpected = 0;

  for (const entry of cases) {
    const decision = evaluateVaultCase(entry, api, broker);
    decisions.push(decision);
    if (decision.status === entry.expectedStatus) {
      matchedExpected += 1;
    }
  }

  const approved = decisions.filter((d) => d.status === 'approved').length;
  return {
    casesIn: decisions.length,
    approved,
    blocked: decisions.length - approved,
    matchedExpected,
    decisions,
  };
}
