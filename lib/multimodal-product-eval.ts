/**
 * Interactive multi-modal AI output validator, A/B variant promotion gate,
 * and deterministic 12-case reliability evaluation suite.
 */

export class MultimodalValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultimodalValidationError';
  }
}

export class ExperimentDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExperimentDependencyError';
  }
}

export type BlockType = 'text' | 'card' | 'chart' | 'quiz';

export interface OutputBlock {
  type: BlockType;
  title?: string;
  body?: string;
  dataPoints?: number[];
  options?: string[];
  correctIndex?: number;
}

export interface MultimodalAuditResult {
  passed: boolean;
  interactiveCount: number;
  issues: string[];
}

export interface VariantMetrics {
  variantId: string;
  sampleSize: number;
  retentionPct: number;
  medianLatencyMs: number;
}

export interface ExperimentPolicy {
  minSamples: number;
  minRetentionLiftPct: number;
  maxLatencyDeltaMs: number;
}

export interface VariantDecision {
  promote: boolean;
  retentionLiftPct: number;
  latencyDeltaMs: number;
  reasons: string[];
}

export interface MultimodalEvalSummary {
  total: number;
  passed: number;
  passRate: number;
}

const SECRET_RX = /(token|api_?key|secret|password)\s*[=:]\s*[^\s,;]+/gi;

function sanitizeText(raw: string): string {
  return String(raw || '').replace(SECRET_RX, '$1=[REDACTED]');
}

export function validateMultimodalResponse(
  blocks: readonly OutputBlock[],
  maxWallChars = 400
): MultimodalAuditResult {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new MultimodalValidationError('blocks must be a non-empty array');
  }
  if (!Number.isFinite(maxWallChars) || maxWallChars < 1) {
    throw new MultimodalValidationError('maxWallChars must be >= 1');
  }

  const issues: string[] = [];
  let interactiveCount = 0;

  for (const b of blocks) {
    if (!b || typeof b !== 'object') {
      throw new MultimodalValidationError('OutputBlock entry must be an object');
    }
    const textContent = `${b.title ?? ''} ${b.body ?? ''}`;
    if (SECRET_RX.test(textContent)) {
      SECRET_RX.lastIndex = 0;
      issues.push(`Secret leaked in ${b.type} block: ${sanitizeText(textContent).trim()}`);
    }

    if (b.type === 'card') {
      if (!b.title || !b.title.trim()) throw new MultimodalValidationError('Card title must be non-empty');
      if (!b.body || !b.body.trim()) throw new MultimodalValidationError('Card body must be non-empty');
      interactiveCount += 1;
    } else if (b.type === 'chart') {
      if (!b.title || !b.title.trim()) throw new MultimodalValidationError('Chart title must be non-empty');
      if (!Array.isArray(b.dataPoints) || b.dataPoints.length < 2 || b.dataPoints.some((n) => !Number.isFinite(n))) {
        throw new MultimodalValidationError('Chart dataPoints require at least 2 finite numbers');
      }
      interactiveCount += 1;
    } else if (b.type === 'quiz') {
      if (!b.title || !b.title.trim()) throw new MultimodalValidationError('Quiz title must be non-empty');
      if (!Array.isArray(b.options) || b.options.length < 2) {
        throw new MultimodalValidationError('Quiz requires at least 2 options');
      }
      if (!Number.isInteger(b.correctIndex) || (b.correctIndex as number) < 0 || (b.correctIndex as number) >= b.options.length) {
        throw new MultimodalValidationError('Quiz correctIndex is out of bounds');
      }
      interactiveCount += 1;
    } else if (b.type === 'text') {
      if (typeof b.body !== 'string' || !b.body.trim()) {
        throw new MultimodalValidationError('Text block body must be non-empty');
      }
      if (b.body.length > maxWallChars) {
        issues.push(`Text block exceeds wall-of-text cap (${b.body.length} > ${maxWallChars})`);
      }
    } else {
      throw new MultimodalValidationError(`Unsupported block type: ${String((b as OutputBlock).type)}`);
    }
  }

  return { passed: issues.length === 0, interactiveCount, issues };
}

