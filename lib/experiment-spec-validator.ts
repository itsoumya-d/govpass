/**
 * Server-driven UI feature & experimentation specification validator.
 * Pure TypeScript with zero node: imports so it runs identically on Node, Web, and React Native.
 */

export type GuardrailDirection = 'up' | 'down';

export interface ExperimentVariantSpec {
  id: string;
  weightPct: number;
  componentKind: string;
  fallbackId?: string;
}

export interface GuardrailMetricSpec {
  metric: string;
  direction: GuardrailDirection;
  maxRegressionPct: number;
}

export interface ExperimentSpec {
  experimentId: string;
  owner: string;
  rolloutPct: number;
  minSampleSize: number;
  variants: ExperimentVariantSpec[];
  guardrails: GuardrailMetricSpec[];
}

export interface SpecFinding {
  code: string;
  message: string;
}

export interface ExperimentSpecResult {
  experimentId: string;
  approved: boolean;
  checksTotal: number;
  checksPassed: number;
  checksFailed: number;
  findings: SpecFinding[];
  specDigest: string;
}

export interface SpecValidatorOptions {
  allowedComponentKinds?: string[];
  experimentalComponentKinds?: string[];
  minSampleFloor?: number;
  specLoader?: (experimentId: string) => ExperimentSpec;
}

export class ExperimentSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExperimentSpecError';
  }
}

const DEFAULT_ALLOWED_KINDS = ['banner', 'card', 'carousel', 'cta', 'list', 'modal'];
const DEFAULT_EXPERIMENTAL_KINDS = ['carousel', 'modal'];

function digestHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function validateExperimentSpec(
  spec: ExperimentSpec,
  options: SpecValidatorOptions = {},
): ExperimentSpecResult {
  if (!spec || typeof spec !== 'object' || Object.keys(spec).length === 0) {
    throw new ExperimentSpecError('Experiment spec must be a non-empty object.');
  }
  if (typeof spec.experimentId !== 'string' || !spec.experimentId.trim()) {
    throw new ExperimentSpecError('experimentId must be a non-empty string.');
  }
  const experimentId = spec.experimentId.trim();

  let activeSpec: ExperimentSpec = spec;
  if (options.specLoader) {
    try {
      const loaded = options.specLoader(experimentId);
      if (!loaded || typeof loaded !== 'object') {
        throw new Error('loader returned non-object');
      }
      activeSpec = loaded;
    } catch (err) {
      throw new ExperimentSpecError(`Failed to load spec '${experimentId}': ${(err as Error).message}`);
    }
  }

  if (!Array.isArray(activeSpec.variants) || activeSpec.variants.length < 2) {
    throw new ExperimentSpecError('Experiment spec requires at least 2 variants.');
  }
  if (!isFiniteNum(activeSpec.rolloutPct) || !isFiniteNum(activeSpec.minSampleSize)) {
    throw new ExperimentSpecError('rolloutPct and minSampleSize must be finite numbers.');
  }

  const allowedKinds = new Set(options.allowedComponentKinds ?? DEFAULT_ALLOWED_KINDS);
  const experimentalKinds = new Set(options.experimentalComponentKinds ?? DEFAULT_EXPERIMENTAL_KINDS);
  const minFloor = options.minSampleFloor ?? 100;

  const variantIds = new Set<string>();
  let weightSum = 0;
  let duplicateIds = false;
  let badKinds = 0;
  let missingFallbacks = 0;
  for (const v of activeSpec.variants) {
    if (!v || typeof v.id !== 'string' || !v.id.trim() || !isFiniteNum(v.weightPct) || v.weightPct < 0) {
      throw new ExperimentSpecError('Each variant requires a non-empty id and non-negative finite weightPct.');
    }
    if (variantIds.has(v.id)) duplicateIds = true;
    variantIds.add(v.id);
    weightSum += v.weightPct;
    if (!allowedKinds.has(v.componentKind)) badKinds += 1;
    if (experimentalKinds.has(v.componentKind) && (!v.fallbackId || !v.fallbackId.trim())) missingFallbacks += 1;
  }

  const guardrailsValid =
    Array.isArray(activeSpec.guardrails) &&
    activeSpec.guardrails.length > 0 &&
    activeSpec.guardrails.every(
      (g) =>
        g &&
        typeof g.metric === 'string' &&
        g.metric.trim().length > 0 &&
        (g.direction === 'up' || g.direction === 'down') &&
        isFiniteNum(g.maxRegressionPct) &&
        g.maxRegressionPct >= 0,
    );

  const checks: Array<[boolean, SpecFinding]> = [
    [typeof activeSpec.owner === 'string' && activeSpec.owner.trim().length > 0, { code: 'SPEC-OWNER', message: 'owner must be specified' }],
    [!duplicateIds, { code: 'SPEC-DUP-VARIANT', message: 'variant ids must be unique' }],
    [Math.abs(weightSum - 100) < 1e-6, { code: 'SPEC-WEIGHT-SUM', message: `variant weights sum to ${weightSum}, expected 100` }],
    [activeSpec.rolloutPct >= 0 && activeSpec.rolloutPct <= 100, { code: 'SPEC-ROLLOUT-RANGE', message: 'rolloutPct must be in [0, 100]' }],
    [activeSpec.minSampleSize >= minFloor, { code: 'SPEC-SAMPLE-FLOOR', message: `minSampleSize ${activeSpec.minSampleSize} < ${minFloor}` }],
    [badKinds === 0, { code: 'SPEC-COMPONENT-KIND', message: `${badKinds} variant(s) use disallowed componentKind` }],
    [missingFallbacks === 0, { code: 'SPEC-FALLBACK', message: `${missingFallbacks} experimental variant(s) missing fallbackId` }],
    [guardrailsValid, { code: 'SPEC-GUARDRAILS', message: 'at least one valid guardrail metric is required' }],
  ];

  const findings = checks.filter(([ok]) => !ok).map(([, f]) => f);
  const checksTotal = checks.length;
  const checksFailed = findings.length;
  const checksPassed = checksTotal - checksFailed;
  const approved = checksFailed === 0;
  const specDigest = digestHex(
    JSON.stringify({ experimentId, approved, codes: findings.map((f) => f.code), weightSum, rolloutPct: activeSpec.rolloutPct }),
  );

  return { experimentId, approved, checksTotal, checksPassed, checksFailed, findings, specDigest };
}

export function evaluateExperimentSpecs(specs: ExperimentSpec[], options: SpecValidatorOptions = {}) {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new ExperimentSpecError('specs must be a non-empty array.');
  }
  const results = specs.map((s) => validateExperimentSpec(s, options));
  const approved = results.filter((r) => r.approved).length;
  return { total: results.length, approved, blocked: results.length - approved, results };
}
