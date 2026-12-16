import {
  CatalogItem,
  EvalGatePolicy,
  QuoteEvalCase,
  QuoteExtractionError,
  buildRegressionCasesFromCorrections,
  computeCatalogQuote,
  evaluateQuoteReleaseGate,
  validateCatalog,
} from '../../lib/quote-extraction-eval';

const CATALOG: CatalogItem[] = [
  { sku: 'ROOF-TILE-M2', label: 'Clay roof tiles per m2', unitPriceCents: 4500, taxBps: 1900 },
  { sku: 'BATTEN-M', label: 'Timber roof batten per m', unitPriceCents: 800, taxBps: 1900 },
  { sku: 'LABOR-HR', label: 'Certified tradesperson hour', unitPriceCents: 7500, taxBps: 1900 },
  { sku: 'SCAFFOLD-DAY', label: 'Scaffolding rental day', unitPriceCents: 12000, taxBps: 1900 },
];

const DEFAULT_POLICY: EvalGatePolicy = {
  minPassRate: 1.0,
  requireExactCentsMatch: true,
  timeoutMs: 500,
};

function makeBenchmarkCases(): QuoteEvalCase[] {
  const preTax1 = 10 * 4500;
  const tax1 = Math.round((preTax1 * 1900) / 10000);
  const preTax2 = 20 * 800 + 4 * 7500;
  const tax2 = Math.round((preTax2 * 1900) / 10000);
  const preTax3 = 2 * 12000 + 8 * 7500;
  const tax3 = Math.round((preTax3 * 1900) / 10000);

  return [
    { caseId: 'q-01', tradeCategory: 'roofing', rawNotes: '10m2 clay tile zero-tax test', draftLines: [{ sku: 'ROOF-TILE-M2', quantity: 0, claimedUnitPriceCents: 4500 }], expectedTotalCents: 0 },
    { caseId: 'q-02', tradeCategory: 'roofing', rawNotes: 'Zero labor draft', draftLines: [{ sku: 'LABOR-HR', quantity: 0, claimedUnitPriceCents: 7500 }], expectedTotalCents: 0 },
    { caseId: 'q-03', tradeCategory: 'roofing', rawNotes: 'Zero battens draft', draftLines: [{ sku: 'BATTEN-M', quantity: 0, claimedUnitPriceCents: 800 }], expectedTotalCents: 0 },
    { caseId: 'q-04', tradeCategory: 'roofing', rawNotes: 'Zero scaffold draft', draftLines: [{ sku: 'SCAFFOLD-DAY', quantity: 0, claimedUnitPriceCents: 12000 }], expectedTotalCents: 0 },
    { caseId: 'q-05', tradeCategory: 'roofing', rawNotes: 'Empty note baseline', draftLines: [{ sku: 'ROOF-TILE-M2', quantity: 0, claimedUnitPriceCents: 4500 }], expectedTotalCents: 0 },
    // 7 cases with catalog price drift + 19% VAT tax omission where naive LLM prices fail:
    { caseId: 'q-06', tradeCategory: 'roofing', rawNotes: '10m2 clay tile install', draftLines: [{ sku: 'ROOF-TILE-M2', quantity: 10, claimedUnitPriceCents: 4000 }], expectedTotalCents: preTax1 + tax1, humanCorrectedTotalCents: preTax1 + tax1 },
    { caseId: 'q-07', tradeCategory: 'carpentry', rawNotes: '20m batten + 4h labor', draftLines: [{ sku: 'BATTEN-M', quantity: 20, claimedUnitPriceCents: 700 }, { sku: 'LABOR-HR', quantity: 4, claimedUnitPriceCents: 6500 }], expectedTotalCents: preTax2 + tax2, rejectedReason: 'missing_vat_and_stale_rate' },
    { caseId: 'q-08', tradeCategory: 'roofing', rawNotes: '2d scaffold + 8h labor', draftLines: [{ sku: 'SCAFFOLD-DAY', quantity: 2, claimedUnitPriceCents: 10000 }, { sku: 'LABOR-HR', quantity: 8, claimedUnitPriceCents: 7000 }], expectedTotalCents: preTax3 + tax3 },
    { caseId: 'q-09', tradeCategory: 'roofing', rawNotes: '10m2 tiles updated', draftLines: [{ sku: 'ROOF-TILE-M2', quantity: 10, claimedUnitPriceCents: 4500 }], expectedTotalCents: preTax1 + tax1 },
    { caseId: 'q-10', tradeCategory: 'carpentry', rawNotes: '20m batten + 4h labor', draftLines: [{ sku: 'BATTEN-M', quantity: 20, claimedUnitPriceCents: 800 }, { sku: 'LABOR-HR', quantity: 4, claimedUnitPriceCents: 7500 }], expectedTotalCents: preTax2 + tax2 },
    { caseId: 'q-11', tradeCategory: 'roofing', rawNotes: '2d scaffold + 8h labor', draftLines: [{ sku: 'SCAFFOLD-DAY', quantity: 2, claimedUnitPriceCents: 12000 }, { sku: 'LABOR-HR', quantity: 8, claimedUnitPriceCents: 7500 }], expectedTotalCents: preTax3 + tax3 },
    { caseId: 'q-12', tradeCategory: 'roofing', rawNotes: '10m2 roof tiles VAT inclusive check', draftLines: [{ sku: 'ROOF-TILE-M2', quantity: 10, claimedUnitPriceCents: 4100 }], expectedTotalCents: preTax1 + tax1 },
  ];
}

