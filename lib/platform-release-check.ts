export type ReleaseGateErrorCode =
  | 'EMPTY_INPUT'
  | 'MALFORMED_INPUT'
  | 'DEPENDENCY_FAILED';

export class PlatformReleaseError extends Error {
  constructor(
    public readonly code: ReleaseGateErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'PlatformReleaseError';
  }
}

export interface CiStageResult {
  name: string;
  passed: boolean;
  coveragePct: number;
}

export interface DbMigrationPlan {
  id: string;
  reversible: boolean;
  destructive: boolean;
}

export interface ReleaseManifest {
  serviceName: string;
  version: string;
  changedEndpoints: string[];
  documentedEndpoints: string[];
  ciStages: CiStageResult[];
  migrations: DbMigrationPlan[];
  securityScanPassed: boolean;
  minCoveragePct?: number;
}

export interface PlatformReleaseDecision {
  serviceName: string;
  version: string;
  ready: boolean;
  blockingReasons: string[];
  undocumentedEndpoints: string[];
  minObservedCoveragePct: number;
  releaseDigest: string;
}

export type DocSyncProbe = (serviceName: string, endpoint: string) => Promise<boolean>;

function hexDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export async function evaluatePlatformRelease(
  manifest: ReleaseManifest,
  docProbe?: DocSyncProbe,
): Promise<PlatformReleaseDecision> {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new PlatformReleaseError('MALFORMED_INPUT', 'ReleaseManifest must be an object');
  }
  if (!manifest.serviceName?.trim() || !manifest.version?.trim()) {
    throw new PlatformReleaseError('EMPTY_INPUT', 'serviceName and version must be non-empty');
  }
  if (!Array.isArray(manifest.ciStages) || manifest.ciStages.length === 0) {
    throw new PlatformReleaseError('EMPTY_INPUT', 'ciStages must contain at least one CI check');
  }
  if (!Array.isArray(manifest.changedEndpoints) || !Array.isArray(manifest.documentedEndpoints) || !Array.isArray(manifest.migrations)) {
    throw new PlatformReleaseError('MALFORMED_INPUT', 'Endpoint and migration fields must be arrays');
  }

  const minCov = manifest.minCoveragePct ?? 80;
  if (!Number.isFinite(minCov) || minCov < 0 || minCov > 100) {
    throw new PlatformReleaseError('MALFORMED_INPUT', 'minCoveragePct must be between 0 and 100');
  }

  const blockers: string[] = [];
  let minObservedCoverage = 100;

  for (const stage of manifest.ciStages) {
    if (!stage.name?.trim() || !Number.isFinite(stage.coveragePct) || stage.coveragePct < 0 || stage.coveragePct > 100) {
      throw new PlatformReleaseError('MALFORMED_INPUT', `Malformed CI stage: ${stage?.name || 'unknown'}`);
    }
    minObservedCoverage = Math.min(minObservedCoverage, stage.coveragePct);
    if (!stage.passed) {
      blockers.push(`ci_failed:${stage.name}`);
    }
  }

  if (minObservedCoverage < minCov) {
    blockers.push(`coverage_below_floor:${minObservedCoverage}<${minCov}`);
  }
  if (!manifest.securityScanPassed) {
    blockers.push('security_scan_failed');
  }

  for (const mig of manifest.migrations) {
    if (!mig.id?.trim()) {
      throw new PlatformReleaseError('MALFORMED_INPUT', 'Migration id must be non-empty');
    }
    if (mig.destructive && !mig.reversible) {
      blockers.push(`unguarded_destructive_migration:${mig.id}`);
    }
  }

  const docSet = new Set(manifest.documentedEndpoints.map((e) => e.trim()));
  const undocumented: string[] = [];
  for (const ep of manifest.changedEndpoints) {
    const clean = ep.trim();
    if (!clean) {
      throw new PlatformReleaseError('MALFORMED_INPUT', 'Endpoint entries cannot be blank');
    }
    let liveSynced = true;
    if (docProbe) {
      try {
        liveSynced = await docProbe(manifest.serviceName, clean);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new PlatformReleaseError('DEPENDENCY_FAILED', `Documentation sync probe failed for ${clean}: ${msg}`);
      }
    }
    if (!docSet.has(clean) || !liveSynced) {
      undocumented.push(clean);
    }
  }
  if (undocumented.length > 0) {
    blockers.push(`undocumented_endpoints:${undocumented.join(',')}`);
  }

  return {
    serviceName: manifest.serviceName,
    version: manifest.version,
    ready: blockers.length === 0,
    blockingReasons: blockers,
    undocumentedEndpoints: undocumented,
    minObservedCoveragePct: minObservedCoverage,
    releaseDigest: hexDigest(`${manifest.serviceName}@${manifest.version}|${blockers.join(';')}`),
  };
}
