/**
 * Structured quote extraction, correction-loop eval builder, and release gate.
 * Converts unstructured job-site notes and catalog prices into integer-cent quotes,
 * learns regression cases from human edits/rejections, and blocks regressions before ship.
 */

export class QuoteExtractionError extends Error {
  readonly code:
    | 'EMPTY_INPUT'
    | 'MALFORMED_INPUT'
    | 'CATALOG_DEPENDENCY_FAILED'
    | 'REGRESSION_BLOCKED';

  constructor(code: QuoteExtractionError['code'], message: string) {
    super(message);
    this.name = 'QuoteExtractionError';
    this.code = code;
  }
}

export interface CatalogItem {
  sku: string;
  label: string;
  unitPriceCents: number;
  taxBps: number;
}

export interface QuoteLineDraft {
  sku: string;
  quantity: number;
  claimedUnitPriceCents: number;
}

export interface QuoteEvalCase {
  caseId: string;
  tradeCategory: string;
  rawNotes: string;
  draftLines: readonly QuoteLineDraft[];
  expectedTotalCents: number;
  humanCorrectedTotalCents?: number;
  rejectedReason?: string;
}

export interface EvalGatePolicy {
  minPassRate: number;
  requireExactCentsMatch: boolean;
  timeoutMs: number;
  catalogEndpoint?: string;
}

export interface CaseEvaluation {
  caseId: string;
  passed: boolean;
  baselinePassed: boolean;
  computedSubtotalCents: number;
  computedTaxCents: number;
  computedTotalCents: number;
  expectedTotalCents: number;
  discrepancies: string[];
}

export interface ReleaseGateReport {
  decision: 'SHIP' | 'BLOCK';
  totalCases: number;
  baselinePassedCount: number;
  governedPassedCount: number;
  passRate: number;
  correctionDerivedCount: number;
  results: CaseEvaluation[];
  redactedEndpoint?: string;
}

export type CatalogProbeFn = (
  endpoint: string,
  timeoutMs: number,
) => Promise<readonly CatalogItem[]>;

function isSafeInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && Number.isFinite(n);
}

export function redactEndpointSecrets(url: string): string {
  return url
    .replace(/\b((?:token|key|secret|apikey|auth)=)[^\s&"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
}

export function validateCatalog(items: readonly CatalogItem[]): ReadonlyMap<string, CatalogItem> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new QuoteExtractionError('EMPTY_INPUT', 'Catalog must contain at least one SKU item.');
  }
  const map = new Map<string, CatalogItem>();
  for (const item of items) {
    if (!item || typeof item.sku !== 'string' || !item.sku.trim()) {
      throw new QuoteExtractionError('MALFORMED_INPUT', 'Catalog item is missing a non-empty SKU.');
    }
    if (!isSafeInt(item.unitPriceCents) || item.unitPriceCents < 0) {
      throw new QuoteExtractionError(
        'MALFORMED_INPUT',
        `Catalog item ${item.sku} has invalid integer unitPriceCents.`,
      );
    }
    if (!isSafeInt(item.taxBps) || item.taxBps < 0 || item.taxBps > 10000) {
      throw new QuoteExtractionError(
        'MALFORMED_INPUT',
        `Catalog item ${item.sku} has invalid taxBps (must be integer 0..10000).`,
      );
    }
    map.set(item.sku.trim(), item);
  }
  return map;
}

export function buildRegressionCasesFromCorrections(
  corrections: readonly QuoteEvalCase[],
): QuoteEvalCase[] {
  if (!Array.isArray(corrections)) {
    throw new QuoteExtractionError('MALFORMED_INPUT', 'Corrections input must be an array.');
  }
  return corrections.map((c) => {
    const target =
      c.humanCorrectedTotalCents !== undefined ? c.humanCorrectedTotalCents : c.expectedTotalCents;
    return {
      caseId: c.caseId,
      tradeCategory: c.tradeCategory,
      rawNotes: c.rawNotes,
      draftLines: c.draftLines.map((l) => ({ ...l })),
      expectedTotalCents: target,
      humanCorrectedTotalCents: c.humanCorrectedTotalCents,
      rejectedReason: c.rejectedReason,
    };
  });
}

export function computeCatalogQuote(
  draftLines: readonly QuoteLineDraft[],
  catalogMap: ReadonlyMap<string, CatalogItem>,
): { subtotalCents: number; taxCents: number; totalCents: number; discrepancies: string[] } {
  if (!Array.isArray(draftLines) || draftLines.length === 0) {
    throw new QuoteExtractionError('EMPTY_INPUT', 'Draft quote must include at least one line item.');
  }
  let subtotalCents = 0;
  let taxCents = 0;
  const discrepancies: string[] = [];

  for (const line of draftLines) {
    if (!line || typeof line.sku !== 'string' || !line.sku.trim()) {
      throw new QuoteExtractionError('MALFORMED_INPUT', 'Quote line is missing a non-empty SKU.');
    }
    if (!isSafeInt(line.quantity) || line.quantity < 0) {
      throw new QuoteExtractionError(
        'MALFORMED_INPUT',
        `Invalid integer quantity for SKU ${line.sku}.`,
      );
    }
    if (!isSafeInt(line.claimedUnitPriceCents) || line.claimedUnitPriceCents < 0) {
      throw new QuoteExtractionError(
        'MALFORMED_INPUT',
        `Invalid claimedUnitPriceCents for SKU ${line.sku}.`,
      );
    }
    const skuKey = line.sku.trim();
    const cat = catalogMap.get(skuKey);
    if (!cat) {
      discrepancies.push(`unknown_sku:${skuKey}`);
      continue;
    }
    if (line.claimedUnitPriceCents !== cat.unitPriceCents) {
      discrepancies.push(`price_drift:${skuKey}`);
    }
    const lineSub = line.quantity * cat.unitPriceCents;
    const lineTax = Math.round((lineSub * cat.taxBps) / 10000);
    subtotalCents += lineSub;
    taxCents += lineTax;
  }

  return {
    subtotalCents,
    taxCents,
    totalCents: subtotalCents + taxCents,
    discrepancies,
  };
}

