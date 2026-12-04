import {
  benchmarkEventDispatch,
  createEventDispatchPipeline,
  dispatchServiceEvent,
  EventTransportDependencyError,
  EventValidationError,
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
