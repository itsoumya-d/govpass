import {
  benchmarkMultimodalGate,
  evaluateExperimentVariant,
  ExperimentDependencyError,
  MultimodalValidationError,
  validateMultimodalResponse,
} from '../../lib/multimodal-product-eval';

describe('Multimodal AI Product & A/B Variant Evaluator', () => {
  it('1. normal case: validates structured cards/charts/quizzes and promotes winning A/B variant', () => {
    const audit = validateMultimodalResponse([
      { type: 'card', title: 'Derivative Shortcut', body: 'Apply power rule on polynomials.' },
      { type: 'chart', title: 'Velocity vs Time', dataPoints: [0, 4.9, 9.8, 14.7] },
      { type: 'quiz', title: 'Check', options: ['2x', 'x^2'], correctIndex: 0 },
    ]);
    expect(audit.passed).toBe(true);
    expect(audit.interactiveCount).toBe(3);

    const decision = evaluateExperimentVariant(
      { variantId: 'control', sampleSize: 2000, retentionPct: 41.0, medianLatencyMs: 240 },
      { variantId: 'multimodal-v2', sampleSize: 2000, retentionPct: 44.5, medianLatencyMs: 260 },
      { minSamples: 1000, minRetentionLiftPct: 1.5, maxLatencyDeltaMs: 50 }
    );
    expect(decision.promote).toBe(true);
    expect(decision.retentionLiftPct).toBeCloseTo(3.5);
  });

  it('2. empty input: rejects empty blocks array, empty variantId, and empty titles', () => {
    expect(typeof MultimodalValidationError).toBe('function');
    expect(() => validateMultimodalResponse([])).toThrow(MultimodalValidationError);
    expect(() =>
      validateMultimodalResponse([{ type: 'card', title: '  ', body: 'content' }])
    ).toThrow(MultimodalValidationError);
    expect(() =>
      evaluateExperimentVariant(
        { variantId: '', sampleSize: 1000, retentionPct: 40, medianLatencyMs: 200 },
        { variantId: 'b', sampleSize: 1000, retentionPct: 42, medianLatencyMs: 200 },
        { minSamples: 500, minRetentionLiftPct: 1, maxLatencyDeltaMs: 50 }
      )
    ).toThrow(MultimodalValidationError);
  });

  it('3. malformed input: rejects invalid quiz index, NaN chart data, and negative sample sizes', () => {
    expect(() =>
      validateMultimodalResponse([{ type: 'quiz', title: 'Q1', options: ['A', 'B'], correctIndex: 5 }])
    ).toThrow(MultimodalValidationError);
    expect(() =>
      validateMultimodalResponse([{ type: 'chart', title: 'C1', dataPoints: [1, Number.NaN] }])
    ).toThrow(MultimodalValidationError);
    expect(() =>
      evaluateExperimentVariant(
        { variantId: 'ctrl', sampleSize: -10, retentionPct: 40, medianLatencyMs: 200 },
        { variantId: 'cand', sampleSize: 1000, retentionPct: 42, medianLatencyMs: 200 },
        { minSamples: 500, minRetentionLiftPct: 1, maxLatencyDeltaMs: 50 }
      )
    ).toThrow(MultimodalValidationError);
  });

  it('4. boundary values: enforces wall-of-text cap and exact minSamples / latency cutoffs', () => {
    const exactText = 'a'.repeat(400);
    expect(validateMultimodalResponse([{ type: 'text', body: exactText }], 400).passed).toBe(true);
    expect(validateMultimodalResponse([{ type: 'text', body: `${exactText}x` }], 400).passed).toBe(false);

    const exactGate = evaluateExperimentVariant(
      { variantId: 'ctrl', sampleSize: 1000, retentionPct: 40.0, medianLatencyMs: 200 },
      { variantId: 'cand', sampleSize: 1000, retentionPct: 42.0, medianLatencyMs: 250 },
      { minSamples: 1000, minRetentionLiftPct: 2.0, maxLatencyDeltaMs: 50 }
    );
    expect(exactGate.promote).toBe(true);

    const belowSamples = evaluateExperimentVariant(
      { variantId: 'ctrl', sampleSize: 999, retentionPct: 40.0, medianLatencyMs: 200 },
      { variantId: 'cand', sampleSize: 1000, retentionPct: 42.0, medianLatencyMs: 250 },
      { minSamples: 1000, minRetentionLiftPct: 2.0, maxLatencyDeltaMs: 50 }
    );
    expect(belowSamples.promote).toBe(false);
  });

  it('5. dependency failure: flag store failure throws ExperimentDependencyError', () => {
    expect(typeof ExperimentDependencyError).toBe('function');
    expect(() =>
      evaluateExperimentVariant(
        { variantId: 'ctrl', sampleSize: 1500, retentionPct: 40, medianLatencyMs: 200 },
        { variantId: 'cand', sampleSize: 1500, retentionPct: 45, medianLatencyMs: 210 },
        { minSamples: 1000, minRetentionLiftPct: 1.5, maxLatencyDeltaMs: 50 },
        () => {
          throw new Error('flag store timeout');
        }
      )
    ).toThrow(ExperimentDependencyError);
  });

  it('6. invariant property: redacts leaked tokens in issues and keeps passRate within [0, 1]', () => {
    const flagged = validateMultimodalResponse([
      { type: 'card', title: 'Help', body: 'Use token=secret_abc123 to login' },
    ]);
    expect(flagged.passed).toBe(false);
    expect(flagged.issues.join(' ')).not.toContain('secret_abc123');
    expect(flagged.issues.join(' ')).toContain('[REDACTED]');

    const { baseline, governed } = benchmarkMultimodalGate();
    expect(baseline.total).toBe(12);
    expect(governed.total).toBe(12);
    expect(baseline.passRate).toBeGreaterThanOrEqual(0);
    expect(baseline.passRate).toBeLessThanOrEqual(1);
    expect(governed.passRate).toBeGreaterThan(baseline.passRate);
    expect(governed.passRate).toBe(1);
  });
});
