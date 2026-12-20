/**
 * Offline/Online Mobile Mutation Sync & Conflict Resolution Engine
 *
 * Reconciles queued iOS/Android field mutations against server state with
 * idempotency deduplication, optimistic version checks, payload size budgets,
 * bounded retries, and deterministic conflict resolution policies.
 */

export type SyncOperation = 'create' | 'update' | 'delete';
export type ConflictPolicy = 'quarantine_manual' | 'server_wins' | 'client_wins';
export type SyncErrorCode = 'EMPTY_INPUT' | 'MALFORMED_INPUT' | 'SYNC_TRANSPORT_FAILED';

export class OfflineSyncError extends Error {
  readonly code: SyncErrorCode;

  constructor(code: SyncErrorCode, message: string) {
    super(message);
    this.name = 'OfflineSyncError';
    this.code = code;
  }
}

export interface QueuedMutation {
  mutationId: string;
  entityId: string;
  operation: SyncOperation;
  expectedVersion: number;
  clientTimestampMs: number;
  attempts: number;
  payload: Record<string, unknown>;
}

export interface ServerRecord {
  entityId: string;
  version: number;
  serverTimestampMs: number;
  data: Record<string, unknown>;
}

export interface SyncPolicyConfig {
  conflictPolicy: ConflictPolicy;
  maxAttempts: number;
  maxPayloadBytes: number;
  frameBudgetMs: number;
}

export interface SyncActionOutcome {
  mutationId: string;
  entityId: string;
  status: 'applied' | 'deduplicated' | 'conflict_quarantined' | 'dead_letter' | 'oversized';
  resolvedVersion: number;
  reason?: string;
}

export interface SyncBatchReport {
  totalIn: number;
  applied: number;
  deduplicated: number;
  quarantined: number;
  deadLettered: number;
  oversized: number;
  frameBudgetBreaches: number;
  outcomes: SyncActionOutcome[];
  batchDigest: string;
}

export type SyncTransportFn = (mutation: QueuedMutation, targetVersion: number) => Promise<{ ok: boolean; durationMs: number; newVersion: number }>;

const VALID_OPS = new Set<SyncOperation>(['create', 'update', 'delete']);
const VALID_POLICIES = new Set<ConflictPolicy>(['quarantine_manual', 'server_wins', 'client_wins']);

function stableDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function validateInputs(
  mutations: QueuedMutation[],
  config: SyncPolicyConfig
): void {
  if (!Array.isArray(mutations) || mutations.length === 0) {
    throw new OfflineSyncError('EMPTY_INPUT', 'mutations must contain at least one queued item.');
  }
  if (!config || !VALID_POLICIES.has(config.conflictPolicy)) {
    throw new OfflineSyncError('MALFORMED_INPUT', 'config.conflictPolicy is invalid.');
  }
  if (!Number.isInteger(config.maxAttempts) || config.maxAttempts < 1) {
    throw new OfflineSyncError('MALFORMED_INPUT', 'config.maxAttempts must be an integer >= 1.');
  }
  if (!Number.isInteger(config.maxPayloadBytes) || config.maxPayloadBytes < 1) {
    throw new OfflineSyncError('MALFORMED_INPUT', 'config.maxPayloadBytes must be an integer >= 1.');
  }
  if (typeof config.frameBudgetMs !== 'number' || !Number.isFinite(config.frameBudgetMs) || config.frameBudgetMs <= 0) {
    throw new OfflineSyncError('MALFORMED_INPUT', 'config.frameBudgetMs must be > 0.');
  }
}

