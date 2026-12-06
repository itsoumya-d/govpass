/**
 * Adapter integrating GovPass intake reconciliation with broadcast-control-service's public HTTP/module interface.
 */

import {
  DeclaredProfile,
  ExtractedEvidence,
  reconcileIntakeRecord,
  ReconciliationOptions,
} from '@/lib/intake-reconciliation';

export type SupportedCountry = 'us' | 'ca' | 'ie' | 'nz' | 'nl';
export type NoticeKind = 'notice' | 'commercial' | 'lower_third';

export interface BroadcastComplianceRequestItem {
  kind: NoticeKind;
  duration_seconds: number;
  has_captioning: boolean;
  is_emergency: boolean;
}

export interface BroadcastComplianceResponse {
  compliant: boolean;
  country: string;
  evaluated_rules: string[];
  violations: string[];
  warnings?: string[];
}

export interface ChannelReliabilityResponse {
  channel_id: number;
  status: string;
  slo_target: number;
  sli_achieved: number;
  error_budget_remaining: number;
  issues: string[];
}

export interface BroadcastControlClient {
  evaluateChannelCompliance(
    channelId: number,
    item: BroadcastComplianceRequestItem,
    country: string,
  ): Promise<BroadcastComplianceResponse>;
  getChannelReliability(channelId: number, sloTarget: number): Promise<ChannelReliabilityResponse>;
}

export interface BroadcastNoticeRecord {
  recordId: string;
  channelId: number;
  country?: string;
  kind: NoticeKind;
  durationSeconds: number;
  hasCaptioning: boolean;
  isEmergency: boolean;
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
}

export interface BroadcastNoticeBatch {
  batchId: string;
  defaultCountry: SupportedCountry;
  sloTarget: number;
  records: BroadcastNoticeRecord[];
}

export interface BroadcastNoticeDecision {
  recordId: string;
  channelId: number;
  accepted: boolean;
  reconciliationStatus: string;
  compliant: boolean;
  channelHealthy: boolean;
  reasons: string[];
}

export interface BroadcastGovernanceSummary {
  batchId: string;
  rowsIn: number;
  rowsOut: number;
  rowsRejected: number;
  durationMs: number;
  decisions: BroadcastNoticeDecision[];
}

export class BroadcastGovernanceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BroadcastGovernanceError';
    this.code = code;
  }
}

export function createHttpBroadcastControlClient(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): BroadcastControlClient {
  const root = baseUrl.replace(/\/+$/, '');
  if (!root || !apiKey.trim()) {
    throw new BroadcastGovernanceError('INVALID_CONFIG', 'baseUrl and non-empty apiKey are required');
  }
  async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        ...init,
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, ...(init.headers || {}) },
      });
    } catch (err) {
      throw new BroadcastGovernanceError(
        'UPSTREAM_UNREACHABLE',
        `broadcast-control-service request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new BroadcastGovernanceError(
        'UPSTREAM_HTTP_ERROR',
        `broadcast-control-service returned ${res.status}: ${String(body.error ?? res.statusText)}`,
      );
    }
    return body as unknown as T;
  }

  return {
    evaluateChannelCompliance(channelId, item, country) {
      return requestJson<BroadcastComplianceResponse>(
        `${root}/channels/${channelId}/compliance/evaluate?country=${encodeURIComponent(country)}`,
        { method: 'POST', body: JSON.stringify(item) },
      );
    },
    getChannelReliability(channelId, sloTarget) {
      return requestJson<ChannelReliabilityResponse>(
        `${root}/channels/${channelId}/reliability?slo_target=${encodeURIComponent(String(sloTarget))}`,
        { method: 'GET' },
      );
    },
  };
}

export async function reconcileAndGateBroadcastBatch(
  batch: BroadcastNoticeBatch,
  client: BroadcastControlClient,
  options?: { reconciliation?: ReconciliationOptions },
): Promise<BroadcastGovernanceSummary> {
  if (!batch || typeof batch !== 'object' || typeof batch.batchId !== 'string' || !batch.batchId.trim()) {
    throw new BroadcastGovernanceError('INVALID_INPUT', 'batch.batchId must be a non-empty string');
  }
  if (!Array.isArray(batch.records) || batch.records.length === 0) {
    throw new BroadcastGovernanceError('EMPTY_BATCH', 'batch.records must contain at least one notice record');
  }
  if (typeof batch.sloTarget !== 'number' || !Number.isFinite(batch.sloTarget) || batch.sloTarget < 0.5 || batch.sloTarget > 0.9999) {
    throw new BroadcastGovernanceError('INVALID_SLO', 'batch.sloTarget must be between 0.5 and 0.9999');
  }
  if (!client || typeof client.evaluateChannelCompliance !== 'function' || typeof client.getChannelReliability !== 'function') {
    throw new BroadcastGovernanceError('INVALID_CLIENT', 'BroadcastControlClient implementation is required');
  }

  const t0 = Date.now();
  const channelHealthCache = new Map<number, ChannelReliabilityResponse>();
  const decisions: BroadcastNoticeDecision[] = [];
  let rowsOut = 0;

  for (const rec of batch.records) {
    if (!rec.recordId?.trim() || !Number.isInteger(rec.channelId) || rec.channelId <= 0) {
      throw new BroadcastGovernanceError('INVALID_RECORD', 'Each record requires a valid recordId and positive integer channelId');
    }
    if (typeof rec.durationSeconds !== 'number' || !Number.isFinite(rec.durationSeconds) || rec.durationSeconds < 0) {
      throw new BroadcastGovernanceError('INVALID_RECORD', `Record '${rec.recordId}' has invalid durationSeconds`);
    }

    const recon = reconcileIntakeRecord(rec.profile, rec.evidence, options?.reconciliation);
    const country = (rec.country || batch.defaultCountry || 'us').toLowerCase();

    let comp: BroadcastComplianceResponse;
    let rel: ChannelReliabilityResponse;
    try {
      comp = await client.evaluateChannelCompliance(
        rec.channelId,
        {
          kind: rec.kind,
          duration_seconds: rec.durationSeconds,
          has_captioning: rec.hasCaptioning,
          is_emergency: rec.isEmergency,
        },
        country,
      );
      const cached = channelHealthCache.get(rec.channelId);
      rel = cached ?? (await client.getChannelReliability(rec.channelId, batch.sloTarget));
      channelHealthCache.set(rec.channelId, rel);
    } catch (err) {
      if (err instanceof BroadcastGovernanceError) throw err;
      throw new BroadcastGovernanceError(
        'UPSTREAM_FAILURE',
        `broadcast-control-service check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const channelHealthy = rel.status === 'healthy' && rel.error_budget_remaining > 0;
    const reasons: string[] = [];
    if (!recon.eligibleForAutoSubmission) {
      reasons.push(`reconciliation:${recon.status}`);
    }
    for (const v of comp.violations) reasons.push(`compliance:${v}`);
    if (!channelHealthy) reasons.push(`reliability:${rel.status}`);

    const accepted = recon.eligibleForAutoSubmission && comp.compliant && channelHealthy;
    if (accepted) rowsOut++;
    decisions.push({
      recordId: rec.recordId,
      channelId: rec.channelId,
      accepted,
      reconciliationStatus: recon.status,
      compliant: comp.compliant,
      channelHealthy,
      reasons,
    });
  }

  return {
    batchId: batch.batchId,
    rowsIn: batch.records.length,
    rowsOut,
    rowsRejected: batch.records.length - rowsOut,
    durationMs: Date.now() - t0,
    decisions,
  };
}
