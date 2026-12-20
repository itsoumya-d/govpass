export interface AggregatedCounts {
  zone_id: string;
  from: string;
  to: string;
  total: number;
  events: number;
  avg_confidence: number;
  occluded_events: number;
}

export interface ZoneGatePolicy {
  minAvgConfidence: number;
  maxOcclusionRatio: number;
}

export interface ZoneGateDecision {
  zoneId: string;
  status: 'approved' | 'flagged';
  total: number;
  events: number;
  avgConfidence: number;
  occlusionRatio: number;
  reasons: string[];
}

export interface ZoneBatchReport {
  zonesIn: number;
  approved: number;
  flagged: number;
  decisions: ZoneGateDecision[];
}

export const DEFAULT_ZONE_POLICY: ZoneGatePolicy = {
  minAvgConfidence: 0.85,
  maxOcclusionRatio: 0.2,
};

export function validateAggregatedCounts(raw: unknown): AggregatedCounts {
  if (!raw || typeof raw !== 'object') {
    throw new Error('factory-monitor payload must be a JSON object matching AggregatedCounts.');
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.zone_id !== 'string' || !r.zone_id.trim()) {
    throw new Error('AggregatedCounts.zone_id must be a non-empty string.');
  }
  if (typeof r.from !== 'string' || typeof r.to !== 'string' || Number.isNaN(Date.parse(r.from)) || Number.isNaN(Date.parse(r.to))) {
    throw new Error('AggregatedCounts.from and to must be valid ISO-8601 timestamps.');
  }
  if (typeof r.total !== 'number' || !Number.isInteger(r.total)) {
    throw new Error('AggregatedCounts.total must be an integer.');
  }
  if (typeof r.events !== 'number' || !Number.isInteger(r.events) || r.events < 0) {
    throw new Error('AggregatedCounts.events must be a non-negative integer.');
  }
  if (typeof r.avg_confidence !== 'number' || !Number.isFinite(r.avg_confidence) || r.avg_confidence < 0 || r.avg_confidence > 1) {
    throw new Error('AggregatedCounts.avg_confidence must be a finite number in [0, 1].');
  }
  if (typeof r.occluded_events !== 'number' || !Number.isInteger(r.occluded_events) || r.occluded_events < 0 || r.occluded_events > r.events) {
    throw new Error('AggregatedCounts.occluded_events must be an integer in [0, events].');
  }
  return {
    zone_id: r.zone_id,
    from: r.from,
    to: r.to,
    total: r.total,
    events: r.events,
    avg_confidence: r.avg_confidence,
    occluded_events: r.occluded_events,
  };
}

export async function fetchZoneCounts(
  baseUrl: string,
  zoneId: string,
  from: string,
  to: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AggregatedCounts> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(cleanBase)) {
    throw new Error('FACTORY_MONITOR_URL must start with http:// or https://.');
  }
  if (!zoneId.trim()) {
    throw new Error('zoneId must be a non-empty string.');
  }
  const url = `${cleanBase}/api/v1/zones/${encodeURIComponent(zoneId)}/counts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`factory-monitor GET /api/v1/zones/${zoneId}/counts failed with HTTP ${res.status}.`);
  }
  const json = await res.json();
  return validateAggregatedCounts(json);
}

export function evaluateZoneReadiness(
  rawCounts: unknown,
  policy: ZoneGatePolicy = DEFAULT_ZONE_POLICY,
): ZoneGateDecision {
  if (policy.minAvgConfidence < 0 || policy.minAvgConfidence > 1 || policy.maxOcclusionRatio < 0 || policy.maxOcclusionRatio > 1) {
    throw new Error('ZoneGatePolicy thresholds must be within [0, 1].');
  }
  const counts = validateAggregatedCounts(rawCounts);
  const occlusionRatio = counts.events === 0 ? 0 : Number((counts.occluded_events / counts.events).toFixed(4));
  const reasons: string[] = [];

  if (counts.events === 0) {
    reasons.push('no_events_observed');
  } else {
    if (counts.avg_confidence < policy.minAvgConfidence) {
      reasons.push(`low_confidence:${counts.avg_confidence}<${policy.minAvgConfidence}`);
    }
    if (occlusionRatio > policy.maxOcclusionRatio) {
      reasons.push(`high_occlusion:${occlusionRatio}>${policy.maxOcclusionRatio}`);
    }
  }
  if (counts.total < 0) {
    reasons.push(`negative_net_total:${counts.total}`);
  }

  return {
    zoneId: counts.zone_id,
    status: reasons.length === 0 ? 'approved' : 'flagged',
    total: counts.total,
    events: counts.events,
    avgConfidence: counts.avg_confidence,
    occlusionRatio,
    reasons,
  };
}

export function evaluateZoneBatch(
  zones: unknown[],
  policy: ZoneGatePolicy = DEFAULT_ZONE_POLICY,
): ZoneBatchReport {
  if (!Array.isArray(zones) || zones.length === 0) {
    throw new Error('zones must be a non-empty array of AggregatedCounts records.');
  }
  const decisions = zones.map((zone) => evaluateZoneReadiness(zone, policy));
  const approved = decisions.filter((d) => d.status === 'approved').length;
  return {
    zonesIn: decisions.length,
    approved,
    flagged: decisions.length - approved,
    decisions,
  };
}
