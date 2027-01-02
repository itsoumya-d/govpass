export type ReconcileDecision = "auto_merge" | "needs_review" | "new_item";
export type ReconcileIssue =
  | "missing_sku"
  | "duplicate_entry"
  | "unit_mismatch"
  | "currency_mismatch"
  | "price_mismatch"
  | "ambiguous_match";

export interface CanonicalItem {
  id: string;
  sku: string;
  name: string;
  unit: string;
  unitPriceCents: number;
  currency: string;
}

export interface IncomingRecord {
  sourceId: string;
  sku: string;
  name: string;
  unit: string;
  unitPriceCents: number;
  currency: string;
}

export interface ReconcileVerdict {
  sourceId: string;
  normalizedSku: string;
  decision: ReconcileDecision;
  matchedCanonicalId: string | null;
  confidenceBps: number;
  issues: ReconcileIssue[];
}

export interface ReconcileBatchSummary {
  total: number;
  autoMergeCount: number;
  reviewCount: number;
  newItemCount: number;
  verdicts: ReconcileVerdict[];
}

export type CatalogReconcileErrorCode = "EMPTY_INPUT" | "MALFORMED_INPUT" | "SOURCE_ERROR";

export class CatalogReconcileError extends Error {
  readonly code: CatalogReconcileErrorCode;
  constructor(code: CatalogReconcileErrorCode, message: string) {
    super(message);
    this.name = "CatalogReconcileError";
    this.code = code;
  }
}

const CURRENCY_RE = /^[A-Z]{3}$/;

function normSku(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "") : "";
}

function normUnit(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase() : "";
}

function normNameTokens(raw: string): Set<string> {
  return new Set(
    raw
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2)
  );
}

function tokenJaccardBps(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const tok of a) {
    if (b.has(tok)) common += 1;
  }
  return Math.round((common * 10000) / (a.size + b.size - common));
}

function validateCurrency(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new CatalogReconcileError("MALFORMED_INPUT", `${label} currency must be a 3-letter ISO code.`);
  }
  const code = raw.trim().toUpperCase();
  if (!CURRENCY_RE.test(code)) {
    throw new CatalogReconcileError("MALFORMED_INPUT", `${label} currency '${raw}' is invalid.`);
  }
  return code;
}

function validateRecord(rec: IncomingRecord | CanonicalItem, label: string): {
  sku: string;
  name: string;
  unit: string;
  unitPriceCents: number;
  currency: string;
} {
  if (!rec || typeof rec !== "object") {
    throw new CatalogReconcileError("MALFORMED_INPUT", `${label} must be an object.`);
  }
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) {
    throw new CatalogReconcileError("MALFORMED_INPUT", `${label} requires a non-empty name.`);
  }
  const unit = normUnit(rec.unit);
  if (!unit) {
    throw new CatalogReconcileError("MALFORMED_INPUT", `${label} requires a non-empty unit.`);
  }
  if (typeof rec.unitPriceCents !== "number" || !Number.isInteger(rec.unitPriceCents) || rec.unitPriceCents < 0) {
    throw new CatalogReconcileError("MALFORMED_INPUT", `${label} unitPriceCents must be a non-negative integer.`);
  }
  return {
    sku: normSku(rec.sku),
    name,
    unit,
    unitPriceCents: rec.unitPriceCents,
    currency: validateCurrency(rec.currency, label),
  };
}

export function reconcileCatalogBatch(
  incoming: IncomingRecord[],
  options: {
    canonical?: CanonicalItem[];
    catalogLoader?: () => CanonicalItem[];
    priceToleranceBps?: number;
  } = {}
): ReconcileBatchSummary {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    throw new CatalogReconcileError("EMPTY_INPUT", "Incoming catalog batch must be a non-empty array.");
  }
  const priceToleranceBps = options.priceToleranceBps ?? 500;
  if (!Number.isInteger(priceToleranceBps) || priceToleranceBps < 0 || priceToleranceBps > 10000) {
    throw new CatalogReconcileError("MALFORMED_INPUT", "priceToleranceBps must be an integer between 0 and 10000.");
  }

  let canonicalRaw: unknown = options.canonical;
  if (options.catalogLoader) {
    try {
      canonicalRaw = options.catalogLoader();
    } catch (err) {
      throw new CatalogReconcileError(
        "SOURCE_ERROR",
        `catalogLoader failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (!Array.isArray(canonicalRaw)) {
    throw new CatalogReconcileError("SOURCE_ERROR", "Canonical catalog must be an array.");
  }

  const bySku = new Map<string, { item: CanonicalItem; norm: ReturnType<typeof validateRecord>; tokens: Set<string> }>();
  const canonicalIndexed = canonicalRaw.map((item, idx) => {
    const norm = validateRecord(item as CanonicalItem, `canonical[${idx}]`);
    const entry = { item: item as CanonicalItem, norm, tokens: normNameTokens(norm.name) };
    if (norm.sku && !bySku.has(norm.sku)) bySku.set(norm.sku, entry);
    return entry;
  });

  const seenSkus = new Set<string>();
  const verdicts: ReconcileVerdict[] = incoming.map((rec, idx) => {
    const sourceId = typeof rec?.sourceId === "string" ? rec.sourceId.trim() : "";
    if (!sourceId) {
      throw new CatalogReconcileError("MALFORMED_INPUT", `incoming[${idx}] requires a non-empty sourceId.`);
    }
    const norm = validateRecord(rec, `incoming[${sourceId}]`);
    const issues: ReconcileIssue[] = [];

    if (!norm.sku) {
      issues.push("missing_sku");
    } else if (seenSkus.has(norm.sku)) {
      issues.push("duplicate_entry");
    } else {
      seenSkus.add(norm.sku);
    }

    let match = norm.sku ? bySku.get(norm.sku) : undefined;
    let confidenceBps = match ? 10000 : 0;

    if (!match) {
      const tokens = normNameTokens(norm.name);
      const scored = canonicalIndexed
        .map((c) => ({ entry: c, score: tokenJaccardBps(tokens, c.tokens) }))
        .filter((s) => s.score >= 7000)
        .sort((a, b) => b.score - a.score);
      if (scored.length > 0) {
        match = scored[0].entry;
        confidenceBps = scored[0].score;
        if (scored.length > 1 && scored[0].score - scored[1].score < 1000) {
          issues.push("ambiguous_match");
        }
      }
    }

    if (match) {
      if (norm.unit !== match.norm.unit) issues.push("unit_mismatch");
      if (norm.currency !== match.norm.currency) {
        issues.push("currency_mismatch");
      } else {
        const diff = Math.abs(norm.unitPriceCents - match.norm.unitPriceCents);
        const limit = Math.floor((match.norm.unitPriceCents * priceToleranceBps) / 10000);
        if (diff > limit) issues.push("price_mismatch");
      }
    }

    const decision: ReconcileDecision = !match
      ? issues.length > 0 ? "needs_review" : "new_item"
      : issues.length === 0 ? "auto_merge" : "needs_review";

    return {
      sourceId,
      normalizedSku: norm.sku,
      decision,
      matchedCanonicalId: match ? match.item.id : null,
      confidenceBps,
      issues,
    };
  });

  return {
    total: verdicts.length,
    autoMergeCount: verdicts.filter((v) => v.decision === "auto_merge").length,
    reviewCount: verdicts.filter((v) => v.decision === "needs_review").length,
    newItemCount: verdicts.filter((v) => v.decision === "new_item").length,
    verdicts,
  };
}
