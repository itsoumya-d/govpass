/**
 * Cloud Deployment Monitoring & Automated Remediation Engine
 * Evaluates deployment telemetry against SLO thresholds and builds bounded,
 * human-in-the-loop remediation plans without hidden network calls or secrets.
 */

export type RemediationErrorCode = 'EMPTY_INPUT' | 'MALFORMED_INPUT' | 'PROBE_FAILED' | 'PROBE_TIMEOUT';

export class DeploymentRemediationError extends Error {
  constructor(public readonly code: RemediationErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'DeploymentRemediationError';
  }
}

export type AnomalyCode = 'HIGH_ERROR_RATE' | 'LATENCY_BUDGET_BREACH' | 'POD_READINESS_DEGRADED' | 'CPU_SATURATION' | 'HEALTH_PROBE_FAILURE';
export type RemediationActionType = 'NO_OP' | 'SCALE_REPLICAS' | 'RESTART_UNHEALTHY_PODS' | 'ROLLBACK_DEPLOYMENT' | 'PAGE_ON_CALL';

export interface DeploymentSnapshot {
  serviceName: string;
  environment: 'dev' | 'staging' | 'production';
  deploySha: string;
  errorRatePct: number;
  p99LatencyMs: number;
  readyReplicas: number;
  desiredReplicas: number;
  cpuUtilizationPct: number;
  recentRestartCount?: number;
}

export interface RemediationPolicy {
  maxErrorRatePct: number;
  maxP99LatencyMs: number;
  minReadinessRatio: number;
  maxCpuUtilizationPct: number;
  autoRemediationEnabled: boolean;
  probeTimeoutMs?: number;
}

export interface HealthProbeResult { healthy: boolean; statusCode: number; latencyMs: number; detail?: string; }
export type HealthProbeFn = (serviceName: string, deploySha: string) => Promise<HealthProbeResult>;
export interface RemediationAction { action: RemediationActionType; reasonCode: AnomalyCode; automated: boolean; summary: string; }

export interface DeploymentRemediationPlan {
  serviceName: string;
  environment: DeploymentSnapshot['environment'];
  deploySha: string;
  healthy: boolean;
  severity: 'ok' | 'warning' | 'critical';
  anomalies: AnomalyCode[];
  actions: RemediationAction[];
  pageOnCall: boolean;
}

export interface RemediationEvalCase {
  caseId: string;
  snapshot: DeploymentSnapshot;
  policy: RemediationPolicy;
  probe: HealthProbeResult;
  expectedHealthy: boolean;
}

export interface RemediationEvalSummary {
  totalCases: number;
  baselineErrorOnlyPassed: number;
  fullGuardPassed: number;
  fullGuardAccuracy: number;
}

export const DEFAULT_REMEDIATION_POLICY: RemediationPolicy = {
  maxErrorRatePct: 1.0,
  maxP99LatencyMs: 500,
  minReadinessRatio: 0.9,
  maxCpuUtilizationPct: 85,
  autoRemediationEnabled: true,
  probeTimeoutMs: 5000,
};

function assertFiniteInRange(name: string, value: number, min: number, max: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new DeploymentRemediationError('MALFORMED_INPUT', `${name} must be a finite number between ${min} and ${max}.`);
  }
}

export function validateDeploymentSnapshot(snapshot: DeploymentSnapshot): void {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new DeploymentRemediationError('EMPTY_INPUT', 'Deployment snapshot is required.');
  }
  if (!snapshot.serviceName?.trim() || !snapshot.deploySha?.trim()) {
    throw new DeploymentRemediationError('EMPTY_INPUT', 'serviceName and deploySha must be non-empty strings.');
  }
  if (!['dev', 'staging', 'production'].includes(snapshot.environment)) {
    throw new DeploymentRemediationError('MALFORMED_INPUT', `Unsupported environment: ${String(snapshot.environment)}.`);
  }
  assertFiniteInRange('errorRatePct', snapshot.errorRatePct, 0, 100);
  assertFiniteInRange('p99LatencyMs', snapshot.p99LatencyMs, 0, 600_000);
  assertFiniteInRange('cpuUtilizationPct', snapshot.cpuUtilizationPct, 0, 100);
  if (!Number.isInteger(snapshot.desiredReplicas) || snapshot.desiredReplicas < 1) {
    throw new DeploymentRemediationError('MALFORMED_INPUT', 'desiredReplicas must be an integer >= 1.');
  }
  if (!Number.isInteger(snapshot.readyReplicas) || snapshot.readyReplicas < 0 || snapshot.readyReplicas > snapshot.desiredReplicas) {
    throw new DeploymentRemediationError('MALFORMED_INPUT', 'readyReplicas must be an integer between 0 and desiredReplicas.');
  }
}

export function validateRemediationPolicy(policy: RemediationPolicy): void {
  if (!policy || typeof policy !== 'object') {
    throw new DeploymentRemediationError('EMPTY_INPUT', 'Remediation policy is required.');
  }
  assertFiniteInRange('maxErrorRatePct', policy.maxErrorRatePct, 0, 100);
  assertFiniteInRange('maxP99LatencyMs', policy.maxP99LatencyMs, 1, 600_000);
  assertFiniteInRange('minReadinessRatio', policy.minReadinessRatio, 0, 1);
  assertFiniteInRange('maxCpuUtilizationPct', policy.maxCpuUtilizationPct, 1, 100);
  if (policy.probeTimeoutMs !== undefined) {
    assertFiniteInRange('probeTimeoutMs', policy.probeTimeoutMs, 1, 60_000);
  }
}

