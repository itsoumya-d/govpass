export class EventValidationError extends Error {
  constructor(message: string) { super(message); this.name = 'EventValidationError'; }
}

export class EventTransportDependencyError extends Error {
  constructor(message: string) { super(message); this.name = 'EventTransportDependencyError'; }
}

export interface ServiceEventEnvelope {
  eventId: string;
  eventType: string;
  idempotencyKey: string;
  correlationId: string;
  payload: Record<string, unknown>;
}

export interface DispatchReceipt {
  eventId: string;
  eventType: string;
  idempotencyKey: string;
  correlationId: string;
  status: 'delivered' | 'deduped' | 'dlq';
  deduped: boolean;
  attempts: number;
  dlqReason?: string;
}

export interface DeadLetterEntry {
  event: ServiceEventEnvelope;
  attempts: number;
  reason: string;
}

export interface EventDispatchPipelineConfig {
  serviceName: string;
  maxRetries: number;
  maxPayloadBytes: number;
  handler: (event: ServiceEventEnvelope) => Promise<unknown>;
  idempotencyLookup?: (key: string) => Promise<DispatchReceipt | null>;
}

export interface EventDispatchPipeline {
  config: EventDispatchPipelineConfig;
  receipts: Map<string, DispatchReceipt>;
  dlq: DeadLetterEntry[];
}

export interface DispatchEvalSummary {
  total: number;
  passed: number;
  score: number;
  delivered: number;
  deduped: number;
  dlq: number;
  rejected: number;
}

const SECRET_VALUE_RE = /\b(?:sk-[a-zA-Z0-9_-]{8,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{10,})\b/;

function assertNonEmptyText(val: unknown, field: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new EventValidationError(`${field} must be a non-empty string`);
  }
  return val.trim();
}

function assertCleanPayload(payload: Record<string, unknown>, maxPayloadBytes: number): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new EventValidationError('payload must be a plain object');
  }
  const serialized = JSON.stringify(payload);
  if (serialized.length > maxPayloadBytes) {
    throw new EventValidationError(`payload size ${serialized.length} exceeds limit of ${maxPayloadBytes} bytes`);
  }
  if (SECRET_VALUE_RE.test(serialized)) {
    throw new EventValidationError('payload rejected: contains unredacted secret credential');
  }
}

export function createEventDispatchPipeline(config: EventDispatchPipelineConfig): EventDispatchPipeline {
  if (!config || typeof config !== 'object') throw new EventValidationError('pipeline config is required');
  assertNonEmptyText(config.serviceName, 'serviceName');
  if (!Number.isInteger(config.maxRetries) || config.maxRetries < 0) {
    throw new EventValidationError('maxRetries must be an integer >= 0');
  }
  if (!Number.isInteger(config.maxPayloadBytes) || config.maxPayloadBytes <= 0) {
    throw new EventValidationError('maxPayloadBytes must be an integer > 0');
  }
  if (typeof config.handler !== 'function') throw new EventValidationError('handler function is required');
  return { config, receipts: new Map(), dlq: [] };
}

export async function dispatchServiceEvent(
  pipeline: EventDispatchPipeline,
  envelope: ServiceEventEnvelope
): Promise<DispatchReceipt> {
  if (!envelope || typeof envelope !== 'object') throw new EventValidationError('event envelope is required');
  const eventId = assertNonEmptyText(envelope.eventId, 'eventId');
  const eventType = assertNonEmptyText(envelope.eventType, 'eventType');
  const idempotencyKey = assertNonEmptyText(envelope.idempotencyKey, 'idempotencyKey');
  const correlationId = assertNonEmptyText(envelope.correlationId, 'correlationId');
  assertCleanPayload(envelope.payload, pipeline.config.maxPayloadBytes);

  if (pipeline.config.idempotencyLookup) {
    let existing: DispatchReceipt | null = null;
    try {
      existing = await pipeline.config.idempotencyLookup(idempotencyKey);
    } catch (err) {
      throw new EventTransportDependencyError(`idempotency store failed for key ${idempotencyKey}: ${(err as Error).message}`);
    }
    if (existing) return { ...existing, status: 'deduped', deduped: true };
  }

  const cached = pipeline.receipts.get(idempotencyKey);
  if (cached) return { ...cached, status: 'deduped', deduped: true };

  const maxAttempts = pipeline.config.maxRetries + 1;
  let lastError = 'unknown transport failure';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await pipeline.config.handler(envelope);
      const receipt: DispatchReceipt = {
        eventId, eventType, idempotencyKey, correlationId,
        status: 'delivered', deduped: false, attempts: attempt,
      };
      pipeline.receipts.set(idempotencyKey, receipt);
      return receipt;
    } catch (err) {
      lastError = (err as Error).message;
    }
  }

  const dlqReceipt: DispatchReceipt = {
    eventId, eventType, idempotencyKey, correlationId,
    status: 'dlq', deduped: false, attempts: maxAttempts, dlqReason: lastError,
  };
  pipeline.receipts.set(idempotencyKey, dlqReceipt);
  pipeline.dlq.push({ event: envelope, attempts: maxAttempts, reason: lastError });
  return dlqReceipt;
}

