export type LedgerScope = 1 | 2 | 3;
export type LedgerUnit = 'g' | 'kg' | 'kwh';

export interface LedgerEventRecord {
  eventId: string;
  orgId: string;
  scope: LedgerScope;
  quantity: number;
  unit: LedgerUnit;
  emissionsGrams: number;
}

export interface StreamAggregatorOptions {
  maxUniqueBuckets: number;
  maxSeenEvents: number;
}

export interface OrgBucketTotals {
  scope1Grams: number;
  scope2Grams: number;
  scope3Grams: number;
  totalGrams: number;
  eventCount: number;
}

export interface LedgerStreamSummary {
  totalProcessed: number;
  duplicateSkipped: number;
  peakBucketCount: number;
  buckets: Record<string, OrgBucketTotals>;
}

export interface FeatureReleaseContract {
  featureId: string;
  schemaVersion: string;
  paginationLimit: number;
  maxPaginationLimit: number;
  p95LatencyBudgetMs: number;
  maxAllowedLatencyMs: number;
  healthEndpoint: string;
}

export interface ContractVerificationResult {
  featureId: string;
  status: 'PASS' | 'FAIL';
  violations: string[];
  redactedEndpoint: string;
  errorMessage?: string;
}

export interface ComplianceRollupEvalResult {
  totalCases: number;
  naiveMatchedCount: number;
  governedMatchedCount: number;
  results: Array<{ name: string; status: 'PASS' | 'FAIL'; matched: boolean }>;
}

const ALLOWED_UNITS = new Set<LedgerUnit>(['g', 'kg', 'kwh']);

