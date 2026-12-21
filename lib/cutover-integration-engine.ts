export type CutoverErrorCode =
  | 'EMPTY_INPUT'
  | 'MALFORMED_INPUT'
  | 'AUDIT_INVARIANT_FAILED';

export type CutoverDecision = 'PROMOTE' | 'HOLD_ROLLBACK' | 'DEGRADED_HOLD';

export class CutoverIntegrationError extends Error {
  constructor(
    public readonly code: CutoverErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'CutoverIntegrationError';
  }
}

export interface CutoverRecord {
  recordId: string;
  legacyDigest: string;
  targetDigest: string;
  amountCents: number;
}

export interface CutoverBatchInput {
  phaseId: string;
  canaryWeightBps: number;
  maxMismatchBps: number;
  circuitBreakerThreshold: number;
  records: readonly CutoverRecord[];
}

export interface UpstreamAgencyResponse {
  ok: boolean;
  agencyRef?: string;
  reason?: string;
}

export interface UpstreamAgencyClient {
  checkStatus: (recordId: string) => Promise<UpstreamAgencyResponse>;
}

export interface CutoverEvaluationResult {
  phaseId: string;
  canaryWeightBps: number;
  totalRecords: number;
  matchedCount: number;
  mismatchedCount: number;
  fallbackCount: number;
  mismatchBps: number;
  circuitOpen: boolean;
  decision: CutoverDecision;
  auditDigest: string;
  sanitizedErrors: string[];
}

const SECRET_RE =
  /(?:https?:\/\/[^\s?]+\?[^\s]*?(?:token|key|secret|password)=[^\s&]+|(?:token|bearer|secret|password)[=:\s]+[^\s&]+)/gi;

function redactSecrets(raw: string): string {
  return raw.replace(SECRET_RE, '[REDACTED]');
}

function isBpsInt(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 10000;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function validateBatch(batch: CutoverBatchInput, client: UpstreamAgencyClient): void {
  if (!batch || !client || typeof client.checkStatus !== 'function') {
    throw new CutoverIntegrationError('EMPTY_INPUT', 'batch and upstream agency client are required');
  }
  if (typeof batch.phaseId !== 'string' || !batch.phaseId.trim()) {
    throw new CutoverIntegrationError('EMPTY_INPUT', 'phaseId must be a non-empty string');
  }
  if (!Array.isArray(batch.records) || batch.records.length === 0) {
    throw new CutoverIntegrationError('EMPTY_INPUT', 'records must be a non-empty array');
  }
  if (!isBpsInt(batch.canaryWeightBps) || !isBpsInt(batch.maxMismatchBps)) {
    throw new CutoverIntegrationError('MALFORMED_INPUT', 'basis-point fields must be integers in [0, 10000]');
  }
  if (!Number.isInteger(batch.circuitBreakerThreshold) || batch.circuitBreakerThreshold < 1) {
    throw new CutoverIntegrationError('MALFORMED_INPUT', 'circuitBreakerThreshold must be an integer >= 1');
  }
  const seen = new Set<string>();
  for (const rec of batch.records) {
    if (!rec || !rec.recordId?.trim() || !rec.legacyDigest?.trim() || !rec.targetDigest?.trim()) {
      throw new CutoverIntegrationError('MALFORMED_INPUT', 'every record needs non-empty id and digests');
    }
    if (!Number.isInteger(rec.amountCents) || rec.amountCents < 0) {
      throw new CutoverIntegrationError('MALFORMED_INPUT', `invalid amountCents for ${rec.recordId}`);
    }
    const id = rec.recordId.trim();
    if (seen.has(id)) {
      throw new CutoverIntegrationError('MALFORMED_INPUT', `duplicate recordId: ${id}`);
    }
    seen.add(id);
  }
}

export async function evaluatePhasedCutover(
  batch: CutoverBatchInput,
  client: UpstreamAgencyClient,
): Promise<CutoverEvaluationResult> {
  validateBatch(batch, client);

  const ordered = [...batch.records].sort((a, b) => a.recordId.localeCompare(b.recordId));
  let matchedCount = 0;
  let mismatchedCount = 0;
  let fallbackCount = 0;
  let consecutiveFailures = 0;
  let circuitOpen = false;
  const sanitizedErrors: string[] = [];
  const trail: string[] = [];

  for (const rec of ordered) {
    if (circuitOpen) {
      fallbackCount += 1;
      trail.push(`${rec.recordId}:CIRCUIT_FALLBACK`);
      continue;
    }
    try {
      const resp = await client.checkStatus(rec.recordId);
      if (!resp || resp.ok !== true) {
        consecutiveFailures += 1;
        fallbackCount += 1;
        sanitizedErrors.push(redactSecrets(resp?.reason ?? `upstream_not_ok:${rec.recordId}`));
        trail.push(`${rec.recordId}:DEGRADED`);
        if (consecutiveFailures >= batch.circuitBreakerThreshold) {
          circuitOpen = true;
        }
        continue;
      }
      consecutiveFailures = 0;
      if (rec.legacyDigest === rec.targetDigest) {
        matchedCount += 1;
        trail.push(`${rec.recordId}:MATCH:${rec.amountCents}`);
      } else {
        mismatchedCount += 1;
        trail.push(`${rec.recordId}:MISMATCH:${rec.amountCents}`);
      }
    } catch (err) {
      consecutiveFailures += 1;
      fallbackCount += 1;
      const msg = err instanceof Error ? err.message : String(err);
      sanitizedErrors.push(redactSecrets(msg));
      trail.push(`${rec.recordId}:ERROR_FALLBACK`);
      if (consecutiveFailures >= batch.circuitBreakerThreshold) {
        circuitOpen = true;
      }
    }
  }

  const totalRecords = ordered.length;
  if (matchedCount + mismatchedCount + fallbackCount !== totalRecords) {
    throw new CutoverIntegrationError('AUDIT_INVARIANT_FAILED', 'record conservation check failed');
  }

  const mismatchBps = Math.round((mismatchedCount * 10000) / totalRecords);
  let decision: CutoverDecision = 'PROMOTE';
  if (mismatchBps > batch.maxMismatchBps) {
    decision = 'HOLD_ROLLBACK';
  } else if (circuitOpen || fallbackCount > 0) {
    decision = 'DEGRADED_HOLD';
  }

  const phaseId = batch.phaseId.trim();
  const auditDigest = fnv1aHex(
    `${phaseId}|${batch.canaryWeightBps}|${decision}|${mismatchBps}|${trail.join(';')}`,
  );

  return {
    phaseId,
    canaryWeightBps: batch.canaryWeightBps,
    totalRecords,
    matchedCount,
    mismatchedCount,
    fallbackCount,
    mismatchBps,
    circuitOpen,
    decision,
    auditDigest,
    sanitizedErrors,
  };
}
