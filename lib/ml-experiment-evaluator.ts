export type TabularRecord = Record<string, unknown>;
export interface NumericFieldSpec { min: number; max: number; }
export interface TabularSchema { numeric: Record<string, NumericFieldSpec>; categorical: Record<string, string[]>; target: string; }
export interface FittedPreprocessor { schema: TabularSchema; medians: Record<string, number>; allowedCategories: Record<string, Set<string>>; }
export interface TransformResult { records: TabularRecord[]; imputedCount: number; clippedCount: number; unknownCategoryCount: number; }
export interface BinaryMetrics {
  total: number; tp: number; fp: number; tn: number; fn: number;
  accuracy: number; precision: number; recall: number; f1: number;
  positiveRate: number; imbalanceRatio: number; imbalanceWarning: boolean;
}
export type ExperimentDecision = 'promote' | 'hold' | 'reject';
export interface ModelExperimentInput {
  train: TabularRecord[]; val: TabularRecord[]; schema: TabularSchema;
  modelScores: number[]; baselineF1: number; threshold?: number; minF1Delta?: number; maxImbalanceRatio?: number;
}
export interface ModelExperimentResult {
  decision: ExperimentDecision; metrics: BinaryMetrics; baselineF1: number; f1Delta: number;
  imputedTrainCount: number; imputedValCount: number; clippedCount: number; unknownCategoryCount: number;
  transformedTrain: TabularRecord[]; transformedVal: TabularRecord[]; reasons: string[]; durationMs: number;
}
export interface MlEvalSuiteReport {
  total: number; passed: number; failed: number; durationMs: number;
  cases: { id: string; passed: boolean; detail: string }[];
}

export class MlExperimentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'MlExperimentError'; this.code = code; }
}

const isMissing = (v: unknown): boolean => v === null || v === undefined || v === '' || (typeof v === 'number' && Number.isNaN(v));
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const computeMedian = (values: number[]): number => {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
};

export function fitPreprocessor(records: TabularRecord[], schema: TabularSchema): FittedPreprocessor {
  if (!Array.isArray(records) || records.length === 0) throw new MlExperimentError('EMPTY_INPUT', 'Training dataset cannot be empty.');
  if (!schema || !schema.target) throw new MlExperimentError('INVALID_SCHEMA', 'Schema must define a target field.');
  const medians: Record<string, number> = {};
  for (const [field, spec] of Object.entries(schema.numeric)) {
    if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max) || spec.min > spec.max) {
      throw new MlExperimentError('INVALID_SCHEMA', `Invalid bounds for numeric field "${field}".`);
    }
    const vals: number[] = [];
    for (let i = 0; i < records.length; i++) {
      const raw = records[i]?.[field];
      if (isMissing(raw)) continue;
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        throw new MlExperimentError('MALFORMED_INPUT', `Row ${i} field "${field}" must be a finite number.`);
      }
      vals.push(Math.min(spec.max, Math.max(spec.min, raw)));
    }
    medians[field] = computeMedian(vals);
  }
  const allowedCategories: Record<string, Set<string>> = {};
  for (const [field, list] of Object.entries(schema.categorical)) {
    allowedCategories[field] = new Set(list.map((c) => c.trim().toLowerCase()));
  }
  return { schema, medians, allowedCategories };
}

