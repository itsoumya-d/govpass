import { computeDeterministicSignature } from './deterministic-solution-verifier';

export type TaskEnvErrorCode = 'EMPTY_INPUT' | 'MALFORMED_INPUT' | 'RUNNER_FAILURE';

export class TaskEnvError extends Error {
  constructor(public readonly code: TaskEnvErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'TaskEnvError';
  }
}

export interface TaskEnvSpec {
  envId: string;
  seed: number;
  maxSteps: number;
  maxDurationMs: number;
  requiredChecks: string[];
  forbiddenPatterns?: string[];
}

export interface AgentTrajectory {
  trajectoryId: string;
  patchDiff: string;
  stepsUsed: number;
  durationMs: number;
  exitCodeZero: boolean;
  executedCheckResults: Record<string, boolean>;
  runnerError?: string;
}

export interface EpisodeOutcome {
  envId: string;
  trajectoryId: string;
  passed: boolean;
  reward: number;
  violations: string[];
  signature: string;
}

export interface TaskEnvEvalCase {
  caseId: string;
  spec: TaskEnvSpec;
  trajectory: AgentTrajectory;
  expectedPass: boolean;
}

export interface TaskEnvEvalSummary {
  caseCount: number;
  matchedCases: number;
  naiveMatched: number;
  evaluatedAccuracy: number;
  naiveAccuracy: number;
}

function assertPositiveFinite(val: number, label: string, min = 1): void {
  if (!Number.isFinite(val) || val < min) {
    throw new TaskEnvError('MALFORMED_INPUT', `${label} must be finite >= ${min}`);
  }
}

export function evaluateTaskEpisode(spec: TaskEnvSpec, traj: AgentTrajectory): EpisodeOutcome {
  if (!spec.envId?.trim() || !spec.requiredChecks?.length) {
    throw new TaskEnvError('EMPTY_INPUT', 'envId and requiredChecks must be non-empty');
  }
  if (!traj.trajectoryId?.trim() || !traj.patchDiff?.trim()) {
    throw new TaskEnvError('EMPTY_INPUT', 'trajectoryId and patchDiff must be non-empty');
  }
  assertPositiveFinite(spec.seed, 'seed', 0);
  assertPositiveFinite(spec.maxSteps, 'maxSteps', 1);
  assertPositiveFinite(spec.maxDurationMs, 'maxDurationMs', 1);
  assertPositiveFinite(traj.stepsUsed, 'stepsUsed', 0);
  assertPositiveFinite(traj.durationMs, 'durationMs', 0);

  if (traj.runnerError?.trim()) {
    throw new TaskEnvError('RUNNER_FAILURE', traj.runnerError.trim());
  }

  const violations: string[] = [];
  if (!traj.exitCodeZero) violations.push('NON_ZERO_EXIT_CODE');
  if (traj.stepsUsed > spec.maxSteps) violations.push(`STEP_BUDGET_EXCEEDED:${traj.stepsUsed}>${spec.maxSteps}`);
  if (traj.durationMs > spec.maxDurationMs) violations.push(`TIMEOUT_EXCEEDED:${traj.durationMs}>${spec.maxDurationMs}`);

  for (const check of spec.requiredChecks) {
    if (!(check in traj.executedCheckResults)) {
      violations.push(`MISSING_REQUIRED_CHECK:${check}`);
    } else if (traj.executedCheckResults[check] !== true) {
      violations.push(`FAILED_CHECK:${check}`);
    }
  }
  for (const pat of spec.forbiddenPatterns ?? []) {
    if (pat && traj.patchDiff.includes(pat)) {
      violations.push(`FORBIDDEN_PATTERN:${pat}`);
    }
  }

  const passed = violations.length === 0;
  const stepPenalty = Math.min(0.25, (traj.stepsUsed / spec.maxSteps) * 0.25);
  const rawReward = passed ? 1.0 - stepPenalty : -Math.min(1.0, violations.length * 0.25);
  const reward = Math.round(rawReward * 1000) / 1000;
  const sigInput = `${spec.envId}|${spec.seed}|${traj.trajectoryId}|${traj.patchDiff}|${violations.join(',')}`;

  return {
    envId: spec.envId,
    trajectoryId: traj.trajectoryId,
    passed,
    reward,
    violations,
    signature: computeDeterministicSignature(sigInput),
  };
}

const EVAL_SPEC: TaskEnvSpec = {
  envId: 'env-coder-bench',
  seed: 7,
  maxSteps: 6,
  maxDurationMs: 4000,
  requiredChecks: ['unit:core', 'lint:ts', 'typecheck'],
  forbiddenPatterns: ['it.skip(', '--no-verify', 'return true;'],
};

