/**
 * Cloud Support Incident Root-Cause Diagnostics & Release Lifecycle Timeline Engine.
 * Analyzes infrastructure failure signatures, container crashes, and open-source
 * package regressions to generate customer communications and resolution timelines.
 */

export type IncidentSeverity = 'p1_outage' | 'p2_degraded' | 'p3_minor' | 'p4_inquiry';

export type RootCauseCategory =
  | 'container_runtime_fault'
  | 'package_dependency_conflict'
  | 'upstream_kernel_regression'
  | 'configuration_drift'
  | 'network_timeout'
  | 'unknown';

export type PackageLifecycleStage =
  | 'triaged'
  | 'in_development'
  | 'upstream_review'
  | 'qa_verification'
  | 'proposed_staging'
  | 'stable_release';

export interface SupportIncidentPayload {
  incidentId: string;
  severity: IncidentSeverity;
  affectedService: string;
  environment: 'production' | 'staging' | 'development';
  logTrace: string;
  packageContext?: {
    packageName: string;
    installedVersion: string;
    targetVersion?: string;
    lifecycleStage?: PackageLifecycleStage;
  };
  reportedAtMs: number;
  slaTargetHours?: number;
}

export interface MitigationPlan {
  immediateWorkaround: string;
  requiresDowntime: boolean;
  rollbackCommand?: string;
  configAdjustment?: string;
}

export interface CustomerCommunicationSummary {
  headline: string;
  plainLanguageExplanation: string;
  engineeringAction: string;
  estimatedFixWindowDays: { min: number; max: number };
  customerNextSteps: string;
}

export interface IncidentAnalysisResult {
  incidentId: string;
  rootCause: RootCauseCategory;
  confidenceScore: number;
  lifecycleStage: PackageLifecycleStage;
  slaStatus: 'on_track' | 'at_risk' | 'breached';
  hoursRemainingOnSla: number;
  mitigation: MitigationPlan;
  customerSummary: CustomerCommunicationSummary;
  internalHandoffNotes: string;
}

export class IncidentAnalysisError extends Error {
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(`[${code}] ${message}`);
    this.name = 'IncidentAnalysisError';
    this.code = code;
    this.details = details;
  }
}

const STAGE_TIMELINE_MAP: Record<PackageLifecycleStage, { minDays: number; maxDays: number }> = {
  triaged: { minDays: 7, maxDays: 14 },
  in_development: { minDays: 5, maxDays: 10 },
  upstream_review: { minDays: 3, maxDays: 7 },
  qa_verification: { minDays: 2, maxDays: 5 },
  proposed_staging: { minDays: 1, maxDays: 3 },
  stable_release: { minDays: 0, maxDays: 1 },
};

export class SupportIncidentAnalyzer {
  /**
   * Diagnoses an infrastructure support incident and computes release lifecycle timelines.
   */
  public analyzeIncident(payload: SupportIncidentPayload): IncidentAnalysisResult {
    if (!payload || typeof payload !== 'object') {
      throw new IncidentAnalysisError('EMPTY_INCIDENT', 'Incident payload cannot be empty');
    }

    if (!payload.incidentId || typeof payload.incidentId !== 'string' || !payload.incidentId.trim()) {
      throw new IncidentAnalysisError('INVALID_INPUT', 'incidentId must be a non-empty string');
    }

    if (!['p1_outage', 'p2_degraded', 'p3_minor', 'p4_inquiry'].includes(payload.severity)) {
      throw new IncidentAnalysisError('INVALID_INPUT', `Invalid severity: ${payload.severity}`, { severity: payload.severity });
    }

    if (!payload.logTrace || typeof payload.logTrace !== 'string' || !payload.logTrace.trim()) {
      throw new IncidentAnalysisError('INVALID_INPUT', 'logTrace must contain diagnostic log content');
    }

    const rootCause = this.detectRootCause(payload.logTrace);
    const lifecycleStage = payload.packageContext?.lifecycleStage || 'triaged';
    const timeline = STAGE_TIMELINE_MAP[lifecycleStage] || STAGE_TIMELINE_MAP.triaged;

    const slaHours = payload.slaTargetHours !== undefined ? payload.slaTargetHours : (payload.severity === 'p1_outage' ? 4 : 24);
    const elapsedHours = Math.max(0, (Date.now() - payload.reportedAtMs) / 3600000);
    const hoursRemaining = Math.max(0, Number((slaHours - elapsedHours).toFixed(1)));

    let slaStatus: 'on_track' | 'at_risk' | 'breached' = 'on_track';
    if (hoursRemaining === 0) {
      slaStatus = 'breached';
    } else if (hoursRemaining < slaHours * 0.3) {
      slaStatus = 'at_risk';
    }

    const mitigation = this.deriveMitigation(rootCause, payload);
    const customerSummary = this.composeCustomerSummary(payload, rootCause, lifecycleStage, timeline);

    return {
      incidentId: payload.incidentId.trim(),
      rootCause,
      confidenceScore: rootCause !== 'unknown' ? 0.95 : 0.4,
      lifecycleStage,
      slaStatus,
      hoursRemainingOnSla: hoursRemaining,
      mitigation,
      customerSummary,
      internalHandoffNotes: `Root cause identified as ${rootCause}. Upstream fix currently in ${lifecycleStage}. Immediate mitigation: ${mitigation.immediateWorkaround}`,
    };
  }

