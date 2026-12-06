import {
  benchmarkEventDispatch,
  benchmarkEventRouting,
  createEventDispatchPipeline,
  createEventRouter,
  dispatchRoutedEvent,
  dispatchServiceEvent,
  EventTransportDependencyError,
  EventValidationError,
  summarizeEventRouter,
} from '../../lib/event-driven-dispatch';

describe('Event-Driven Microservice & API Dispatch Engine', () => {
  it('1. normal case: dispatches typed event once, records receipt, and deduplicates replay by idempotencyKey', async () => {
    let calls = 0;
    const pipeline = createEventDispatchPipeline({
      serviceName: 'intake-events', maxRetries: 2, maxPayloadBytes: 2048,
      handler: async (evt) => { calls += 1; return { status: 'accepted', ref: evt.eventId }; },
    });
    const first = await dispatchServiceEvent(pipeline, {
      eventId: 'evt-101', eventType: 'workflow.audit.requested', idempotencyKey: 'idem-101',
      correlationId: 'corr-101', payload: { accountId: 'acc-9', action: 'verify' },
    });
    expect(first.status).toBe('delivered');
    expect(first.deduped).toBe(false);
    expect(first.attempts).toBe(1);
    expect(calls).toBe(1);

    const replay = await dispatchServiceEvent(pipeline, {
      eventId: 'evt-101-dup', eventType: 'workflow.audit.requested', idempotencyKey: 'idem-101',
      correlationId: 'corr-101', payload: { accountId: 'acc-9', action: 'verify' },
    });
    expect(replay.status).toBe('deduped');
    expect(replay.deduped).toBe(true);
    expect(calls).toBe(1);
  });

  it('2. empty input: rejects empty serviceName, eventId, eventType, and idempotencyKey', async () => {
    expect(typeof EventValidationError).toBe('function');
    expect(() => createEventDispatchPipeline({ serviceName: '  ', maxRetries: 1, maxPayloadBytes: 1024, handler: async () => ({}) })).toThrow(EventValidationError);
    const pipeline = createEventDispatchPipeline({ serviceName: 'claims-bus', maxRetries: 1, maxPayloadBytes: 1024, handler: async () => ({}) });
    await expect(dispatchServiceEvent(pipeline, { eventId: '', eventType: 'workflow.audit', idempotencyKey: 'k1', correlationId: 'c1', payload: {} })).rejects.toThrow(EventValidationError);
    await expect(dispatchServiceEvent(pipeline, { eventId: 'e1', eventType: 'workflow.audit', idempotencyKey: ' ', correlationId: 'c1', payload: {} })).rejects.toThrow(EventValidationError);
  });

  it('3. malformed input: rejects secret-bearing payloads, negative retries, and invalid payload shapes', async () => {
    expect(() => createEventDispatchPipeline({ serviceName: 'claims-bus', maxRetries: -1, maxPayloadBytes: 1024, handler: async () => ({}) })).toThrow(EventValidationError);
    const pipeline = createEventDispatchPipeline({ serviceName: 'claims-bus', maxRetries: 1, maxPayloadBytes: 1024, handler: async () => ({}) });
    await expect(dispatchServiceEvent(pipeline, {
      eventId: 'e-sec', eventType: 'api.webhook', idempotencyKey: 'k-sec', correlationId: 'c-sec', payload: { token: 'sk-live-1234567890abcdef' },
    })).rejects.toThrow(EventValidationError);
  });

  it('4. boundary value: honors exact maxRetries and maxPayloadBytes limits', async () => {
    let attemptCount = 0;
    const pipeline = createEventDispatchPipeline({
      serviceName: 'retry-svc', maxRetries: 2, maxPayloadBytes: 120,
      handler: async () => { attemptCount += 1; if (attemptCount < 3) throw new Error('transient 503'); return { ok: true }; },
    });
    const exactPass = await dispatchServiceEvent(pipeline, {
      eventId: 'evt-retry-ok', eventType: 'queue.job', idempotencyKey: 'idem-retry-ok', correlationId: 'corr-1', payload: { msg: 'x'.repeat(100) },
    });
    expect(exactPass.status).toBe('delivered');
    expect(exactPass.attempts).toBe(3);

    await expect(dispatchServiceEvent(pipeline, {
      eventId: 'evt-too-big', eventType: 'queue.job', idempotencyKey: 'idem-too-big', correlationId: 'corr-2', payload: { msg: 'x'.repeat(200) },
    })).rejects.toThrow(EventValidationError);
  });

  it('5. dependency failure: idempotency store error throws EventTransportDependencyError and exhausts retries to DLQ cleanly', async () => {
    expect(typeof EventTransportDependencyError).toBe('function');
    const failingStore = createEventDispatchPipeline({
      serviceName: 'ledger-svc', maxRetries: 1, maxPayloadBytes: 1024,
      idempotencyLookup: async () => { throw new Error('DynamoDB connection timeout'); },
      handler: async () => ({ ok: true }),
    });
    await expect(dispatchServiceEvent(failingStore, {
      eventId: 'evt-store-fail', eventType: 'ledger.write', idempotencyKey: 'idem-store-fail', correlationId: 'corr-store', payload: { amount: 50 },
    })).rejects.toThrow(EventTransportDependencyError);

    const dlqPipeline = createEventDispatchPipeline({
      serviceName: 'dlq-svc', maxRetries: 1, maxPayloadBytes: 1024,
      handler: async () => { throw new Error('SQS downstream unavailable'); },
    });
    const dlqRes = await dispatchServiceEvent(dlqPipeline, {
      eventId: 'evt-dlq', eventType: 'ledger.write', idempotencyKey: 'idem-dlq', correlationId: 'corr-dlq', payload: { amount: 75 },
    });
    expect(dlqRes.status).toBe('dlq');
    expect(dlqRes.attempts).toBe(2);
    expect(dlqPipeline.dlq.length).toBe(1);
  });

  it('6. invariant property and fixed 12-case eval: dispatch ledger conservation and before < after score', async () => {
    const evalResult = await benchmarkEventDispatch();
    expect(evalResult.before.total).toBe(12);
    expect(evalResult.after.total).toBe(12);
    expect(evalResult.before.passed).toBeLessThan(evalResult.after.passed);
    expect(evalResult.after.passed).toBe(12);
    expect(evalResult.after.score).toBe(1);
    expect(evalResult.after.delivered + evalResult.after.deduped + evalResult.after.dlq).toBe(evalResult.after.total - evalResult.after.rejected);
  });
});

