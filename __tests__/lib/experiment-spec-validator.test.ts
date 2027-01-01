import {
  ExperimentSpec,
  ExperimentSpecError,
  evaluateExperimentSpecs,
  validateExperimentSpec,
} from '@/lib/experiment-spec-validator';

function validSpec(overrides: Partial<ExperimentSpec> = {}): ExperimentSpec {
  return {
    experimentId: 'exp-home-card-v2',
    owner: 'personalization-web',
    rolloutPct: 25,
    minSampleSize: 500,
    variants: [
      { id: 'control', weightPct: 50, componentKind: 'card' },
      { id: 'treatment', weightPct: 50, componentKind: 'carousel', fallbackId: 'control' },
    ],
    guardrails: [{ metric: 'conversion_rate', direction: 'up', maxRegressionPct: 1.5 }],
    ...overrides,
  };
}

describe('experiment-spec-validator', () => {
  it('normal_spec_approves_all_eight_checks', () => {
    const res = validateExperimentSpec(validSpec());
    expect(res.approved).toBe(true);
    expect(res.checksTotal).toBe(8);
    expect(res.checksPassed).toBe(8);
    expect(res.checksFailed).toBe(0);
    expect(res.findings).toEqual([]);
    expect(res.specDigest).toMatch(/^[a-f0-9]{16}$/);
  });

  it('empty_spec_and_empty_batch_rejected', () => {
    expect(() => validateExperimentSpec({} as ExperimentSpec)).toThrow(ExperimentSpecError);
    expect(() => evaluateExperimentSpecs([])).toThrow(ExperimentSpecError);
  });

  it('malformed_variants_and_missing_owner_handled', () => {
    expect(() => validateExperimentSpec(validSpec({ variants: [{ id: 'only', weightPct: 100, componentKind: 'card' }] }))).toThrow(
      ExperimentSpecError,
    );
    expect(() =>
      validateExperimentSpec(validSpec({ variants: [{ id: 'a', weightPct: -1, componentKind: 'card' }, { id: 'b', weightPct: 101, componentKind: 'card' }] })),
    ).toThrow(ExperimentSpecError);
    const noOwner = validateExperimentSpec(validSpec({ owner: '   ' }));
    expect(noOwner.approved).toBe(false);
    expect(noOwner.findings.map((f) => f.code)).toContain('SPEC-OWNER');
  });

  it('boundary_weights_rollout_sample_and_fallback', () => {
    const boundaryOk = validateExperimentSpec(validSpec({ rolloutPct: 100, minSampleSize: 100 }));
    expect(boundaryOk.approved).toBe(true);

    const bad = validateExperimentSpec(
      validSpec({
        rolloutPct: 101,
        minSampleSize: 99,
        variants: [
          { id: 'c', weightPct: 40, componentKind: 'card' },
          { id: 't', weightPct: 50, componentKind: 'modal' }, // missing fallback + sum 90
        ],
      }),
    );
    const codes = bad.findings.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['SPEC-WEIGHT-SUM', 'SPEC-ROLLOUT-RANGE', 'SPEC-SAMPLE-FLOOR', 'SPEC-FALLBACK']));
  });

  it('spec_loader_failure_wraps_in_typed_error', () => {
    expect(() =>
      validateExperimentSpec(validSpec(), {
        specLoader: () => {
          throw new Error('registry timeout');
        },
      }),
    ).toThrow(/registry timeout/);
  });

  it('property_check_conservation_and_digest_determinism', () => {
    const spec = validSpec({ guardrails: [] });
    const a = validateExperimentSpec(spec);
    const b = validateExperimentSpec(spec);
    expect(a.checksTotal).toBe(a.checksPassed + a.checksFailed);
    expect(a.specDigest).toBe(b.specDigest);
    expect(a.approved).toBe(false);
  });

  it('batch_blocks_bad_specs_and_approves_valid_ones', () => {
    const summary = evaluateExperimentSpecs([
      validSpec({ experimentId: 'exp-1' }),
      validSpec({ experimentId: 'exp-2', guardrails: [] }),
      validSpec({ experimentId: 'exp-3', variants: [{ id: 'a', weightPct: 30, componentKind: 'card' }, { id: 'b', weightPct: 30, componentKind: 'unknown' }] }),
    ]);
    expect(summary.total).toBe(3);
    expect(summary.approved).toBe(1);
    expect(summary.blocked).toBe(2);
  });
});
