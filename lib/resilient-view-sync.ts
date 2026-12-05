export type AsyncViewPhase = 'loading' | 'empty' | 'offline' | 'error' | 'ready';

export type SyncErrorCode =
  | 'EMPTY_KEY'
  | 'MALFORMED_PAYLOAD'
  | 'OFFLINE'
  | 'TRANSIENT_FAILURE'
  | 'PERMANENT_FAILURE';

export class ResilientSyncError extends Error {
  constructor(
    public readonly code: SyncErrorCode,
    message: string,
    public readonly retryable: boolean,
    public readonly status?: number,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'ResilientSyncError';
  }
}

export type AsyncViewState<T> =
  | { phase: 'loading'; data: T[]; stale: boolean; queuedCount: number }
  | { phase: 'empty'; data: []; stale: false; queuedCount: number; message: string }
  | { phase: 'offline'; data: T[]; stale: boolean; queuedCount: number; reason: string; retryable: true }
  | { phase: 'error'; data: T[]; stale: boolean; queuedCount: number; error: ResilientSyncError }
  | { phase: 'ready'; data: T[]; stale: false; queuedCount: number; attempts: number };

export interface ResilientFetchOptions<T> {
  key: string;
  fetcher: () => Promise<unknown>;
  validateItem: (raw: unknown) => T | null;
  isOnline: () => Promise<boolean>;
  maxRetries?: number;
  previousData?: T[];
  queuedCount?: number;
  emptyMessage?: string;
}

export function classifyFetchFailure(err: unknown, online: boolean): ResilientSyncError {
  if (!online) return new ResilientSyncError('OFFLINE', 'No internet connection', true);
  if (err instanceof ResilientSyncError) return err;
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : undefined;
  const msg = err instanceof Error ? err.message : String(err ?? 'Unknown fetch failure');
  if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
    return new ResilientSyncError('PERMANENT_FAILURE', msg, false, status);
  }
  const retryable = status === 429 || (status !== undefined && status >= 500) || /timeout|network|fetch|unavailable/i.test(msg);
  return new ResilientSyncError(retryable ? 'TRANSIENT_FAILURE' : 'PERMANENT_FAILURE', msg, retryable, status);
}

export async function fetchWithRecoveryState<T>(options: ResilientFetchOptions<T>): Promise<AsyncViewState<T>> {
  const key = options.key?.trim();
  if (!key) throw new ResilientSyncError('EMPTY_KEY', 'Resource key must be non-empty', false);
  const prev = options.previousData ?? [];
  const queued = options.queuedCount ?? 0;
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
  if (!(await options.isOnline())) {
    return { phase: 'offline', data: prev, stale: prev.length > 0, queuedCount: queued, reason: 'No internet connection', retryable: true };
  }

  let attempts = 0;
  while (attempts <= maxRetries) {
    attempts += 1;
    try {
      const raw = await options.fetcher();
      if (!Array.isArray(raw)) throw new ResilientSyncError('MALFORMED_PAYLOAD', `Expected array response for ${key}`, false);
      const data: T[] = [];
      for (let i = 0; i < raw.length; i += 1) {
        const parsed = options.validateItem(raw[i]);
        if (parsed === null) throw new ResilientSyncError('MALFORMED_PAYLOAD', `Invalid record at index ${i} for ${key}`, false);
        data.push(parsed);
      }
      if (data.length === 0) {
        return { phase: 'empty', data: [], stale: false, queuedCount: queued, message: options.emptyMessage ?? 'No records available yet' };
      }
      return { phase: 'ready', data, stale: false, queuedCount: queued, attempts };
    } catch (err) {
      const classified = classifyFetchFailure(err, await options.isOnline());
      if (!classified.retryable || attempts > maxRetries) {
        return classified.code === 'OFFLINE'
          ? { phase: 'offline', data: prev, stale: prev.length > 0, queuedCount: queued, reason: classified.message, retryable: true }
          : { phase: 'error', data: prev, stale: prev.length > 0, queuedCount: queued, error: classified };
      }
    }
  }
  return { phase: 'error', data: prev, stale: prev.length > 0, queuedCount: queued, error: new ResilientSyncError('TRANSIENT_FAILURE', 'Exhausted retries', true) };
}

export interface QueuedMutation<P> { idempotencyKey: string; payload: P; attempts: number; lastError?: string; }

export class IdempotentRecoveryQueue<P> {
  private pending = new Map<string, QueuedMutation<P>>();
  private syncedKeys = new Set<string>();
  private deadLetter = new Map<string, QueuedMutation<P>>();

  enqueue(idempotencyKey: string, payload: P): boolean {
    const key = idempotencyKey?.trim();
    if (!key) throw new ResilientSyncError('EMPTY_KEY', 'idempotencyKey must be non-empty', false);
    if (this.pending.has(key) || this.syncedKeys.has(key) || this.deadLetter.has(key)) return false;
    this.pending.set(key, { idempotencyKey: key, payload, attempts: 0 });
    return true;
  }

  async flush(send: (item: QueuedMutation<P>) => Promise<void>, isOnline: () => Promise<boolean>, maxAttempts = 3) {
    if (!(await isOnline()) || this.pending.size === 0) {
      return { synced: 0, deferred: this.pending.size, deadLettered: 0 };
    }
    let synced = 0, deferred = 0, deadLettered = 0;
    for (const [key, item] of [...this.pending.entries()]) {
      try {
        await send(item);
        this.pending.delete(key);
        this.syncedKeys.add(key);
        synced += 1;
      } catch (err) {
        const classified = classifyFetchFailure(err, await isOnline());
        item.attempts += 1;
        item.lastError = classified.message;
        if (!classified.retryable || item.attempts >= maxAttempts) {
          this.pending.delete(key);
          this.deadLetter.set(key, item);
          deadLettered += 1;
        } else deferred += 1;
      }
    }
    return { synced, deferred, deadLettered };
  }

  snapshot() {
    return { pending: [...this.pending.values()], syncedKeys: [...this.syncedKeys], deadLetter: [...this.deadLetter.values()] };
  }
}
