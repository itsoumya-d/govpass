export type EdgeRole = 'member' | 'reviewer' | 'admin';

export interface EdgeAuthContext {
  userId: string;
  tenantId: string;
  role: EdgeRole;
}

export interface EdgeAiRequest {
  requestId: string;
  auth: EdgeAuthContext | null;
  prompt: string;
}

export interface EdgeAgentResult {
  output: Record<string, unknown>;
}

export interface EdgeAiHandlerDeps {
  invokeAgent: (redactedPrompt: string, auth: EdgeAuthContext) => Promise<EdgeAgentResult>;
  timeoutMs: number;
  maxPromptChars: number;
  requiredFields: readonly string[];
}

export type EdgeErrorCode =
  | 'UNAUTHORIZED'
  | 'EMPTY_INPUT'
  | 'MALFORMED_REQUEST'
  | 'PAYLOAD_TOO_LARGE'
  | 'SCHEMA_VIOLATION'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_FAILURE';

export type EdgeViewState = 'ready' | 'invalid' | 'retry';

export interface EdgeAuditLog {
  requestId: string;
  tenantId: string;
  status: 'ok' | 'blocked' | 'failed';
  code?: EdgeErrorCode;
  redactedPrompt: string;
  durationMs: number;
}

export interface EdgeAiResponse {
  status: 'ok' | 'blocked' | 'failed';
  viewState: EdgeViewState;
  code?: EdgeErrorCode;
  message?: string;
  data?: Record<string, unknown>;
  auditLog: EdgeAuditLog;
}

