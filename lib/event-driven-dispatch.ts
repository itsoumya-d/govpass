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

export type RoutedEventHandler = (event: ServiceEventEnvelope) => Promise<unknown>;

export interface EventRouterConfig {
  serviceName: string;
  maxRetries: number;
  maxPayloadBytes: number;
  routes: Record<string, RoutedEventHandler>;
  fallback?: RoutedEventHandler;
  idempotencyLookup?: (key: string) => Promise<DispatchReceipt | null>;
}

export interface EventRouter {
  config: EventRouterConfig;
  pipelines: Map<string, EventDispatchPipeline>;
  dlq: DeadLetterEntry[];
}

export interface EventTypeSummary {
  eventType: string;
  delivered: number;
  deduped: number;
  dlq: number;
  total: number;
}

export interface EventRouterSummary {
  byEventType: EventTypeSummary[];
  total: number;
  delivered: number;
  deduped: number;
  dlq: number;
}

export interface RoutingEvalSummary {
  total: number;
  passed: number;
  score: number;
  delivered: number;
  deduped: number;
  dlq: number;
  rejected: number;
}

function assertRoutePattern(pattern: string): void {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) {
    throw new EventValidationError('route pattern must be a non-empty string');
  }
  const p = pattern.trim();
  const starCount = p.split('*').length - 1;
  if (starCount === 0) return;
  if (starCount === 1 && (p === '*' || p.endsWith('.*'))) return;
  throw new EventValidationError(`invalid route pattern ${pattern}: wildcard must be a single trailing ".*"`);
}

export function createEventRouter(config: EventRouterConfig): EventRouter {
  if (!config || typeof config !== 'object') throw new EventValidationError('router config is required');
  assertNonEmptyText(config.serviceName, 'serviceName');
  if (!Number.isInteger(config.maxRetries) || config.maxRetries < 0) {
    throw new EventValidationError('maxRetries must be an integer >= 0');
  }
  if (!Number.isInteger(config.maxPayloadBytes) || config.maxPayloadBytes <= 0) {
    throw new EventValidationError('maxPayloadBytes must be an integer > 0');
  }
  if (!config.routes || typeof config.routes !== 'object' || Array.isArray(config.routes)) {
    throw new EventValidationError('routes must be an object mapping event types to handlers');
  }
  const entries = Object.entries(config.routes);
  if (entries.length === 0 && typeof config.fallback !== 'function') {
    throw new EventValidationError('at least one route or a fallback handler is required');
  }
  for (const [pattern, handler] of entries) {
    assertRoutePattern(pattern);
    if (typeof handler !== 'function') {
      throw new EventValidationError(`handler for route ${pattern} must be a function`);
    }
  }
  if (config.fallback !== undefined && typeof config.fallback !== 'function') {
    throw new EventValidationError('fallback handler must be a function');
  }
  return { config, pipelines: new Map(), dlq: [] };
}

function resolveRoute(
  router: EventRouter,
  eventType: string,
): { key: string; handler: RoutedEventHandler } | null {
  const routes = router.config.routes;
  const exact = routes[eventType];
  if (exact) return { key: eventType, handler: exact };

  const prefixLength = (pattern: string): number => (pattern === '*' ? 0 : pattern.length - 1);
  const candidates = Object.entries(routes)
    .filter(([pattern]) => pattern === '*'
      || (pattern.endsWith('.*')
        && eventType.startsWith(pattern.slice(0, -1))
        && eventType.length > pattern.length - 1))
    .sort((a, b) => prefixLength(b[0]) - prefixLength(a[0]));
  if (candidates.length > 0) return { key: candidates[0][0], handler: candidates[0][1] };

  if (router.config.fallback) return { key: '__fallback__', handler: router.config.fallback };
  return null;
}

function pipelineForRoute(
  router: EventRouter,
  key: string,
  handler: RoutedEventHandler,
): EventDispatchPipeline {
  const existing = router.pipelines.get(key);
  if (existing) return existing;
  const pipeline = createEventDispatchPipeline({
    serviceName: `${router.config.serviceName}:${key}`,
    maxRetries: router.config.maxRetries,
    maxPayloadBytes: router.config.maxPayloadBytes,
    handler,
    idempotencyLookup: router.config.idempotencyLookup,
  });
  router.pipelines.set(key, pipeline);
  return pipeline;
}

