import {
  EdgeFunctionAiGuard,
  evaluateEdgeGuardSuite,
  type EdgeAiRequest,
  type EdgeAiHandlerDeps,
} from '../../lib/edge-function-ai-guard';

const BASE_AUTH = { userId: 'usr_101', tenantId: 'ten_sg_01', role: 'member' as const };
const REQUIRED_FIELDS = ['summary', 'confidence'];

function makeDeps(overrides: Partial<EdgeAiHandlerDeps> = {}): EdgeAiHandlerDeps {
  return {
    invokeAgent: async () => ({
      output: { summary: 'Verified document status', confidence: 0.92 },
    }),
    timeoutMs: 200,
    maxPromptChars: 200,
    requiredFields: REQUIRED_FIELDS,
    ...overrides,
  };
}

describe('EdgeFunctionAiGuard', () => {
  test('normal valid request returns ok, redacts PII in audit log, and produces ready UI state', async () => {
    const guard = new EdgeFunctionAiGuard(makeDeps());
    const req: EdgeAiRequest = {
      requestId: 'req-001',
      auth: BASE_AUTH,
      prompt: 'Summarize intake note for user@example.com with key sk-proj-SECRET1234567890',
    };
    const res = await guard.handle(req);
    expect(res.status).toBe('ok');
    expect(res.viewState).toBe('ready');
    expect(res.data).toEqual({ summary: 'Verified document status', confidence: 0.92 });
    expect(res.auditLog.redactedPrompt).not.toContain('user@example.com');
    expect(res.auditLog.redactedPrompt).not.toContain('sk-proj-SECRET1234567890');
    expect(res.auditLog.redactedPrompt).toContain('[REDACTED_EMAIL]');
    expect(res.auditLog.redactedPrompt).toContain('[REDACTED_SECRET]');
  });

  test('denies unauthenticated or missing-tenant requests by default', async () => {
    let called = false;
    const guard = new EdgeFunctionAiGuard(
      makeDeps({
        invokeAgent: async () => {
          called = true;
          return { output: { summary: 'nope', confidence: 0.5 } };
        },
      }),
    );
    const r1 = await guard.handle({ requestId: 'req-auth-1', auth: null, prompt: 'Hello' });
    const r2 = await guard.handle({
      requestId: 'req-auth-2',
      auth: { userId: 'u1', tenantId: '   ', role: 'member' },
      prompt: 'Hello',
    });
    expect(r1.status).toBe('blocked');
    expect(r1.code).toBe('UNAUTHORIZED');
    expect(r2.status).toBe('blocked');
    expect(r2.code).toBe('UNAUTHORIZED');
    expect(called).toBe(false);
  });

  test('blocks empty input cleanly before invoking agent', async () => {
    const guard = new EdgeFunctionAiGuard(makeDeps());
    const res = await guard.handle({ requestId: 'req-empty', auth: BASE_AUTH, prompt: '   \n\t ' });
    expect(res.status).toBe('blocked');
    expect(res.code).toBe('EMPTY_INPUT');
    expect(res.viewState).toBe('invalid');
  });

  test('blocks malformed request and schema violations in agent output', async () => {
    const badSchemaGuard = new EdgeFunctionAiGuard(
      makeDeps({ invokeAgent: async () => ({ output: { summary: 'missing confidence' } }) }),
    );
    const badReq = await badSchemaGuard.handle({
      requestId: '',
      auth: BASE_AUTH,
      prompt: 'valid',
    });
    expect(badReq.status).toBe('blocked');
    expect(badReq.code).toBe('MALFORMED_REQUEST');

    const badOut = await badSchemaGuard.handle({
      requestId: 'req-schema',
      auth: BASE_AUTH,
      prompt: 'valid prompt',
    });
    expect(badOut.status).toBe('blocked');
    expect(badOut.code).toBe('SCHEMA_VIOLATION');
    expect(badOut.message).toContain('confidence');
  });

  test('enforces exact maxPromptChars boundary', async () => {
    const guard = new EdgeFunctionAiGuard(makeDeps({ maxPromptChars: 10 }));
    const okRes = await guard.handle({ requestId: 'req-b1', auth: BASE_AUTH, prompt: 'a'.repeat(10) });
    const overRes = await guard.handle({ requestId: 'req-b2', auth: BASE_AUTH, prompt: 'a'.repeat(11) });
    expect(okRes.status).toBe('ok');
    expect(overRes.status).toBe('blocked');
    expect(overRes.code).toBe('PAYLOAD_TOO_LARGE');
  });

  test('handles provider timeout and thrown errors with secret redaction and retry UI state', async () => {
    const failGuard = new EdgeFunctionAiGuard(
      makeDeps({
        invokeAgent: async () => {
          throw new Error('Upstream 502 with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.123456');
        },
      }),
    );
    const failRes = await failGuard.handle({ requestId: 'req-fail', auth: BASE_AUTH, prompt: 'run check' });
    expect(failRes.status).toBe('failed');
    expect(failRes.code).toBe('PROVIDER_FAILURE');
    expect(failRes.viewState).toBe('retry');
    expect(failRes.message).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(failRes.message).toContain('[REDACTED_SECRET]');

    const timeoutGuard = new EdgeFunctionAiGuard(
      makeDeps({
        timeoutMs: 25,
        invokeAgent: async () =>
          new Promise((resolve) => setTimeout(() => resolve({ output: { summary: 'late', confidence: 0.9 } }), 120)),
      }),
    );
    const timeoutRes = await timeoutGuard.handle({ requestId: 'req-to', auth: BASE_AUTH, prompt: 'slow query' });
    expect(timeoutRes.status).toBe('failed');
    expect(timeoutRes.code).toBe('PROVIDER_TIMEOUT');
    expect(timeoutRes.viewState).toBe('retry');
  });

  test('property: 12-case eval suite beats baseline with exact conservation and zero leaked secrets', async () => {
    const report = await evaluateEdgeGuardSuite();
    expect(report.totalCases).toBe(12);
    expect(report.baselinePassed).toBe(0);
    expect(report.guardPassed).toBe(12);
    expect(report.conservationOk).toBe(true);
    expect(report.leakedSecrets).toBe(0);
  });
});