export async function benchmarkEventDispatch(): Promise<{ before: DispatchEvalSummary; after: DispatchEvalSummary }> {
  const mk = (id: string, type: string, key: string, payload: Record<string, unknown>): ServiceEventEnvelope => ({
    eventId: id, eventType: type, idempotencyKey: key, correlationId: `c-${key}`, payload,
  });
  const cases: Array<{ env: ServiceEventEnvelope; fails?: number; reject?: boolean; status?: string }> = [
    { env: mk('e1', 'claim.created', 'k1', { id: 1 }), status: 'delivered' },
    { env: mk('e2', 'claim.created', 'k1', { id: 1 }), status: 'deduped' },
    { env: mk('e3', 'audit.run', 'k3', { step: 2 }), fails: 1, status: 'delivered' },
    { env: mk('e4', 'audit.run', 'k4', { step: 3 }), fails: 2, status: 'delivered' },
    { env: mk('e5', 'notify.send', 'k5', { ch: 'sms' }), fails: 5, status: 'dlq' },
    { env: mk('e6', 'webhook.out', 'k6', { tok: 'sk-test-1234567890' }), reject: true },
    { env: mk('e7', 'webhook.out', 'k7', { blob: 'a'.repeat(400) }), reject: true },
    { env: mk('', 'bad.evt', 'k8', {}), reject: true },
    { env: mk('e9', 'review.done', 'k9', { ok: true }), status: 'delivered' },
    { env: mk('e10', 'review.done', 'k9', { ok: true }), status: 'deduped' },
    { env: mk('e11', 'ledger.sync', 'k11', { n: 4 }), status: 'delivered' },
    { env: mk('e12', 'ledger.sync', 'k12', { auth: 'Bearer secretTokenValue123' }), reject: true },
  ];

  const beforePassed = cases.filter((c) => !c.reject && !c.fails && c.status === 'delivered').length;
  const failTracker = new Map<string, number>();
  const pipeline = createEventDispatchPipeline({
    serviceName: 'eval-bus',
    maxRetries: 2,
    maxPayloadBytes: 256,
    handler: async (evt) => {
      const target = cases.find((c) => c.env.eventId === evt.eventId);
      const count = (failTracker.get(evt.eventId) ?? 0) + 1;
      failTracker.set(evt.eventId, count);
      if (target?.fails && count <= target.fails) throw new Error('simulated transient 503');
      return { ok: true };
    },
  });

  let delivered = 0, deduped = 0, dlq = 0, rejected = 0, afterPassed = 0;
  for (const c of cases) {
    try {
      const res = await dispatchServiceEvent(pipeline, c.env);
      if (res.status === 'delivered') delivered += 1;
      if (res.status === 'deduped') deduped += 1;
      if (res.status === 'dlq') dlq += 1;
      if (!c.reject && res.status === c.status) afterPassed += 1;
    } catch {
      rejected += 1;
      if (c.reject) afterPassed += 1;
    }
  }

  return {
    before: { total: cases.length, passed: beforePassed, score: Number((beforePassed / cases.length).toFixed(4)), delivered: beforePassed, deduped: 0, dlq: 0, rejected: 0 },
    after: { total: cases.length, passed: afterPassed, score: Number((afterPassed / cases.length).toFixed(4)), delivered, deduped, dlq, rejected },
  };
}