  private detectRootCause(logs: string): RootCauseCategory {
    const l = logs.toLowerCase();
    if (l.includes('oomkilled') || l.includes('container died') || l.includes('cgroup out of memory') || l.includes('exit code 137')) {
      return 'container_runtime_fault';
    }
    if (l.includes('dpkg: error processing package') || l.includes('unmet dependencies') || l.includes('version conflict') || l.includes('breaks:')) {
      return 'package_dependency_conflict';
    }
    if (l.includes('kernel panic') || l.includes('general protection fault') || l.includes('null pointer dereference in kernel') || l.includes('vmlinuz')) {
      return 'upstream_kernel_regression';
    }
    if (l.includes('connection timed out') || l.includes('etimedout') || l.includes('dial tcp') || l.includes('dns lookup failed')) {
      return 'network_timeout';
    }
    if (l.includes('permission denied') || l.includes('selinux denied') || l.includes('apparmor="denied"')) {
      return 'configuration_drift';
    }
    return 'unknown';
  }

  private deriveMitigation(rootCause: RootCauseCategory, payload: SupportIncidentPayload): MitigationPlan {
    const pkg = payload.packageContext?.packageName || 'core-daemon';
    switch (rootCause) {
      case 'container_runtime_fault':
        return {
          immediateWorkaround: 'Scale container memory limit ceiling and restart pods with increased cgroup limit',
          requiresDowntime: false,
          configAdjustment: 'resources.limits.memory: 2Gi -> 4Gi',
        };
      case 'package_dependency_conflict':
        return {
          immediateWorkaround: `Pin package ${pkg} to certified previous revision and hold automated updates`,
          requiresDowntime: true,
          rollbackCommand: `apt-mark hold ${pkg} && apt-get install --reinstall ${pkg}=${payload.packageContext?.installedVersion || 'latest-stable'}`,
        };
      case 'upstream_kernel_regression':
        return {
          immediateWorkaround: 'Boot into certified previous LTS kernel release via GRUB default override',
          requiresDowntime: true,
          rollbackCommand: 'grub-set-default "Advanced options for Ubuntu>Ubuntu, with Linux 6.8.0-generic"',
        };
      case 'configuration_drift':
        return {
          immediateWorkaround: 'Reload system security profiles and verify local policy overrides',
          requiresDowntime: false,
          configAdjustment: 'systemctl reload apparmor',
        };
      default:
        return {
          immediateWorkaround: 'Enable verbose debug tracing and isolate traffic to redundant replica',
          requiresDowntime: false,
        };
    }
  }

  private composeCustomerSummary(
    payload: SupportIncidentPayload,
    rootCause: RootCauseCategory,
    stage: PackageLifecycleStage,
    timeline: { minDays: number; maxDays: number }
  ): CustomerCommunicationSummary {
    const service = payload.affectedService;
    const readableRootCause = rootCause.replace(/_/g, ' ');

    return {
      headline: `Investigation Update: Root cause confirmed for ${service} (${readableRootCause})`,
      plainLanguageExplanation: `Our engineering team isolated the incident impacting ${service} to an unexpected ${readableRootCause}. We have identified an immediate mitigation to restore service stability while the permanent resolution progresses through validation.`,
      engineeringAction: `The permanent fix has been submitted to the open-source development pipeline and is currently undergoing ${stage.replace(/_/g, ' ')}.`,
      estimatedFixWindowDays: timeline,
      customerNextSteps: 'Please apply the supplied operational workaround to maintain uptime. We will post our next milestone update when the fix enters proposed verification.',
    };
  }
}