export function evaluateExperimentVariant(
  control: VariantMetrics,
  candidate: VariantMetrics,
  policy: ExperimentPolicy,
  fetchFlag?: (variantId: string) => boolean
): VariantDecision {
  for (const v of [control, candidate]) {
    if (!v || typeof v.variantId !== 'string' || !v.variantId.trim()) {
      throw new MultimodalValidationError('variantId must be non-empty');
    }
    if (!Number.isInteger(v.sampleSize) || v.sampleSize < 0 || !Number.isFinite(v.retentionPct) || v.medianLatencyMs < 0) {
      throw new MultimodalValidationError(`Malformed metrics for variant ${v.variantId}`);
    }
  }
  if (fetchFlag) {
    try {
      if (!fetchFlag(candidate.variantId)) {
        return { promote: false, retentionLiftPct: 0, latencyDeltaMs: 0, reasons: ['Experiment flag disabled'] };
      }
    } catch (err) {
      throw new ExperimentDependencyError(`Flag lookup failed: ${(err as Error).message}`);
    }
  }

  const retentionLiftPct = Number((candidate.retentionPct - control.retentionPct).toFixed(4));
  const latencyDeltaMs = Number((candidate.medianLatencyMs - control.medianLatencyMs).toFixed(4));
  const reasons: string[] = [];
  if (control.sampleSize < policy.minSamples || candidate.sampleSize < policy.minSamples) {
    reasons.push(`Insufficient sample size (< ${policy.minSamples})`);
  }
  if (retentionLiftPct < policy.minRetentionLiftPct) {
    reasons.push(`Retention lift ${retentionLiftPct}% below ${policy.minRetentionLiftPct}%`);
  }
  if (latencyDeltaMs > policy.maxLatencyDeltaMs) {
    reasons.push(`Latency regression ${latencyDeltaMs}ms exceeds ${policy.maxLatencyDeltaMs}ms`);
  }
  return { promote: reasons.length === 0, retentionLiftPct, latencyDeltaMs, reasons };
}

export function benchmarkMultimodalGate(): { baseline: MultimodalEvalSummary; governed: MultimodalEvalSummary } {
  const wall = 'explanation '.repeat(45);
  const blockCases: Array<{ blocks: OutputBlock[]; expectPass: boolean }> = [
    { blocks: [{ type: 'card', title: 'Concept', body: 'Quadratic vertex form.' }], expectPass: true },
    { blocks: [{ type: 'chart', title: 'Parabola', dataPoints: [4, 1, 0, 1, 4] }], expectPass: true },
    { blocks: [{ type: 'quiz', title: 'Vertex?', options: ['(0,0)', '(1,1)'], correctIndex: 0 }], expectPass: true },
    { blocks: [{ type: 'text', body: 'Short hint first.' }], expectPass: true },
    { blocks: [{ type: 'text', body: wall }], expectPass: false },
    { blocks: [{ type: 'card', title: 'Key', body: 'api_key=sk_999 leaked' }], expectPass: false },
    { blocks: [{ type: 'chart', title: 'Bad', dataPoints: [1, Number.NaN] }], expectPass: false },
    { blocks: [{ type: 'quiz', title: 'BadIdx', options: ['A', 'B'], correctIndex: 3 }], expectPass: false },
  ];
  const abCases: Array<{ ctrl: VariantMetrics; cand: VariantMetrics; expectPromote: boolean }> = [
    { ctrl: { variantId: 'c1', sampleSize: 1500, retentionPct: 40, medianLatencyMs: 200 }, cand: { variantId: 'v1', sampleSize: 1500, retentionPct: 43, medianLatencyMs: 220 }, expectPromote: true },
    { ctrl: { variantId: 'c2', sampleSize: 300, retentionPct: 40, medianLatencyMs: 200 }, cand: { variantId: 'v2', sampleSize: 1500, retentionPct: 45, medianLatencyMs: 200 }, expectPromote: false },
    { ctrl: { variantId: 'c3', sampleSize: 1500, retentionPct: 40, medianLatencyMs: 200 }, cand: { variantId: 'v3', sampleSize: 1500, retentionPct: 40.5, medianLatencyMs: 200 }, expectPromote: false },
    { ctrl: { variantId: 'c4', sampleSize: 1500, retentionPct: 40, medianLatencyMs: 200 }, cand: { variantId: 'v4', sampleSize: 1500, retentionPct: 44, medianLatencyMs: 350 }, expectPromote: false },
  ];
  const policy: ExperimentPolicy = { minSamples: 1000, minRetentionLiftPct: 1.5, maxLatencyDeltaMs: 50 };
  let basePass = 0;
  let govPass = 0;
  for (const bc of blockCases) {
    if (bc.expectPass) basePass += 1; // baseline skips schema/wall checks (auto-allows)
    let ok = false;
    try {
      ok = validateMultimodalResponse(bc.blocks, 400).passed;
    } catch {
      ok = false;
    }
    if (ok === bc.expectPass) govPass += 1;
  }
  for (const ac of abCases) {
    if ((ac.cand.retentionPct > ac.ctrl.retentionPct) === ac.expectPromote) basePass += 1; // baseline ignores sample size & latency
    if (evaluateExperimentVariant(ac.ctrl, ac.cand, policy).promote === ac.expectPromote) govPass += 1;
  }
  const total = blockCases.length + abCases.length;
  return {
    baseline: { total, passed: basePass, passRate: Number((basePass / total).toFixed(4)) },
    governed: { total, passed: govPass, passRate: Number((govPass / total).toFixed(4)) },
  };
}