export function evaluateDeploymentHealth(
  snapshot: DeploymentSnapshot,
  policy: RemediationPolicy = DEFAULT_REMEDIATION_POLICY,
  probeResult?: HealthProbeResult,
): DeploymentRemediationPlan {
  validateDeploymentSnapshot(snapshot);
  validateRemediationPolicy(policy);

  const anomalies: AnomalyCode[] = [];
  const actions: RemediationAction[] = [];
  const allowAuto = policy.autoRemediationEnabled;
  const readinessRatio = snapshot.readyReplicas / snapshot.desiredReplicas;

  if (snapshot.errorRatePct > policy.maxErrorRatePct) {
    anomalies.push('HIGH_ERROR_RATE');
    actions.push({
      action: allowAuto ? 'ROLLBACK_DEPLOYMENT' : 'PAGE_ON_CALL',
      reasonCode: 'HIGH_ERROR_RATE',
      automated: allowAuto,
      summary: `Error rate ${snapshot.errorRatePct}% exceeded ${policy.maxErrorRatePct}% SLO.`,
    });
  }
  if (snapshot.p99LatencyMs > policy.maxP99LatencyMs) {
    anomalies.push('LATENCY_BUDGET_BREACH');
    actions.push({
      action: allowAuto ? 'SCALE_REPLICAS' : 'PAGE_ON_CALL',
      reasonCode: 'LATENCY_BUDGET_BREACH',
      automated: allowAuto,
      summary: `p99 latency ${snapshot.p99LatencyMs}ms exceeded ${policy.maxP99LatencyMs}ms budget.`,
    });
  }
  if (readinessRatio < policy.minReadinessRatio) {
    anomalies.push('POD_READINESS_DEGRADED');
    actions.push({
      action: allowAuto ? 'RESTART_UNHEALTHY_PODS' : 'PAGE_ON_CALL',
      reasonCode: 'POD_READINESS_DEGRADED',
      automated: allowAuto,
      summary: `Replica readiness ${snapshot.readyReplicas}/${snapshot.desiredReplicas} below ${(policy.minReadinessRatio * 100).toFixed(0)}%.`,
    });
  }
  if (snapshot.cpuUtilizationPct > policy.maxCpuUtilizationPct) {
    anomalies.push('CPU_SATURATION');
    actions.push({
      action: allowAuto ? 'SCALE_REPLICAS' : 'PAGE_ON_CALL',
      reasonCode: 'CPU_SATURATION',
      automated: allowAuto,
      summary: `CPU utilization ${snapshot.cpuUtilizationPct}% exceeded ${policy.maxCpuUtilizationPct}%.`,
    });
  }
  if (probeResult && !probeResult.healthy) {
    anomalies.push('HEALTH_PROBE_FAILURE');
    actions.push({
      action: allowAuto ? 'ROLLBACK_DEPLOYMENT' : 'PAGE_ON_CALL',
      reasonCode: 'HEALTH_PROBE_FAILURE',
      automated: allowAuto,
      summary: `Health probe failed with HTTP ${probeResult.statusCode}${probeResult.detail ? `: ${probeResult.detail}` : ''}.`,
    });
  }

  const healthy = anomalies.length === 0;
  const critical = anomalies.includes('HIGH_ERROR_RATE') || anomalies.includes('HEALTH_PROBE_FAILURE') || readinessRatio < 0.5;
  const pageOnCall = !healthy && (snapshot.environment === 'production' || !allowAuto || critical);
  const severity: DeploymentRemediationPlan['severity'] = healthy ? 'ok' : critical ? 'critical' : 'warning';

  return {
    serviceName: snapshot.serviceName.trim(),
    environment: snapshot.environment,
    deploySha: snapshot.deploySha.trim(),
    healthy,
    severity,
    anomalies,
    actions: healthy ? [{ action: 'NO_OP', reasonCode: 'HIGH_ERROR_RATE', automated: false, summary: 'All deployment SLOs healthy.' }] : actions,
    pageOnCall,
  };
}

export async function runDeploymentRemediationCheck(
  snapshot: DeploymentSnapshot,
  policy: RemediationPolicy,
  probeFn: HealthProbeFn,
): Promise<DeploymentRemediationPlan> {
  validateDeploymentSnapshot(snapshot);
  validateRemediationPolicy(policy);
  const timeoutMs = policy.probeTimeoutMs ?? 5000;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let probeResult: HealthProbeResult;
  try {
    probeResult = await Promise.race([
      probeFn(snapshot.serviceName, snapshot.deploySha),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DeploymentRemediationError('PROBE_TIMEOUT', `Health probe timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    if (err instanceof DeploymentRemediationError) throw err;
    throw new DeploymentRemediationError('PROBE_FAILED', `Health probe dependency failed: ${(err as Error).message}`);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!probeResult || typeof probeResult.healthy !== 'boolean' || typeof probeResult.statusCode !== 'number') {
    throw new DeploymentRemediationError('MALFORMED_INPUT', 'Health probe returned malformed result object.');
  }
  return evaluateDeploymentHealth(snapshot, policy, probeResult);
}

export function evaluateRemediationSuite(cases: RemediationEvalCase[]): RemediationEvalSummary {
  let baselineErrorOnlyPassed = 0;
  let fullGuardPassed = 0;
  for (const c of cases) {
    const errorOnlyHealthy = c.snapshot.errorRatePct <= c.policy.maxErrorRatePct;
    if (errorOnlyHealthy === c.expectedHealthy) baselineErrorOnlyPassed += 1;
    const plan = evaluateDeploymentHealth(c.snapshot, c.policy, c.probe);
    if (plan.healthy === c.expectedHealthy) fullGuardPassed += 1;
  }
  const totalCases = cases.length;
  return {
    totalCases,
    baselineErrorOnlyPassed,
    fullGuardPassed,
    fullGuardAccuracy: totalCases === 0 ? 0 : Number((fullGuardPassed / totalCases).toFixed(4)),
  };
}
