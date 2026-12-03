export type WorkflowStage = 'brief_parse' | 'planning' | 'visual_spec';

export type ReviewAction = 'approve' | 'revise' | 'reject';

export type PipelineStatus =
  | 'pending_review'
  | 'approved'
  | 'revision_requested'
  | 'rejected'
  | 'failed';

export type WorkflowErrorCode =
  | 'EMPTY_INPUT'
  | 'MALFORMED_INPUT'
  | 'BUDGET_EXCEEDED'
  | 'EVALUATION_FAILED'
  | 'STAGE_FAILED'
  | 'INVALID_TRANSITION';

export class WorkflowPipelineError extends Error {
  constructor(
    public readonly code: WorkflowErrorCode,
    message: string,
    public readonly stage?: WorkflowStage,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'WorkflowPipelineError';
  }
}

export interface CreativeBriefInput {
  briefId: string;
  title: string;
  rawText: string;
  maxBudgetUsd: number;
  minQualityScore?: number;
}

export interface StageExecutionOutput {
  artifact: Record<string, unknown>;
  costUsd: number;
  latencyMs: number;
  model: string;
}

export interface StageEvalReport {
  stage: WorkflowStage;
  score: number;
  passed: boolean;
  reasons: string[];
}

export interface StageRecord {
  stage: WorkflowStage;
  attempt: number;
  model: string;
  costUsd: number;
  latencyMs: number;
  artifact: Record<string, unknown>;
  evaluation: StageEvalReport;
}

export interface ReviewEvent {
  reviewerId: string;
  action: ReviewAction;
  comment: string;
  timestampMs: number;
}

export interface WorkflowRunState {
  runId: string;
  briefId: string;
  status: PipelineStatus;
  completedStages: StageRecord[];
  totalCostUsd: number;
  reviewHistory: ReviewEvent[];
  auditDigest: string;
}

export interface StageRunnerMap {
  brief_parse: (brief: CreativeBriefInput) => Promise<StageExecutionOutput>;
  planning: (brief: CreativeBriefInput, parsed: Record<string, unknown>) => Promise<StageExecutionOutput>;
  visual_spec: (brief: CreativeBriefInput, plan: Record<string, unknown>) => Promise<StageExecutionOutput>;
}

export type StageEvaluator = (
  stage: WorkflowStage,
  artifact: Record<string, unknown>,
) => StageEvalReport;

export interface WorkflowRunOptions {
  runId?: string;
  minQualityScore?: number;
  evaluator?: StageEvaluator;
  resumeFrom?: WorkflowRunState;
}

export interface ReviewDecisionInput {
  reviewerId: string;
  action: ReviewAction;
  comment?: string;
  timestampMs?: number;
}

const STAGE_ORDER: WorkflowStage[] = ['brief_parse', 'planning', 'visual_spec'];

function stableDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function defaultStageEvaluator(
  stage: WorkflowStage,
  artifact: Record<string, unknown>,
): StageEvalReport {
  const keys = Object.keys(artifact).filter((k) => artifact[k] !== undefined && artifact[k] !== null);
  const passed = keys.length > 0;
  return {
    stage,
    score: passed ? Math.min(100, 75 + keys.length * 5) : 0,
    passed,
    reasons: passed ? [] : [`Stage "${stage}" returned an empty artifact`],
  };
}

function validateInputs(
  brief: CreativeBriefInput,
  runners: StageRunnerMap,
  minQualityScore: number,
  resumeFrom?: WorkflowRunState,
): void {
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) {
    throw new WorkflowPipelineError('MALFORMED_INPUT', 'CreativeBriefInput must be an object');
  }
  if (!brief.briefId?.trim() || !brief.title?.trim() || !brief.rawText?.trim()) {
    throw new WorkflowPipelineError('EMPTY_INPUT', 'briefId, title, and rawText must be non-empty');
  }
  if (!Number.isFinite(brief.maxBudgetUsd) || brief.maxBudgetUsd < 0) {
    throw new WorkflowPipelineError('MALFORMED_INPUT', 'maxBudgetUsd must be a finite non-negative number');
  }
  if (!Number.isFinite(minQualityScore) || minQualityScore < 0 || minQualityScore > 100) {
    throw new WorkflowPipelineError('MALFORMED_INPUT', 'minQualityScore must be between 0 and 100');
  }
  if (!runners || typeof runners !== 'object') {
    throw new WorkflowPipelineError('MALFORMED_INPUT', 'StageRunnerMap is required');
  }
  for (const stage of STAGE_ORDER) {
    if (typeof runners[stage] !== 'function') {
      throw new WorkflowPipelineError('MALFORMED_INPUT', `Missing runner for stage "${stage}"`, stage);
    }
  }
  if (resumeFrom && resumeFrom.briefId !== brief.briefId) {
    throw new WorkflowPipelineError(
      'MALFORMED_INPUT',
      `Checkpoint briefId "${resumeFrom.briefId}" does not match "${brief.briefId}"`,
    );
  }
}

function roundUsd(amount: number): number {
  return Number(amount.toFixed(6));
}