describe('Event Router for Serverless Integrations', () => {
  const evt = (eventId: string, eventType: string, idempotencyKey: string, payload: Record<string, unknown> = { ok: true }) => ({
    eventId, eventType, idempotencyKey, correlationId: `corr-${idempotencyKey}`, payload,
  });

  it('1. normal case: exact route wins over wildcard, fallback catches the rest, summary counts by type', async () => {
    const hits: Record<string, number> = { exact: 0, wildcard: 0, fallback: 0 };
    const router = createEventRouter({
      serviceName: 'intake-router', maxRetries: 1, maxPayloadBytes: 2048,
      routes: {
        'claim.created': async () => { hits.exact += 1; return { ok: true }; },
        'claim.*': async () => { hits.wildcard += 1; return { ok: true }; },
      },
      fallback: async () => { hits.fallback += 1; return { ok: true }; },
    });

    expect((await dispatchRoutedEvent(router, evt('r1', 'claim.created', 'rk1'))).status).toBe('delivered');
    expect((await dispatchRoutedEvent(router, evt('r2', 'claim.updated', 'rk2'))).status).toBe('delivered');
    expect((await dispatchRoutedEvent(router, evt('r3', 'other.type', 'rk3'))).status).toBe('delivered');
    expect(hits).toEqual({ exact: 1, wildcard: 1, fallback: 1 });

    const summary = summarizeEventRouter(router);
    expect(summary.total).toBe(3);
    expect(summary.delivered).toBe(3);
    expect(summary.byEventType.map((s) => s.eventType)).toEqual(['claim.created', 'claim.updated', 'other.type']);
  });

  it('2. empty input: rejects empty routes without fallback, empty eventType, and blank patterns', async () => {
    expect(() => createEventRouter({ serviceName: 'r', maxRetries: 1, maxPayloadBytes: 1024, routes: {} }))
      .toThrow(EventValidationError);
    expect(() => createEventRouter({ serviceName: 'r', maxRetries: 1, maxPayloadBytes: 1024, routes: { '  ': async () => ({}) } }))
      .toThrow(EventValidationError);

    const router = createEventRouter({
      serviceName: 'r', maxRetries: 1, maxPayloadBytes: 1024,
      routes: { 'claim.created': async () => ({ ok: true }) },
    });
    await expect(dispatchRoutedEvent(router, evt('r-empty', '', 'rk-empty'))).rejects.toThrow(EventValidationError);
  });

  it('3. malformed input: rejects mid-pattern wildcards and non-function handlers; unrouted events go to DLQ', async () => {
    expect(() => createEventRouter({
      serviceName: 'r', maxRetries: 1, maxPayloadBytes: 1024,
      routes: { 'claim.*.created': async () => ({}) },
    })).toThrow(EventValidationError);
    expect(() => createEventRouter({
      serviceName: 'r', maxRetries: 1, maxPayloadBytes: 1024,
      routes: { 'claim.created': ('not-a-function' as unknown as () => Promise<unknown>) },
    })).toThrow(EventValidationError);

    const router = createEventRouter({
      serviceName: 'r', maxRetries: 1, maxPayloadBytes: 1024,
      routes: { 'claim.created': async () => ({ ok: true }) },
    });
    const unrouted = await dispatchRoutedEvent(router, evt('r4', 'unknown.type', 'rk4'));
    expect(unrouted.status).toBe('dlq');
    expect(unrouted.attempts).toBe(0);
    expect(unrouted.dlqReason).toContain('unknown.type');
    expect(router.dlq).toHaveLength(1);
    expect(summarizeEventRouter(router).dlq).toBe(1);
  });

  it('4. boundary value: retry limit is honored through the router and an empty wildcard suffix does not match', async () => {
    let attempts = 0;
    const router = createEventRouter({
      serviceName: 'retry-router', maxRetries: 2, maxPayloadBytes: 1024,
      routes: {
        'claim.*': async () => { attempts += 1; if (attempts < 3) throw new Error('transient 503'); return { ok: true }; },
      },
      fallback: async () => ({ ok: true }),
    });

    const retried = await dispatchRoutedEvent(router, evt('r5', 'claim.updated', 'rk5'));
    expect(retried.status).toBe('delivered');
    expect(retried.attempts).toBe(3);

    // "claim." has an empty suffix after the prefix, so it must fall through to the fallback.
    const boundary = await dispatchRoutedEvent(router, evt('r6', 'claim.', 'rk6'));
    expect(boundary.status).toBe('delivered');
    expect(attempts).toBe(3);
  });

  it('5. dependency failure: failing routed handler exhausts to DLQ and a failing idempotency store surfaces', async () => {
    const router = createEventRouter({
      serviceName: 'dlq-router', maxRetries: 1, maxPayloadBytes: 1024,
      routes: { 'ledger.write': async () => { throw new Error('downstream unavailable'); } },
    });
    const res = await dispatchRoutedEvent(router, evt('r7', 'ledger.write', 'rk7'));
    expect(res.status).toBe('dlq');
    expect(res.attempts).toBe(2);

    const failingStore = createEventDispatchPipeline({
      serviceName: 'store-router-check', maxRetries: 0, maxPayloadBytes: 1024,
      idempotencyLookup: async () => { throw new Error('store timeout'); },
      handler: async () => ({ ok: true }),
    });
    await expect(dispatchServiceEvent(failingStore, evt('r8', 'ledger.write', 'rk8'))).rejects.toThrow(EventTransportDependencyError);
  });

  it('6. invariant property and fixed 10-case routing eval: route summary conserves totals and after beats before', async () => {
    const evalResult = await benchmarkEventRouting();
    expect(evalResult.before.total).toBe(10);
    expect(evalResult.after.total).toBe(10);
    expect(evalResult.before.passed).toBeLessThan(evalResult.after.passed);
    expect(evalResult.after.passed).toBe(10);
    expect(evalResult.after.score).toBe(1);
    expect(evalResult.after.delivered + evalResult.after.deduped + evalResult.after.dlq + evalResult.after.rejected).toBe(10);
  });
});