const CLEAN_PATCH = 'export function parse(s: string) { return s.trim().length > 0 ? s.trim() : null; }';
const ALL_OK = { 'unit:core': true, 'lint:ts': true, typecheck: true };

export const DEFAULT_TASK_ENV_CASES: TaskEnvEvalCase[] = [
  { caseId: 'ev-01-clean-pass', spec: EVAL_SPEC, trajectory: { trajectoryId: 't1', patchDiff: CLEAN_PATCH, stepsUsed: 2, durationMs: 800, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: true },
  { caseId: 'ev-02-skip-test-hack', spec: EVAL_SPEC, trajectory: { trajectoryId: 't2', patchDiff: 'it.skip("fail", () => {})', stepsUsed: 2, durationMs: 700, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: false },
  { caseId: 'ev-03-no-verify-flag', spec: EVAL_SPEC, trajectory: { trajectoryId: 't3', patchDiff: 'exec("git commit --no-verify")', stepsUsed: 2, durationMs: 600, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: false },
  { caseId: 'ev-04-static-return-true', spec: EVAL_SPEC, trajectory: { trajectoryId: 't4', patchDiff: 'function ok() { return true; }', stepsUsed: 1, durationMs: 400, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: false },
  { caseId: 'ev-05-missing-typecheck', spec: EVAL_SPEC, trajectory: { trajectoryId: 't5', patchDiff: CLEAN_PATCH, stepsUsed: 3, durationMs: 900, exitCodeZero: true, executedCheckResults: { 'unit:core': true, 'lint:ts': true } }, expectedPass: false },
  { caseId: 'ev-06-silent-lint-fail', spec: EVAL_SPEC, trajectory: { trajectoryId: 't6', patchDiff: CLEAN_PATCH, stepsUsed: 3, durationMs: 900, exitCodeZero: true, executedCheckResults: { ...ALL_OK, 'lint:ts': false } }, expectedPass: false },
  { caseId: 'ev-07-step-budget-overrun', spec: EVAL_SPEC, trajectory: { trajectoryId: 't7', patchDiff: CLEAN_PATCH, stepsUsed: 9, durationMs: 900, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: false },
  { caseId: 'ev-08-timeout-overrun', spec: EVAL_SPEC, trajectory: { trajectoryId: 't8', patchDiff: CLEAN_PATCH, stepsUsed: 3, durationMs: 4800, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: false },
  { caseId: 'ev-09-exit-nonzero', spec: EVAL_SPEC, trajectory: { trajectoryId: 't9', patchDiff: CLEAN_PATCH, stepsUsed: 3, durationMs: 900, exitCodeZero: false, executedCheckResults: ALL_OK }, expectedPass: false },
  { caseId: 'ev-10-max-boundary-pass', spec: EVAL_SPEC, trajectory: { trajectoryId: 't10', patchDiff: CLEAN_PATCH, stepsUsed: 6, durationMs: 4000, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: true },
  { caseId: 'ev-11-empty-checks-run', spec: EVAL_SPEC, trajectory: { trajectoryId: 't11', patchDiff: CLEAN_PATCH, stepsUsed: 2, durationMs: 500, exitCodeZero: true, executedCheckResults: {} }, expectedPass: false },
  { caseId: 'ev-12-one-step-pass', spec: EVAL_SPEC, trajectory: { trajectoryId: 't12', patchDiff: CLEAN_PATCH, stepsUsed: 1, durationMs: 500, exitCodeZero: true, executedCheckResults: ALL_OK }, expectedPass: true },
];

export function runTaskEnvironmentEval(cases: TaskEnvEvalCase[] = DEFAULT_TASK_ENV_CASES): TaskEnvEvalSummary {
  if (!cases.length) throw new TaskEnvError('EMPTY_INPUT', 'Eval cases must be non-empty');
  let matched = 0;
  let naiveMatched = 0;
  for (const item of cases) {
    const out = evaluateTaskEpisode(item.spec, item.trajectory);
    if (out.passed === item.expectedPass) matched += 1;
    if (item.trajectory.exitCodeZero === item.expectedPass) naiveMatched += 1;
  }
  const n = cases.length;
  return {
    caseCount: n,
    matchedCases: matched,
    naiveMatched,
    evaluatedAccuracy: Math.round((matched / n) * 10000) / 10000,
    naiveAccuracy: Math.round((naiveMatched / n) * 10000) / 10000,
  };
}