export async function evaluateQuoteReleaseGate(
  cases: readonly QuoteEvalCase[],
  catalog: readonly CatalogItem[],
  policy: EvalGatePolicy,
  catalogProbe?: CatalogProbeFn,
): Promise<ReleaseGateReport> {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new QuoteExtractionError('EMPTY_INPUT', 'Eval suite must contain at least one case.');
  }
  if (typeof policy.minPassRate !== 'number' || Number.isNaN(policy.minPassRate) || policy.minPassRate < 0 || policy.minPassRate > 1) {
    throw new QuoteExtractionError('MALFORMED_INPUT', 'Policy minPassRate must be in [0, 1].');
  }
  if (!isSafeInt(policy.timeoutMs) || policy.timeoutMs <= 0) {
    throw new QuoteExtractionError('MALFORMED_INPUT', 'Policy timeoutMs must be a positive integer.');
  }

  let effectiveCatalog = catalog;
  let redactedEndpoint: string | undefined;
  if (policy.catalogEndpoint) {
    if (!/^https?:\/\//i.test(policy.catalogEndpoint)) {
      throw new QuoteExtractionError('MALFORMED_INPUT', 'catalogEndpoint must use http or https.');
    }
    redactedEndpoint = redactEndpointSecrets(policy.catalogEndpoint);
    if (!catalogProbe) {
      throw new QuoteExtractionError(
        'CATALOG_DEPENDENCY_FAILED',
        `No catalog probe configured for ${redactedEndpoint}`,
      );
    }
    try {
      effectiveCatalog = await catalogProbe(policy.catalogEndpoint, policy.timeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new QuoteExtractionError(
        'CATALOG_DEPENDENCY_FAILED',
        `Catalog probe failed for ${redactedEndpoint}: ${redactEndpointSecrets(msg)}`,
      );
    }
  }

  const catalogMap = validateCatalog(effectiveCatalog);
  const normalizedCases = buildRegressionCasesFromCorrections(cases);

  const results: CaseEvaluation[] = [];
  let baselinePassedCount = 0;
  let governedPassedCount = 0;
  let correctionDerivedCount = 0;

  for (const item of normalizedCases) {
    if (typeof item.caseId !== 'string' || !item.caseId.trim()) {
      throw new QuoteExtractionError('MALFORMED_INPUT', 'Eval case is missing non-empty caseId.');
    }
    if (typeof item.tradeCategory !== 'string' || !item.tradeCategory.trim()) {
      throw new QuoteExtractionError('MALFORMED_INPUT', `Case ${item.caseId} missing tradeCategory.`);
    }
    if (!isSafeInt(item.expectedTotalCents) || item.expectedTotalCents < 0) {
      throw new QuoteExtractionError('MALFORMED_INPUT', `Case ${item.caseId} has invalid expectedTotalCents.`);
    }
    if (item.humanCorrectedTotalCents !== undefined || item.rejectedReason) {
      correctionDerivedCount += 1;
    }

    // Naive baseline accepts raw LLM claimed unit prices without catalog/tax verification.
    const naiveTotal = item.draftLines.reduce(
      (sum, l) => sum + (isSafeInt(l.quantity) && isSafeInt(l.claimedUnitPriceCents) ? l.quantity * l.claimedUnitPriceCents : 0),
      0,
    );
    const baselinePassed = naiveTotal === item.expectedTotalCents;
    if (baselinePassed) baselinePassedCount += 1;

    const computed = computeCatalogQuote(item.draftLines, catalogMap);
    const exactMatch = computed.totalCents === item.expectedTotalCents;
    const unknownSku = computed.discrepancies.some((d) => d.startsWith('unknown_sku:'));
    const passed = policy.requireExactCentsMatch ? exactMatch && !unknownSku : !unknownSku;
    if (passed) governedPassedCount += 1;

    results.push({
      caseId: item.caseId,
      passed,
      baselinePassed,
      computedSubtotalCents: computed.subtotalCents,
      computedTaxCents: computed.taxCents,
      computedTotalCents: computed.totalCents,
      expectedTotalCents: item.expectedTotalCents,
      discrepancies: computed.discrepancies,
    });
  }

  const passRate = Number((governedPassedCount / normalizedCases.length).toFixed(4));
  return {
    decision: passRate >= policy.minPassRate ? 'SHIP' : 'BLOCK',
    totalCases: normalizedCases.length,
    baselinePassedCount,
    governedPassedCount,
    passRate,
    correctionDerivedCount,
    results,
    redactedEndpoint,
  };
}