export function transformRecords(records: TabularRecord[], fitted: FittedPreprocessor): TransformResult {
  if (!Array.isArray(records) || records.length === 0) throw new MlExperimentError('EMPTY_INPUT', 'Dataset to transform cannot be empty.');
  let imputedCount = 0, clippedCount = 0, unknownCategoryCount = 0;
  const out = records.map((row, i) => {
    if (!row || typeof row !== 'object') throw new MlExperimentError('MALFORMED_INPUT', `Row ${i} must be an object.`);
    const copy: TabularRecord = { ...row };
    for (const [field, spec] of Object.entries(fitted.schema.numeric)) {
      const raw = row[field];
      if (isMissing(raw)) { copy[field] = fitted.medians[field]; imputedCount++; }
      else if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        throw new MlExperimentError('MALFORMED_INPUT', `Row ${i} field "${field}" must be a finite number.`);
      } else {
        const clamped = Math.min(spec.max, Math.max(spec.min, raw));
        if (clamped !== raw) clippedCount++;
        copy[field] = clamped;
      }
    }
    for (const [field, allowed] of Object.entries(fitted.allowedCategories)) {
      const norm = typeof row[field] === 'string' ? row[field].trim().toLowerCase() : '';
      if (norm && allowed.has(norm)) copy[field] = norm;
      else { copy[field] = 'unknown'; unknownCategoryCount++; }
    }
    return copy;
  });
  return { records: out, imputedCount, clippedCount, unknownCategoryCount };
}

export function scoreBinaryPredictions(labels: number[], scores: number[], threshold = 0.5, maxImbalanceRatio = 5): BinaryMetrics {
  if (!Array.isArray(labels) || !Array.isArray(scores) || labels.length === 0) throw new MlExperimentError('EMPTY_INPUT', 'Labels and scores cannot be empty.');
  if (labels.length !== scores.length) throw new MlExperimentError('LENGTH_MISMATCH', 'Labels and scores must have the same length.');
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new MlExperimentError('INVALID_THRESHOLD', 'Threshold must be within [0, 1].');
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (let i = 0; i < labels.length; i++) {
    const y = labels[i], p = scores[i];
    if (y !== 0 && y !== 1) throw new MlExperimentError('MALFORMED_INPUT', `Label at index ${i} must be binary (0 or 1).`);
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) throw new MlExperimentError('MALFORMED_INPUT', `Score at index ${i} must be within [0, 1].`);
    const pred = p >= threshold ? 1 : 0;
    if (pred === 1 && y === 1) tp++; else if (pred === 1) fp++; else if (y === 0) tn++; else fn++;
  }
  const total = labels.length, pos = tp + fn, neg = tn + fp;
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = pos === 0 ? 0 : tp / pos;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const imbalanceRatio = pos === 0 || neg === 0 ? Number.POSITIVE_INFINITY : Math.max(pos / neg, neg / pos);
  return {
    total, tp, fp, tn, fn,
    accuracy: round4((tp + tn) / total), precision: round4(precision), recall: round4(recall), f1: round4(f1),
    positiveRate: round4(pos / total),
    imbalanceRatio: Number.isFinite(imbalanceRatio) ? round4(imbalanceRatio) : Number.POSITIVE_INFINITY,
    imbalanceWarning: imbalanceRatio >= maxImbalanceRatio,
  };
}

export function evaluateModelExperiment(input: ModelExperimentInput): ModelExperimentResult {
  const start = Date.now();
  const fitted = fitPreprocessor(input.train, input.schema);
  const trainRes = transformRecords(input.train, fitted);
  const valRes = transformRecords(input.val, fitted);
  const metrics = scoreBinaryPredictions(input.val.map((r) => Number(r[input.schema.target])), input.modelScores, input.threshold ?? 0.5, input.maxImbalanceRatio ?? 5);
  const minDelta = input.minF1Delta ?? 0, f1Delta = round4(metrics.f1 - input.baselineF1);
  const reasons: string[] = [];
  let decision: ExperimentDecision = 'promote';
  if (f1Delta < 0) { decision = 'reject'; reasons.push(`F1 ${metrics.f1} is below baseline ${input.baselineF1} (delta ${f1Delta}).`); }
  else if (f1Delta < minDelta) { decision = 'hold'; reasons.push(`F1 gain ${f1Delta} is smaller than required minimum delta ${minDelta}.`); }
  if (metrics.imbalanceWarning) reasons.push(`Validation class imbalance ratio ${metrics.imbalanceRatio} exceeds limit.`);
  if (reasons.length === 0) reasons.push(`Beats baseline F1 by +${f1Delta} with balanced validation split.`);
  return {
    decision, metrics, baselineF1: input.baselineF1, f1Delta,
    imputedTrainCount: trainRes.imputedCount, imputedValCount: valRes.imputedCount,
    clippedCount: trainRes.clippedCount + valRes.clippedCount,
    unknownCategoryCount: trainRes.unknownCategoryCount + valRes.unknownCategoryCount,
    transformedTrain: trainRes.records, transformedVal: valRes.records, reasons, durationMs: Date.now() - start,
  };
}