function assertNonEmpty(val: unknown, name: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Invalid input: ${name} must be a non-empty string`);
  }
  return val.trim();
}

function assertNonNegInt(val: unknown, name: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw new Error(`Invalid input: ${name} must be non-negative`);
  }
  if (!Number.isInteger(val)) {
    throw new Error(`Invalid input: ${name} must be an integer`);
  }
  return val;
}

function redactEndpointSecrets(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\b(token|api_key|apikey|secret|password)=([^\s&]+)/gi, '$1=[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{4,}|Bearer\s+[A-Za-z0-9._-]+)\b/g, '[REDACTED]');
}

export async function aggregateLedgerStream(
  records: AsyncIterable<LedgerEventRecord>,
  options: StreamAggregatorOptions,
): Promise<LedgerStreamSummary> {
  const maxBuckets = assertNonNegInt(options?.maxUniqueBuckets, 'maxUniqueBuckets');
  const maxSeen = assertNonNegInt(options?.maxSeenEvents, 'maxSeenEvents');
  if (maxBuckets < 1 || maxSeen < 1) {
    throw new Error('Invalid bounds: maxUniqueBuckets and maxSeenEvents must be >= 1');
  }

  const buckets: Record<string, OrgBucketTotals> = {};
  const seenQueue: string[] = [];
  const seenSet = new Set<string>();
  let totalProcessed = 0;
  let duplicateSkipped = 0;
  let sawAny = false;

  for await (const rec of records) {
    sawAny = true;
    const eventId = assertNonEmpty(rec?.eventId, 'eventId');
    const orgId = assertNonEmpty(rec?.orgId, 'orgId');
    if (!ALLOWED_UNITS.has(rec?.unit)) {
      throw new Error(`Invalid input: unit must be one of g, kg, kwh`);
    }
    assertNonNegInt(rec?.quantity, 'quantity');
    const grams = assertNonNegInt(rec?.emissionsGrams, 'emissionsGrams');
    if (rec.scope !== 1 && rec.scope !== 2 && rec.scope !== 3) {
      throw new Error('Invalid input: scope must be 1, 2, or 3');
    }

    if (seenSet.has(eventId)) {
      duplicateSkipped += 1;
      continue;
    }
    seenSet.add(eventId);
    seenQueue.push(eventId);
    if (seenQueue.length > maxSeen) {
      const evicted = seenQueue.shift();
      if (evicted !== undefined) seenSet.delete(evicted);
    }

    if (!buckets[orgId]) {
      if (Object.keys(buckets).length >= maxBuckets) {
        throw new Error(`Exceeded bucket limit (${maxBuckets}) while streaming compliance records`);
      }
      buckets[orgId] = { scope1Grams: 0, scope2Grams: 0, scope3Grams: 0, totalGrams: 0, eventCount: 0 };
    }
    const b = buckets[orgId];
    if (rec.scope === 1) b.scope1Grams += grams;
    else if (rec.scope === 2) b.scope2Grams += grams;
    else b.scope3Grams += grams;
    b.totalGrams += grams;
    b.eventCount += 1;
    totalProcessed += 1;
  }

  if (!sawAny) {
    throw new Error('Cannot aggregate empty stream');
  }

  return {
    totalProcessed,
    duplicateSkipped,
    peakBucketCount: Object.keys(buckets).length,
    buckets,
  };
}

export async function verifyFeatureReleaseContract(
  contract: FeatureReleaseContract,
  options?: { probeFn?: (endpoint: string) => Promise<{ ok: boolean }> },
): Promise<ContractVerificationResult> {
  if (!contract || typeof contract !== 'object') {
    throw new Error('Invalid input: featureId is required');
  }
  const featureId = assertNonEmpty(contract.featureId, 'featureId');
  assertNonEmpty(contract.schemaVersion, 'schemaVersion');
  const redactedEndpoint = redactEndpointSecrets(assertNonEmpty(contract.healthEndpoint, 'healthEndpoint'));
  const pageLimit = assertNonNegInt(contract.paginationLimit, 'paginationLimit');
  const maxPageLimit = assertNonNegInt(contract.maxPaginationLimit, 'maxPaginationLimit');
  const latency = assertNonNegInt(contract.p95LatencyBudgetMs, 'p95LatencyBudgetMs');
  const maxLatency = assertNonNegInt(contract.maxAllowedLatencyMs, 'maxAllowedLatencyMs');

  const violations: string[] = [];
  if (pageLimit < 1 || pageLimit > maxPageLimit) violations.push('UNBOUNDED_PAGINATION_LIMIT');
  if (latency > maxLatency) violations.push('LATENCY_BUDGET_EXCEEDED');
  if (!redactedEndpoint.startsWith('https://')) violations.push('INSECURE_HEALTH_ENDPOINT');

  let errorMessage: string | undefined;
  if (violations.length === 0 && options?.probeFn) {
    try {
      const probe = await options.probeFn(contract.healthEndpoint);
      if (!probe?.ok) violations.push('DEPENDENCY_PROBE_FAILED');
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      violations.push('DEPENDENCY_PROBE_FAILED');
    }
  }

  return {
    featureId,
    status: violations.length === 0 ? 'PASS' : 'FAIL',
    violations,
    redactedEndpoint,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

export async function runComplianceRollupEvalSuite(
  cases: Array<{
    name: string;
    events: LedgerEventRecord[];
    maxBuckets: number;
    contract: FeatureReleaseContract;
    expected: 'PASS' | 'FAIL';
  }>,
): Promise<ComplianceRollupEvalResult> {
  let naiveMatchedCount = 0;
  let governedMatchedCount = 0;
  const results: Array<{ name: string; status: 'PASS' | 'FAIL'; matched: boolean }> = [];

  for (const c of cases) {
    const naiveStatus: 'PASS' | 'FAIL' = c.events.length > 0 ? 'PASS' : 'FAIL';
    if (naiveStatus === c.expected) naiveMatchedCount += 1;

    let actual: 'PASS' | 'FAIL' = 'PASS';
    try {
      await aggregateLedgerStream(
        (async function* () {
          for (const e of c.events) yield e;
        })(),
        { maxUniqueBuckets: c.maxBuckets, maxSeenEvents: 100 },
      );
      const res = await verifyFeatureReleaseContract(c.contract);
      actual = res.status;
    } catch {
      actual = 'FAIL';
    }
    const matched = actual === c.expected;
    if (matched) governedMatchedCount += 1;
    results.push({ name: c.name, status: actual, matched });
  }

  return { totalCases: cases.length, naiveMatchedCount, governedMatchedCount, results };
}
