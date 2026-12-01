/**
 * Mobile QA & Live-Ops Release Gate
 *
 * Validates cross-platform mobile builds across the full release lifecycle
 * (prototype to live operations): device compatibility, FPS/crash SLAs,
 * localization coverage, defect severity gating, and deterministic digests.
 */

export type LifecycleStage = 'prototype' | 'alpha' | 'beta' | 'release_candidate' | 'live_ops';
export type PlatformTarget = 'ios' | 'android';
export type DefectSeverity = 'blocker' | 'critical' | 'major' | 'minor';

export class MobileQAGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MobileQAGateError';
  }
}

export interface DeviceCompatibilitySample {
  deviceId: string;
  platform: PlatformTarget;
  osVersion: string;
  observedFps: number;
  crashFreeRate: number;
  smokePassed: boolean;
  verifiedLocales: string[];
}

export interface ReleaseDefectReport {
  defectId: string;
  severity: DefectSeverity;
  area: 'gameplay' | 'economy' | 'monetization' | 'localization' | 'backend' | 'platform_compliance';
  reproductionSteps: string[];
  resolved: boolean;
}

export interface MobileQASpec {
  buildId: string;
  stage: LifecycleStage;
  targetPlatforms: PlatformTarget[];
  requiredLocales: string[];
  minFps: number;
  minCrashFreeRate: number;
}

export interface QAGateReport {
  buildId: string;
  stage: LifecycleStage;
  approved: boolean;
  verdict: 'GO' | 'HOLD' | 'BLOCKED';
  blockingIssues: string[];
  coveredPlatforms: PlatformTarget[];
  openDefectCounts: Record<DefectSeverity, number>;
  releaseDigest: string;
}

function stableHexDigest(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

export function evaluateMobileQARelease(
  spec: MobileQASpec,
  samples: DeviceCompatibilitySample[],
  defects: ReleaseDefectReport[],
  liveOpsHealthCheck?: (buildId: string) => { healthy: boolean },
): QAGateReport {
  if (!spec.buildId || !spec.buildId.trim()) {
    throw new MobileQAGateError('buildId must be a non-empty string');
  }
  if (!spec.targetPlatforms || spec.targetPlatforms.length === 0) {
    throw new MobileQAGateError('targetPlatforms cannot be empty');
  }
  if (!samples || samples.length === 0) {
    throw new MobileQAGateError('At least one device compatibility sample is required');
  }
  if (spec.minFps <= 0 || spec.minCrashFreeRate < 0 || spec.minCrashFreeRate > 1) {
    throw new MobileQAGateError('Invalid performance threshold bounds in MobileQASpec');
  }

  for (const s of samples) {
    if (!s.deviceId || !s.deviceId.trim()) {
      throw new MobileQAGateError('Device sample requires non-empty deviceId');
    }
    if (s.crashFreeRate < 0 || s.crashFreeRate > 1 || s.observedFps < 0) {
      throw new MobileQAGateError(`Malformed telemetry metrics for device ${s.deviceId}`);
    }
  }

  for (const d of defects) {
    if (!d.defectId || !d.defectId.trim()) {
      throw new MobileQAGateError('Defect report requires non-empty defectId');
    }
    if (!d.resolved && (!d.reproductionSteps || d.reproductionSteps.length === 0)) {
      throw new MobileQAGateError(`Open defect ${d.defectId} must include reproductionSteps`);
    }
  }

  if (liveOpsHealthCheck) {
    let status: { healthy: boolean };
    try {
      status = liveOpsHealthCheck(spec.buildId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MobileQAGateError(`Live-ops health check failed: ${msg}`);
    }
    if (!status.healthy) {
      throw new MobileQAGateError(`Live-ops backend reported unhealthy for build ${spec.buildId}`);
    }
  }

  const blockingIssues: string[] = [];
  const coveredSet = new Set<PlatformTarget>();

  for (const s of samples) {
    coveredSet.add(s.platform);
    if (!s.smokePassed) {
      blockingIssues.push(`Smoke test failed on ${s.deviceId} (${s.platform})`);
    }
    if (s.observedFps < spec.minFps) {
      blockingIssues.push(`FPS below floor on ${s.deviceId}: ${s.observedFps} < ${spec.minFps}`);
    }
    if (s.crashFreeRate < spec.minCrashFreeRate) {
      blockingIssues.push(
        `Crash-free rate below SLA on ${s.deviceId}: ${s.crashFreeRate} < ${spec.minCrashFreeRate}`,
      );
    }
  }

  for (const platform of spec.targetPlatforms) {
    if (!coveredSet.has(platform)) {
      blockingIssues.push(`Missing test coverage for target platform: ${platform}`);
    }
  }

  const verifiedLocaleUnion = new Set<string>();
  samples.forEach((s) => s.verifiedLocales.forEach((loc) => verifiedLocaleUnion.add(loc)));
  for (const loc of spec.requiredLocales) {
    if (!verifiedLocaleUnion.has(loc)) {
      blockingIssues.push(`Missing localization verification for locale: ${loc}`);
    }
  }

  const openCounts: Record<DefectSeverity, number> = { blocker: 0, critical: 0, major: 0, minor: 0 };
  for (const d of defects) {
    if (!d.resolved) {
      openCounts[d.severity] += 1;
      if (d.severity === 'blocker' || d.severity === 'critical') {
        blockingIssues.push(`Open ${d.severity} defect: ${d.defectId} (${d.area})`);
      }
    }
  }

  const sortedPlatforms = [...coveredSet].sort();
  const sortedIssues = [...blockingIssues].sort();
  const verdict: 'GO' | 'HOLD' | 'BLOCKED' =
    sortedIssues.length === 0 ? 'GO' : openCounts.blocker > 0 ? 'BLOCKED' : 'HOLD';

  const canonicalSeed = JSON.stringify({
    buildId: spec.buildId,
    stage: spec.stage,
    verdict,
    issues: sortedIssues,
    platforms: sortedPlatforms,
  });

  return {
    buildId: spec.buildId,
    stage: spec.stage,
    approved: verdict === 'GO',
    verdict,
    blockingIssues: sortedIssues,
    coveredPlatforms: sortedPlatforms,
    openDefectCounts: openCounts,
    releaseDigest: stableHexDigest(canonicalSeed),
  };
}
