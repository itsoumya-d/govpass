export type LlmFeatureKind =
  | 'chat'
  | 'summarization'
  | 'workflow_automation'
  | 'recommendation';

export interface LlmWorkflowRequest {
  requestId: string;
  userId: string;
  role: string;
  feature: LlmFeatureKind;
  prompt: string;
  maxTokens: number;
  idempotencyKey?: string;
  cacheTtlMs?: number;
}

export interface GatewayPolicy {
  allowedRoles: string[];
  allowedFeatures: LlmFeatureKind[];
  maxPromptChars: number;
  maxTokensCeiling: number;
  rateLimitPerMinute: number;
}

export interface ProviderResult {
  model: string;
  content: string;
  tokensUsed: number;
}

export interface LlmGatewayResponse {
  requestId: string;
  model: string;
  content: string;
  tokensUsed: number;
  cacheHit: boolean;
  fallbackUsed: boolean;
  latencyMs: number;
  auditHash: string;
}

export type LlmProviderAdapter = (
  req: LlmWorkflowRequest,
) => Promise<ProviderResult>;

export class LlmGatewayError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LlmGatewayError';
  }
}

interface CacheEntry {
  expiresAtMs: number;
  result: ProviderResult;
}

function stableHexDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export class LlmWorkflowGateway {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly requestWindows = new Map<string, number[]>();

  constructor(
    private readonly policy: GatewayPolicy,
    private readonly primaryProvider: LlmProviderAdapter,
    private readonly fallbackProvider?: LlmProviderAdapter,
  ) {
    if (!policy || typeof policy !== 'object') {
      throw new LlmGatewayError('INVALID_POLICY', 'GatewayPolicy is required');
    }
    if (
      !Array.isArray(policy.allowedRoles) ||
      !Array.isArray(policy.allowedFeatures) ||
      policy.maxPromptChars < 1 ||
      policy.maxTokensCeiling < 1 ||
      policy.rateLimitPerMinute < 1
    ) {
      throw new LlmGatewayError(
        'INVALID_POLICY',
        'GatewayPolicy bounds must be positive integers and arrays',
      );
    }
    if (typeof primaryProvider !== 'function') {
      throw new LlmGatewayError(
        'INVALID_PROVIDER',
        'primaryProvider must be a callable adapter',
      );
    }
  }

  async execute(
    req: LlmWorkflowRequest,
    nowMs: number = Date.now(),
  ): Promise<LlmGatewayResponse> {
    const t0 = Date.now();
    this.validateRequest(req, nowMs);

    const cacheKey = req.idempotencyKey?.trim()
      ? `${req.userId}:${req.feature}:idem:${req.idempotencyKey.trim()}`
      : `${req.userId}:${req.feature}:${stableHexDigest(req.prompt.trim().replace(/\s+/g, ' '))}`;

    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return {
        requestId: req.requestId,
        model: cached.result.model,
        content: cached.result.content,
        tokensUsed: cached.result.tokensUsed,
        cacheHit: true,
        fallbackUsed: false,
        latencyMs: Math.max(0, Date.now() - t0),
        auditHash: stableHexDigest(`${req.requestId}|${cacheKey}|${cached.result.content}`),
      };
    }

    this.enforceRateLimit(req.userId, nowMs);

    let result: ProviderResult;
    let fallbackUsed = false;
    try {
      result = await this.primaryProvider(req);
    } catch (primaryErr) {
      if (!this.fallbackProvider) {
        const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        throw new LlmGatewayError('PROVIDER_FAILURE', `Primary LLM provider failed: ${msg}`);
      }
      try {
        result = await this.fallbackProvider(req);
        fallbackUsed = true;
      } catch (fallbackErr) {
        const pMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        const fMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        throw new LlmGatewayError(
          'ALL_PROVIDERS_FAILED',
          `All LLM providers failed (primary: ${pMsg}; fallback: ${fMsg})`,
        );
      }
    }

    if (
      !result ||
      typeof result.content !== 'string' ||
      !Number.isFinite(result.tokensUsed) ||
      result.tokensUsed < 0 ||
      result.tokensUsed > req.maxTokens
    ) {
      throw new LlmGatewayError(
        'INVALID_PROVIDER_RESPONSE',
        'Provider returned malformed payload or exceeded requested maxTokens',
      );
    }

    const ttlMs = req.cacheTtlMs ?? 60_000;
    if (ttlMs > 0) {
      this.cache.set(cacheKey, { expiresAtMs: nowMs + ttlMs, result });
    }

    return {
      requestId: req.requestId,
      model: result.model,
      content: result.content,
      tokensUsed: result.tokensUsed,
      cacheHit: false,
      fallbackUsed,
      latencyMs: Math.max(0, Date.now() - t0),
      auditHash: stableHexDigest(`${req.requestId}|${cacheKey}|${result.content}`),
    };
  }

  private validateRequest(req: LlmWorkflowRequest, nowMs: number): void {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new LlmGatewayError('MALFORMED_REQUEST', 'Request must be a non-null object');
    }
    if (!req.requestId?.trim() || !req.userId?.trim() || !req.prompt?.trim()) {
      throw new LlmGatewayError(
        'EMPTY_INPUT',
        'requestId, userId, and prompt must be non-empty strings',
      );
    }
    if (!Number.isInteger(req.maxTokens) || req.maxTokens < 1 || !Number.isFinite(nowMs) || nowMs < 0) {
      throw new LlmGatewayError('MALFORMED_REQUEST', 'maxTokens must be positive integer and nowMs >= 0');
    }
    if (!this.policy.allowedRoles.includes(req.role)) {
      throw new LlmGatewayError('UNAUTHORIZED_ROLE', `Role "${req.role}" is not permitted`);
    }
    if (!this.policy.allowedFeatures.includes(req.feature)) {
      throw new LlmGatewayError('FORBIDDEN_FEATURE', `Feature "${req.feature}" is disabled by policy`);
    }
    if (req.prompt.length > this.policy.maxPromptChars) {
      throw new LlmGatewayError(
        'PROMPT_TOO_LONG',
        `Prompt length ${req.prompt.length} exceeds ceiling ${this.policy.maxPromptChars}`,
      );
    }
    if (req.maxTokens > this.policy.maxTokensCeiling) {
      throw new LlmGatewayError(
        'TOKEN_CEILING_EXCEEDED',
        `Requested maxTokens ${req.maxTokens} exceeds ceiling ${this.policy.maxTokensCeiling}`,
      );
    }
  }

  private enforceRateLimit(userId: string, nowMs: number): void {
    const cutoff = nowMs - 60_000;
    const recent = (this.requestWindows.get(userId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.policy.rateLimitPerMinute) {
      throw new LlmGatewayError(
        'RATE_LIMIT_EXCEEDED',
        `Rate limit ${this.policy.rateLimitPerMinute}/min exceeded for user ${userId}`,
      );
    }
    recent.push(nowMs);
    this.requestWindows.set(userId, recent);
  }
}