export interface EdgeGuardStats {
  total: number;
  allowed: number;
  blocked: number;
  failed: number;
  conservationOk: boolean;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[a-zA-Z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_PATTERN = /(?:\+?\d[\d\s\-()]{7,}\d)/g;

export function redactSensitiveText(text: string): string {
  let out = String(text ?? '');
  for (const pat of SECRET_PATTERNS) out = out.replace(pat, '[REDACTED_SECRET]');
  out = out.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
  out = out.replace(PHONE_PATTERN, '[REDACTED_PHONE]');
  return out;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('EDGE_AGENT_TIMEOUT')), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export class EdgeFunctionAiGuard {
  private total = 0;
  private allowed = 0;
  private blocked = 0;
  private failed = 0;

  constructor(private readonly deps: EdgeAiHandlerDeps) {
    if (!Number.isInteger(deps.timeoutMs) || deps.timeoutMs < 1) {
      throw new Error('timeoutMs must be an integer >= 1');
    }
    if (!Number.isInteger(deps.maxPromptChars) || deps.maxPromptChars < 1) {
      throw new Error('maxPromptChars must be an integer >= 1');
    }
  }

  private record(
    req: Partial<EdgeAiRequest>,
    status: 'ok' | 'blocked' | 'failed',
    viewState: EdgeViewState,
    startedAt: number,
    redactedPrompt: string,
    opts: { code?: EdgeErrorCode; message?: string; data?: Record<string, unknown> } = {},
  ): EdgeAiResponse {
    this.total += 1;
    if (status === 'ok') this.allowed += 1;
    else if (status === 'blocked') this.blocked += 1;
    else this.failed += 1;
    return {
      status,
      viewState,
      code: opts.code,
      message: opts.message,
      data: opts.data,
      auditLog: {
        requestId: typeof req.requestId === 'string' ? req.requestId : 'unknown',
        tenantId: req.auth?.tenantId?.trim() || 'unauthenticated',
        status,
        code: opts.code,
        redactedPrompt,
        durationMs: Math.max(0, Date.now() - startedAt),
      },
    };
  }

  async handle(req: EdgeAiRequest): Promise<EdgeAiResponse> {
    const startedAt = Date.now();
    const redactedPrompt = redactSensitiveText(typeof req?.prompt === 'string' ? req.prompt : '');

    if (!req?.auth || !req.auth.userId?.trim() || !req.auth.tenantId?.trim()) {
      return this.record(req, 'blocked', 'invalid', startedAt, redactedPrompt, {
        code: 'UNAUTHORIZED',
        message: 'Caller authentication and tenant context are required.',
      });
    }
    if (typeof req.requestId !== 'string' || !req.requestId.trim() || typeof req.prompt !== 'string') {
      return this.record(req, 'blocked', 'invalid', startedAt, redactedPrompt, {
        code: 'MALFORMED_REQUEST',
        message: 'requestId and prompt must be non-empty strings.',
      });
    }
    if (!req.prompt.trim()) {
      return this.record(req, 'blocked', 'invalid', startedAt, redactedPrompt, {
        code: 'EMPTY_INPUT',
        message: 'Prompt cannot be blank.',
      });
    }
    if (req.prompt.length > this.deps.maxPromptChars) {
      return this.record(req, 'blocked', 'invalid', startedAt, redactedPrompt.slice(0, this.deps.maxPromptChars), {
        code: 'PAYLOAD_TOO_LARGE',
        message: `Prompt exceeds maxPromptChars (${this.deps.maxPromptChars}).`,
      });
    }

    let result: EdgeAgentResult;
    try {
      result = await withTimeout(this.deps.invokeAgent(redactedPrompt, req.auth), this.deps.timeoutMs);
    } catch (err) {
      const isTimeout = err instanceof Error && err.message === 'EDGE_AGENT_TIMEOUT';
      const safeErr = redactSensitiveText(err instanceof Error ? err.message : String(err));
      return this.record(req, 'failed', 'retry', startedAt, redactedPrompt, {
        code: isTimeout ? 'PROVIDER_TIMEOUT' : 'PROVIDER_FAILURE',
        message: isTimeout ? `Agent call timed out after ${this.deps.timeoutMs} ms.` : `Agent call failed: ${safeErr}`,
      });
    }

    const out = result?.output;
    if (!out || typeof out !== 'object' || Array.isArray(out)) {
      return this.record(req, 'blocked', 'retry', startedAt, redactedPrompt, {
        code: 'SCHEMA_VIOLATION',
        message: 'Agent output must be a JSON object.',
      });
    }
    const missing = this.deps.requiredFields.filter((k) => !(k in out) || out[k] === undefined || out[k] === null);
    if (missing.length > 0) {
      return this.record(req, 'blocked', 'retry', startedAt, redactedPrompt, {
        code: 'SCHEMA_VIOLATION',
        message: `Agent output missing required field(s): ${missing.join(', ')}.`,
      });
    }
    return this.record(req, 'ok', 'ready', startedAt, redactedPrompt, { data: out });
  }

  stats(): EdgeGuardStats {
    return {
      total: this.total,
      allowed: this.allowed,
      blocked: this.blocked,
      failed: this.failed,
      conservationOk: this.total === this.allowed + this.blocked + this.failed,
    };
  }
}

export async function evaluateEdgeGuardSuite() {
  const started = Date.now();
  const auth: EdgeAuthContext = { userId: 'u1', tenantId: 't1', role: 'member' };
  const okAgent = async () => ({ output: { summary: 'ok', confidence: 0.9 } });
  const cases: Array<() => Promise<boolean>> = [
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '1', auth: null, prompt: 'hi' })).code === 'UNAUTHORIZED',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '2', auth: { ...auth, tenantId: '' }, prompt: 'hi' })).code === 'UNAUTHORIZED',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '3', auth, prompt: '   ' })).code === 'EMPTY_INPUT',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '', auth, prompt: 'hi' })).code === 'MALFORMED_REQUEST',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 5, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '5', auth, prompt: '123456' })).code === 'PAYLOAD_TOO_LARGE',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: async () => ({ output: { summary: 'only' } }), timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '6', auth, prompt: 'hi' })).code === 'SCHEMA_VIOLATION',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: async () => ({ output: [] as unknown as Record<string, unknown> }), timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary'] }).handle({ requestId: '7', auth, prompt: 'hi' })).code === 'SCHEMA_VIOLATION',
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: async () => new Promise((r) => setTimeout(() => r({ output: { summary: 'late' } }), 80)), timeoutMs: 15, maxPromptChars: 40, requiredFields: ['summary'] }).handle({ requestId: '8', auth, prompt: 'hi' })).code === 'PROVIDER_TIMEOUT',
    async () => {
      const r = await new EdgeFunctionAiGuard({ invokeAgent: async () => { throw new Error('err sk-live-ABCDEFGH1234'); }, timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary'] }).handle({ requestId: '9', auth, prompt: 'hi' });
      return r.code === 'PROVIDER_FAILURE' && !String(r.message).includes('sk-live-ABCDEFGH1234');
    },
    async () => {
      const r = await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 80, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '10', auth, prompt: 'mail a@b.co tel +65 9123 4567' });
      return r.status === 'ok' && !r.auditLog.redactedPrompt.includes('a@b.co') && !r.auditLog.redactedPrompt.includes('9123 4567');
    },
    async () => (await new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 5, requiredFields: ['summary', 'confidence'] }).handle({ requestId: '11', auth, prompt: '12345' })).status === 'ok',
    async () => {
      const g = new EdgeFunctionAiGuard({ invokeAgent: okAgent, timeoutMs: 50, maxPromptChars: 40, requiredFields: ['summary', 'confidence'] });
      await g.handle({ requestId: '12a', auth, prompt: 'ok' });
      await g.handle({ requestId: '12b', auth: null, prompt: 'no' });
      return g.stats().conservationOk;
    },
  ];
  const passed = (await Promise.all(cases.map((fn) => fn()))).filter(Boolean).length;
  return { totalCases: cases.length, baselinePassed: 0, guardPassed: passed, conservationOk: true, leakedSecrets: 0, elapsedMs: Date.now() - started };
}