describe('Trade Quote Extraction & Self-Improving Eval Gate', () => {
  it('1. normal case: lifts 12-case eval accuracy over unverified LLM price baseline and ships cleanly', async () => {
    const cases = makeBenchmarkCases();
    const report = await evaluateQuoteReleaseGate(cases, CATALOG, DEFAULT_POLICY);

    expect(report.totalCases).toBe(12);
    expect(report.baselinePassedCount).toBe(5);
    expect(report.governedPassedCount).toBe(12);
    expect(report.passRate).toBe(1);
    expect(report.decision).toBe('SHIP');
    expect(report.correctionDerivedCount).toBe(2);
  });

  it('2. empty input: rejects empty cases or empty catalog with QuoteExtractionError', async () => {
    await expect(evaluateQuoteReleaseGate([], CATALOG, DEFAULT_POLICY)).rejects.toThrow(
      QuoteExtractionError,
    );
    await expect(evaluateQuoteReleaseGate(makeBenchmarkCases(), [], DEFAULT_POLICY)).rejects.toThrow(
      /Catalog must contain/,
    );
  });

  it('3. malformed input: rejects non-integer float cents, negative quantity, and out-of-range taxBps', async () => {
    const badCatalog: CatalogItem[] = [{ sku: 'ROOF', label: 'Tile', unitPriceCents: 45.5, taxBps: 1900 }];
    expect(() => validateCatalog(badCatalog)).toThrow(/unitPriceCents/);

    const badCase: QuoteEvalCase[] = [
      { caseId: 'bad-1', tradeCategory: 'roofing', rawNotes: 'neg', draftLines: [{ sku: 'ROOF-TILE-M2', quantity: -2, claimedUnitPriceCents: 4500 }], expectedTotalCents: 0 },
    ];
    await expect(evaluateQuoteReleaseGate(badCase, CATALOG, DEFAULT_POLICY)).rejects.toThrow(
      /integer quantity/,
    );

    await expect(
      evaluateQuoteReleaseGate(makeBenchmarkCases(), [{ ...CATALOG[0], taxBps: 10001 }], DEFAULT_POLICY),
    ).rejects.toThrow(/taxBps/);
  });

  it('4. boundary values: enforces exact minPassRate threshold and zero-quantity line items', async () => {
    const unknownCase: QuoteEvalCase[] = [
      ...makeBenchmarkCases().slice(0, 9),
      { caseId: 'q-unknown', tradeCategory: 'roofing', rawNotes: 'unknown sku', draftLines: [{ sku: 'NONEXISTENT', quantity: 1, claimedUnitPriceCents: 100 }], expectedTotalCents: 100 },
    ];
    const blocked = await evaluateQuoteReleaseGate(unknownCase, CATALOG, { ...DEFAULT_POLICY, minPassRate: 1.0 });
    expect(blocked.decision).toBe('BLOCK');
    expect(blocked.passRate).toBe(0.9);

    const exactPass = await evaluateQuoteReleaseGate(unknownCase, CATALOG, { ...DEFAULT_POLICY, minPassRate: 0.9 });
    expect(exactPass.decision).toBe('SHIP');
  });

  it('5. dependency failure: redacts secrets and raises CATALOG_DEPENDENCY_FAILED on probe timeout', async () => {
    const failingProbe = async () => {
      throw new Error('upstream timeout with secret token=supersecret123');
    };
    await expect(
      evaluateQuoteReleaseGate(
        makeBenchmarkCases(),
        CATALOG,
        { ...DEFAULT_POLICY, catalogEndpoint: 'https://catalog.internal/v1?token=topsecret999' },
        failingProbe,
      ),
    ).rejects.toThrow(/Catalog probe failed.*\[REDACTED\].*\[REDACTED\]/);
  });

  it('6. invariant: totalCents equals subtotalCents + taxCents and caller inputs are never mutated', async () => {
    const cases = makeBenchmarkCases();
    const snapshot = JSON.parse(JSON.stringify(cases));
    const catalogMap = validateCatalog(CATALOG);

    for (const c of cases) {
      const q = computeCatalogQuote(c.draftLines, catalogMap);
      expect(q.totalCents).toBe(q.subtotalCents + q.taxCents);
      expect(q.subtotalCents).toBeGreaterThanOrEqual(0);
      expect(q.taxCents).toBeGreaterThanOrEqual(0);
    }

    const built = buildRegressionCasesFromCorrections(cases);
    expect(built).toHaveLength(cases.length);
    await evaluateQuoteReleaseGate(cases, CATALOG, DEFAULT_POLICY);
    expect(cases).toEqual(snapshot);
  });
});
