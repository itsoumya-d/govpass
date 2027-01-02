import {
  CatalogReconcileError,
  reconcileCatalogBatch,
  type CanonicalItem,
  type IncomingRecord,
} from "../../lib/catalog-entity-reconciler";

const CANONICAL: CanonicalItem[] = [
  { id: "CAT-001", sku: "GLV-NTR-M", name: "Nitrile Exam Gloves Medium", unit: "BOX", unitPriceCents: 1200, currency: "EUR" },
  { id: "CAT-002", sku: "SYR-5ML", name: "Sterile Syringe 5ml Luer Lock", unit: "PACK", unitPriceCents: 850, currency: "EUR" },
  { id: "CAT-003", sku: "MSK-FFP2", name: "FFP2 Respirator Mask White", unit: "BOX", unitPriceCents: 1990, currency: "EUR" },
];

describe("catalog-entity-reconciler", () => {
  it("normal case: auto-merges exact SKU match and detects new item cleanly", () => {
    const incoming: IncomingRecord[] = [
      { sourceId: "s1", sku: " glv-ntr-m ", name: "Nitrile Exam Gloves, Medium", unit: "box", unitPriceCents: 1200, currency: "eur" },
      { sourceId: "s2", sku: "TAP-MED-25", name: "Medical Paper Tape 25mm", unit: "ROLL", unitPriceCents: 340, currency: "EUR" },
    ];
    const res = reconcileCatalogBatch(incoming, { canonical: CANONICAL });
    expect(res.total).toBe(2);
    expect(res.autoMergeCount).toBe(1);
    expect(res.newItemCount).toBe(1);
    expect(res.reviewCount).toBe(0);
    expect(res.verdicts[0]).toMatchObject({ decision: "auto_merge", matchedCanonicalId: "CAT-001", confidenceBps: 10000, issues: [] });
    expect(res.verdicts[1]).toMatchObject({ decision: "new_item", matchedCanonicalId: null, issues: [] });
  });

  it("empty input: rejects empty incoming batch", () => {
    expect(() => reconcileCatalogBatch([], { canonical: CANONICAL })).toThrow(CatalogReconcileError);
    expect(() => reconcileCatalogBatch([], { canonical: CANONICAL })).toThrow(
      expect.objectContaining({ name: "CatalogReconcileError", code: "EMPTY_INPUT" })
    );
  });

  it("malformed input: rejects non-integer prices, blank names, and invalid currency codes", () => {
    expect(() =>
      reconcileCatalogBatch(
        [{ sourceId: "bad1", sku: "X1", name: "Tape", unit: "BOX", unitPriceCents: 12.5, currency: "EUR" }],
        { canonical: CANONICAL }
      )
    ).toThrow(expect.objectContaining({ code: "MALFORMED_INPUT" }));
    expect(() =>
      reconcileCatalogBatch(
        [{ sourceId: "bad2", sku: "X2", name: "   ", unit: "BOX", unitPriceCents: 100, currency: "EUR" }],
        { canonical: CANONICAL }
      )
    ).toThrow(expect.objectContaining({ code: "MALFORMED_INPUT" }));
    expect(() =>
      reconcileCatalogBatch(
        [{ sourceId: "bad3", sku: "X3", name: "Tape", unit: "BOX", unitPriceCents: 100, currency: "EU" }],
        { canonical: CANONICAL }
      )
    ).toThrow(expect.objectContaining({ code: "MALFORMED_INPUT" }));
  });

  it("boundary values: auto-merges at exact price tolerance bps and flags 1 cent over", () => {
    const atEdge = reconcileCatalogBatch(
      [{ sourceId: "b1", sku: "GLV-NTR-M", name: "Nitrile Exam Gloves Medium", unit: "BOX", unitPriceCents: 1260, currency: "EUR" }],
      { canonical: CANONICAL, priceToleranceBps: 500 }
    );
    expect(atEdge.verdicts[0].decision).toBe("auto_merge");
    expect(atEdge.verdicts[0].issues).toEqual([]);

    const oneOver = reconcileCatalogBatch(
      [{ sourceId: "b2", sku: "GLV-NTR-M", name: "Nitrile Exam Gloves Medium", unit: "BOX", unitPriceCents: 1261, currency: "EUR" }],
      { canonical: CANONICAL, priceToleranceBps: 500 }
    );
    expect(oneOver.verdicts[0].decision).toBe("needs_review");
    expect(oneOver.verdicts[0].issues).toContain("price_mismatch");
  });

  it("dependency failure: wraps catalogLoader error and invalid return value as SOURCE_ERROR", () => {
    const row: IncomingRecord[] = [
      { sourceId: "d1", sku: "GLV-NTR-M", name: "Gloves", unit: "BOX", unitPriceCents: 1200, currency: "EUR" },
    ];
    expect(() =>
      reconcileCatalogBatch(row, {
        catalogLoader: () => {
          throw new Error("catalog db timeout");
        },
      })
    ).toThrow(expect.objectContaining({ name: "CatalogReconcileError", code: "SOURCE_ERROR" }));
    expect(() =>
      reconcileCatalogBatch(row, {
        catalogLoader: () => "invalid" as unknown as CanonicalItem[],
      })
    ).toThrow(expect.objectContaining({ code: "SOURCE_ERROR" }));
  });

  it("invariant & 8-case suite: catches duplicates, unit/currency mismatches, fuzzy matches, and preserves exact totals", () => {
    const batch: IncomingRecord[] = [
      { sourceId: "c1", sku: "GLV-NTR-M", name: "Nitrile Exam Gloves Medium", unit: "BOX", unitPriceCents: 1200, currency: "EUR" },
      { sourceId: "c2", sku: "GLV-NTR-M", name: "Nitrile Exam Gloves Medium", unit: "BOX", unitPriceCents: 1200, currency: "EUR" },
      { sourceId: "c3", sku: "SYR-5ML", name: "Sterile Syringe 5ml", unit: "BOX", unitPriceCents: 850, currency: "EUR" },
      { sourceId: "c4", sku: "MSK-FFP2", name: "FFP2 Respirator Mask White", unit: "BOX", unitPriceCents: 1990, currency: "USD" },
      { sourceId: "c5", sku: "", name: "Nitrile Exam Gloves Medium", unit: "BOX", unitPriceCents: 1200, currency: "EUR" },
      { sourceId: "c6", sku: "NEW-01", name: "Gauze Swab 10x10cm", unit: "PACK", unitPriceCents: 450, currency: "EUR" },
      { sourceId: "c7", sku: "SYR-5ML", name: "Sterile Syringe 5ml Luer Lock", unit: "PACK", unitPriceCents: 1500, currency: "EUR" },
      { sourceId: "c8", sku: "", name: "Unknown Item XYZ", unit: "EACH", unitPriceCents: 200, currency: "EUR" },
    ];
    const res = reconcileCatalogBatch(batch, { canonical: CANONICAL });
    expect(res.total).toBe(res.autoMergeCount + res.reviewCount + res.newItemCount);
    expect(res.autoMergeCount).toBe(1);
    expect(res.newItemCount).toBe(1);
    expect(res.reviewCount).toBe(6);
    expect(res.verdicts.find((v) => v.sourceId === "c2")?.issues).toContain("duplicate_entry");
    expect(res.verdicts.find((v) => v.sourceId === "c3")?.issues).toContain("unit_mismatch");
    expect(res.verdicts.find((v) => v.sourceId === "c4")?.issues).toContain("currency_mismatch");
    expect(res.verdicts.find((v) => v.sourceId === "c5")?.issues).toContain("missing_sku");
    expect(res.verdicts.find((v) => v.sourceId === "c7")?.issues).toContain("price_mismatch");
    expect(res.verdicts.find((v) => v.sourceId === "c8")?.issues).toContain("missing_sku");
    for (const v of res.verdicts) {
      expect(v.confidenceBps).toBeGreaterThanOrEqual(0);
      expect(v.confidenceBps).toBeLessThanOrEqual(10000);
      expect(v.decision === "auto_merge").toBe(v.matchedCanonicalId !== null && v.issues.length === 0);
    }
  });
});