export async function reconcileOfflineSyncBatch(
  mutations: QueuedMutation[],
  serverState: Record<string, ServerRecord>,
  config: SyncPolicyConfig,
  transport?: SyncTransportFn
): Promise<SyncBatchReport> {
  validateInputs(mutations, config);
  const seenIds = new Set<string>();
  const outcomes: SyncActionOutcome[] = [];
  const stateCopy: Record<string, ServerRecord> = {};
  for (const [k, v] of Object.entries(serverState)) {
    stateCopy[k] = { ...v, data: { ...v.data } };
  }

  let applied = 0;
  let deduplicated = 0;
  let quarantined = 0;
  let deadLettered = 0;
  let oversized = 0;
  let frameBudgetBreaches = 0;

  const sorted = [...mutations].sort(
    (a, b) => a.clientTimestampMs - b.clientTimestampMs || a.mutationId.localeCompare(b.mutationId)
  );

  for (const m of sorted) {
    if (!m.mutationId?.trim() || !m.entityId?.trim() || !VALID_OPS.has(m.operation)) {
      throw new OfflineSyncError('MALFORMED_INPUT', `Invalid mutation record '${m.mutationId}'.`);
    }
    if (!Number.isInteger(m.expectedVersion) || m.expectedVersion < 0 || !Number.isInteger(m.attempts) || m.attempts < 0) {
      throw new OfflineSyncError('MALFORMED_INPUT', `Mutation '${m.mutationId}' has invalid version or attempts.`);
    }

    if (seenIds.has(m.mutationId)) {
      deduplicated++;
      const curVer = stateCopy[m.entityId]?.version ?? m.expectedVersion;
      outcomes.push({ mutationId: m.mutationId, entityId: m.entityId, status: 'deduplicated', resolvedVersion: curVer });
      continue;
    }
    seenIds.add(m.mutationId);

    const payloadBytes = JSON.stringify(m.payload ?? {}).length;
    if (payloadBytes > config.maxPayloadBytes) {
      oversized++;
      outcomes.push({
        mutationId: m.mutationId,
        entityId: m.entityId,
        status: 'oversized',
        resolvedVersion: stateCopy[m.entityId]?.version ?? m.expectedVersion,
        reason: `PAYLOAD_TOO_LARGE:${payloadBytes}>${config.maxPayloadBytes}`,
      });
      continue;
    }

    if (m.attempts >= config.maxAttempts) {
      deadLettered++;
      outcomes.push({
        mutationId: m.mutationId,
        entityId: m.entityId,
        status: 'dead_letter',
        resolvedVersion: stateCopy[m.entityId]?.version ?? m.expectedVersion,
        reason: `MAX_ATTEMPTS_EXCEEDED:${m.attempts}>=${config.maxAttempts}`,
      });
      continue;
    }

    const current = stateCopy[m.entityId];
    const currentVersion = current?.version ?? 0;
    const hasConflict = current !== undefined && m.expectedVersion !== currentVersion;

    if (hasConflict && config.conflictPolicy === 'quarantine_manual') {
      quarantined++;
      outcomes.push({
        mutationId: m.mutationId,
        entityId: m.entityId,
        status: 'conflict_quarantined',
        resolvedVersion: currentVersion,
        reason: `VERSION_CONFLICT:expected_${m.expectedVersion}_actual_${currentVersion}`,
      });
      continue;
    }
    if (hasConflict && config.conflictPolicy === 'server_wins') {
      quarantined++;
      outcomes.push({
        mutationId: m.mutationId,
        entityId: m.entityId,
        status: 'conflict_quarantined',
        resolvedVersion: currentVersion,
        reason: `SERVER_WINS_KEPT_V${currentVersion}`,
      });
      continue;
    }

    let nextVersion = currentVersion + 1;
    if (transport) {
      let res: { ok: boolean; durationMs: number; newVersion: number };
      try {
        res = await transport(m, nextVersion);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new OfflineSyncError('SYNC_TRANSPORT_FAILED', `Transport failed for '${m.mutationId}': ${msg}`);
      }
      if (!res || !res.ok || !Number.isInteger(res.newVersion) || res.newVersion < nextVersion) {
        throw new OfflineSyncError('SYNC_TRANSPORT_FAILED', `Invalid transport response for '${m.mutationId}'.`);
      }
      if (res.durationMs > config.frameBudgetMs) {
        frameBudgetBreaches++;
      }
      nextVersion = res.newVersion;
    }

    stateCopy[m.entityId] = {
      entityId: m.entityId,
      version: nextVersion,
      serverTimestampMs: m.clientTimestampMs,
      data: { ...(current?.data ?? {}), ...m.payload },
    };
    applied++;
    outcomes.push({ mutationId: m.mutationId, entityId: m.entityId, status: 'applied', resolvedVersion: nextVersion });
  }

  const canonical = JSON.stringify({ applied, deduplicated, quarantined, deadLettered, oversized, outcomes });
  return {
    totalIn: mutations.length,
    applied,
    deduplicated,
    quarantined,
    deadLettered,
    oversized,
    frameBudgetBreaches,
    outcomes,
    batchDigest: stableDigest(canonical),
  };
}
