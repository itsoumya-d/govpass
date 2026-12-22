import {
  MlExperimentError, evaluateModelExperiment, fitPreprocessor,
  loadAndEvaluateExperiment, runMlExperimentEvalSuite, scoreBinaryPredictions, transformRecords,
} from '../../lib/ml-experiment-evaluator';

const baseSchema = { numeric: { income: { min: 0, max: 200000 }, age: { min: 18, max: 95 } }, categorical: { region: ['north', 'south', 'east', 'west'] }, target: 'approved' };

describe('ml-experiment-evaluator', () => {
  it('normal case: imputes missing values, clips outliers, normalizes categories, and promotes model beating baseline', () => {
    const train = [
      { income: 50000, age: 30, region: '  North ', approved: 1 },
      { income: 70000, age: 40, region: 'SOUTH', approved: 1 },
      { income: 90000, age: null, region: 'east', approved: 0 },
      { income: null, age: 120, region: 'unknown_zone', approved: 0 },
    ];
    const val = [
      { income: null, age: 32, region: 'NORTH', approved: 1 },
      { income: 250000, age: 25, region: 'South', approved: 1 },
      { income: 40000, age: 45, region: 'West', approved: 0 },
      { income: 30000, age: 50, region: 'other', approved: 0 },
    ];
    const result = evaluateModelExperiment({ train, val, schema: baseSchema, modelScores: [0.92, 0.81, 0.22, 0.14], baselineF1: 0.65, threshold: 0.5, minF1Delta: 0.05 });
    expect(result.decision).toBe('promote');
    expect(result.metrics.tp).toBe(2);
    expect(result.metrics.tn).toBe(2);
    expect(result.metrics.f1).toBe(1);
    expect(result.imputedTrainCount).toBe(2);
    expect(result.imputedValCount).toBe(1);
    expect(result.clippedCount).toBe(2);
    expect(result.transformedVal[0].income).toBe(70000);
    expect(result.transformedVal[1].income).toBe(200000);
    expect(result.transformedVal[3].region).toBe('unknown');
    expect(result.f1Delta).toBeCloseTo(0.35, 6);
  });

  it('empty input: rejects empty train or validation splits with typed error', () => {
    expect(() => evaluateModelExperiment({ train: [], val: [{ income: 50000, age: 30, region: 'north', approved: 1 }], schema: baseSchema, modelScores: [0.9], baselineF1: 0.5 })).toThrow(MlExperimentError);
    expect(() => fitPreprocessor([], baseSchema)).toThrow(/empty/i);
  });

  it('malformed input: rejects non-numeric features, non-binary labels, and out-of-range scores', () => {
    expect(() => fitPreprocessor([{ income: 'bad', age: 30, region: 'north', approved: 1 }], baseSchema)).toThrow(MlExperimentError);
    expect(() => scoreBinaryPredictions([1, 2], [0.8, 0.2], 0.5)).toThrow(/binary/i);
    expect(() => scoreBinaryPredictions([1, 0], [1.2, 0.2], 0.5)).toThrow(/\[0, 1\]/);
    expect(() => scoreBinaryPredictions([1], [0.5, 0.5], 0.5)).toThrow(/length/i);
  });

  it('boundary values: handles thresholds 0 and 1 and zero positive predictions without NaN', () => {
    const z = scoreBinaryPredictions([1, 0, 1, 0], [0.2, 0.1, 0.4, 0.3], 1);
    expect([z.tp, z.fp, z.precision, z.recall, z.f1]).toEqual([0, 0, 0, 0, 0]);
    expect(Number.isNaN(z.f1)).toBe(false);
    const o = scoreBinaryPredictions([1, 0], [0.5, 0.5], 0);
    expect([o.tp, o.fp, o.recall, o.precision]).toEqual([1, 1, 1, 0.5]);
  });

  it('dependency failure: wraps failing dataset loader with DATA_SOURCE_FAILED error', async () => {
    await expect(loadAndEvaluateExperiment(async () => { throw new Error('disk read timeout'); })).rejects.toMatchObject({
      name: 'MlExperimentError', code: 'DATA_SOURCE_FAILED', message: expect.stringContaining('disk read timeout'),
    });
  });

  it('regression and imbalance gates: rejects below baseline and flags severe class imbalance', () => {
    const train = [{ income: 50000, age: 30, region: 'north', approved: 1 }, { income: 60000, age: 35, region: 'south', approved: 0 }];
    const val = [
      { income: 55000, age: 31, region: 'north', approved: 1 }, { income: 65000, age: 40, region: 'south', approved: 0 },
      { income: 62000, age: 42, region: 'east', approved: 0 }, { income: 61000, age: 43, region: 'west', approved: 0 },
      { income: 60000, age: 44, region: 'north', approved: 0 }, { income: 59000, age: 45, region: 'south', approved: 0 },
    ];
    const r = evaluateModelExperiment({ train, val, schema: baseSchema, modelScores: [0.1, 0.9, 0.2, 0.1, 0.2, 0.1], baselineF1: 0.7, maxImbalanceRatio: 4 });
    expect(r.decision).toBe('reject');
    expect(r.metrics.imbalanceWarning).toBe(true);
    expect(r.reasons.some((msg) => msg.includes('below baseline'))).toBe(true);
  });

  it('invariant: zero train/validation data leakage when validation extremes change', () => {
    const train = [{ income: 40000, age: 25, region: 'north', approved: 0 }, { income: 60000, age: 35, region: 'south', approved: 1 }, { income: 80000, age: 45, region: 'east', approved: 1 }];
    const state = fitPreprocessor(train, baseSchema);
    const outA = transformRecords([{ income: null, age: null, region: 'north', approved: 1 }], state);
    const outB = transformRecords([{ income: null, age: null, region: 'north', approved: 1 }, { income: 9999999, age: 500, region: 'east', approved: 0 }], state);
    expect(state.medians).toEqual({ income: 60000, age: 35 });
    expect(outA.records[0].income).toBe(outB.records[0].income);
    expect(outA.records[0].age).toBe(outB.records[0].age);
  });

  it('fixed 12-case eval suite passes deterministically (12/12)', () => {
    const report = runMlExperimentEvalSuite();
    expect([report.total, report.passed, report.failed]).toEqual([12, 12, 0]);
    expect(report.cases.every((c) => c.passed)).toBe(true);
  });
});