function computeStateDigest(
  runId: string,
  briefId: string,
  status: PipelineStatus,
  stages: StageRecord[],
  reviews: ReviewEvent[],
): string {
  const stageSig = stages.map((s) => `${s.stage}:${s.model}:${s.evaluation.score}:${s.costUsd}`).join('|');
  const reviewSig = reviews.map((r) => `${r.reviewerId}:${r.action}:${r.timestampMs}`).join('|');
  return stableDigest(`${runId}::${briefId}::${status}::${stageSig}::${reviewSig}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Executes a durable, checkpoint-resumable creative-to-planning AI workflow with
 * quality evaluation gates and cumulative cost ceilings.
 */
export async function runProductionWorkflow(
  brief: CreativeBriefInput,
  runners: StageRunnerMap,
  options: WorkflowRunOptions = {},
): Promise<WorkflowRunState> {
  const minScore = options.minQualityScore ?? brief?.minQualityScore ?? 70;
  const evaluator = options.evaluator ?? defaultStageEvaluator;
  validateInputs(brief, runners, minScore, options.resumeFrom);

  const runId = options.runId?.trim() || options.resumeFrom?.runId || `run-${brief.briefId}`;
  const completedStages: StageRecord[] = [...(options.resumeFrom?.completedStages ?? [])];
  let totalCostUsd = roundUsd(completedStages.reduce((sum, s) => sum + s.costUsd, 0));
  if (totalCostUsd > brief.maxBudgetUsd) {
    throw new WorkflowPipelineError(
      'BUDGET_EXCEEDED',
      `Checkpoint cost $${totalCostUsd} exceeds budget cap $${brief.maxBudgetUsd}`,
    );
  }

  for (const stage of STAGE_ORDER) {
    const existing = completedStages.find(
      (s) => s.stage === stage && s.evaluation.passed && s.evaluation.score >= minScore,
    );
    if (existing) {
      continue;
    }

    let output: StageExecutionOutput;
    try {
      if (stage === 'brief_parse') {
        output = await runners.brief_parse(brief);
      } else if (stage === 'planning') {
        const parsed = completedStages.find((s) => s.stage === 'brief_parse')?.artifact ?? {};
        output = await runners.planning(brief, parsed);
      } else {
        const plan = completedStages.find((s) => s.stage === 'planning')?.artifact ?? {};
        output = await runners.visual_spec(brief, plan);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new WorkflowPipelineError('STAGE_FAILED', `Stage "${stage}" failed: ${msg}`, stage);
    }

    if (
      !output ||
      !isPlainRecord(output.artifact) ||
      !Number.isFinite(output.costUsd) ||
      output.costUsd < 0 ||
      !Number.isFinite(output.latencyMs) ||
      output.latencyMs < 0 ||
      !output.model?.trim()
    ) {
      throw new WorkflowPipelineError(
        'MALFORMED_INPUT',
        `Stage "${stage}" returned malformed StageExecutionOutput`,
        stage,
      );
    }

    const nextCost = roundUsd(totalCostUsd + output.costUsd);
    if (nextCost > brief.maxBudgetUsd) {
      throw new WorkflowPipelineError(
        'BUDGET_EXCEEDED',
        `Stage "${stage}" pushes total cost to $${nextCost}, exceeding budget cap $${brief.maxBudgetUsd}`,
        stage,
      );
    }

    const evaluation = evaluator(stage, output.artifact);
    if (!evaluation.passed || evaluation.score < minScore) {
      throw new WorkflowPipelineError(
        'EVALUATION_FAILED',
        `Stage "${stage}" evaluation failed (${evaluation.score}/${minScore}): ${evaluation.reasons.join('; ') || 'score below threshold'}`,
        stage,
      );
    }

    totalCostUsd = nextCost;
    completedStages.push({
      stage,
      attempt: 1,
      model: output.model.trim(),
      costUsd: output.costUsd,
      latencyMs: output.latencyMs,
      artifact: output.artifact,
      evaluation,
    });
  }

  const reviewHistory = [...(options.resumeFrom?.reviewHistory ?? [])];
  const status: PipelineStatus = 'pending_review';
  return {
    runId,
    briefId: brief.briefId,
    status,
    completedStages,
    totalCostUsd,
    reviewHistory,
    auditDigest: computeStateDigest(runId, brief.briefId, status, completedStages, reviewHistory),
  };
}

/**
 * Applies a human-in-the-loop review transition (`approve`, `revise`, `reject`)
 * and recomputes the immutable audit digest.
 */
export function applyReviewDecision(
  state: WorkflowRunState,
  decision: ReviewDecisionInput,
): WorkflowRunState {
  if (!state || !isPlainRecord(state) || !Array.isArray(state.completedStages)) {
    throw new WorkflowPipelineError('MALFORMED_INPUT', 'WorkflowRunState must be valid');
  }
  if (state.status === 'rejected' || state.status === 'failed') {
    throw new WorkflowPipelineError(
      'INVALID_TRANSITION',
      `Cannot apply review action "${decision.action}" to run in status "${state.status}"`,
    );
  }
  if (!decision.reviewerId?.trim()) {
    throw new WorkflowPipelineError('EMPTY_INPUT', 'reviewerId is required');
  }
  const comment = decision.comment?.trim() ?? '';
  if ((decision.action === 'revise' || decision.action === 'reject') && !comment) {
    throw new WorkflowPipelineError(
      'EMPTY_INPUT',
      `A non-empty rationale comment is required for "${decision.action}"`,
    );
  }

  const nextStatus: PipelineStatus =
    decision.action === 'approve'
      ? 'approved'
      : decision.action === 'revise'
        ? 'revision_requested'
        : 'rejected';

  const event: ReviewEvent = {
    reviewerId: decision.reviewerId.trim(),
    action: decision.action,
    comment,
    timestampMs: decision.timestampMs ?? Date.now(),
  };
  const reviewHistory = [...state.reviewHistory, event];
  return {
    ...state,
    status: nextStatus,
    reviewHistory,
    auditDigest: computeStateDigest(
      state.runId,
      state.briefId,
      nextStatus,
      state.completedStages,
      reviewHistory,
    ),
  };
}