export async function loadAndEvaluateExperiment(loader: () => Promise<ModelExperimentInput>): Promise<ModelExperimentResult> {
  try { return evaluateModelExperiment(await loader()); }
  catch (err) {
    if (err instanceof MlExperimentError) throw err;
    throw new MlExperimentError('DATA_SOURCE_FAILED', `Failed to load experiment dataset: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function runMlExperimentEvalSuite(): MlEvalSuiteReport {
  const start = Date.now();
  const schema: TabularSchema = { numeric: { x: { min: 0, max: 100 } }, categorical: { g: ['a', 'b'] }, target: 'y' };
  const baseTrain = [{ x: 10, g: 'a', y: 0 }, { x: 50, g: 'b', y: 1 }, { x: 90, g: 'a', y: 1 }];
  const baseVal = [{ x: null, g: ' B ', y: 1 }, { x: 20, g: 'z', y: 0 }];
  const checks: { id: string; run: () => boolean }[] = [
    { id: 'median-impute', run: () => transformRecords(baseVal, fitPreprocessor(baseTrain, schema)).records[0].x === 50 },
    { id: 'category-trim', run: () => transformRecords(baseVal, fitPreprocessor(baseTrain, schema)).records[0].g === 'b' },
    { id: 'category-unknown', run: () => transformRecords(baseVal, fitPreprocessor(baseTrain, schema)).records[1].g === 'unknown' },
    { id: 'outlier-clip-high', run: () => transformRecords([{ x: 999, g: 'a', y: 1 }], fitPreprocessor(baseTrain, schema)).records[0].x === 100 },
    { id: 'outlier-clip-low', run: () => transformRecords([{ x: -5, g: 'a', y: 0 }], fitPreprocessor(baseTrain, schema)).records[0].x === 0 },
    { id: 'no-leakage', run: () => fitPreprocessor(baseTrain, schema).medians.x === 50 },
    { id: 'perfect-f1', run: () => scoreBinaryPredictions([1, 0], [0.9, 0.1]).f1 === 1 },
    { id: 'zero-pred-safe', run: () => scoreBinaryPredictions([1, 0], [0.1, 0.1], 0.9).f1 === 0 },
    { id: 'threshold-zero', run: () => scoreBinaryPredictions([1, 0], [0, 0], 0).recall === 1 },
    { id: 'promote-gate', run: () => evaluateModelExperiment({ train: baseTrain, val: baseVal, schema, modelScores: [0.9, 0.1], baselineF1: 0.7 }).decision === 'promote' },
    { id: 'hold-gate', run: () => evaluateModelExperiment({ train: baseTrain, val: baseVal, schema, modelScores: [0.9, 0.1], baselineF1: 0.95, minF1Delta: 0.1 }).decision === 'hold' },
    { id: 'reject-gate', run: () => evaluateModelExperiment({ train: baseTrain, val: baseVal, schema, modelScores: [0.1, 0.9], baselineF1: 0.5 }).decision === 'reject' },
  ];
  const cases = checks.map((c) => {
    try { const ok = c.run(); return { id: c.id, passed: ok, detail: ok ? 'ok' : 'assertion false' }; }
    catch (e) { return { id: c.id, passed: false, detail: e instanceof Error ? e.message : String(e) }; }
  });
  const passed = cases.filter((c) => c.passed).length;
  return { total: cases.length, passed, failed: cases.length - passed, durationMs: Date.now() - start, cases };
}
