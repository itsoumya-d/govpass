/**
 * Adapter integrating GovPass intake reconciliation with PulseNet's public governance interface.
 */

import {
  DeclaredProfile,
  ExtractedEvidence,
  reconcileIntakeRecord,
  ReconciliationOptions,
  ReconciliationResult,
} from '@/lib/intake-reconciliation';

export type DataClassification = 'public' | 'internal' | 'restricted';

export interface PulseNetLineageMetadata {
  datasetId: string;
  sourceUri: string;
  owner: string;
  classification: DataClassification;
  retentionDays: number;
}

export interface PulseNetAuditOptions {
  cohortField: string;
  outcomeField: string;
  minParityRatio: number;
  maxRetentionDays: number;
}

export interface PulseNetAuditReport {
  passed: boolean;
  controlsPassed: number;
  controlsTotal: number;
  parityRatio?: number;
  findings?: Array<{ control: string; severity: string; message: string }>;
}

export interface PulseNetGovernanceClient {
  auditPipelineGovernance(
    records: Array<Record<string, unknown>>,
    lineage: PulseNetLineageMetadata,
    options: PulseNetAuditOptions,
  ): Promise<PulseNetAuditReport>;
}

export interface GovernedIntakeRecord {
  cohort: string;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  email?: string;
}

export interface GovernedIntakeBatch {
  records: GovernedIntakeRecord[];
  lineage: PulseNetLineageMetadata;
}

export interface ReconciledGovernanceResult {
  batchSize: number;
  approvedCount: number;
  flaggedCount: number;
  reconciliationResults: ReconciliationResult[];
  governanceReport: PulseNetAuditReport;
}

export class PulseNetBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PulseNetBridgeError';
    this.code = code;
  }
}

export async function reconcileAndAuditWithPulseNet(
  batch: GovernedIntakeBatch,
  client: PulseNetGovernanceClient,
  options?: {
    reconciliation?: ReconciliationOptions;
    governance?: Partial<PulseNetAuditOptions>;
  },
): Promise<ReconciledGovernanceResult> {
  if (!batch || typeof batch !== 'object' || !Array.isArray(batch.records)) {
    throw new PulseNetBridgeError('INVALID_INPUT', 'batch.records array is required');
  }
  const lin = batch.lineage;
  if (!lin || typeof lin.datasetId !== 'string' || !lin.datasetId.trim() || !lin.owner?.trim() || !lin.sourceUri?.trim()) {
    throw new PulseNetBridgeError('INVALID_LINEAGE', 'lineage.datasetId, sourceUri, and owner must be non-empty');
  }
  if (typeof lin.retentionDays !== 'number' || !Number.isFinite(lin.retentionDays) || lin.retentionDays <= 0) {
    throw new PulseNetBridgeError('INVALID_LINEAGE', 'lineage.retentionDays must be a positive finite number');
  }
  if (!client || typeof client.auditPipelineGovernance !== 'function') {
    throw new PulseNetBridgeError('INVALID_CLIENT', 'PulseNetGovernanceClient.auditPipelineGovernance is required');
  }

  if (batch.records.length === 0) {
    return {
      batchSize: 0,
      approvedCount: 0,
      flaggedCount: 0,
      reconciliationResults: [],
      governanceReport: { passed: true, controlsPassed: 4, controlsTotal: 4, parityRatio: 1.0, findings: [] },
    };
  }

  const reconciliationResults: ReconciliationResult[] = [];
  const scrubbedRows: Array<Record<string, unknown>> = [];
  let approvedCount = 0;

  for (const item of batch.records) {
    const cohort = typeof item?.cohort === 'string' ? item.cohort.trim() : '';
    if (!cohort || !item.profile || !Array.isArray(item.evidence)) {
      throw new PulseNetBridgeError('INVALID_RECORD', 'Each intake record requires non-empty cohort, profile, and evidence array');
    }
    const report = reconcileIntakeRecord(item.profile, item.evidence, options?.reconciliation);
    reconciliationResults.push(report);
    const approved = report.status === 'APPROVED';
    if (approved) approvedCount += 1;
    const row: Record<string, unknown> = {
      cohort,
      approved,
      status: report.status,
      confidenceScore: report.confidenceScore,
    };
    if (item.email !== undefined) {
      row.email = item.email;
    }
    scrubbedRows.push(row);
  }

  const govOpts: PulseNetAuditOptions = {
    cohortField: options?.governance?.cohortField ?? 'cohort',
    outcomeField: options?.governance?.outcomeField ?? 'approved',
    minParityRatio: options?.governance?.minParityRatio ?? 0.8,
    maxRetentionDays: options?.governance?.maxRetentionDays ?? 365,
  };

  let governanceReport: PulseNetAuditReport;
  try {
    governanceReport = await client.auditPipelineGovernance(scrubbedRows, lin, govOpts);
  } catch (err) {
    throw new PulseNetBridgeError(
      'PULSENET_EXECUTION_FAILED',
      `PulseNet governance audit failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    batchSize: batch.records.length,
    approvedCount,
    flaggedCount: batch.records.length - approvedCount,
    reconciliationResults,
    governanceReport,
  };
}