export async function dispatchRoutedEvent(
  router: EventRouter,
  envelope: ServiceEventEnvelope,
): Promise<DispatchReceipt> {
  if (!router || !router.config) throw new EventValidationError('event router is required');
  if (!envelope || typeof envelope !== 'object') throw new EventValidationError('event envelope is required');
  const eventId = assertNonEmptyText(envelope.eventId, 'eventId');
  const eventType = assertNonEmptyText(envelope.eventType, 'eventType');
  const idempotencyKey = assertNonEmptyText(envelope.idempotencyKey, 'idempotencyKey');
  const correlationId = assertNonEmptyText(envelope.correlationId, 'correlationId');
  assertCleanPayload(envelope.payload, router.config.maxPayloadBytes);

  const route = resolveRoute(router, eventType);
  if (!route) {
    const reason = `no route for event type ${eventType}`;
    router.dlq.push({ event: envelope, attempts: 0, reason });
    return {
      eventId, eventType, idempotencyKey, correlationId,
      status: 'dlq', deduped: false, attempts: 0, dlqReason: reason,
    };
  }
  return dispatchServiceEvent(pipelineForRoute(router, route.key, route.handler), envelope);
}

export function summarizeEventRouter(router: EventRouter): EventRouterSummary {
  const byType = new Map<string, EventTypeSummary>();
  const ensure = (eventType: string): EventTypeSummary => {
    const existing = byType.get(eventType);
    if (existing) return existing;
    const created: EventTypeSummary = { eventType, delivered: 0, deduped: 0, dlq: 0, total: 0 };
    byType.set(eventType, created);
    return created;
  };

  for (const pipeline of router.pipelines.values()) {
    for (const receipt of pipeline.receipts.values()) {
      const summary = ensure(receipt.eventType);
      summary.total += 1;
      if (receipt.status === 'delivered') summary.delivered += 1;
      if (receipt.status === 'deduped') summary.deduped += 1;
      if (receipt.status === 'dlq') summary.dlq += 1;
    }
  }
  for (const entry of router.dlq) {
    const summary = ensure(entry.event.eventType);
    summary.dlq += 1;
    summary.total += 1;
  }

  const byEventType = [...byType.values()].sort((a, b) => a.eventType.localeCompare(b.eventType));
  return {
    byEventType,
    total: byEventType.reduce((n, s) => n + s.total, 0),
    delivered: byEventType.reduce((n, s) => n + s.delivered, 0),
    deduped: byEventType.reduce((n, s) => n + s.deduped, 0),
    dlq: byEventType.reduce((n, s) => n + s.dlq, 0),
  };
}

export async function benchmarkEventRouting(): Promise<{
  before: RoutingEvalSummary;
  after: RoutingEvalSummary;
}> {
  const mk = (id: string, type: string, key: string, payload: Record<string, unknown>): ServiceEventEnvelope => ({
    eventId: id, eventType: type, idempotencyKey: key, correlationId: `c-${key}`, payload,
  });
  const cases: Array<{ env: ServiceEventEnvelope; fails?: number; reject?: boolean; status?: string }> = [
    { env: mk('e1', 'claim.created', 'rk1', { id: 1 }), status: 'delivered' },
    { env: mk('e2', 'claim.created', 'rk1', { id: 1 }), status: 'deduped' },
    { env: mk('e3', 'claim.updated', 'rk3', { id: 3 }), status: 'delivered' },
    { env: mk('e4', 'audit.run', 'rk4', { step: 4 }), fails: 1, status: 'delivered' },
    { env: mk('e5', 'audit.run', 'rk5', { step: 5 }), fails: 9, status: 'dlq' },
    { env: mk('e6', 'other.type', 'rk6', { ok: true }), status: 'delivered' },
    { env: mk('e7', 'claim.created', 'rk7', { tok: 'sk-test-1234567890' }), reject: true },
    { env: mk('e8', '', 'rk8', {}), reject: true },
    { env: mk('e9', 'claim.', 'rk9', { ok: true }), status: 'delivered' },
    { env: mk('e10', 'notify.send', 'rk10', { ok: true }), status: 'delivered' },
  ];

  const beforePassed = cases.filter((c) => !c.reject && !c.fails && c.status === 'delivered').length;
  const failPlan = new Map<string, number>([['e4', 1], ['e5', 9]]);
  const tracker = new Map<string, number>();
  const handler: RoutedEventHandler = async (evt) => {
    const count = (tracker.get(evt.eventId) ?? 0) + 1;
    tracker.set(evt.eventId, count);
    const fails = failPlan.get(evt.eventId) ?? 0;
    if (count <= fails) throw new Error('simulated transient 503');
    return { ok: true };
  };
  const router = createEventRouter({
    serviceName: 'eval-router',
    maxRetries: 2,
    maxPayloadBytes: 256,
    routes: { 'claim.created': handler, 'claim.*': handler, 'audit.run': handler },
    fallback: handler,
  });

  let delivered = 0, deduped = 0, dlq = 0, rejected = 0, afterPassed = 0;
  for (const c of cases) {
    try {
      const res = await dispatchRoutedEvent(router, c.env);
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
