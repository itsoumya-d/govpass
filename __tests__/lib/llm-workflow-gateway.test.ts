import {
  GatewayPolicy,
  LlmGatewayError,
  LlmWorkflowGateway,
  LlmWorkflowRequest,
} from '../../lib/llm-workflow-gateway';

describe('LlmWorkflowGateway', () => {
  const basePolicy: GatewayPolicy = {
    allowedRoles: ['engineer', 'analyst'],
    allowedFeatures: ['summarization', 'workflow_automation'],
    maxPromptChars: 200,
    maxTokensCeiling: 500,
    rateLimitPerMinute: 2,
  };

  const makeReq = (overrides: Partial<LlmWorkflowRequest> = {}): LlmWorkflowRequest => ({
    requestId: 'req-1',
    userId: 'user-42',
    role: 'engineer',
    feature: 'summarization',
    prompt: 'Summarize weekly deployment metrics cleanly.',
    maxTokens: 200,
    cacheTtlMs: 30_000,
    ...overrides,
  });

  it('1. normal case: serves authorized request and returns cache hit on repeat', async () => {
    let calls = 0;
    const gw = new LlmWorkflowGateway(basePolicy, async () => {
      calls += 1;
      return { model: 'primary-v1', content: 'Summary ready.', tokensUsed: 42 };
    });

    const first = await gw.execute(makeReq(), 100_000);
    const second = await gw.execute(makeReq({ requestId: 'req-2' }), 105_000);

    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(second.content).toBe('Summary ready.');
    expect(calls).toBe(1);
  });

  it('2. empty input: rejects blank prompt or userId cleanly', async () => {
    const gw = new LlmWorkflowGateway(basePolicy, async () => ({
      model: 'm',
      content: 'ok',
      tokensUsed: 1,
    }));

    await expect(gw.execute(makeReq({ prompt: '   ' }), 100_000)).rejects.toThrow(LlmGatewayError);
    await expect(gw.execute(makeReq({ userId: '' }), 100_000)).rejects.toThrow(LlmGatewayError);
  });

  it('3. malformed input: rejects invalid policy, negative tokens, or unauthorized role', async () => {
    expect(
      () =>
        new LlmWorkflowGateway(
          { ...basePolicy, maxTokensCeiling: 0 },
          async () => ({ model: 'm', content: 'x', tokensUsed: 1 }),
        ),
    ).toThrow(LlmGatewayError);

    const gw = new LlmWorkflowGateway(basePolicy, async () => ({
      model: 'm',
      content: 'x',
      tokensUsed: 1,
    }));

    await expect(gw.execute(makeReq({ maxTokens: 0 }), 100_000)).rejects.toThrow(LlmGatewayError);
    await expect(gw.execute(makeReq({ role: 'guest' }), 100_000)).rejects.toThrow(
      /not permitted/,
    );
  });

  it('4. boundary values: enforces exact prompt length, token ceiling, and per-minute rate cap', async () => {
    const gw = new LlmWorkflowGateway(basePolicy, async () => ({
      model: 'm',
      content: 'ok',
      tokensUsed: 10,
    }));

    await expect(
      gw.execute(makeReq({ prompt: 'a'.repeat(200), maxTokens: 500 }), 100_000),
    ).resolves.toBeTruthy();

    await expect(
      gw.execute(makeReq({ requestId: 'r-len', prompt: 'a'.repeat(201) }), 101_000),
    ).rejects.toThrow(/exceeds ceiling/);

    await gw.execute(makeReq({ requestId: 'r-2', prompt: 'unique prompt two' }), 102_000);
    await expect(
      gw.execute(makeReq({ requestId: 'r-3', prompt: 'unique prompt three' }), 103_000),
    ).rejects.toThrow(/Rate limit/);
  });

  it('5. dependency failure: falls back cleanly on primary timeout and errors if all providers fail', async () => {
    const gwFallback = new LlmWorkflowGateway(
      basePolicy,
      async () => {
        throw new Error('primary timeout 504');
      },
      async () => ({ model: 'backup-v1', content: 'Fallback response', tokensUsed: 18 }),
    );
    const fb = await gwFallback.execute(makeReq(), 100_000);
    expect(fb.fallbackUsed).toBe(true);
    expect(fb.model).toBe('backup-v1');

    const gwBroken = new LlmWorkflowGateway(
      basePolicy,
      async () => {
        throw new Error('upstream 503');
      },
      async () => {
        throw new Error('backup 500');
      },
    );
    await expect(gwBroken.execute(makeReq(), 100_000)).rejects.toThrow(/All LLM providers failed/);
  });

  it('6. invariant: rejects provider over-budget tokens and isolates cache across users', async () => {
    let calls = 0;
    const gw = new LlmWorkflowGateway(basePolicy, async (req) => {
      calls += 1;
      if (req.userId === 'bad-budget') {
        return { model: 'm', content: 'overflow', tokensUsed: req.maxTokens + 1 };
      }
      return { model: 'm', content: `for:${req.userId}`, tokensUsed: 25 };
    });

    const a = await gw.execute(makeReq({ userId: 'alice', idempotencyKey: 'k1' }), 100_000);
    const b = await gw.execute(makeReq({ userId: 'bob', idempotencyKey: 'k1' }), 101_000);
    expect(a.content).toBe('for:alice');
    expect(b.content).toBe('for:bob');
    expect(b.cacheHit).toBe(false);
    expect(calls).toBe(2);

    await expect(
      gw.execute(makeReq({ userId: 'bad-budget', maxTokens: 50 }), 102_000),
    ).rejects.toThrow(/exceeded requested maxTokens/);
  });
});
